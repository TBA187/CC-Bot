// Checks invite embeds, staff alert delivery, live leaderboard updates, restart recovery and branding.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const {
    ButtonStyle, embedLength, Collection, GuildMemberFlagsBitField, PermissionFlagsBits, UserFlags, UserFlagsBitField
} = require('discord.js');
const { DiscordEditPacer } = require('../utils/discordEditPacer.js');
const { formatDt, parseUtcDatetime } = require('../features/invites/dates.js');
const {
    INVITE_COLOR, LEADERBOARD_FOOTER, LIVE_LEADERBOARD_FOOTER, LOGO_URL, finalLeaderboardEmbed, finalLeaderboardStandings,
    leaderboardEmbed, memberInvitesEmbed, referralCounts
} = require('../features/invites/render.js');
const { CASE_REVIEW_PREFIX, LIVE_REFRESH_ID, LIVE_SHOW_MORE_ID, componentCustomIds } = require('../features/invites/components.js');
const { joinEmbed, reviewEntries, reviewPage } = require('../features/invites/review.js');
const { configEmbed } = require('../features/invites/configPanel.js');
const { makeEmbed } = require('../features/invites/panels.js');
const { ALERT_RENDER_VERSION, BOARD_CHECK_MS, InviteTracker } = require('../features/invites/tracking.js');
const { emptyState } = require('../features/invites/store.js');

const GUILD_ID = '111';

const ALERT_CHANNEL_ID = '222';

const OWNER_ID = '4242';

const BOT_ID = '999';

// A recording async stand-in: `calls` keeps the arguments, and the implementation can be replaced.
function stub(implementation = () => undefined) {
    const fn = (...args) => {
        fn.calls.push(args);
        return fn.implementation(...args);
    };
    fn.calls = [];
    fn.implementation = implementation;
    fn.resolves = value => {
        fn.implementation = async () => value;
        return fn;
    };
    fn.rejects = error => {
        fn.implementation = async () => {
            throw error;
        };
        return fn;
    };
    fn.last = () => fn.calls.at(-1);
    return fn;
}

function recordingConsole() {
    return { log: stub(), warn: stub(), error: stub() };
}

function discordError(status, message = 'Discord error') {
    return Object.assign(new Error(message), { status, code: status === 404 ? 10008 : status === 403 ? 50001 : 0 });
}

function notFound(message = 'Unknown Message') {
    return discordError(404, message);
}

function forbidden(message = 'Missing Access') {
    return discordError(403, message);
}

class MemoryInviteStore {
    constructor() {
        this.available = false;
        this.useMysql = false;
        this.pendingMysql = false;
        this.closed = 0;
        this.state = emptyState();
        this.state.history_complete = true;
    }

    async load() {
        return structuredClone(this.state);
    }

    async save(state) {
        this.state = structuredClone(state);
        return structuredClone(state);
    }

    async close() {
        this.closed += 1;
    }
}

let lastJoinTime = 0;

// Returns the current time, always later than the previous call. Join IDs include the join time, so two simulated
// joins at the same millisecond would be treated as one join; waiting keeps every value a real clock reading.
function uniqueNow() {
    let now = Date.now();
    while (now <= lastJoinTime) now = Date.now();
    lastJoinTime = now;
    return new Date(now);
}

function roleCache(...roleIds) {
    return new Collection(roleIds.map(roleId => [String(roleId), { id: String(roleId) }]));
}

function member(userId, guild, { ageDays = 365, joined = null, avatar = true, spammer = false, pending = false } = {}) {
    const now = uniqueNow();
    return {
        id: String(userId), guild, pending, avatar: null,
        joinedAt: joined ?? now,
        roles: { cache: roleCache() },
        flags: new GuildMemberFlagsBitField(0),
        user: {
            id: String(userId), username: `trainer${userId}`, bot: false, avatar: avatar ? 'custom' : null,
            createdAt: new Date(now.getTime() - ageDays * 86_400_000),
            flags: new UserFlagsBitField(spammer ? UserFlags.Spammer : 0)
        }
    };
}

function setRoles(target, ...roleIds) {
    target.roles = { cache: roleCache(...roleIds) };
}

function collectionOf(items, key = item => item.code) {
    return new Collection(items.map(item => [key(item), item]));
}

function liveBoard(tracker) {
    return Object.values(tracker.data.leaderboards)[0];
}

function storedBoard(tracker) {
    return Object.values(tracker.store.state.leaderboards)[0];
}

function boardError(tracker) {
    return tracker.boardErrors.values().next().value ?? null;
}

function guildFixture() {
    const members = new Collection();
    const permissions = { manageGuild: true, viewAuditLog: true };
    const guild = {
        id: GUILD_ID,
        vanityURLCode: null,
        memberCountOverride: null,
        get memberCount() {
            return this.memberCountOverride ?? members.size;
        },
        permissions,
        auditEntries: [],
        members: {
            cache: members,
            me: { permissions: { has: flag => (flag === PermissionFlagsBits.ManageGuild ? permissions.manageGuild
                : flag === PermissionFlagsBits.ViewAuditLog ? permissions.viewAuditLog : false) } },
            fetch: stub(async () => members)
        },
        roles: { cache: new Collection() },
        channels: { cache: new Collection([['333', { id: '333' }]]) },
        invites: { fetch: stub(async () => new Collection()) },
        fetchVanityData: stub(async () => null),
        fetchAuditLogs: stub(async ({ type }) => ({
            entries: new Collection(guild.auditEntries.filter(entry => entry.action === type).map(entry => [entry.id, entry]))
        }))
    };
    guild.setInvites = list => guild.invites.fetch.resolves(collectionOf(list));
    guild.addMember = target => {
        members.set(target.id, target);
        return target;
    };
    guild.addRole = (id, name = `Role ${id}`) => {
        const role = { id: String(id), name };
        guild.roles.cache.set(role.id, role);
        return role;
    };
    return guild;
}

function trackerFixture({ consoleObject = recordingConsole() } = {}) {
    const guild = guildFixture();
    const client = {
        user: { id: BOT_ID },
        guilds: { cache: new Collection([[GUILD_ID, guild]]) },
        channels: { cache: new Collection(), fetch: stub(async () => null) }
    };
    const tracker = new InviteTracker({
        client, guildId: GUILD_ID, alertChannelId: ALERT_CHANNEL_ID, alertUserId: OWNER_ID, consoleObject,
        alertPacer: new DiscordEditPacer({ routeDelayMs: 0, sameMessageDelayMs: 0 })
    });
    tracker.store = new MemoryInviteStore();
    tracker.data = structuredClone(tracker.store.state);
    tracker.ready = true;
    tracker.initialized = true;
    tracker.needBaseline = false;
    tracker.data.snapshot_at = new Date(Date.now() - 10_000).toISOString();
    tracker.data.settings = {};
    return { tracker, client, guild, console: consoleObject };
}

// Records a matched referral for `userId`, credited to `owner`, as the tracker would after attribution.
function addReferral(tracker, guild, userId, { owner = 900, ...options } = {}) {
    const target = guild.addMember(member(userId, guild, options));
    tracker.join(target, new Date().toISOString());
    const record = tracker.data.sessions[tracker.data.members[String(userId)].current_session];
    Object.assign(record, { attribution: 'matched', inviter_id: String(owner), invite_code: 'abc' });
    // A recorded referral is always saved, which tells live boards that their totals may have changed.
    tracker.revision += 1;
    return record;
}

function messageFixture({ id = '555', channel = null } = {}) {
    return { id, channel, channelId: channel?.id, content: '', embeds: [], components: [], author: { id: BOT_ID },
        edit: stub(async () => undefined), delete: stub(async () => undefined) };
}

// A text channel whose single message is returned by fetches and sends; `history` lists earlier bot messages.
function channelFixture(guild, { id = ALERT_CHANNEL_ID, messageId = '555' } = {}) {
    const channel = { id, guild, guildId: guild.id, name: null, history: [] };
    const message = messageFixture({ id: messageId, channel });
    channel.send = stub(async () => message);
    channel.fetchMessage = stub(async () => message);
    channel.messages = {
        fetch: (query) => (typeof query === 'string' ? channel.fetchMessage(query)
            : Promise.resolve(new Collection(channel.history.map(item => [item.id, item]))))
    };
    return { channel, message };
}

// Makes every channel lookup return this channel, as the tests of one live board expect.
function useChannel(client, channel) {
    client.channels.cache = { get: () => channel };
}

function fieldValue(embed, name) {
    return embed.data.fields.find(field => field.name === name)?.value;
}

function configContext({ tracker, client, guild }) {
    return { tracker, client, guildId: '111', alertChannelId: '222', guild: () => guild };
}

function bigId(base, index) {
    return String(BigInt(base) + BigInt(index));
}

test('the leaderboard has the requested breakdown, branding and a UTC timestamp', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123);
    const embed = leaderboardEmbed(tracker.data);
    assert.equal(embed.data.title, undefined);
    assert.ok(embed.data.description.startsWith('### Invites Leaderboard\n'));
    assert.ok(embed.data.description.includes('**1.** 🥇 <@900> • **1 invite.** (1 regular, 0 left, 0 fake, 0 bonus)'));
    assert.equal(embed.data.footer.text, LEADERBOARD_FOOTER);
    assert.ok(!embed.data.description.includes('-# Showing'));
    assert.equal(embed.data.footer.icon_url, LOGO_URL);
    assert.ok(embed.data.timestamp.endsWith('Z'));
});

test('rank and leaderboard use the same count line and branding', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123);
    const board = leaderboardEmbed(tracker.data);
    const show = memberInvitesEmbed(tracker.data, 900, { details: true });
    assert.equal(show.data.title, undefined);
    assert.ok(show.data.description.startsWith('### Invites\n'));
    assert.ok(board.data.description.includes(show.data.description.split('\n')[1]));
    assert.equal(show.data.color, board.data.color);
    assert.equal(show.data.footer.icon_url, LOGO_URL);
    assert.ok(show.data.timestamp);
});

