// Exercises invite retries, reconnects and delivery recovery without live Discord or storage connections.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    BOARD_CHECK_MS, SNAPSHOT_SAFETY_MS, inviteSnapshot, InviteTracker
} = require('../features/invites/tracking.js');
const { referralCounts } = require('../features/invites/render.js');
const {
    Collection, GuildMemberFlagsBitField, PermissionFlagsBits, UserFlags, UserFlagsBitField
} = require('discord.js');
const { DiscordEditPacer } = require('../utils/discordEditPacer.js');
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

function forbidden(message = 'Missing Access') {
    return discordError(403, message);
}

function timeout() {
    const error = new Error('');
    error.name = 'TimeoutError';
    return error;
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

function invite({ code = 'abc', uses = 0, owner = 900, created = null, maxUses = 0, maxAge = 0, channelId = 333 } = {}) {
    return {
        code, uses, maxUses, maxAge,
        inviterId: owner ? String(owner) : null, inviter: owner ? { id: String(owner) } : null,
        createdAt: created ?? new Date(Date.now() - 5 * 86_400_000),
        channelId: String(channelId), channel: { id: String(channelId) }
    };
}

function collectionOf(items, key = item => item.code) {
    return new Collection(items.map(item => [key(item), item]));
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

const START = 100_000;
// Boards are published at the fake clock's start; their safety check is due after this time.
const BOARD_CHECK_DUE = START + BOARD_CHECK_MS + 1000;

function shutdown() {
    return Object.assign(new Error('canceled'), { code: 'BOT_SHUTTING_DOWN' });
}

function recovery() {
    const fixture = trackerFixture();
    const { tracker, client, guild } = fixture;
    const { channel, message } = channelFixture(guild);
    useChannel(client, channel);
    const clock = { now: START };
    tracker.monotonic = () => clock.now;
    const queueJoin = userId => {
        const target = guild.addMember(member(userId, guild));
        tracker.enqueue('join', target);
        return target;
    };
    const incident = (caseId, userId) => {
        const record = addReferral(tracker, guild, userId, { spammer: true });
        tracker.incident(caseId, 'member', [record], ['Discord spam flag.'], 60);
        return tracker.data.incidents[caseId];
    };
    const logs = prefix => fixture.console.log.calls.filter(([line]) => String(line).startsWith(prefix));
    return { ...fixture, channel, message, clock, queueJoin, incident, logs };
}

test('snapshot retries back off to a limit and skip requests between attempts', async () => {
    const { tracker, guild, clock, logs } = recovery();
    guild.invites.fetch.rejects(timeout());
    for (const [index, delay] of [30, 60, 120, 240, 300, 300].entries()) {
        await tracker.step();
        assert.equal(tracker.snapshotRetryAt, clock.now + delay * 1000);
        assert.equal(guild.invites.fetch.calls.length, index + 1);
        clock.now += (delay - 1) * 1000;
        await tracker.step();
        assert.equal(guild.invites.fetch.calls.length, index + 1);
        clock.now += 1000;
    }
    const failures = logs('[CC LOG] Invite snapshot temporarily unavailable');
    assert.equal(failures.length, 6);
    assert.ok(failures.every(call => call.length === 1));
});

test('join and leave events are saved while snapshot reads wait', async () => {
    const { tracker, guild, clock, queueJoin } = recovery();
    const existing = addReferral(tracker, guild, 120);
    guild.invites.fetch.rejects(timeout());
    await tracker.step();
    queueJoin(123);
    tracker.enqueue('leave', '120');
    clock.now = START + 10_000;
    await tracker.step();
    const saved = tracker.store.state;
    const joined = saved.sessions[saved.members['123'].referral_id];
    assert.equal(joined.attribution, 'unavailable');
    assert.equal(joined.inviter_id, null);
    assert.equal(joined.source_logged, true);
    assert.equal(saved.members['120'].present, false);
    assert.notEqual(saved.sessions[existing.id].left_at, null);
    assert.equal(guild.invites.fetch.calls.length, 1);
});

test('a snapshot recovery takes a new baseline without crediting usage from the outage', async () => {
    const { tracker, guild, clock, queueJoin, logs } = recovery();
    queueJoin(123);
    guild.invites.fetch.rejects(timeout());
    await tracker.step();
    guild.setInvites([invite({ uses: 99 })]);
    clock.now = START + 30_000;
    await tracker.step();
    assert.equal(tracker.cacheError, null);
    assert.equal(tracker.needBaseline, false);
    assert.equal(tracker.data.snapshot.abc.uses, 99);
    assert.equal(referralCounts(tracker.data, 900).qualified, 0);
    assert.deepEqual(logs('[CC LOG] Invite snapshot recovered'), [['[CC LOG] Invite snapshot recovered after 1 failed attempt(s).']]);
    queueJoin(124);
    guild.setInvites([invite({ uses: 100 })]);
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    assert.equal(logs('[CC LOG] Invite snapshot recovered').length, 1);
    guild.invites.fetch.rejects(timeout());
    clock.now = START + 30_000 + SNAPSHOT_SAFETY_MS;
    await tracker.step();
    assert.equal(tracker.snapshotRetryAt, clock.now + 30_000);
});

test('a reconnect can retry the snapshot before an earlier wait ends', async () => {
    const { tracker, guild, clock } = recovery();
    guild.invites.fetch.rejects(timeout());
    await tracker.step();
    guild.invites.fetch.resolves(collectionOf([]));
    clock.now = START + 1000;
    tracker.requestBaseline();
    await tracker.step();
    assert.equal(guild.invites.fetch.calls.length, 2);
    assert.equal(tracker.cacheError, null);
});

test('a resumed session attributes a replayed join without a new baseline', async () => {
    const { tracker, guild, queueJoin } = recovery();
    tracker.data.snapshot = { abc: inviteSnapshot(invite(), guild) };
    tracker.gatewayDisconnected();
    queueJoin(123);
    await tracker.step();
    assert.equal(guild.invites.fetch.calls.length, 0);
    assert.equal(Object.values(tracker.store.state.sessions)[0].attribution, 'pending');
    tracker.gatewayResumed();
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    assert.deepEqual(tracker.data.incidents, {});
});

test('a new session after a disconnect keeps a join that cannot be verified unknown', async () => {
    const { tracker, guild, queueJoin } = recovery();
    tracker.data.snapshot = { abc: inviteSnapshot(invite(), guild) };
    tracker.gatewayDisconnected();
    queueJoin(123);
    tracker.gatewayReady();
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    const saved = Object.values(tracker.store.state.sessions)[0];
    assert.equal(saved.attribution, 'unavailable');
    assert.equal(saved.evidence.reason_code, 'startup_gap');
    assert.equal(saved.inviter_id, null);
});

test('a disconnect during the invite request discards that result and matches after the resume', async () => {
    const { tracker, guild, queueJoin } = recovery();
    tracker.data.snapshot = { abc: inviteSnapshot(invite(), guild) };
    queueJoin(123);
    guild.invites.fetch.implementation = async () => {
        tracker.gatewayDisconnected();
        queueJoin(124);
        tracker.gatewayResumed();
        return collectionOf([invite({ uses: 1 })]);
    };
    await tracker.step();
    assert.equal(tracker.data.snapshot.abc.uses, 0);
    assert.ok(Object.values(tracker.data.sessions).every(record => record.attribution === 'pending'));
    guild.setInvites([invite({ uses: 2 })]);
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).qualified, 2);
});

