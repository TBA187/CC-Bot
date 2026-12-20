// Checks chronological leaderboard ties, referral credit transitions and period leaderboards.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { leaderboardReachedAt, recordCreditChanges } = require('../features/invites/ranking.js');
const { leaderboardEmbed, leaderboardRows } = require('../features/invites/render.js');
const {
    Collection, GuildMemberFlagsBitField, PermissionFlagsBits, UserFlags, UserFlagsBitField
} = require('discord.js');
const { DiscordEditPacer } = require('../utils/discordEditPacer.js');
const { emptyState } = require('../features/invites/store.js');
const { InviteTracker } = require('../features/invites/tracking.js');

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

function collectionOf(items, key = item => item.code) {
    return new Collection(items.map(item => [key(item), item]));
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

function day(number) {
    return new Date(Date.UTC(2026, 10, number));
}

function setup() {
    const fixture = trackerFixture();
    const state = fixture.tracker.data;
    return {
        ...fixture, state,
        add: (user, owner, date, options = {}) => addReferral(fixture.tracker, fixture.guild, user, { owner, joined: day(date), ...options }),
        owners: (since = null) => leaderboardRows(state, since).map(([owner]) => owner),
        remember: date => recordCreditChanges(state, day(date).toISOString()),
        leave: (user, date) => {
            const member = state.members[String(user)];
            member.present = false;
            state.sessions[member.current_session].left_at = day(date).toISOString();
        }
    };
}

test('ties use the date the current total was reached instead of the ID or the first invite', () => {
    const { add, owners } = setup();
    add(10, 100, 1);
    add(11, 100, 5);
    add(12, 900, 2);
    add(13, 900, 3);
    assert.deepEqual(owners(), ['900', '100']);
    add(14, 100, 6);
    assert.deepEqual(owners(), ['100', '900']);
});

test('extra regular invites do not win a tie after departures', () => {
    const { add, owners, leave, state } = setup();
    add(10, 100, 1);
    add(11, 100, 2);
    add(12, 900, 3);
    leave(11, 4);
    assert.deepEqual(owners(), ['900', '100']);
    assert.equal(leaderboardReachedAt(state).get('100'), day(4).getTime());
});

test('returning to a total uses the latest date', () => {
    const { add, owners, leave, remember, state } = setup();
    add(10, 100, 1);
    add(11, 900, 2);
    remember(2);
    assert.deepEqual(owners(), ['100', '900']);
    leave(10, 3);
    remember(3);
    add(10, 100, 4);
    remember(4);
    assert.deepEqual(owners(), ['900', '100']);
    assert.equal(leaderboardReachedAt(state).get('100'), day(4).getTime());
});

test('approval and completed screening start credit when they happen', () => {
    for (const screening of [false, true]) {
        const { add, owners, remember, state } = setup();
        const held = add(10, 100, 1, { pending: screening });
        if (!screening) held.score = 60;
        add(11, 900, 2);
        remember(2);
        if (screening) held.screening_pending = false;
        else held.review = { decision: 'approve', at: day(3).toISOString() };
        remember(3);
        assert.deepEqual(owners(), ['900', '100'], `screening ${screening}`);
        assert.equal(leaderboardReachedAt(state).get('100'), day(3).getTime());
    }
});

test('an inviter correction moves credit once, at the time of the correction', () => {
    const { add, owners, remember, state } = setup();
    const corrected = add(10, 100, 1);
    add(11, 900, 2);
    remember(2);
    Object.assign(corrected, { inviter_id: '900', attribution: 'staff_corrected' });
    remember(3);
    assert.deepEqual(owners(), ['900']);
    assert.equal(leaderboardReachedAt(state).get('900'), day(3).getTime());
    const history = state.members['10'].credit_history;
    assert.deepEqual(history.map(event => event.inviter_id), ['100', '900']);
    remember(4);
    assert.equal(history.length, 2);
});

test('period ties ignore credit changes of referrals outside the period', () => {
    const { add, owners, leave, remember } = setup();
    add(10, 100, 1);
    add(11, 100, 3);
    add(12, 900, 4);
    remember(4);
    leave(10, 5);
    remember(5);
    assert.deepEqual(owners(), ['900', '100']);
    assert.deepEqual(owners(day(2)), ['100', '900']);
});

test('identical dates have a stable numeric ID tie-break', () => {
    const { add, owners } = setup();
    add(10, 100, 1);
    add(11, 99, 1);
    assert.deepEqual(owners(), ['99', '100']);
});

test('normal and live boards share sorting without changing history', () => {
    const { add, state } = setup();
    add(10, 900, 1);
    add(11, 100, 2);
    const before = structuredClone(state);
    for (const live of [false, true]) {
        const description = leaderboardEmbed(state, { live }).data.description;
        assert.ok(description.indexOf('<@900>') < description.indexOf('<@100>'));
    }
    assert.deepEqual(state, before);
});

test('credit history survives a JSON restart without changing dates', () => {
    const { add, remember, state } = setup();
    add(10, 900, 1);
    add(11, 100, 2);
    remember(2);
    const restored = JSON.parse(JSON.stringify(state));
    recordCreditChanges(restored, day(9).toISOString());
    assert.ok(isDeepStrictEqual(restored, JSON.parse(JSON.stringify(state))));
    assert.equal(leaderboardReachedAt(restored).get('900'), day(1).getTime());
});

test('an incomplete database recovery does not replace known credit dates', () => {
    const { add, leave, remember, state } = setup();
    add(10, 900, 1);
    remember(1);
    const before = structuredClone(state.members['10'].credit_history);
    state.history_complete = false;
    leave(10, 2);
    remember(2);
    assert.deepEqual(state.members['10'].credit_history, before);
});

test('an older review uses its approval date instead of the old join date', () => {
    const { add, owners } = setup();
    const held = add(10, 100, 1);
    held.score = 60;
    held.review = { decision: 'approve', at: day(5).toISOString() };
    held.review_history = [held.review];
    add(11, 900, 3);
    assert.deepEqual(owners(), ['900', '100']);
});

test('a departure and a rejoin in one batch reset the tie date', async () => {
    const { tracker, guild } = trackerFixture();
    addReferral(tracker, guild, 10, { owner: 100, joined: day(1) });
    addReferral(tracker, guild, 11, { owner: 900, joined: day(2) });
    await tracker.lock.run(() => tracker.persist());
    const returning = guild.members.cache.get('10');
    returning.joinedAt = day(4);
    tracker.applyEvents([['leave', '10', day(3).toISOString()], ['join', returning, day(4).toISOString()]], guild);
    await tracker.lock.run(() => tracker.persist());
    assert.equal(leaderboardReachedAt(tracker.data).get('100'), day(4).getTime());
    assert.deepEqual(leaderboardRows(tracker.data).map(([owner]) => owner), ['900', '100']);
});

test('a review records its credit date in the durable state', async () => {
    const { tracker, guild } = trackerFixture();
    const held = addReferral(tracker, guild, 10, { owner: 100, joined: day(1), spammer: true });
    held.score = 60;
    addReferral(tracker, guild, 11, { owner: 900, joined: day(2) });
    tracker.now = () => day(3).getTime();
    await tracker.review(held.id, 'approve', 'Confirmed legitimate member.', '777');
    assert.equal(leaderboardReachedAt(tracker.store.state).get('100'), day(3).getTime());
});