test('a live board uses one live title and keeps the footer branding', () => {
    const { tracker } = trackerFixture();
    const embed = leaderboardEmbed(tracker.data, { live: true });
    assert.equal(embed.data.title, undefined);
    assert.ok(embed.data.description.startsWith('### Crow Control Invites Leaderboard\n'));
    assert.equal(embed.data.author, undefined);
    assert.equal(embed.data.footer.text, 'Live Leaderboard  •  Updates automatically');
    assert.ok(!embed.data.description.includes('-# Showing'));
    assert.equal(embed.data.footer.icon_url, LOGO_URL);
    assert.ok(embed.data.timestamp.endsWith('Z'));
    assert.ok(!embed.data.description.includes('### Rankings'));
});

test('headings label single bounds and show times for short periods', () => {
    const { tracker, guild } = trackerFixture();
    const now = new Date(Date.UTC(2026, 11, 12, 12));
    addReferral(tracker, guild, 123, { joined: new Date(Date.UTC(2026, 11, 1, 8)) });
    const sameDayEarly = new Date(Date.UTC(2026, 11, 12, 1));
    const within24hPreviousDay = new Date(Date.UTC(2026, 11, 11, 18));
    const over24hPreviousDay = new Date(Date.UTC(2026, 11, 11, 12));
    const within24hNextDay = new Date(Date.UTC(2026, 11, 13, 6));
    const over24hNextDay = new Date(Date.UTC(2026, 11, 13, 12));
    const span = (start, end, style) => `${formatDt(start, style)} — ${formatDt(end, style)}`;
    const cases = [
        ['since < 24h', within24hPreviousDay, null, `Since ${formatDt(within24hPreviousDay, 's')}`],
        ['since same UTC day', sameDayEarly, null, `Since ${formatDt(sameDayEarly, 's')}`],
        ['since exactly 24h', over24hPreviousDay, null, `Since ${formatDt(over24hPreviousDay, 'd')}`],
        ['past cutoff < 24h', null, within24hPreviousDay, `Until ${formatDt(within24hPreviousDay, 's')}`],
        ['future cutoff < 24h', null, within24hNextDay, `Until ${formatDt(within24hNextDay, 's')}`],
        ['future cutoff exactly 24h', null, over24hNextDay, `Until ${formatDt(over24hNextDay, 'd')}`],
        ['range < 24h', within24hPreviousDay, sameDayEarly, span(within24hPreviousDay, sameDayEarly, 's')],
        ['range >= 24h', over24hPreviousDay, over24hNextDay, span(over24hPreviousDay, over24hNextDay, 'd')]
    ];
    for (const [label, since, until, expected] of cases) {
        const rank = memberInvitesEmbed(tracker.data, 900, { details: false, since, until, now }).data.description.split('\n')[0];
        assert.equal(rank, `### Invites\u2002∙\u2002${expected}`, label);
        const board = leaderboardEmbed(tracker.data, { since, until, now }).data.description.split('\n')[0];
        assert.equal(board, `### Invites Leaderboard\u2002∙\u2002${expected}`, label);
        const live = leaderboardEmbed(tracker.data, { since, until, live: true, now }).data.description.split('\n')[0];
        assert.equal(live, `### Crow Control Invites Leaderboard\u2002∙\u2002${expected}`, label);
    }
});

test('the ranking sorts by qualified referrals', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123, { owner: 900 });
    addReferral(tracker, guild, 124, { owner: 901 });
    addReferral(tracker, guild, 125, { owner: 901 });
    const { description } = leaderboardEmbed(tracker.data).data;
    assert.ok(description.indexOf('<@901>') < description.indexOf('<@900>'));
});

test('normal and live boards number every row and give medals only to the top three', () => {
    const { tracker, guild } = trackerFixture();
    for (let index = 0; index < 4; index++) addReferral(tracker, guild, 123 + index, { owner: 900 + index });
    const expected = ['**1.** 🥇 <@900>', '**2.** 🥈 <@901>', '**3.** 🥉 <@902>', '**4.** <@903>'];
    for (const [live, title] of [[false, '### Invites Leaderboard'], [true, '### Crow Control Invites Leaderboard']]) {
        const lines = leaderboardEmbed(tracker.data, { live }).data.description.split('\n');
        assert.equal(lines[0], title);
        assert.ok(lines.slice(1).every((line, index) => line.startsWith(expected[index])));
        assert.equal(lines.length, 5);
    }
});

test('later pages continue the numbering without repeating medals', () => {
    const { tracker, guild } = trackerFixture();
    for (let index = 0; index < 25; index++) addReferral(tracker, guild, 100 + index, { owner: 1000 + index });
    const { description } = leaderboardEmbed(tracker.data, { page: 1 }).data;
    assert.ok(description.includes('**21.**'));
    assert.ok(description.includes('**25.**'));
    assert.ok(!['🥇', '🥈', '🥉'].some(medal => description.includes(medal)));
});

test('rank, configuration, review and both leaderboards use Discord blurple', () => {
    const fixture = trackerFixture();
    const { tracker, guild } = fixture;
    addReferral(tracker, guild, 123);
    const embeds = [memberInvitesEmbed(tracker.data, 900, { details: true }), configEmbed(configContext(fixture), tracker.data),
        leaderboardEmbed(tracker.data), leaderboardEmbed(tracker.data, { live: true }), makeEmbed('Unregister live leaderboard?')];
    for (const mode of ['suspicious', 'incidents', 'history', 'invited']) embeds.push(reviewPage(tracker.data, mode === 'invited' ? 900 : null, mode).embed);
    assert.equal(INVITE_COLOR, 0x5865F2);
    assert.ok(embeds.every(embed => embed.data.color === 0x5865F2));
});

test('pending credit is explained without calling it fake', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123).score = 35;
    const { description } = leaderboardEmbed(tracker.data).data;
    assert.ok(description.includes('0 fake'));
    assert.ok(description.includes('1 pending'));
    assert.ok(description.includes('awaiting staff review'));
    assert.ok(!description.includes('retention'));
});

test('waiting for membership screening is distinct from staff review in every report', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123, { pending: true });
    const board = leaderboardEmbed(tracker.data);
    const rank = memberInvitesEmbed(tracker.data, 900, { details: true });
    assert.ok(board.data.description.includes('awaiting Discord membership screening'));
    assert.ok(!board.data.description.includes('staff review'));
    assert.ok(fieldValue(rank, 'Pending').includes('awaiting Discord membership screening'));
    assert.ok(fieldValue(reviewPage(tracker.data, 123, 'history').embed, 'Referral').includes('awaiting Discord membership screening'));
});

test('a counted low-risk invite has no review warning', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123, { avatar: false }).score = 5;
    tracker.data.settings.retention_hours = 24;
    const board = leaderboardEmbed(tracker.data);
    assert.ok(board.data.description.includes('**1 invite.**'));
    assert.ok(!board.data.description.includes('pending'));
    assert.ok(fieldValue(reviewPage(tracker.data, 123, 'history').embed, 'Referral').includes('Counted'));
});

test('an inferred link owner explains its review requirement independently of the risk score', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123).attribution = 'inferred';
    assert.ok(fieldValue(reviewPage(tracker.data, 123, 'history').embed, 'Referral').includes('invite link needs staff confirmation'));
    assert.ok(leaderboardEmbed(tracker.data).data.description.includes('awaiting staff review'));
});

test('the configuration shows the review threshold and has no retention control', () => {
    const fixture = trackerFixture();
    const thresholds = fieldValue(configEmbed(configContext(fixture), fixture.tracker.data), 'Thresholds');
    assert.ok(thresholds.includes('30/100'));
    assert.ok(!thresholds.includes('Retention'));
});

test('an unknown inviter in the join history explains the missing credit without implying a rejection', () => {
    const { tracker, guild } = trackerFixture();
    const record = addReferral(tracker, guild, 123);
    Object.assign(record, { attribution: 'unavailable', inviter_id: null, evidence: {
        reason_code: 'startup_gap', reason: 'The bot restarted or reconnected before the invite could be matched.' } });
    const embed = reviewPage(tracker.data, 123, 'history').embed;
    assert.ok(fieldValue(embed, 'Referral').includes('Not counted — inviter unknown'));
    assert.ok(fieldValue(embed, 'Why / next step').includes('Approval cannot fill in that information'));
    assert.ok(fieldValue(embed, 'Why / next step').includes('Correct inviter'));
    assert.ok(fieldValue(embed, 'Why / next step').includes(record.id));
    assert.ok(fieldValue(embed, 'Invite used for this join').includes('restarted or reconnected'));
    assert.ok(!JSON.stringify(embed.toJSON()).includes('before the invite could be matched'));
});

test('an older unknown-inviter case is shown as information without a review instruction', () => {
    const { tracker, guild } = trackerFixture();
    const record = addReferral(tracker, guild, 123);
    Object.assign(record, { attribution: 'unknown', inviter_id: null });
    tracker.incident('notice', 'attribution', [record], ['Source unknown.'], 0);
    tracker.data.incidents.notice.status = 'open';
    const embed = reviewPage(tracker.data, null, 'incidents').embed;
    assert.equal(embed.data.title, 'Inviter notice · Information only — no action required');
    assert.ok(fieldValue(embed, 'Next step').includes('No decision is needed'));
    assert.deepEqual(reviewEntries(tracker.data, null, 'suspicious'), []);
});

test('a rejoin in the join history names the original risky record that holds the credit', () => {
    const { tracker, guild } = trackerFixture();
    const original = addReferral(tracker, guild, 123, { spammer: true });
    Object.assign(original, { score: 60, reasons: ['+60: Discord flagged the account as a suspected spammer.'] });
    const current = structuredClone(original);
    Object.assign(current, { id: 'later-join', score: 0, reasons: [], spammer: false });
    tracker.data.sessions[current.id] = current;
    tracker.data.members['123'].current_session = current.id;
    const why = fieldValue(joinEmbed(tracker.data, current), 'Why / next step');
    assert.ok(why.includes(original.id));
    assert.ok(why.includes('60/100'));
    assert.ok(why.includes('suspected spammer'));
    assert.ok(why.includes('do not earn an extra invite'));
});

test('screening and recovery explanations name the automatic next step', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123, { pending: true });
    for (const [recovery, expected] of [[false, "complete the server's Discord membership screening"], [true, 'restoring saved member history']]) {
        tracker.data.members['123'].pending_reconciliation = recovery;
        const why = fieldValue(reviewPage(tracker.data, 123, 'history').embed, 'Why / next step');
        assert.ok(why.includes(expected));
        assert.ok(why.includes('automatically'));
    }
});