test('an interrupted timeout does not destroy a baseline that can resume', async () => {
    const { tracker, guild, queueJoin } = recovery();
    tracker.data.snapshot = { abc: inviteSnapshot(invite(), guild) };
    queueJoin(123);
    guild.invites.fetch.implementation = async () => {
        tracker.gatewayDisconnected();
        throw timeout();
    };
    await tracker.step();
    assert.equal(tracker.needBaseline, false);
    assert.equal(tracker.cacheError, null);
    tracker.gatewayResumed();
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('a resume cannot restore a baseline that a failed request already invalidated', async () => {
    const { tracker, guild } = recovery();
    guild.invites.fetch.rejects(timeout());
    await tracker.step();
    tracker.gatewayDisconnected();
    tracker.gatewayResumed();
    assert.equal(tracker.needBaseline, true);
});

test('replayed joins through links of different owners remain ambiguous', async () => {
    const { tracker, guild, queueJoin } = recovery();
    tracker.data.snapshot = Object.fromEntries([['abc', 900], ['def', 901]]
        .map(([code, owner]) => [code, inviteSnapshot(invite({ code, owner }), guild)]));
    tracker.gatewayDisconnected();
    queueJoin(123);
    queueJoin(124);
    tracker.gatewayResumed();
    guild.setInvites([invite({ uses: 1 }), invite({ code: 'def', owner: 901, uses: 1 })]);
    await tracker.step();
    assert.ok(Object.values(tracker.data.sessions).every(record => record.attribution === 'ambiguous' && record.inviter_id === null));
});

test('a timeout while loading the member list is reported once and waits before retrying', async () => {
    const { tracker, guild, logs } = recovery();
    tracker.requestBaseline();
    guild.memberCountOverride = 50;
    guild.members.fetch.rejects(timeout());
    await tracker.step();
    await tracker.step();
    assert.equal(guild.members.fetch.calls.length, 1);
    assert.equal(guild.invites.fetch.calls.length, 0);
    const failures = logs('[CC LOG] Invite snapshot temporarily unavailable');
    assert.equal(failures.length, 1);
    assert.equal(failures[0].length, 1);
});

test('expected network failures have short logs and safe panel feedback', async () => {
    const { tracker, guild, console: logs } = recovery();
    const failures = [timeout(), Object.assign(new Error('private connection details'), { code: 'ECONNRESET' }),
        Object.assign(new Error('private connection details'), { code: 'UND_ERR_SOCKET' }),
        discordError(503, 'private details'), discordError(429, 'private details')];
    for (const error of failures) {
        guild.invites.fetch.rejects(error);
        tracker.requestBaseline();
        await tracker.step();
        assert.equal(logs.log.last().length, 1, error.message);
        assert.doesNotMatch(tracker.cacheError, /private|Manage Server/);
    }
});

test('permission and unexpected snapshot errors keep their stack in the log', async () => {
    const { tracker, guild, console: logs } = recovery();
    guild.permissions.manageGuild = false;
    await tracker.step();
    assert.ok(logs.log.last()[1] instanceof Error);
    assert.match(tracker.cacheError, /Manage Server/);
    guild.permissions.manageGuild = true;
    guild.invites.fetch.rejects(new Error('unexpected failure'));
    tracker.requestBaseline();
    await tracker.step();
    assert.ok(logs.log.last()[1] instanceof Error);
});

test('a snapshot canceled for shutdown propagates without recording an outage', async () => {
    const { tracker, guild, console: logs } = recovery();
    guild.invites.fetch.rejects(shutdown());
    await assert.rejects(tracker.step(), { code: 'BOT_SHUTTING_DOWN' });
    assert.deepEqual(logs.log.calls, []);
    assert.equal(tracker.snapshotRetryAt, 0);
});

test('board retries keep the registration and reset after a confirmed recovery', async () => {
    const { tracker, channel, message, clock, logs } = recovery();
    const boardId = (await tracker.publishLeaderboard(channel, '777')).publication_id;
    const original = structuredClone(storedBoard(tracker));
    clock.now = BOARD_CHECK_DUE;
    channel.fetchMessage.rejects(timeout());
    for (const [index, delay] of [60, 120, 240, 300, 300].entries()) {
        await tracker.refreshLeaderboard();
        assert.equal(tracker.boardRetry.get(boardId), clock.now + delay * 1000);
        assert.deepEqual(storedBoard(tracker), original);
        clock.now += (delay - 1) * 1000;
        await tracker.refreshLeaderboard();
        assert.equal(channel.fetchMessage.calls.length, index + 1);
        clock.now += 1000;
    }
    assert.match(boardError(tracker), /retained/);
    assert.ok(logs('[CC LOG] Live invite leaderboard').every(call => call.length === 1));
    channel.fetchMessage.resolves(message);
    await tracker.refreshLeaderboard();
    assert.equal(boardError(tracker), null);
    assert.equal(message.edit.calls.length, 0);
    assert.equal(channel.send.calls.length, 1);
    assert.deepEqual(logs(`[CC LOG] Live invite leaderboard ${boardId.slice(0, 8)} recovered`),
        [[`[CC LOG] Live invite leaderboard ${boardId.slice(0, 8)} recovered after 5 failed attempt(s).`]]);
    clock.now += BOARD_CHECK_MS + 1000;
    channel.fetchMessage.rejects(timeout());
    await tracker.refreshLeaderboard();
    assert.equal(tracker.boardRetry.get(boardId), clock.now + 60_000);
});

test('concurrent board refreshes share the failure wait', async () => {
    const { tracker, channel, clock, logs } = recovery();
    await tracker.publishLeaderboard(channel, '777');
    clock.now = BOARD_CHECK_DUE;
    channel.fetchMessage.implementation = async () => {
        await new Promise(resolve => setImmediate(resolve));
        throw timeout();
    };
    await Promise.all([tracker.refreshLeaderboard(), tracker.refreshLeaderboard()]);
    assert.equal(channel.fetchMessage.calls.length, 1);
    assert.equal(logs('[CC LOG] Live invite leaderboard').length, 1);
});

test('a board permission error in the background keeps its stack and gives actionable feedback', async () => {
    const { tracker, channel, clock, logs } = recovery();
    await tracker.publishLeaderboard(channel, '777');
    clock.now = BOARD_CHECK_DUE;
    channel.fetchMessage.rejects(forbidden());
    await tracker.refreshLeaderboard();
    assert.ok(logs('[CC LOG] Live invite leaderboard').at(-1)[1] instanceof Error);
    assert.match(boardError(tracker), /permissions/);
    assert.ok(Object.keys(tracker.store.state.leaderboards).length);
});

test('a background board check canceled for shutdown starts no failure wait', async () => {
    const { tracker, channel, clock, logs } = recovery();
    await tracker.publishLeaderboard(channel, '777');
    clock.now = BOARD_CHECK_DUE;
    channel.fetchMessage.rejects(shutdown());
    await assert.rejects(tracker.refreshLeaderboard(), { code: 'BOT_SHUTTING_DOWN' });
    assert.deepEqual(logs('[CC LOG] Live invite leaderboard'), []);
    assert.ok(Object.keys(tracker.store.state.leaderboards).length);
});

test('an alert network outage pauses the batch and recovers an uncertain send without a duplicate', async () => {
    const { tracker, channel, message, clock, incident, logs } = recovery();
    const first = incident('case1', 123);
    incident('case2', 124);
    message.embeds = [tracker.alertEmbed(first)];
    channel.send.rejects(timeout());
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 1);
    assert.equal(logs('[CC LOG] Invite alert delivery').at(-1).length, 1);
    for (const caseRecord of Object.values(tracker.store.state.incidents)) assert.equal(caseRecord.delivered_version, 0);
    clock.now = START + 59_000;
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 1);
    channel.send.resolves(message);
    channel.history = [message];
    clock.now = START + 60_000;
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 2);
    assert.equal(message.edit.calls.length, 1);
    assert.deepEqual(message.edit.last()[0].allowedMentions, { parse: [] });
    for (const caseRecord of Object.values(tracker.store.state.incidents)) assert.equal(caseRecord.delivered_version, caseRecord.version);
    assert.deepEqual(logs('[CC LOG] Invite alert delivery recovered'), [['[CC LOG] Invite alert delivery recovered after 1 failed attempt(s).']]);
    await tracker.sendAlerts();
    assert.equal(channel.send.calls.length, 2);
});