test('a staff exclusion explanation keeps the reason and disables mentions', () => {
    const { tracker, guild } = trackerFixture();
    const record = addReferral(tracker, guild, 123);
    record.review = { decision: 'exclude', reason: 'Duplicate account @everyone' };
    const why = fieldValue(reviewPage(tracker.data, 123, 'history').embed, 'Why / next step');
    assert.ok(why.includes('Duplicate account'));
    assert.ok(!why.includes('@everyone'));
    assert.ok(why.includes(record.id));
});

test('empty and incomplete history have clear messages', () => {
    const { tracker } = trackerFixture();
    tracker.data.history_complete = false;
    const { description } = leaderboardEmbed(tracker.data).data;
    assert.ok(description.includes('No leaderboard data yet'));
    assert.ok(description.includes('History is incomplete'));
});

test('a large board is paged within Discord limits', () => {
    const { tracker, guild } = trackerFixture();
    for (let index = 0; index < 1000; index++) addReferral(tracker, guild, 10000 + index, { owner: bigId('100000000000000000', index) });
    const first = leaderboardEmbed(tracker.data);
    const second = leaderboardEmbed(tracker.data, { page: 1 });
    const live = leaderboardEmbed(tracker.data, { live: true });
    assert.equal(first.data.footer.text, `${LEADERBOARD_FOOTER}  •  Page 1/50`);
    assert.ok(first.data.description.endsWith('-# Showing 20 / 1000 members'));
    assert.ok(second.data.description.includes('**21.**'));
    assert.equal(live.data.footer.text, `${LIVE_LEADERBOARD_FOOTER}  •  Page 1/50`);
    assert.ok(live.data.description.endsWith('-# Showing 20 / 1000 members'));
    assert.ok(first.data.description.length <= 4096);
    assert.ok(embedLength(first.data) <= 6000);
});

test('a long board description leaves room for ranked members and the page summary', () => {
    const { tracker, guild } = trackerFixture();
    const now = new Date();
    for (let index = 0; index < 25; index++) {
        addReferral(tracker, guild, 10000 + index, { owner: 20000 + index, joined: new Date(now.getTime() - 3_600_000) });
    }
    const description = 'Competition rules '.repeat(200);
    const live = leaderboardEmbed(tracker.data, { description, live: true });
    const final = finalLeaderboardEmbed(finalLeaderboardStandings(tracker.data, { since: null, endedAt: now }), { description });
    for (const [embed, heading] of [[live, 'Rankings'], [final, 'Final Rankings']]) {
        assert.ok(embed.data.description.includes(`…\n### ${heading}\n`), heading);
        assert.ok(embed.data.description.includes('**20.**'));
        assert.ok(embed.data.description.endsWith('-# Showing 20 / 25 members'));
        assert.ok(embed.data.description.length <= 4096);
    }
});

test('member exclusions hide both leaderboards and keep rank totals', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123);
    tracker.data.settings.excluded_members = ['900'];
    for (const live of [false, true]) {
        const { description } = leaderboardEmbed(tracker.data, { live, guild }).data;
        assert.ok(!description.includes('<@900>'));
        assert.ok(description.includes('No leaderboard data yet'));
    }
    const rank = memberInvitesEmbed(tracker.data, 900, { details: true });
    assert.ok(rank.data.description.includes('<@900>'));
    assert.ok(rank.data.description.includes('**1 invite.**'));
    assert.ok(rank.data.description.includes('0 fake'));
});

test('role filters follow current roles instead of the inviter roles saved with the join', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123).inviter_roles = ['444'];
    const owner = guild.addMember(member(900, guild));
    tracker.data.settings.excluded_roles = ['444'];
    assert.ok(leaderboardEmbed(tracker.data, { guild }).data.description.includes('<@900>'));
    setRoles(owner, '444');
    for (const live of [false, true]) assert.ok(!leaderboardEmbed(tracker.data, { live, guild }).data.description.includes('<@900>'));
    assert.ok(memberInvitesEmbed(tracker.data, 900, { details: true }).data.description.includes('**1 invite.**'));
});

test('visible rank numbers and medals are reassigned after filtering', () => {
    const { tracker, guild } = trackerFixture();
    for (let index = 0; index < 4; index++) addReferral(tracker, guild, 123 + index, { owner: 900 + index });
    tracker.data.settings.excluded_members = ['900', '902'];
    for (const live of [false, true]) {
        const { description } = leaderboardEmbed(tracker.data, { live, guild }).data;
        assert.ok(description.includes('**1.** 🥇 <@901>'));
        assert.ok(description.includes('**2.** 🥈 <@903>'));
        assert.ok(!description.includes('<@900>'));
        assert.ok(!description.includes('<@902>'));
        assert.ok(!description.includes('**3.**'));
    }
});

test('hidden members do not appear in the pending summary', () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123).score = 35;
    addReferral(tracker, guild, 124, { owner: 901 });
    tracker.data.settings.excluded_members = ['900'];
    const { description } = leaderboardEmbed(tracker.data, { guild }).data;
    assert.ok(!description.includes('pending'));
    assert.ok(description.includes('<@901>'));
    assert.equal(referralCounts(tracker.data, 900).pending_review, 1);
});

test("an excluded role of an invited member does not hide their inviter", () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 123);
    setRoles(guild.members.cache.get('123'), '444');
    Object.assign(tracker.data.settings, { excluded_members: ['123'], excluded_roles: ['444'] });
    const { description } = leaderboardEmbed(tracker.data, { guild }).data;
    assert.ok(description.includes('<@900>'));
    assert.ok(description.includes('**1 invite.**'));
});

function delivery() {
    const fixture = trackerFixture();
    const { tracker, client, guild } = fixture;
    const { channel, message } = channelFixture(guild);
    useChannel(client, channel);
    const incident = ({ unknown = false } = {}) => {
        const record = addReferral(tracker, guild, 123, { spammer: !unknown });
        if (unknown) Object.assign(record, { inviter_id: null, invite_code: null, attribution: 'unknown' });
        tracker.incident('case1', unknown ? 'attribution' : 'member', [record], ['Evidence for staff review.'], unknown ? 0 : 60);
        if (unknown) tracker.data.incidents.case1.severity = 'info';
        return tracker.data.incidents.case1;
    };
    const deletedAlert = ({ unknown = false, renderVersion = ALERT_RENDER_VERSION } = {}) => {
        const caseRecord = incident({ unknown });
        Object.assign(caseRecord, { message_id: '555', delivered_version: caseRecord.version, delivered_render_version: renderVersion });
        channel.fetchMessage.rejects(notFound());
        return caseRecord;
    };
    const otherChannel = (id, messageId) => channelFixture(guild, { id, messageId }).channel;
    return { ...fixture, channel, message, incident, deletedAlert, otherChannel };
}

function sentPayload(channel) {
    return channel.send.last()[0];
}

function editedPayload(message) {
    return message.edit.last()[0];
}

test('a review alert mentions only the owner', async () => {
    const { tracker, channel, incident } = delivery();
    incident();
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 1);
    const payload = sentPayload(channel);
    assert.deepEqual(payload.allowedMentions, { parse: [], users: [OWNER_ID] });
    assert.ok(payload.content.startsWith(`<@${OWNER_ID}> `));
    assert.ok(!payload.content.includes('<@&'));
    assert.equal(tracker.data.incidents.case1.message_id, '555');
});

test('joins that arrive while alerts are sent are checked before the next alert', async () => {
    const { tracker, guild, channel } = delivery();
    for (const id of ['1', '2']) {
        const record = addReferral(tracker, guild, 120 + Number(id), { spammer: true });
        tracker.incident(`case${id}`, 'member', [record], ['Evidence for staff review.'], 60);
    }
    // Even while joins never stop, each round sends one alert.
    for (const sent of [1, 2]) {
        tracker.enqueue('join', { id: '500' });
        await tracker.sendAlerts();
        assert.equal(channel.send.calls.length, sent);
    }
});

test('a review alert has a persistent Review button for its case', async () => {
    const { tracker, channel, incident } = delivery();
    incident();
    await tracker.sendAlerts();
    const payload = sentPayload(channel);
    assert.deepEqual(componentCustomIds(payload.components), [`${CASE_REVIEW_PREFIX}case1`]);
    assert.equal(payload.components[0].components[0].data.label, 'Review');
    assert.ok(fieldValue(payload.embeds[0], 'Next step').includes('Select **Review** below'));
});

test('a layout refresh never posts a deleted alert again', async () => {
    const { tracker, channel, deletedAlert } = delivery();
    deletedAlert({ renderVersion: 1 });
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 0);
    assert.equal(tracker.store.state.incidents.case1.delivered_render_version, ALERT_RENDER_VERSION);
    await tracker.sendAlerts();
    assert.equal(channel.fetchMessage.calls.length, 1);
    assert.equal(channel.send.calls.length, 0);
});

test('a deleted alert is posted again only when a case that needs review changes', async () => {
    for (const [unknown, reposted] of [[true, false], [false, true]]) {
        const { tracker, channel, deletedAlert } = delivery();
        const caseRecord = deletedAlert({ unknown });
        caseRecord.version += 1;
        await tracker.sendAlerts();
        assert.equal(channel.send.calls.length, Number(reposted), `unknown ${unknown}`);
        if (reposted) assert.ok(sentPayload(channel).content.includes(`<@${OWNER_ID}>`));
        const saved = tracker.store.state.incidents.case1;
        assert.equal(saved.delivered_version, saved.version);
    }
});

test('an alert sent before the Review button existed gains it once', async () => {
    const { tracker, message, incident } = delivery();
    const caseRecord = incident({ unknown: true });
    Object.assign(caseRecord, { message_id: '555', delivered_version: caseRecord.version, delivered_render_version: 1 });
    message.embeds = [tracker.alertEmbed(caseRecord)];
    message.content = '';
    await tracker.sendAlerts();
    assert.equal(message.edit.calls.length, 1);
    assert.deepEqual(componentCustomIds(editedPayload(message).components), [`${CASE_REVIEW_PREFIX}case1`]);
    assert.equal(tracker.store.state.incidents.case1.delivered_render_version, ALERT_RENDER_VERSION);
    message.components = [{ components: [{ customId: `${CASE_REVIEW_PREFIX}case1`, disabled: false }] }];
    tracker.data.incidents.case1.version += 1;
    await tracker.sendAlerts();
    assert.equal(message.edit.calls.length, 1);
});

test('a confirmed delivery is not repeated', async () => {
    const { tracker, channel, incident } = delivery();
    incident();
    await tracker.sendAlerts();
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 1);
});

test('a case update edits the existing alert', async () => {
    const { tracker, channel, message, incident } = delivery();
    incident();
    await tracker.sendAlerts();
    tracker.data.incidents.case1.version += 1;
    await tracker.sendAlerts();
    assert.equal(message.edit.calls.length, 1);
    assert.equal(channel.send.calls.length, 1);
    assert.deepEqual(editedPayload(message).allowedMentions, { parse: [] });
    assert.deepEqual(componentCustomIds(editedPayload(message).components), [`${CASE_REVIEW_PREFIX}case1`]);
});

test('an unchanged saved alert is confirmed without another edit after a restart', async () => {
    const { tracker, channel, message, incident } = delivery();
    const caseRecord = incident({ unknown: true });
    Object.assign(caseRecord, { message_id: '555', delivered_version: 0 });
    const existing = tracker.alertEmbed(caseRecord).toJSON();
    existing.timestamp = '2026-10-01T00:00:00.000Z';
    existing.footer.proxy_icon_url = 'https://discord.test/proxy';
    message.embeds = [{ data: existing }];
    message.content = '';
    message.components = [{ components: [{ customId: `${CASE_REVIEW_PREFIX}case1` }] }];
    await tracker.sendAlerts();
    assert.equal(message.edit.calls.length, 0);
    assert.equal(channel.send.calls.length, 0);
    const saved = structuredClone(tracker.store.state);
    tracker.data = saved;
    tracker.gatewayReady();
    await tracker.sendAlerts();
    assert.equal(message.edit.calls.length, 0);
    assert.equal(saved.incidents.case1.delivered_version, caseRecord.version);
});

test('changed branding still updates an existing alert', async () => {
    const { tracker, message, incident } = delivery();
    const caseRecord = incident({ unknown: true });
    caseRecord.message_id = '555';
    const existing = tracker.alertEmbed(caseRecord);
    existing.setFooter({ text: existing.data.footer.text, iconURL: 'https://discord.test/old-logo' });
    message.embeds = [existing];
    await tracker.sendAlerts();
    assert.equal(message.edit.calls.length, 1);
});

test('an old notice layout is refreshed once and survives a restart', async () => {
    const { tracker, channel, message, incident } = delivery();
    const caseRecord = incident({ unknown: true });
    Object.assign(caseRecord, { message_id: '555', delivered_version: caseRecord.version });
    message.embeds = [{ data: { title: 'Invite source unknown', description: 'Old notice.' } }];
    await tracker.sendAlerts();
    assert.equal(message.edit.calls.length, 1);
    assert.equal(tracker.store.state.incidents.case1.delivered_render_version, ALERT_RENDER_VERSION);
    tracker.data = structuredClone(tracker.store.state);
    await tracker.sendAlerts();
    assert.equal(message.edit.calls.length, 1);
    assert.equal(channel.fetchMessage.calls.length, 1);
});

test('layout refreshes are gradual and new alerts are delivered first', async () => {
    const { tracker, guild, channel, message, incident } = delivery();
    const caseRecord = incident({ unknown: true });
    Object.assign(caseRecord, { message_id: '555', delivered_version: caseRecord.version });
    tracker.data.incidents.case2 = { ...structuredClone(caseRecord), id: 'case2' };
    const risky = addReferral(tracker, guild, 456, { spammer: true });
    tracker.incident('new', 'member', [risky], ['Discord spam flag.'], 60);
    const order = [];
    channel.send.implementation = async () => {
        order.push('new alert');
        return message;
    };
    message.edit.implementation = async () => {
        order.push('layout refresh');
    };
    await tracker.sendAlerts();
    assert.deepEqual(order, ['new alert', 'layout refresh']);
    assert.equal(Object.hasOwn(tracker.data.incidents.case2, 'delivered_render_version'), false);
    await tracker.sendAlerts();
    assert.deepEqual(order, ['new alert', 'layout refresh', 'layout refresh']);
});

test('a queued alert edit uses the latest staff review', async () => {
    const { tracker, message, incident } = delivery();
    incident();
    await tracker.sendAlerts();
    tracker.data.incidents.case1.version += 1;
    const pacer = new DiscordEditPacer({ routeDelayMs: 5500, sameMessageDelayMs: 0, delay: async () => {
        await tracker.review('case1', 'approve', 'Account checked while the edit was queued.', '777');
    } });
    pacer.lastEditAt = performance.now();
    tracker.alertPacer = pacer;
    await tracker.sendAlerts();
    const payload = editedPayload(message);
    assert.equal(payload.content, null);
    assert.ok(JSON.stringify(payload.embeds[0].toJSON()).includes('Staff already decided'));
    assert.equal(payload.components[0].components[0].data.disabled, true);
    const saved = tracker.store.state.incidents.case1;
    assert.equal(saved.delivered_version, saved.version);
});

test('a failed alert edit remains pending', async () => {
    const { tracker, channel, message, incident } = delivery();
    incident({ unknown: true }).message_id = '555';
    message.edit.rejects(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    await tracker.sendAlerts();
    assert.equal(tracker.store.state.incidents.case1.delivered_version, 0);
    assert.equal(channel.send.calls.length, 0);
});

test('a paced alert edit canceled for shutdown remains pending', async () => {
    const { tracker, message, incident } = delivery();
    incident({ unknown: true }).message_id = '555';
    message.edit.rejects(Object.assign(new Error('canceled'), { code: 'BOT_SHUTTING_DOWN' }));
    await assert.rejects(tracker.sendAlerts(), { code: 'BOT_SHUTTING_DOWN' });
    assert.equal(tracker.store.state.incidents.case1.delivered_version, 0);
});

test('a reviewed alert clears the outdated review request without a new ping', async () => {
    const { tracker, channel, message, incident } = delivery();
    incident();
    await tracker.sendAlerts();
    await tracker.review('case1', 'approve', 'Reviewed this account.', '777');
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 1);
    const updated = editedPayload(message);
    assert.equal(updated.content, null);
    assert.deepEqual(updated.allowedMentions, { parse: [] });
    const [embed] = updated.embeds;
    assert.equal(embed.data.title, '✅ Approved by staff');
    assert.equal(embed.data.color, 0x2ECC71);
    assert.ok(fieldValue(embed, 'Decision').includes('Approved by <@777>'));
    assert.ok(fieldValue(embed, 'Decision').includes('**Reason:** Reviewed this account.'));
    assert.ok(fieldValue(embed, 'Next step').includes('**Review** button is turned off'));
    assert.ok(fieldValue(embed, 'Next step').includes('/invites review'));
    assert.equal(updated.components[0].components[0].data.disabled, true);
    await tracker.sendAlerts();
    assert.equal(message.edit.calls.length, 1);
});

test('an information-only notice is not posted but stays in the review panel', async () => {
    const { tracker, channel, incident } = delivery();
    const caseRecord = incident({ unknown: true });
    await tracker.sendAlerts();
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 0);
    const saved = tracker.store.state.incidents.case1;
    assert.equal(saved.delivered_version, saved.version);
    assert.equal(Object.hasOwn(saved, 'message_id'), false);
    assert.equal(Object.hasOwn(saved, 'delivery_started'), false);
    assert.deepEqual(reviewEntries(tracker.data, null, 'incidents'), ['case1']);
    assert.deepEqual(reviewEntries(tracker.data, null, 'suspicious'), []);
    assert.ok(fieldValue(tracker.alertEmbed(caseRecord), 'Next step').includes('No staff action is required'));
});

test('an inviter pattern flag pings once and says the referrals still count', async () => {
    const { tracker, guild, channel, message } = delivery();
    for (const userId of [201, 202, 203]) addReferral(tracker, guild, userId, { ageDays: 2 });
    tracker.evaluate();
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 1);
    const sent = sentPayload(channel);
    assert.ok(sent.content.includes(`<@${OWNER_ID}>`));
    assert.deepEqual(sent.allowedMentions, { parse: [], users: [OWNER_ID] });
    assert.equal(sent.embeds[0].data.title, 'Unusual referrals from one inviter');
    assert.ok(fieldValue(sent.embeds[0], 'Reason').includes('3 of 3 referrals credited to <@900> within 24 hours'));
    assert.ok(sent.embeds[0].data.description.includes('The referrals still count'));
    assert.ok(fieldValue(sent.embeds[0], 'Next step').includes('These referrals still count'));
    assert.equal(referralCounts(tracker.data, 900).qualified, 3);
    addReferral(tracker, guild, 204, { ageDays: 2 });
    tracker.evaluate();
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 1);
    assert.equal(message.edit.calls.length, 1);
    assert.deepEqual(editedPayload(message).allowedMentions, { parse: [] });
});

test('an inferred link owner that needs staff confirmation pings the owner', async () => {
    const { tracker, channel, incident } = delivery();
    const caseRecord = incident({ unknown: true });
    Object.assign(tracker.data.sessions[caseRecord.records[0]], { attribution: 'inferred', inviter_id: '900', invite_code: 'abc' });
    caseRecord.status = 'open';
    await tracker.sendAlerts();
    const response = sentPayload(channel);
    assert.ok(response.content.includes(`<@${OWNER_ID}>`));
    assert.deepEqual(response.allowedMentions.users, [OWNER_ID]);
    assert.equal(response.embeds[0].data.title, 'Confirm possible inviter');
});

test('a case reviewed before delivery is not posted', async () => {
    const { tracker, channel, incident } = delivery();
    incident();
    await tracker.review('case1', 'approve', 'Reviewed this account.', '777');
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 0);
    const saved = tracker.store.state.incidents.case1;
    assert.equal(saved.delivered_version, saved.version);
});