test('alert retries back off to a limit and keep the same delivery nonce', async () => {
    const { tracker, channel, clock, incident } = recovery();
    incident('case1', 123);
    channel.send.rejects(timeout());
    for (const delay of [60, 120, 240, 300, 300]) {
        await tracker.sendAlerts();
        assert.equal(tracker.alertsRetryAt, clock.now + delay * 1000);
        clock.now += delay * 1000;
    }
    const nonces = new Set(channel.send.calls.map(([payload]) => payload.nonce));
    assert.equal(nonces.size, 1);
    assert.ok(channel.send.calls.every(([payload]) => payload.enforceNonce === true));
    assert.equal(tracker.store.state.incidents.case1.delivered_version, 0);
});

test('an invalid alert payload does not block other cases', async () => {
    const { tracker, channel, message, incident, logs } = recovery();
    incident('case1', 123);
    incident('case2', 124);
    let sends = 0;
    channel.send.implementation = async () => {
        sends += 1;
        if (sends === 1) throw discordError(400, 'Invalid payload');
        return message;
    };
    await tracker.sendAlerts();
    assert.ok(logs('[CC LOG] Suspicious invite alert delivery failed').at(-1)[1] instanceof Error);
    assert.equal(channel.send.calls.length, 2);
    const cases = tracker.store.state.incidents;
    assert.equal(cases.case1.delivered_version, 0);
    assert.equal(cases.case2.delivered_version, cases.case2.version);
});