test('a high-risk join with an unknown inviter pings only for the risk case', async () => {
    const { tracker, channel, incident } = delivery();
    const caseRecord = incident({ unknown: true });
    tracker.data.sessions[caseRecord.records[0]].spammer = true;
    tracker.evaluate();
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 1);
    assert.ok(sentPayload(channel).content.includes(`<@${OWNER_ID}>`));
});

test('membership screening alone never creates a review ping', async () => {
    const { tracker, guild, channel } = delivery();
    addReferral(tracker, guild, 123, { pending: true });
    tracker.evaluate();
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 0);
});

test('a failed send keeps the outstanding delivery durable', async () => {
    const { tracker, channel, incident } = delivery();
    incident();
    channel.send.rejects(new Error('network failure'));
    await tracker.sendAlerts();
    const caseRecord = tracker.store.state.incidents.case1;
    assert.equal(caseRecord.delivered_version, 0);
    assert.equal(caseRecord.delivery_started, true);
    assert.equal(Object.hasOwn(caseRecord, 'message_id'), false);
});

test('an uncertain send recovers its receipt from the channel history', async () => {
    const { tracker, channel, message, incident } = delivery();
    const caseRecord = incident();
    caseRecord.delivery_started = true;
    message.embeds = [tracker.alertEmbed(caseRecord)];
    channel.history = [message];
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 0);
    assert.equal(message.edit.calls.length, 1);
    assert.equal(tracker.data.incidents.case1.message_id, '555');
});

test('a channel of another server never receives a private alert', async () => {
    const { tracker, channel, incident } = delivery();
    incident();
    channel.guildId = '444';
    channel.guild = { id: '444' };
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 0);
});

test('an unknown inviter alert is informational', () => {
    const { tracker, incident } = delivery();
    const embed = tracker.alertEmbed(incident({ unknown: true }));
    assert.equal(embed.data.title, 'Inviter unknown');
    assert.equal(embed.data.color, 0x5865F2);
    assert.equal(embed.data.fields[0].name, 'Reason');
    assert.ok(embed.data.fields[0].value.includes('No matching invite-use increase'));
    assert.ok(embed.data.fields[1].value.includes('Unknown'));
    assert.ok(!embed.data.fields.some(field => field.name === 'Decision'));
});

test('an unknown rejoin notice names the original credited inviter', () => {
    const { tracker, guild } = delivery();
    const original = addReferral(tracker, guild, 123);
    const current = structuredClone(original);
    Object.assign(current, { id: 'later-join', attribution: 'unavailable', inviter_id: null, invite_code: null, did_rejoin: true,
        evidence: { reason_code: 'startup_gap' } });
    tracker.data.sessions[current.id] = current;
    tracker.data.members['123'].current_session = current.id;
    tracker.incident('rejoin', 'attribution', [current], ['Source unknown.'], 0);
    const embed = tracker.alertEmbed(tracker.data.incidents.rejoin);
    const details = embed.data.fields[1].value;
    assert.equal(embed.data.title, 'Rejoin invite link unknown');
    assert.ok(embed.data.description.includes('These members rejoined'));
    assert.ok(embed.data.description.includes('do not add extra invites'));
    assert.ok(embed.data.fields[1].name.includes('· Rejoin'));
    assert.ok(details.includes('Rejoined: <t:'));
    assert.ok(details.includes('Original join: <t:'));
    assert.ok(embed.data.fields[0].value.includes("this rejoin's invite"));
    assert.ok(details.includes('Rejoin link owner: Unknown'));
    assert.ok(details.includes('Original referral: <@900> · Counted'));
    assert.ok(embed.data.fields.at(-1).value.includes('Rejoins retain the original referral owner'));
    assert.ok(embed.data.fields.at(-1).value.includes('do not earn extra invite credit'));
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('a mixed unknown notice labels only the returning member as a rejoin', () => {
    const { tracker, guild } = delivery();
    const original = addReferral(tracker, guild, 123);
    const returning = structuredClone(original);
    Object.assign(returning, { id: 'rejoin', inviter_id: null, attribution: 'unavailable', did_rejoin: true });
    tracker.data.sessions[returning.id] = returning;
    tracker.data.members['123'].current_session = returning.id;
    const newcomer = addReferral(tracker, guild, 124);
    Object.assign(newcomer, { inviter_id: null, attribution: 'unavailable' });
    tracker.incident('mixed', 'attribution', [returning, newcomer], ['Source unknown.'], 0);
    const embed = tracker.alertEmbed(tracker.data.incidents.mixed);
    assert.equal(embed.data.title, 'Inviter unknown');
    const fields = Object.fromEntries(embed.data.fields.filter(field => field.name.startsWith('Member '))
        .map(field => [field.name.includes('· Rejoin') ? 'rejoin' : 'new', field.value]));
    assert.ok(fields.rejoin.includes('Original referral: <@900> · Counted'));
    assert.ok(fields.rejoin.includes('Rejoined:'));
    assert.ok(fields.new.includes('Joined:'));
    assert.ok(!fields.new.includes('Rejoined:'));
    assert.ok(fields.new.includes('inviter unknown'));
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('every alert severity uses blurple and keeps its severity text', () => {
    const { tracker, incident } = delivery();
    const caseRecord = incident();
    for (const severity of ['low', 'medium', 'high']) {
        caseRecord.severity = severity;
        const embed = tracker.alertEmbed(caseRecord);
        assert.equal(embed.data.color, 0x5865F2);
        assert.ok(embed.data.title.includes(severity[0].toUpperCase() + severity.slice(1)));
    }
});

test('an unknown inviter alert shows candidate links without claiming a match', () => {
    const { tracker, incident } = delivery();
    const caseRecord = incident({ unknown: true });
    tracker.data.sessions[caseRecord.records[0]].evidence = { candidates: [{ code: 'abc', delta: 1, inviter_id: '900' }] };
    assert.ok(tracker.alertEmbed(caseRecord).data.fields.some(field => field.name === 'Candidate links (not confirmed)' && field.value.includes('abc')));
});

test('a normal join produces no alert', async () => {
    const { tracker, guild, channel } = delivery();
    addReferral(tracker, guild, 123);
    tracker.evaluate();
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 0);
});

test('a five-member restart notice keeps every record and fits embed limits', async () => {
    const { tracker, guild, channel } = delivery();
    const records = Array.from({ length: 5 }, (_, index) => addReferral(tracker, guild, 123 + index));
    for (const record of records) Object.assign(record, { attribution: 'unavailable', inviter_id: null, evidence: { reason_code: 'startup_gap' } });
    tracker.incident('restart', 'attribution', records, ['Missing inviter information.'], 0);
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 0);
    const embed = tracker.alertEmbed(tracker.data.incidents.restart);
    const memberFields = embed.data.fields.filter(field => field.name.startsWith('Member '));
    assert.equal(memberFields.length, 5);
    records.forEach((record, index) => {
        assert.ok(memberFields[index].value.includes(record.id));
        assert.ok(memberFields[index].value.includes('Not counted — inviter unknown'));
    });
    const reason = fieldValue(embed, 'Reason');
    assert.equal(reason.split('restarted or reconnected').length - 1, 1);
    assert.ok(reason.includes('Startup can process older joins'));
    assert.ok(embed.data.fields.every(field => field.value.length <= 1024));
    assert.ok(embedLength(embed.data) <= 6000);
});

test('a cleared saved review edits the original alert without a ping', async () => {
    const { tracker, guild, channel, message } = delivery();
    const record = addReferral(tracker, guild, 123, { ageDays: 0.1 });
    record.score = 35;
    const caseId = `r${record.id.slice(1)}`;
    tracker.incident(caseId, 'member', [record], ['Young account.'], 35);
    await tracker.sendAlerts();
    tracker.evaluate();
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 1);
    const response = editedPayload(message);
    assert.equal(response.embeds[0].data.title, 'Invite review cleared');
    assert.equal(response.content, null);
    assert.deepEqual(response.allowedMentions, { parse: [] });
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('an alert canceled for shutdown propagates', async () => {
    const { tracker, channel, incident } = delivery();
    incident();
    channel.send.rejects(Object.assign(new Error('canceled'), { code: 'BOT_SHUTTING_DOWN' }));
    await assert.rejects(tracker.sendAlerts(), { code: 'BOT_SHUTTING_DOWN' });
});

test('publication registers the message before later updates', async () => {
    const { tracker, channel } = delivery();
    const board = await tracker.publishLeaderboard(channel, '777');
    assert.deepEqual([board.channel_id, board.message_id], ['222', '555']);
    assert.equal(storedBoard(tracker).message_id, '555');
    const payload = sentPayload(channel);
    assert.equal(payload.embeds[0].data.footer.text, LIVE_LEADERBOARD_FOOTER);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    assert.equal(payload.enforceNonce, true);
});

test('a live board shows only the top page and Show More when there are several pages', async () => {
    const { tracker, guild, channel } = delivery();
    for (let index = 0; index < 45; index++) addReferral(tracker, guild, 10000 + index, { owner: 20000 + index });
    await tracker.publishLeaderboard(channel, '777');
    const sent = sentPayload(channel);
    const { description } = sent.embeds[0].data;
    assert.ok(description.includes('**20.**'));
    assert.ok(!description.includes('**21.**'));
    assert.ok(!description.includes('Page '));
    assert.equal(sent.embeds[0].data.footer.text, LIVE_LEADERBOARD_FOOTER);
    assert.deepEqual(componentCustomIds(sent.components), [LIVE_SHOW_MORE_ID, LIVE_REFRESH_ID]);
    assert.deepEqual(sent.components[0].components.map(button => button.data.style), [ButtonStyle.Success, ButtonStyle.Primary]);
});

test('Show More appears and disappears as the board crosses one page', async () => {
    const { tracker, guild, channel, message } = delivery();
    for (let index = 0; index < 20; index++) addReferral(tracker, guild, 10000 + index, { owner: 20000 + index });
    await tracker.publishLeaderboard(channel, '777');
    assert.deepEqual(componentCustomIds(sentPayload(channel).components), [LIVE_REFRESH_ID]);
    addReferral(tracker, guild, 30000, { owner: 20020 });
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.deepEqual(componentCustomIds(editedPayload(message).components), [LIVE_SHOW_MORE_ID, LIVE_REFRESH_ID]);
    await tracker.updateLeaderboardExclusions('excluded_members', ['20020'], [], '777');
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.deepEqual(componentCustomIds(editedPayload(message).components), [LIVE_REFRESH_ID]);
});

test('a board lookup by message finds live, ended and unknown messages', async () => {
    const { tracker, guild, channel } = delivery();
    for (let index = 0; index < 25; index++) addReferral(tracker, guild, 10000 + index, { owner: 20000 + index });
    const board = await tracker.publishLeaderboard(channel, '777', { description: 'Tag competition' });
    let [found, isLive] = await tracker.readBoardForMessage('222', '555');
    assert.equal(isLive, true);
    assert.equal(found.publication_id, board.publication_id);
    assert.deepEqual(await tracker.readBoardForMessage('222', '556'), [null, false]);
    assert.deepEqual(await tracker.readBoardForMessage('333', '555'), [null, false]);
    await tracker.unregisterLeaderboard('777', board.publication_id);
    [found, isLive] = await tracker.readBoardForMessage('222', '555');
    assert.equal(isLive, false);
    assert.deepEqual([found.description, found.message_id], ['Tag competition', '555']);
    assert.ok(parseUtcDatetime(found.ended_at));
    assert.ok(Object.hasOwn(tracker.store.state.ended_leaderboards, board.publication_id));
});

test('an ended board keeps Show More without Refresh and has no old notice', async () => {
    const { tracker, guild, channel, message } = delivery();
    for (let index = 0; index < 45; index++) {
        addReferral(tracker, guild, 10000 + index, { owner: 20000 + index, joined: new Date(Date.now() - 3_600_000) });
    }
    const board = await tracker.publishLeaderboard(channel, '777');
    await tracker.unregisterLeaderboard('777', board.publication_id);
    const final = editedPayload(message);
    const { description } = final.embeds[0].data;
    assert.match(description, /^### Crow Control Invites Leaderboard\u2002∙\u2002Until <t:\d+:s>\n/u);
    assert.ok(description.includes('**1.** 🥇'));
    assert.ok(!description.includes('**21.**'));
    for (const text of ['Page ', 'Showing the top', 'This leaderboard displays', 'no longer being updated']) assert.ok(!description.includes(text));
    assert.ok(description.endsWith('-# Showing 20 / 45 members'));
    assert.deepEqual(componentCustomIds(final.components), [LIVE_SHOW_MORE_ID]);
    assert.equal(final.embeds[0].data.footer.text, LEADERBOARD_FOOTER);
});

test('an ended single-page board has no buttons and is not archived', async () => {
    const { tracker, guild, channel, message } = delivery();
    addReferral(tracker, guild, 123);
    const board = await tracker.publishLeaderboard(channel, '777');
    await tracker.unregisterLeaderboard('777', board.publication_id);
    assert.deepEqual(editedPayload(message).components, []);
    assert.equal(Object.hasOwn(tracker.data, 'ended_leaderboards'), false);
    assert.deepEqual(await tracker.readBoardForMessage('222', '555'), [null, false]);
});

test("deleting an ended board's message or channel removes its archive", async () => {
    for (const messageIds of [['555'], null]) {
        const { tracker, guild, channel } = delivery();
        for (let index = 0; index < 25; index++) addReferral(tracker, guild, 10000 + index, { owner: 20000 + index });
        const board = await tracker.publishLeaderboard(channel, '777');
        await tracker.unregisterLeaderboard('777', board.publication_id);
        assert.equal(Object.keys(tracker.data.ended_leaderboards).length, 1);
        assert.equal(await tracker.removeDeletedLeaderboard('222', messageIds), true);
        assert.deepEqual(tracker.data.ended_leaderboards, {});
    }
});

test('an unregistered board whose message is gone leaves no archive', async () => {
    const { tracker, guild, channel } = delivery();
    for (let index = 0; index < 25; index++) addReferral(tracker, guild, 10000 + index, { owner: 20000 + index });
    const board = await tracker.publishLeaderboard(channel, '777');
    channel.fetchMessage.rejects(notFound());
    assert.equal(await tracker.unregisterLeaderboard('777', board.publication_id), 'missing');
    assert.ok(!Object.keys(tracker.data.ended_leaderboards ?? {}).length);
});

test('repeated and concurrent publication does not duplicate a board', async () => {
    const { tracker, channel, message } = delivery();
    await Promise.all([tracker.publishLeaderboard(channel, '777'), tracker.publishLeaderboard(channel, '777')]);
    assert.equal(channel.send.calls.length, 1);
    assert.equal(message.edit.calls.length, 1);
});

test('an unchanged board does not issue repeated edits', async () => {
    const { tracker, channel, message } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.equal(message.edit.calls.length, 0);
});

test('an old board fingerprint refreshes the layout without changed invite totals', async () => {
    const { tracker, channel, message } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    liveBoard(tracker).fingerprint = `0:0:${leaderboardEmbed(tracker.data).data.description}`;
    tracker.boardVerified.clear();
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    const refreshed = editedPayload(message).embeds[0];
    assert.equal(refreshed.data.title, undefined);
    assert.ok(refreshed.data.description.startsWith('### Crow Control Invites Leaderboard\n'));
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.equal(message.edit.calls.length, 1);
    assert.equal(channel.send.calls.length, 1);
});

test('a new referral refreshes the existing message', async () => {
    const { tracker, guild, channel, message } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    addReferral(tracker, guild, 123);
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.equal(channel.send.calls.length, 1);
    assert.equal(message.edit.calls.length, 1);
    assert.ok(editedPayload(message).embeds[0].data.description.includes('1 invite'));
});

test('member filter changes refresh a live board without changing tracked counts', async () => {
    const { tracker, guild, channel, message } = delivery();
    addReferral(tracker, guild, 123);
    await tracker.publishLeaderboard(channel, '777');
    await tracker.updateLeaderboardExclusions('excluded_members', ['900'], [], '777');
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.ok(!editedPayload(message).embeds[0].data.description.includes('<@900>'));
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    await tracker.updateLeaderboardExclusions('excluded_members', [], ['900'], '777');
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.ok(editedPayload(message).embeds[0].data.description.includes('<@900>'));
    assert.equal(channel.send.calls.length, 1);
});

test('a live board updates when an inviter gains or loses an excluded role', async () => {
    const { tracker, guild, channel, message } = delivery();
    addReferral(tracker, guild, 123);
    const owner = guild.addMember(member(900, guild));
    tracker.data.settings.excluded_roles = ['444'];
    await tracker.publishLeaderboard(channel, '777');
    setRoles(owner, '444');
    tracker.enqueue('update', owner);
    await tracker.step();
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.ok(!editedPayload(message).embeds[0].data.description.includes('<@900>'));
    setRoles(owner);
    tracker.enqueue('update', owner);
    await tracker.step();
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.ok(editedPayload(message).embeds[0].data.description.includes('<@900>'));
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('an automatic edit refreshes the footer timestamp to the current UTC time', async t => {
    const { tracker, guild, channel, message } = delivery();
    // The member is created before the clock is mocked: the fixtures keep join times increasing, and a mocked
    // future time would make every later join wait for the real clock to reach it.
    const target = guild.addMember(member(123, guild));
    const before = Date.now() + 10 * 86_400_000;
    const after = before + 86_400_000;
    t.mock.timers.enable({ apis: ['Date'], now: before });
    try {
        await tracker.publishLeaderboard(channel, '777');
        t.mock.timers.setTime(after);
        tracker.join(target, new Date().toISOString());
        const record = tracker.data.sessions[tracker.data.members['123'].current_session];
        Object.assign(record, { attribution: 'matched', inviter_id: '900', invite_code: 'abc' });
        tracker.revision += 1;
        tracker.boardRetry.clear();
        await tracker.refreshLeaderboard();
    } finally {
        t.mock.timers.reset();
    }
    const initial = sentPayload(channel).embeds[0];
    const updated = editedPayload(message).embeds[0];
    assert.equal(initial.data.timestamp, new Date(before).toISOString());
    assert.equal(updated.data.timestamp, new Date(after).toISOString());
    assert.equal(updated.data.footer.text, LIVE_LEADERBOARD_FOOTER);
    assert.equal(updated.data.footer.icon_url, LOGO_URL);
});

test('a departure refreshes the left count', async () => {
    const { tracker, guild, channel, message } = delivery();
    addReferral(tracker, guild, 123);
    await tracker.publishLeaderboard(channel, '777');
    tracker.data.members['123'].present = false;
    await tracker.lock.run(() => tracker.persist());
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.ok(editedPayload(message).embeds[0].data.description.includes('1 left'));
});

test('a restart restores the existing message without posting again', async () => {
    const { tracker, channel, message } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    const restarted = trackerFixture();
    restarted.tracker.data = structuredClone(tracker.store.state);
    useChannel(restarted.client, channel);
    channel.guild = restarted.guild;
    await restarted.tracker.refreshLeaderboard();
    assert.equal(channel.send.calls.length, 1);
    assert.equal(message.edit.calls.length, 1);
});

test('a failed board edit keeps the registration for a retry', async () => {
    const { tracker, guild, channel, message } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    addReferral(tracker, guild, 123);
    message.edit.rejects(new Error('network failure'));
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.equal(liveBoard(tracker).message_id, '555');
    assert.equal(liveBoard(tracker).fingerprint, storedBoard(tracker).fingerprint);
});

test('a board cannot be published in another server', async () => {
    const { tracker, channel } = delivery();
    channel.guildId = '444';
    channel.guild = { id: '444' };
    await assert.rejects(tracker.publishLeaderboard(channel, '777'), { name: 'InviteError' });
    assert.equal(channel.send.calls.length, 0);
});

test('boards in other channels are added up to the limit', async () => {
    const { tracker, channel, otherChannel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    for (const [channelId, messageId] of [['333', '666'], ['334', '667']]) {
        const board = await tracker.publishLeaderboard(otherChannel(channelId, messageId), '777');
        assert.deepEqual([board.channel_id, board.message_id], [channelId, messageId]);
    }
    assert.equal(Object.keys(tracker.data.leaderboards).length, 3);
    const fourth = otherChannel('335', '668');
    await assert.rejects(tracker.publishLeaderboard(fourth, '777'), /Up to 3 live leaderboards/);
    assert.equal(fourth.send.calls.length, 0);
    assert.equal(Object.keys(tracker.store.state.leaderboards).length, 3);
});

test('one channel gets one board per start time', async () => {
    const { tracker, channel } = delivery();
    const first = await tracker.publishLeaderboard(channel, '777');
    const secondMessage = messageFixture({ id: '666', channel });
    channel.send.resolves(secondMessage);
    const week = new Date(Date.now() - 7 * 86_400_000);
    const second = await tracker.publishLeaderboard(channel, '777', { since: week });
    assert.notEqual(first.publication_id, second.publication_id);
    assert.deepEqual([second.message_id, second.since], ['666', week.toISOString()]);
    const again = await tracker.publishLeaderboard(channel, '777');
    assert.equal(again.publication_id, first.publication_id);
    assert.equal(channel.send.calls.length, 2);
});

test('a board with a start time counts only later referrals', async () => {
    const { tracker, guild, channel } = delivery();
    addReferral(tracker, guild, 123, { joined: new Date(Date.now() - 10 * 86_400_000) });
    addReferral(tracker, guild, 124, { owner: 901 });
    const week = new Date(Date.now() - 7 * 86_400_000);
    await tracker.publishLeaderboard(channel, '777', { since: week });
    const { description } = sentPayload(channel).embeds[0].data;
    assert.ok(description.startsWith(`### Crow Control Invites Leaderboard\u2002∙\u2002Since <t:${Math.floor(week.getTime() / 1000)}:d>\n`));
    assert.ok(!description.includes('### Rankings'));
    assert.ok(description.includes('<@901>'));
    assert.ok(!description.includes('<@900>'));
});

test('an update changes the start time of the same message', async () => {
    const { tracker, channel, message } = delivery();
    const board = await tracker.publishLeaderboard(channel, '777');
    const start = new Date(Date.UTC(2026, 0, 1));
    const updated = await tracker.updateLeaderboard(board.publication_id, { since: start });
    assert.deepEqual([updated.message_id, updated.since], ['555', start.toISOString()]);
    assert.ok(editedPayload(message).embeds[0].data.description.startsWith(
        `### Crow Control Invites Leaderboard\u2002∙\u2002Since <t:${Math.floor(start.getTime() / 1000)}:d>\n`));
    const restored = await tracker.updateLeaderboard(board.publication_id, { since: null });
    assert.equal(restored.since, null);
    assert.ok(editedPayload(message).embeds[0].data.description.startsWith('### Crow Control Invites Leaderboard\n'));
    const unchanged = await tracker.updateLeaderboard(board.publication_id);
    assert.equal(unchanged.since, null);
    assert.equal(channel.send.calls.length, 1);
    await assert.rejects(tracker.updateLeaderboard('missing-board'), /no longer registered/);
});

test('an inverted live period is refused without changing the board', async () => {
    const { tracker, channel, message } = delivery();
    const start = new Date(Date.now() - 3_600_000);
    const end = new Date(start.getTime() + 86_400_000);
    await assert.rejects(tracker.publishLeaderboard(channel, '777', { since: start, until: start }), /after the start time/);
    assert.ok(!Object.keys(tracker.data.leaderboards ?? {}).length);
    assert.equal(channel.send.calls.length, 0);
    const board = await tracker.publishLeaderboard(channel, '777', { since: start, until: end });
    await assert.rejects(tracker.updateLeaderboard(board.publication_id, { since: new Date(end.getTime() + 300_000) }), /after the start time/);
    assert.equal(storedBoard(tracker).since, start.toISOString());
    assert.equal(message.edit.calls.length, 0);
});

test('unregistration stops automatic updates without deleting the message', async () => {
    const { tracker, guild, channel, message } = delivery();
    const board = await tracker.publishLeaderboard(channel, '777');
    await tracker.unregisterLeaderboard('777', board.publication_id);
    addReferral(tracker, guild, 123);
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.ok(!Object.keys(tracker.store.state.leaderboards).length);
    assert.equal(message.edit.calls.length, 1);
    assert.equal(message.delete.calls.length, 0);
});

test('an unregistered board shows the period it covered', async () => {
    const { tracker, channel, message } = delivery();
    const start = new Date(Date.UTC(2026, 10, 18));
    const board = await tracker.publishLeaderboard(channel, '777', { since: start });
    assert.equal(await tracker.unregisterLeaderboard('777', board.publication_id), 'snapshot');
    const final = editedPayload(message);
    assert.equal(final.embeds[0].data.title, undefined);
    assert.equal(final.embeds[0].data.footer.text, LEADERBOARD_FOOTER);
    const { description } = final.embeds[0].data;
    assert.ok(description.startsWith(`### Crow Control Invites Leaderboard\u2002∙\u2002<t:${Math.floor(start.getTime() / 1000)}:d> — <t:`));
    for (const text of ['This leaderboard displays', 'no longer being updated', 'Counting invites', '### Final Rankings']) {
        assert.ok(!description.includes(text));
    }
    assert.deepEqual(final.components, []);
});

test('a board ends by itself with the standings of its own period', async () => {
    const { tracker, guild, channel, message } = delivery();
    addReferral(tracker, guild, 123, { owner: 901, joined: new Date(Date.now() - 2 * 86_400_000) });
    const planned = new Date(Date.now() + 2 * 86_400_000);
    const board = await tracker.publishLeaderboard(channel, '777', { until: planned });
    assert.ok(sentPayload(channel).embeds[0].data.description.startsWith(
        `### Crow Control Invites Leaderboard\u2002∙\u2002Until <t:${Math.floor(planned.getTime() / 1000)}:d>\n`));
    const end = new Date(Date.now() - 3_600_000);
    tracker.data.leaderboards[board.publication_id].until = end.toISOString();
    addReferral(tracker, guild, 124, { owner: 902 });
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    const final = editedPayload(message);
    assert.deepEqual(final.components, []);
    assert.equal(final.embeds[0].data.title, undefined);
    assert.ok(final.embeds[0].data.description.startsWith(
        `### Crow Control Invites Leaderboard\u2002∙\u2002Until <t:${Math.floor(end.getTime() / 1000)}:s>\n`));
    assert.ok(!final.embeds[0].data.description.includes('no longer being updated'));
    assert.ok(final.embeds[0].data.description.includes('<@901>'));
    assert.ok(!final.embeds[0].data.description.includes('<@902>'));
    assert.ok(!Object.keys(tracker.store.state.leaderboards).length);
    assert.deepEqual(Object.values(tracker.data.configuration_history).map(item => item.reason), ['end_time_reached']);
    assert.equal(message.delete.calls.length, 0);
});

test('a board whose final standings cannot be written stays registered and retries', async () => {
    const { tracker, guild, channel, message } = delivery();
    const now = Date.now();
    for (let index = 0; index < 25; index++) {
        addReferral(tracker, guild, 10000 + index, { owner: 20000 + index, joined: new Date(now - 3_600_000) });
    }
    const board = await tracker.publishLeaderboard(channel, '777', { until: new Date(now + 86_400_000) });
    tracker.data.leaderboards[board.publication_id].until = new Date(now - 60_000).toISOString();
    message.edit.rejects(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }));
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.ok(Object.hasOwn(tracker.data.leaderboards, board.publication_id));
    assert.ok(!Object.keys(tracker.store.state.ended_leaderboards ?? {}).length);
    assert.match(boardError(tracker), /retained/);
    message.edit.resolves(undefined);
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.deepEqual(tracker.data.leaderboards, {});
    assert.deepEqual(componentCustomIds(editedPayload(message).components), [LIVE_SHOW_MORE_ID]);
    assert.equal(tracker.store.state.ended_leaderboards[board.publication_id].standings.rows.length, 25);
});

test('a one-page board shows only the Refresh button', async () => {
    const { tracker, channel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    assert.deepEqual(componentCustomIds(sentPayload(channel).components), [LIVE_REFRESH_ID]);
});

test('a manual refresh redraws during a retry wait, has a cooldown and handles ended or stale boards', async () => {
    const { tracker, guild, channel, message } = delivery();
    const board = await tracker.publishLeaderboard(channel, '777');
    const boardId = board.publication_id;
    addReferral(tracker, guild, 123, { owner: 900 });
    tracker.boardRetry.set(boardId, Infinity);
    tracker.boardErrors.set(boardId, 'Temporary error');
    await tracker.refreshLiveBoard(channel, '555');
    assert.equal(tracker.boardErrors.has(boardId), false);
    assert.ok(editedPayload(message).embeds[0].data.description.includes('<@900>'));
    await assert.rejects(tracker.refreshLiveBoard(channel, '555'), /just refreshed/);
    tracker.boardManualRefresh.delete(boardId);
    tracker.data.leaderboards[boardId].until = new Date(Date.now() - 60_000).toISOString();
    await tracker.refreshLiveBoard(channel, '555');
    assert.deepEqual(tracker.data.leaderboards, {});
    assert.deepEqual(editedPayload(message).components, []);
    await assert.rejects(tracker.refreshLiveBoard(channel, '555'), /no longer/);
    await assert.rejects(tracker.refreshLiveBoard(channel, '556'), /no longer/);
});

test('unregistering a board that is not registered creates no audit entry and saves nothing', async () => {
    const { tracker } = delivery();
    tracker.persist = stub(async () => {});
    assert.equal(await tracker.unregisterLeaderboard('777', 'missing-board'), null);
    assert.equal(tracker.persist.calls.length, 0);
    assert.equal(Object.hasOwn(tracker.data, 'configuration_history'), false);
});

test('a repeated unregistration records only the actual change', async () => {
    const { tracker, channel } = delivery();
    const board = await tracker.publishLeaderboard(channel, '777');
    assert.ok(await tracker.unregisterLeaderboard('777', board.publication_id));
    assert.equal(await tracker.unregisterLeaderboard('777', board.publication_id), null);
    assert.equal(Object.keys(tracker.store.state.configuration_history).length, 1);
});

test('unregistration needs the matching publication when a confirmation supplies one', async () => {
    const { tracker, channel } = delivery();
    const board = await tracker.publishLeaderboard(channel, '777');
    assert.equal(await tracker.unregisterLeaderboard('777', 'another-publication'), null);
    assert.deepEqual(liveBoard(tracker), board);
    assert.equal(Object.hasOwn(tracker.data, 'configuration_history'), false);
});

test('an interrupted publication recovers the existing board from the channel history', async () => {
    const { tracker, channel, message } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    liveBoard(tracker).message_id = null;
    tracker.boardVerified.clear();
    message.embeds = [leaderboardEmbed(tracker.data, { live: true })];
    channel.history = [message];
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.equal(channel.send.calls.length, 1);
    assert.equal(message.edit.calls.length, 1);
});

test('a normal leaderboard is not mistaken for an interrupted live publication', async () => {
    const { tracker, channel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    liveBoard(tracker).message_id = null;
    tracker.boardVerified.clear();
    const regular = { ...messageFixture({ id: '556', channel }), embeds: [leaderboardEmbed(tracker.data)] };
    channel.history = [regular];
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.equal(channel.send.calls.length, 2);
    assert.equal(regular.edit.calls.length, 0);
});

test("another bot's live embed is not reused during publication recovery", async () => {
    const { tracker, channel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    liveBoard(tracker).message_id = null;
    tracker.boardVerified.clear();
    const foreign = { ...messageFixture({ id: '556', channel }), author: { id: '1000' }, embeds: [leaderboardEmbed(tracker.data, { live: true })] };
    channel.history = [foreign];
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.equal(channel.send.calls.length, 2);
    assert.equal(foreign.edit.calls.length, 0);
});

test('a deleted board is unregistered instead of being posted again and again', async () => {
    const { tracker, guild, channel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    channel.fetchMessage.rejects(notFound());
    addReferral(tracker, guild, 123);
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.ok(!Object.keys(tracker.data.leaderboards).length);
    assert.ok(!Object.keys(tracker.store.state.leaderboards).length);
    assert.equal(channel.send.calls.length, 1);
});

test('a message deletion unregisters once and keeps the invite records', async () => {
    const { tracker, guild, channel } = delivery();
    const record = addReferral(tracker, guild, 123);
    await tracker.publishLeaderboard(channel, '777');
    assert.equal(await tracker.removeDeletedLeaderboard('222', ['555']), true);
    assert.equal(await tracker.removeDeletedLeaderboard('222', ['555']), false);
    assert.ok(!Object.keys(tracker.store.state.leaderboards).length);
    assert.ok(Object.hasOwn(tracker.store.state.sessions, record.id));
    const audit = Object.values(tracker.store.state.configuration_history);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].reason, 'message_deleted');
    assert.equal(audit[0].actor_id, null);
});

test('unrelated deleted messages or channels do not unregister a live board', async () => {
    const { tracker, channel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    assert.equal(await tracker.removeDeletedLeaderboard('333', ['555']), false);
    assert.equal(await tracker.removeDeletedLeaderboard('222', ['444', '666']), false);
    assert.ok(Object.keys(tracker.data.leaderboards).length);
    assert.equal(Object.hasOwn(tracker.data, 'configuration_history'), false);
});

test('a deleted board can be published in any channel with a new publication ID', async () => {
    const { tracker, guild, channel } = delivery();
    const original = await tracker.publishLeaderboard(channel, '777');
    channel.fetchMessage.rejects(notFound());
    const { channel: other } = channelFixture(guild, { id: '333', messageId: '666' });
    const board = await tracker.publishLeaderboard(other, '777');
    assert.deepEqual([board.channel_id, board.message_id], ['333', '666']);
    assert.notEqual(board.publication_id, original.publication_id);
    assert.equal(other.send.calls.length, 1);
    assert.notEqual(sentPayload(channel).nonce, sentPayload(other).nonce);
});

test('a channel deleted while the bot was offline is unregistered by the check', async () => {
    const { tracker, client, channel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    client.channels.cache = { get: () => undefined };
    client.channels.fetch = stub().rejects(notFound('Unknown Channel'));
    await tracker.checkLeaderboard();
    assert.ok(!Object.keys(tracker.store.state.leaderboards).length);
});

test('a deletion without changed invite totals is found by the periodic check', async () => {
    const { tracker, channel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    tracker.boardChecked.clear();
    tracker.boardRetry.clear();
    channel.fetchMessage.rejects(notFound());
    await tracker.refreshLeaderboard();
    assert.ok(!Object.keys(tracker.store.state.leaderboards).length);
    assert.equal(channel.send.calls.length, 1);
});

test('a reconnect asks for an immediate check despite a recent retry wait', async () => {
    const { tracker, channel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    channel.fetchMessage.rejects(notFound());
    tracker.requestBaseline();
    await tracker.refreshLeaderboard();
    assert.ok(!Object.keys(tracker.data.leaderboards).length);
});

test('a channel deleted during publication leaves no stale registration', async () => {
    const { tracker, channel } = delivery();
    channel.send.rejects(notFound('Unknown Channel'));
    await assert.rejects(tracker.publishLeaderboard(channel, '777'), /disappeared during publication/);
    assert.ok(!Object.keys(tracker.data.leaderboards ?? {}).length);
    assert.ok(!Object.keys(tracker.store.state.leaderboards ?? {}).length);
});

test('an unchanged board is checked periodically without edits or frequent requests', async () => {
    const { tracker, channel, message } = delivery();
    tracker.monotonic = () => 100_000;
    await tracker.publishLeaderboard(channel, '777');
    tracker.boardRetry.clear();
    tracker.monotonic = () => 100_000 + BOARD_CHECK_MS - 1000;
    await tracker.refreshLeaderboard();
    assert.equal(channel.fetchMessage.calls.length, 0);
    tracker.monotonic = () => 100_000 + BOARD_CHECK_MS + 1000;
    await tracker.refreshLeaderboard();
    assert.equal(channel.fetchMessage.calls.length, 1);
    assert.equal(message.edit.calls.length, 0);
});

test('a resumed gateway session checks boards at once', async () => {
    const { tracker, channel } = delivery();
    tracker.monotonic = () => 100_000;
    await tracker.publishLeaderboard(channel, '777');
    tracker.boardRetry.clear();
    tracker.gatewayDisconnected();
    tracker.gatewayResumed();
    channel.fetchMessage.rejects(notFound());
    tracker.monotonic = () => 110_000;
    await tracker.refreshLeaderboard();
    assert.ok(!Object.keys(tracker.data.leaderboards).length);
});

test('boards that cannot be checked keep their registration and still count toward the limit', async () => {
    const { tracker, channel, otherChannel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    for (const [channelId, messageId] of [['333', '666'], ['334', '667']]) {
        await tracker.publishLeaderboard(otherChannel(channelId, messageId), '777');
    }
    const original = structuredClone(tracker.data.leaderboards);
    channel.fetchMessage.rejects(forbidden());
    const fourth = otherChannel('335', '668');
    await assert.rejects(tracker.publishLeaderboard(fourth, '777'), /Up to 3/);
    assert.deepEqual(tracker.data.leaderboards, original);
    assert.match(boardError(tracker), /permissions/);
    assert.equal(fourth.send.calls.length, 0);
});

test('a network failure during a check keeps the registration and shows safe health text', async () => {
    const { tracker, channel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    channel.fetchMessage.rejects(Object.assign(new Error('private network diagnostics'), { code: 'ECONNRESET' }));
    await tracker.checkLeaderboard();
    assert.ok(Object.keys(tracker.data.leaderboards).length);
    assert.match(boardError(tracker), /retained/);
    assert.doesNotMatch(boardError(tracker), /private network diagnostics/);
});

test('a check canceled for shutdown propagates and keeps the registration', async () => {
    const { tracker, channel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    channel.fetchMessage.rejects(Object.assign(new Error('canceled'), { code: 'BOT_SHUTTING_DOWN' }));
    await assert.rejects(tracker.checkLeaderboard(), { code: 'BOT_SHUTTING_DOWN' });
    assert.ok(Object.keys(tracker.data.leaderboards).length);
});

test('a message deleted between the fetch and the edit is unregistered', async () => {
    const { tracker, guild, channel, message } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    addReferral(tracker, guild, 123);
    message.edit.rejects(notFound());
    tracker.boardRetry.clear();
    await tracker.refreshLeaderboard();
    assert.ok(!Object.keys(tracker.store.state.leaderboards).length);
    assert.equal(channel.send.calls.length, 1);
});

test('publication replaces a board whose message was deleted', async () => {
    const { tracker, channel } = delivery();
    const original = await tracker.publishLeaderboard(channel, '777');
    channel.fetchMessage.rejects(notFound());
    const board = await tracker.publishLeaderboard(channel, '777');
    assert.notEqual(board.publication_id, original.publication_id);
    assert.equal(channel.send.calls.length, 2);
});

test('a failed durable unregistration keeps the registration and adds no false audit entry', async () => {
    const { tracker, channel } = delivery();
    const board = await tracker.publishLeaderboard(channel, '777');
    tracker.persist = stub(async () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    await assert.rejects(tracker.removeDeletedLeaderboard('222', ['555']), /disk full/);
    assert.deepEqual(liveBoard(tracker), board);
    assert.equal(Object.hasOwn(tracker.data, 'configuration_history'), false);
});

test('a delayed delete event for an old board does not remove its replacement', async () => {
    const { tracker, channel, message } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    await tracker.removeDeletedLeaderboard('222', ['555']);
    message.id = '666';
    const board = await tracker.publishLeaderboard(channel, '777');
    assert.equal(await tracker.removeDeletedLeaderboard('222', ['555']), false);
    assert.deepEqual(liveBoard(tracker), board);
});

test('a pending publication does not block a board in another channel', async () => {
    const { tracker, channel, otherChannel } = delivery();
    await tracker.publishLeaderboard(channel, '777');
    liveBoard(tracker).message_id = null;
    const other = otherChannel('333', '666');
    const board = await tracker.publishLeaderboard(other, '777');
    assert.deepEqual([board.channel_id, board.message_id], ['333', '666']);
    assert.equal(other.send.calls.length, 1);
    assert.equal(Object.keys(tracker.data.leaderboards).length, 2);
});
