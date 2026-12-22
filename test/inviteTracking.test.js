// Exercises invite attribution, reconnects, reviews, member lifecycle and the risk detection switch with doubles.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    attributeJoins, inviteSnapshot, EVALUATION_MS, SNAPSHOT_SAFETY_MS, InviteTracker
} = require('../features/invites/tracking.js');
const { referralCounts } = require('../features/invites/render.js');
const { REVIEW_THRESHOLD, incidentRequiresReview, individualRisk, trackerSettings } = require('../features/invites/risk.js');
const { parseUtcDatetime } = require('../features/invites/dates.js');
const {
    AuditLogEvent, Collection, GuildMemberFlagsBitField, PermissionFlagsBits, UserFlags, UserFlagsBitField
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

function setSpammer(target, spammer = true) {
    target.user.flags = new UserFlagsBitField(spammer ? UserFlags.Spammer : 0);
}

function setRoles(target, ...roleIds) {
    target.roles = { cache: roleCache(...roleIds) };
}

function invite({ code = 'abc', uses = 0, owner = 900, created = null, maxUses = 0, maxAge = 0, channelId = 333 } = {}) {
    return {
        code, uses, maxUses, maxAge,
        inviterId: owner ? String(owner) : null, inviter: owner ? { id: String(owner) } : null,
        createdAt: created ?? new Date(Date.now() - 5 * 86_400_000),
        channelId: String(channelId), channel: { id: String(channelId) }
    };
}

let auditSequence = 1000;

function inviteDeleteEntry({ code = 'abc', uses = 0, actor = 555 } = {}) {
    auditSequence += 1;
    return { id: String(auditSequence), action: AuditLogEvent.InviteDelete, executorId: actor ? String(actor) : null,
        changes: [{ key: 'code', old: code }, { key: 'uses', old: uses }] };
}

function channelDeleteEntry(createdAt) {
    auditSequence += 1;
    return { id: String(auditSequence), action: AuditLogEvent.ChannelDelete, executorId: '555', createdAt, changes: [] };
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

function attributionFixture() {
    const { tracker, guild } = trackerFixture();
    return { baseline: tracker.data.snapshot_at, snap: (options = {}) => inviteSnapshot(invite(options), guild) };
}

function removed(removal, details = {}) {
    return { at: new Date().toISOString(), removal, channel_id: '333', ...details };
}

test('a single join matches a single counter increment', () => {
    const { snap, baseline } = attributionFixture();
    const [result, evidence] = attributeJoins({ abc: snap() }, { abc: snap({ uses: 1 }) }, [{}], baseline);
    assert.equal(result, 'matched');
    assert.equal(evidence.candidates[0].delta, 1);
});

test('several joins through one link match together', () => {
    const { snap, baseline } = attributionFixture();
    assert.equal(attributeJoins({ abc: snap() }, { abc: snap({ uses: 3 }) }, [{}, {}, {}], baseline)[0], 'matched');
});

test('one owner is resolved across several codes', () => {
    const { snap, baseline } = attributionFixture();
    const before = { a: snap({ code: 'a' }), b: snap({ code: 'b' }) };
    const after = { a: snap({ code: 'a', uses: 1 }), b: snap({ code: 'b', uses: 1 }) };
    assert.equal(attributeJoins(before, after, [{}, {}], baseline)[0], 'owner_matched');
});

test('different owners are not assigned by event order', () => {
    const { snap, baseline } = attributionFixture();
    const before = { a: snap({ code: 'a' }), b: snap({ code: 'b', owner: 901 }) };
    const after = { a: snap({ code: 'a', uses: 1 }), b: snap({ code: 'b', owner: 901, uses: 1 }) };
    assert.equal(attributeJoins(before, after, [{}, {}], baseline)[0], 'ambiguous');
});

test('mismatched usage totals remain pending', () => {
    const { snap, baseline } = attributionFixture();
    assert.equal(attributeJoins({ abc: snap() }, { abc: snap({ uses: 2 }) }, [{}], baseline)[0], 'pending');
});

test('a counter decrease invalidates the matching window', () => {
    const { snap, baseline } = attributionFixture();
    assert.equal(attributeJoins({ abc: snap({ uses: 4 }) }, { abc: snap({ uses: 1 }) }, [{}], baseline)[0], 'pending');
});

test('a link created after the snapshot can be matched', () => {
    const { snap, baseline } = attributionFixture();
    assert.equal(attributeJoins({}, { abc: snap({ uses: 1, created: new Date() }) }, [{}], baseline)[0], 'matched');
});

test('an old link not seen before does not gain a false attribution', () => {
    const { snap, baseline } = attributionFixture();
    assert.equal(attributeJoins({}, { abc: snap({ uses: 1 }) }, [{}], baseline)[0], 'pending');
});

test('the server invite link is recorded without personal credit', () => {
    const { snap, baseline } = attributionFixture();
    assert.equal(attributeJoins({ __vanity__: snap({ owner: null }) }, { __vanity__: snap({ owner: null, uses: 1 }) },
        [{}], baseline)[0], 'vanity');
});

test('a known creator is kept when Discord omits it later', () => {
    const { snap, baseline } = attributionFixture();
    const [result, evidence] = attributeJoins({ abc: snap() }, { abc: snap({ uses: 1, owner: null }) }, [{}], baseline);
    assert.equal(result, 'matched');
    assert.equal(evidence.candidates[0].inviter_id, '900');
});

test('a matching code without a known creator is not labelled as the server link', () => {
    const { snap, baseline } = attributionFixture();
    const [result, evidence] = attributeJoins({ abc: snap({ owner: null }) }, { abc: snap({ uses: 1, owner: null }) }, [{}], baseline);
    assert.equal(result, 'owner_unknown');
    assert.equal(evidence.candidates[0].code, 'abc');
});

test('a disappearing unlimited link is not treated as used up', () => {
    const { snap, baseline } = attributionFixture();
    for (const removal of ['automatic', 'unknown']) {
        assert.equal(attributeJoins({ abc: snap() }, {}, [{}], baseline, { abc: removed(removal) })[0], 'pending');
    }
});

test('an unconfirmed removal needs an observed deletion and one remaining use', () => {
    const { snap, baseline } = attributionFixture();
    const before = { abc: snap({ maxUses: 1 }) };
    assert.equal(attributeJoins(before, {}, [{}], baseline, { abc: removed('unknown') })[0], 'inferred');
    assert.equal(attributeJoins(before, {}, [{}], baseline, {})[0], 'pending');
});

test('a link removed without an audit entry matches its last use', () => {
    const { snap, baseline } = attributionFixture();
    const before = { one: snap({ code: 'one', uses: 4, maxUses: 5, owner: 901 }) };
    const [result, evidence] = attributeJoins(before, {}, [{}], baseline, { one: removed('automatic') });
    assert.equal(result, 'matched');
    assert.deepEqual([evidence.candidates[0].code, evidence.candidates[0].inviter_id, evidence.candidates[0].delta], ['one', '901', 1]);
});

test('an automatic removal does not hide a second counter change', () => {
    const { snap, baseline } = attributionFixture();
    const before = { abc: snap(), one: snap({ code: 'one', maxUses: 1, owner: 901 }) };
    assert.equal(attributeJoins(before, { abc: snap({ uses: 1 }) }, [{}], baseline, { one: removed('automatic') })[0], 'pending');
});

test('a manually deleted unused link is not a candidate', () => {
    const { snap, baseline } = attributionFixture();
    const before = { abc: snap(), one: snap({ code: 'one', maxUses: 1, owner: 901 }) };
    const deleted = { one: removed('manual', { uses: 0, actor_id: '555' }) };
    assert.equal(attributeJoins({ one: before.one }, {}, [{}], baseline, deleted)[0], 'pending');
    const [result, evidence] = attributeJoins(before, { abc: snap({ uses: 1 }) }, [{}], baseline, deleted);
    assert.deepEqual([result, evidence.candidates[0].code], ['matched', 'abc']);
});

test('a link used and then deleted counts the use from the audit entry', () => {
    const { snap, baseline } = attributionFixture();
    const [result, evidence] = attributeJoins({ abc: snap({ uses: 2 }) }, {}, [{}], baseline,
        { abc: removed('manual', { uses: 3, actor_id: '555' }) });
    assert.equal(result, 'matched');
    assert.deepEqual([evidence.candidates[0].delta, evidence.candidates[0].deleted_by], [1, '555']);
});

test('an unchecked removal waits for the audit log', () => {
    const { snap, baseline } = attributionFixture();
    const before = { abc: snap(), one: snap({ code: 'one', maxUses: 1, owner: 901 }) };
    const [result, evidence] = attributeJoins(before, { abc: snap({ uses: 1 }) }, [{}], baseline, { one: removed(null) });
    assert.deepEqual([result, evidence.awaiting_audit_log], ['pending', true]);
});

test('an expired link is no evidence of a last use', () => {
    const { snap, baseline } = attributionFixture();
    const before = { abc: snap({ maxUses: 1, maxAge: 60 }) };
    for (const removal of ['automatic', 'unknown']) {
        assert.equal(attributeJoins(before, {}, [{}], baseline, { abc: removed(removal) })[0], 'pending');
    }
});

test('several deleted single-use links remain unknown', () => {
    const { snap, baseline } = attributionFixture();
    const before = { a: snap({ code: 'a', maxUses: 1 }), b: snap({ code: 'b', maxUses: 1 }) };
    for (const removal of ['automatic', 'unknown']) {
        assert.equal(attributeJoins(before, {}, [{}], baseline, { a: removed(removal), b: removed(removal) })[0], 'pending');
    }
});

test('a possibly used-up link prevents a false match to another counter', () => {
    const { snap, baseline } = attributionFixture();
    const before = { abc: snap(), one: snap({ code: 'one', maxUses: 1, owner: 901 }) };
    assert.equal(attributeJoins(before, { abc: snap({ uses: 1 }) }, [{}], baseline, { one: removed('unknown') })[0], 'pending');
});

function worker() {
    const fixture = trackerFixture();
    const { tracker, guild } = fixture;
    tracker.data.snapshot = { abc: inviteSnapshot(invite(), guild) };
    const queueJoin = (userId = 123, options = {}) => {
        const target = guild.addMember(member(userId, guild, options));
        tracker.enqueue('join', target);
        return target;
    };
    const firstRecord = () => Object.values(tracker.data.sessions)[0];
    return { ...fixture, queueJoin, firstRecord };
}

test('a failure log keeps the retained work as its own sentence', () => {
    const { tracker, console: logs } = worker();
    const delay = tracker.recordFailure('Live invite leaderboard', Object.assign(new Error(''), { name: 'TimeoutError' }),
        'Registration is retained.', { initialDelay: 60 });
    assert.equal(delay, 60);
    assert.deepEqual(logs.log.last(), ['[CC LOG] Live invite leaderboard temporarily unavailable (1 consecutive failure(s)). '
        + 'Registration is retained. Retrying in 60 seconds: TimeoutError: request timed out']);
    assert.deepEqual(logs.error.calls, []);
});

test('a normal join is attributed without a staff case', async () => {
    const { tracker, guild, queueJoin, firstRecord } = worker();
    queueJoin();
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    assert.deepEqual([firstRecord().attribution, firstRecord().inviter_id], ['matched', '900']);
    assert.deepEqual(tracker.data.incidents, {});
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('concurrent exclusion updates keep both Admin changes and their audit entries', async () => {
    const { tracker } = worker();
    await Promise.all([
        tracker.updateLeaderboardExclusions('excluded_members', ['900'], [], '777'),
        tracker.updateLeaderboardExclusions('excluded_members', ['901'], [], '888')
    ]);
    assert.deepEqual(tracker.store.state.settings.excluded_members, ['900', '901']);
    assert.equal(Object.keys(tracker.store.state.configuration_history).length, 2);
});

test('exclusion updates keep the other list and normal referral credit', async () => {
    const { tracker, guild } = worker();
    addReferral(tracker, guild, 123);
    await tracker.updateLeaderboardExclusions('excluded_members', ['900'], [], '777');
    await tracker.updateLeaderboardExclusions('excluded_roles', ['444'], [], '777');
    assert.deepEqual(tracker.store.state.settings.excluded_members, ['900']);
    assert.deepEqual(tracker.store.state.settings.excluded_roles, ['444']);
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('a repeated exclusion update does not save or add a duplicate audit entry', async () => {
    const { tracker } = worker();
    await tracker.updateLeaderboardExclusions('excluded_members', ['900'], [], '777');
    tracker.persist = stub(async () => {});
    await tracker.updateLeaderboardExclusions('excluded_members', ['900'], [], '777');
    assert.equal(tracker.persist.calls.length, 0);
    assert.equal(Object.keys(tracker.data.configuration_history).length, 1);
});

test('conflicting or unsupported exclusion updates are refused without changes', async () => {
    const { tracker } = worker();
    for (const [key, add, remove] of [['invalid', ['900'], []], ['excluded_members', ['900'], ['900']]]) {
        await assert.rejects(tracker.updateLeaderboardExclusions(key, add, remove, '777'), { name: 'InviteError' });
    }
    assert.deepEqual(tracker.data.settings, {});
    assert.equal(Object.hasOwn(tracker.data, 'configuration_history'), false);
});

test('a failed exclusion save restores the settings and records no false success', async () => {
    const { tracker } = worker();
    tracker.store.save = async () => {
        throw Object.assign(new Error('disk unavailable'), { code: 'EIO' });
    };
    await assert.rejects(tracker.updateLeaderboardExclusions('excluded_members', ['900'], [], '777'), /disk unavailable/);
    assert.deepEqual(tracker.data.settings, {});
    assert.equal(Object.hasOwn(tracker.data, 'configuration_history'), false);
});

test('an old account without an avatar counts at once without review', async () => {
    const { tracker, guild, queueJoin, firstRecord } = worker();
    tracker.data.settings.retention_hours = 24;
    queueJoin(123, { ageDays: 2500, avatar: false });
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    assert.deepEqual([firstRecord().attribution, firstRecord().score], ['matched', 5]);
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    assert.equal(referralCounts(tracker.data, 900).pending, 0);
    assert.deepEqual(tracker.data.incidents, {});
    assert.equal(firstRecord().review, undefined);
});

test('a loaded risky join opens a review case even when its score did not change', () => {
    const { tracker, guild } = worker();
    const record = addReferral(tracker, guild, 123, { spammer: true });
    [record.score, record.reasons] = individualRisk(record, trackerSettings({}));
    tracker.evaluate();
    const cases = Object.values(tracker.data.incidents);
    assert.equal(cases.length, 1);
    assert.equal(cases[0].kind, 'member');
    const { version } = cases[0];
    tracker.evaluate();
    assert.equal(Object.values(tracker.data.incidents)[0].version, version);
});

test('a later spam flag holds credit that already counted and opens a review case', async () => {
    const { tracker, guild, queueJoin } = worker();
    queueJoin(123, { avatar: false });
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    const target = guild.members.cache.get('123');
    setSpammer(target);
    tracker.enqueue('update', target);
    await tracker.step();
    const counts = referralCounts(tracker.data, 900);
    assert.deepEqual([counts.qualified, counts.pending_review], [0, 1]);
    assert.ok(Object.values(tracker.data.incidents).some(caseRecord => caseRecord.kind === 'member'));
});

test('simultaneous joins use a counter change once', async () => {
    const { tracker, guild, queueJoin } = worker();
    for (const userId of [123, 124, 125]) queueJoin(userId);
    guild.setInvites([invite({ uses: 3 })]);
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).qualified, 3);
    assert.ok(Object.values(tracker.data.sessions).every(record => record.attribution === 'matched'));
});

test('an idle server reads invites only for the safety check but evaluates every minute', async () => {
    const { tracker, guild } = worker();
    guild.setInvites([invite()]);
    const start = 1_000_000;
    tracker.lastFetch = tracker.lastEvaluation = start;
    let evaluations = 0;
    const evaluate = tracker.evaluate.bind(tracker);
    tracker.evaluate = () => {
        evaluations += 1;
        evaluate();
    };
    for (const now of [start + EVALUATION_MS - 1000, start + EVALUATION_MS, start + SNAPSHOT_SAFETY_MS - 1000]) {
        tracker.monotonic = () => now;
        await tracker.step();
    }
    assert.equal(guild.invites.fetch.calls.length, 0);
    assert.equal(evaluations, 2);
    tracker.monotonic = () => start + SNAPSHOT_SAFETY_MS;
    await tracker.step();
    assert.equal(guild.invites.fetch.calls.length, 1);
    assert.equal(tracker.lastFetch, start + SNAPSHOT_SAFETY_MS);
});

test('a join or a resumed session reads invites at once', async () => {
    const { tracker, guild, queueJoin, firstRecord } = worker();
    tracker.lastFetch = tracker.lastEvaluation = 1_000_000;
    queueJoin(123);
    guild.setInvites([invite({ uses: 1 })]);
    tracker.monotonic = () => 1_001_000;
    await tracker.step();
    assert.equal(guild.invites.fetch.calls.length, 1);
    assert.equal(firstRecord().attribution, 'matched');
    tracker.gatewayDisconnected();
    tracker.gatewayResumed();
    tracker.monotonic = () => 1_002_000;
    await tracker.step();
    assert.equal(guild.invites.fetch.calls.length, 2);
});

test('a join that arrives during the invite request is included before matching', async () => {
    const { tracker, guild, queueJoin } = worker();
    queueJoin(123);
    guild.invites.fetch.implementation = async () => {
        queueJoin(124);
        return collectionOf([invite({ uses: 2 })]);
    };
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).qualified, 2);
});

test('a lagging counter is retried before the inviter becomes unknown', async () => {
    const { tracker, guild, queueJoin, firstRecord } = worker();
    queueJoin();
    let reads = 0;
    guild.invites.fetch.implementation = async () => collectionOf([invite({ uses: reads++ === 0 ? 0 : 1 })]);
    await tracker.step();
    assert.equal(firstRecord().attribution, 'pending');
    await tracker.step();
    assert.equal(firstRecord().attribution, 'matched');
});

test('an unknown source is recorded without a fraud score', async () => {
    const { tracker, guild, queueJoin, firstRecord } = worker();
    queueJoin();
    guild.setInvites([invite()]);
    await tracker.step();
    firstRecord().observed_at = new Date(Date.now() - 10_000).toISOString();
    await tracker.step();
    assert.equal(firstRecord().score, 0);
    assert.deepEqual(Object.values(tracker.data.incidents).map(caseRecord => [caseRecord.kind, caseRecord.severity]), [['attribution', 'info']]);
    await tracker.step();
    assert.equal(Object.keys(tracker.data.incidents).length, 1);
});

test('a missing permission marks the join unavailable and keeps it', async () => {
    const { tracker, guild, queueJoin, firstRecord } = worker();
    queueJoin();
    guild.permissions.manageGuild = false;
    await tracker.step();
    assert.equal(firstRecord().attribution, 'unavailable');
    assert.equal(tracker.needBaseline, true);
    assert.equal(guild.invites.fetch.calls.length, 0);
});

test('a reconnect does not assign stale usage', async () => {
    const { tracker, guild, queueJoin, firstRecord } = worker();
    queueJoin();
    guild.setInvites([invite({ uses: 5 })]);
    tracker.requestBaseline();
    await tracker.step();
    assert.equal(firstRecord().attribution, 'unavailable');
    assert.equal(firstRecord().inviter_id, null);
    assert.equal(tracker.data.snapshot.abc.uses, 5);
});

test('existing members are recorded without invented invites', async () => {
    const { tracker, guild } = worker();
    guild.addMember(member(123, guild, { joined: new Date(Date.now() - 30 * 86_400_000) }));
    guild.setInvites([invite({ uses: 100 })]);
    tracker.requestBaseline();
    await tracker.step();
    assert.equal(tracker.data.members['123'].baseline, true);
    assert.deepEqual(tracker.data.sessions, {});
    assert.deepEqual(tracker.data.incidents, {});
});

test('a duplicate gateway event does not duplicate credit', async () => {
    const { tracker, guild, queueJoin } = worker();
    const target = queueJoin();
    tracker.enqueue('join', target);
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    assert.equal(Object.keys(tracker.data.sessions).length, 1);
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

// Records a join event, then reloads members the way Discord lists them at startup (millisecond times).
async function recordedJoinListedAtStartup(fixture) {
    const { tracker, guild, queueJoin } = fixture;
    const target = queueJoin();
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    const recordId = tracker.data.members['123'].referral_id;
    target.joinedAt = new Date(target.joinedAt.getTime() + 600);
    return [target, recordId];
}

test('a restart does not turn a recorded join into a rejoin', async () => {
    const fixture = worker();
    const { tracker } = fixture;
    const [, recordId] = await recordedJoinListedAtStartup(fixture);
    tracker.requestBaseline();
    await tracker.step();
    assert.deepEqual(Object.keys(tracker.data.sessions), [recordId]);
    assert.equal(tracker.data.members['123'].current_session, recordId);
    assert.equal(tracker.data.sessions[recordId].left_at, null);
    assert.deepEqual(tracker.data.incidents, {});
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('a member listed under the recorded join is present again without a new record', async () => {
    const fixture = worker();
    const { tracker } = fixture;
    const [, recordId] = await recordedJoinListedAtStartup(fixture);
    tracker.data.members['123'].present = false;
    Object.assign(tracker.data.sessions[recordId], { left_at: new Date().toISOString(), departure_reconciled: true });
    tracker.requestBaseline();
    await tracker.step();
    assert.deepEqual(Object.keys(tracker.data.sessions), [recordId]);
    assert.equal(tracker.data.members['123'].present, true);
    assert.equal(tracker.data.sessions[recordId].left_at, null);
    assert.equal(Object.hasOwn(tracker.data.sessions[recordId], 'departure_reconciled'), false);
    assert.deepEqual(tracker.data.incidents, {});
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('a restart still records a rejoin that happened while the bot was offline', async () => {
    const { tracker, guild, queueJoin } = worker();
    const target = queueJoin(123, { joined: new Date(uniqueNow().getTime() - 3 * 3_600_000) });
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    const recordId = tracker.data.members['123'].referral_id;
    target.joinedAt = uniqueNow();
    tracker.requestBaseline();
    await tracker.step();
    const current = tracker.data.sessions[tracker.data.members['123'].current_session];
    assert.notEqual(current.id, recordId);
    assert.equal(current.did_rejoin, true);
    assert.equal(current.evidence.reason_code, 'startup_gap');
    assert.notEqual(tracker.data.sessions[recordId].left_at, null);
});

test('a member who joined while no events arrived gets a join record with the links used meanwhile', async () => {
    const { tracker, guild } = worker();
    const hour = 3_600_000, now = uniqueNow().getTime();
    const add = (id, joinedAt) => guild.members.cache.set(String(id), member(id, guild, { joined: new Date(joinedAt) }));
    add(120, now - 40 * hour);
    tracker.data.members = {};
    Object.assign(tracker.data, { snapshot_at: null, snapshot: {} });
    guild.setInvites([invite({ uses: 4 })]);
    tracker.requestBaseline();
    await tracker.step();
    assert.equal(tracker.data.members['120'].baseline, true, 'the first member list creates no join records');
    assert.deepEqual(tracker.data.sessions, {});

    tracker.data.snapshot_at = new Date(now - 10 * hour).toISOString();
    add(121, now - 11 * hour);
    add(122, now - 2 * hour);
    guild.setInvites([invite({ uses: 5 })]);
    tracker.requestBaseline();
    await tracker.step();
    assert.equal(tracker.data.members['121'].baseline, true, 'the join predates the saved invite counts');
    const [record, ...others] = Object.values(tracker.data.sessions);
    assert.equal(others.length, 0);
    assert.deepEqual([record.member_id, record.attribution, record.inviter_id, record.evidence.reason_code], ['122', 'unavailable', null, 'startup_gap']);
    assert.deepEqual(record.evidence.candidates.map(item => [item.code, item.delta, item.inviter_id]), [['abc', 1, '900']]);
    assert.equal(tracker.data.members['122'].referral_id, record.id, 'staff can set the inviter of this referral');
    assert.equal(referralCounts(tracker.data, 900).qualified, 0);
    const embed = tracker.alertEmbed(Object.values(tracker.data.incidents)[0]).toJSON();
    assert.match(embed.fields.find(field => field.name === 'Candidate links (not confirmed)').value, /^abc: \+1 use\(s\), owner <@900>$/u);
});

test('leaving and rejoining keeps the original referral owner', async () => {
    const { tracker, guild, queueJoin } = worker();
    const target = queueJoin();
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    tracker.enqueue('leave', target.id);
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).left, 1);
    target.joinedAt = uniqueNow();
    tracker.enqueue('join', target);
    tracker.data.snapshot.other = inviteSnapshot(invite({ code: 'other', owner: 901 }), guild);
    guild.setInvites([invite({ uses: 1 }), invite({ code: 'other', owner: 901, uses: 1 })]);
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    assert.equal(referralCounts(tracker.data, 901).observed, 0);
});

test('a bot join does not use a member invite', async () => {
    const { tracker, guild, queueJoin } = worker();
    queueJoin(124).user.bot = true;
    queueJoin(123);
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    assert.equal(Object.values(tracker.data.sessions).filter(record => record.attribution === 'bot').length, 1);
});

test('a late invite-create event does not reset a counter', async () => {
    const { tracker } = worker();
    tracker.data.snapshot.abc.uses = 9;
    tracker.enqueue('create', invite({ uses: 0 }));
    tracker.lastFetch = Infinity;
    await tracker.step();
    assert.equal(tracker.data.snapshot.abc.uses, 9);
});

test('a membership screening update can release credit', async () => {
    const { tracker, guild, firstRecord } = worker();
    addReferral(tracker, guild, 123, { pending: true });
    const target = guild.members.cache.get('123');
    assert.equal(referralCounts(tracker.data, 900).pending, 1);
    target.pending = false;
    tracker.enqueue('update', target);
    tracker.lastFetch = Infinity;
    await tracker.step();
    assert.equal(firstRecord().screening_pending, false);
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('a coordinated burst of young accounts opens one group case', async () => {
    const { tracker, guild, queueJoin } = worker();
    for (let userId = 123; userId < 133; userId++) queueJoin(userId, { ageDays: 0.1, avatar: false });
    guild.setInvites([invite({ uses: 10 })]);
    await tracker.step();
    assert.equal(Object.keys(tracker.data.incidents).length, 1);
    const caseRecord = Object.values(tracker.data.incidents)[0];
    assert.deepEqual([caseRecord.kind, caseRecord.records.length], ['cohort', 10]);
    assert.equal(referralCounts(tracker.data, 900).pending, 10);
});

test('a suspicious burst from one inviter is found when the server share is diluted', () => {
    const { tracker, guild } = worker();
    for (let index = 0; index < 10; index++) addReferral(tracker, guild, 123 + index, { owner: 900, ageDays: 0.5 + index * 0.6 });
    for (let index = 0; index < 20; index++) addReferral(tracker, guild, 200 + index, { owner: 901, ageDays: 100 + index });
    tracker.evaluate();
    const groups = Object.values(tracker.data.incidents).filter(caseRecord => caseRecord.kind === 'cohort');
    assert.equal(groups.length, 1);
    assert.equal(groups[0].scope, '900');
    assert.equal(groups[0].records.length, 10);
});

function queueSingleUseLinkRemoval(fixture) {
    const { tracker, guild, queueJoin } = fixture;
    queueJoin();
    tracker.data.snapshot.abc.max_uses = 1;
    tracker.enqueue('delete', invite({ maxUses: 1 }));
    guild.setInvites([]);
}

test('a link removed after its last use is credited without review', async () => {
    const fixture = worker();
    const { tracker, firstRecord } = fixture;
    queueSingleUseLinkRemoval(fixture);
    tracker.resolutionMs = 0;
    await tracker.step();
    assert.equal(firstRecord().attribution, 'pending');
    tracker.auditLogGraceMs = 0;
    await tracker.step();
    const record = firstRecord();
    assert.deepEqual([record.attribution, record.inviter_id, record.invite_code], ['matched', '900', 'abc']);
    assert.deepEqual(tracker.data.incidents, {});
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('a manually deleted link does not credit its owner', async () => {
    const fixture = worker();
    const { tracker, guild, firstRecord } = fixture;
    queueSingleUseLinkRemoval(fixture);
    guild.auditEntries = [inviteDeleteEntry({ uses: 0 })];
    tracker.auditLogGraceMs = 0;
    tracker.resolutionMs = 0;
    await tracker.step();
    assert.deepEqual([firstRecord().attribution, firstRecord().inviter_id], ['unknown', null]);
    assert.equal(incidentRequiresReview(tracker.data, Object.values(tracker.data.incidents)[0]), false);
});

async function assertRemovalNeedsStaffConfirmation(fixture) {
    const { tracker, firstRecord } = fixture;
    queueSingleUseLinkRemoval(fixture);
    tracker.auditLogGraceMs = 0;
    await tracker.step();
    assert.deepEqual([firstRecord().attribution, firstRecord().inviter_id], ['inferred', '900']);
    const caseRecord = Object.values(tracker.data.incidents)[0];
    assert.deepEqual([caseRecord.kind, caseRecord.severity], ['attribution', 'info']);
    assert.equal(incidentRequiresReview(tracker.data, caseRecord), true);
    assert.equal(referralCounts(tracker.data, 900).pending, 1);
}

test('a link removed while the audit log cannot be read needs staff confirmation', async () => {
    const fixture = worker();
    fixture.guild.permissions.viewAuditLog = false;
    await assertRemovalNeedsStaffConfirmation(fixture);
});

test('a link removed with its channel needs staff confirmation', async () => {
    const fixture = worker();
    fixture.guild.channels.cache.clear();
    await assertRemovalNeedsStaffConfirmation(fixture);
    await fixture.tracker.step();
    const record = fixture.firstRecord();
    assert.equal(record.attribution, 'inferred');
    assert.equal(Object.hasOwn(record.evidence, 'audit_recheck'), false);
});

function heldPossibleInviter(fixture, { userId = 123, daysAgo = 1 } = {}) {
    const { tracker, guild } = fixture;
    const record = addReferral(tracker, guild, userId, { joined: new Date(Date.now() - daysAgo * 86_400_000) });
    Object.assign(record, { attribution: 'inferred', source_logged: true, evidence: {
        candidates: [{ code: 'abc', uses: 0, max_uses: 1, delta: 1, inviter_id: '900' }] } });
    tracker.incident(`u${record.id.slice(1)}`, 'attribution', [record], ['Inviter not confirmed.'], 0);
    return record;
}

test('a held possible inviter is credited when the audit log shows no deletion', async () => {
    const fixture = worker();
    const { tracker } = fixture;
    let record = heldPossibleInviter(fixture);
    const caseId = `u${record.id.slice(1)}`;
    assert.equal(incidentRequiresReview(tracker.data, tracker.data.incidents[caseId]), true);
    await tracker.step();
    record = tracker.data.sessions[record.id];
    assert.deepEqual([record.attribution, record.inviter_id], ['matched', '900']);
    assert.equal(record.evidence.audit_recheck.result, 'automatic');
    const caseRecord = tracker.data.incidents[caseId];
    assert.equal(incidentRequiresReview(tracker.data, caseRecord), false);
    assert.equal(tracker.alertEmbed(caseRecord).data.title, 'Inviter confirmed');
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('a held possible inviter whose link was deleted unused becomes unknown', async () => {
    const fixture = worker();
    const { tracker, guild } = fixture;
    let record = heldPossibleInviter(fixture);
    guild.auditEntries = [inviteDeleteEntry({ uses: 0 })];
    await tracker.step();
    record = tracker.data.sessions[record.id];
    assert.deepEqual([record.attribution, record.inviter_id], ['unknown', null]);
    assert.deepEqual(record.evidence.audit_recheck, { at: record.evidence.audit_recheck.at, deleted_by: '555', result: 'deleted_unused' });
    assert.equal(referralCounts(tracker.data, 900).observed, 0);
});

test('a held possible inviter stays held when the audit log cannot settle it', async () => {
    for (const blocker of ['channel', 'expired', 'permission']) {
        const fixture = worker();
        const { tracker, guild } = fixture;
        let record = heldPossibleInviter(fixture, { daysAgo: blocker === 'expired' ? 50 : 1 });
        if (blocker === 'channel') guild.auditEntries = [channelDeleteEntry(parseUtcDatetime(record.joined_at))];
        else if (blocker === 'permission') guild.permissions.viewAuditLog = false;
        await tracker.step();
        record = tracker.data.sessions[record.id];
        assert.deepEqual([record.attribution, record.inviter_id], ['inferred', '900'], blocker);
        assert.equal(referralCounts(tracker.data, 900).pending, 1);
        if (blocker === 'permission') {
            assert.equal(Object.hasOwn(record.evidence, 'audit_recheck'), false);
            assert.ok(tracker.recheckRetryAt > 0);
        } else {
            assert.equal(record.evidence.audit_recheck.result, blocker === 'channel' ? 'unconfirmed' : 'expired');
        }
    }
});

test('staff decisions are never replaced by the audit log check', async () => {
    const fixture = worker();
    const { tracker } = fixture;
    let record = heldPossibleInviter(fixture);
    await tracker.review(record.id, 'exclude', 'Staff confirmed a different inviter.', '777');
    await tracker.step();
    record = tracker.data.sessions[record.id];
    assert.equal(record.attribution, 'inferred');
    assert.equal(Object.hasOwn(record.evidence, 'audit_recheck'), false);
});

test('idle cycles do not save or redraw', async () => {
    const { tracker } = worker();
    await tracker.step();
    const { revision } = tracker;
    tracker.persist = stub(async () => {});
    await tracker.step();
    assert.equal(tracker.persist.calls.length, 0);
    delete tracker.persist;
    assert.equal(tracker.revision, revision);
    tracker.enqueue('update', { id: '999', pending: false, user: { flags: null }, flags: null });
    await tracker.step();
    assert.equal(tracker.revision, revision + 1);
});

test('three rejoins alone count once without needing review', () => {
    const { tracker, guild } = worker();
    for (let index = 0; index < 3; index++) {
        addReferral(tracker, guild, 123, { joined: new Date(Date.now() - (3 - index) * 60_000) });
    }
    tracker.evaluate();
    assert.equal(referralCounts(tracker.data, 900).observed, 1);
    assert.ok(Object.values(tracker.data.sessions).some(record => record.reasons.some(reason => reason.includes('joined at least three times'))));
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    assert.deepEqual(tracker.data.incidents, {});
});

test('a saved age-only review clears and counts without staff approval', async () => {
    const { tracker, guild } = worker();
    let record = addReferral(tracker, guild, 123, { ageDays: 0.1, avatar: false });
    Object.assign(record, { score: 40, reasons: ['Account was less than 24 hours old when joining.'] });
    const caseId = `r${record.id.slice(1)}`;
    tracker.incident(caseId, 'member', [record], record.reasons, 40);
    await tracker.step();
    assert.equal(tracker.data.incidents[caseId].status, 'cleared');
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    assert.equal(tracker.store.state.incidents[caseId].status, 'cleared');
    const savedVersion = tracker.data.incidents[caseId].version;
    await tracker.step();
    assert.equal(tracker.data.incidents[caseId].version, savedVersion);
    record = tracker.data.sessions[record.id];
    assert.deepEqual(record.review_history, []);
    assert.equal(record.review, undefined);
    const target = guild.members.cache.get('123');
    setSpammer(target);
    tracker.enqueue('update', target);
    await tracker.step();
    assert.equal(tracker.data.incidents[caseId].status, 'open');
    assert.equal(referralCounts(tracker.data, 900).pending_review, 1);
});

test('a risk recalculation keeps a staff exclusion', async () => {
    const { tracker, guild } = worker();
    const record = addReferral(tracker, guild, 123, { ageDays: 0.1 });
    await tracker.review(record.id, 'exclude', 'Confirmed duplicate account.', '777');
    const before = structuredClone(tracker.data.sessions[record.id].review_history);
    await tracker.step();
    assert.equal(referralCounts(tracker.data, 900).fake, 1);
    assert.deepEqual(tracker.data.sessions[record.id].review_history, before);
});

test('a restart keeps a confirmed inviter and does not invent an unknown one', async () => {
    const { tracker, guild, queueJoin } = worker();
    const known = addReferral(tracker, guild, 123);
    queueJoin(124);
    tracker.requestBaseline();
    guild.setInvites([invite({ uses: 100 })]);
    await tracker.step();
    assert.equal(tracker.data.sessions[known.id].inviter_id, '900');
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    const unknown = tracker.data.sessions[tracker.data.members['124'].referral_id];
    assert.equal(unknown.inviter_id, null);
    assert.equal(unknown.evidence.reason_code, 'startup_gap');
    const caseRecord = Object.values(tracker.data.incidents)[0];
    assert.deepEqual([caseRecord.status, caseRecord.records], ['informational', [unknown.id]]);
});

test('an older unknown-inviter notice becomes information once', async () => {
    const { tracker, guild } = worker();
    const record = addReferral(tracker, guild, 123);
    Object.assign(record, { attribution: 'unavailable', inviter_id: null, source_logged: true });
    tracker.incident('legacy', 'attribution', [record], ['Source unknown.'], 0);
    tracker.data.incidents.legacy.status = 'open';
    await tracker.step();
    assert.equal(tracker.data.incidents.legacy.status, 'informational');
    const { version } = tracker.data.incidents.legacy;
    await tracker.step();
    assert.equal(tracker.data.incidents.legacy.version, version);
});

test('a case opens again when more members without a decision arrive', async () => {
    const { tracker, guild } = worker();
    const first = addReferral(tracker, guild, 123);
    tracker.incident('case', 'cohort', [first], ['Evidence'], 60);
    await tracker.review('case', 'approve', 'Reviewed these members.', '777');
    const second = addReferral(tracker, guild, 124);
    tracker.incident('case', 'cohort', [tracker.data.sessions[first.id], second], ['More evidence'], 60);
    assert.equal(tracker.data.incidents.case.status, 'open');
});

test('recovering incomplete history requests a new member baseline', async () => {
    const { tracker } = worker();
    tracker.data.history_complete = false;
    tracker.store.save = async state => ({ ...structuredClone(state), history_complete: true });
    await tracker.lock.run(() => tracker.persist());
    assert.equal(tracker.needBaseline, true);
});

test('member timestamps are stored in UTC without changing the instant', () => {
    const { tracker, guild } = worker();
    const joined = new Date('2026-10-25T06:30:00+05:00');
    const target = member(123, guild, { joined });
    target.user.createdAt = new Date(joined.getTime() - 30 * 86_400_000);
    tracker.join(target, new Date().toISOString());
    const record = Object.values(tracker.data.sessions)[0];
    assert.equal(record.joined_at, '2026-10-25T01:30:00.000Z');
    assert.ok(record.created_at.endsWith('Z'));
    assert.equal(Date.parse(record.joined_at), joined.getTime());
});

test('a known code with an unknown creator is kept and recorded', async () => {
    const { tracker, guild, queueJoin, firstRecord } = worker();
    tracker.data.snapshot.abc.inviter_id = null;
    queueJoin();
    guild.setInvites([invite({ uses: 1, owner: null })]);
    await tracker.step();
    const record = firstRecord();
    assert.deepEqual([record.attribution, record.invite_code, record.inviter_id], ['owner_unknown', 'abc', null]);
    assert.equal(tracker.alertEmbed(Object.values(tracker.data.incidents)[0]).data.title, 'Invite creator unknown');
});

test('a canceled initialization cannot overwrite history that was never loaded', async () => {
    const { tracker } = trackerFixture();
    const store = { load: async () => {
        throw Object.assign(new Error('canceled'), { code: 'BOT_SHUTTING_DOWN' });
    }, save: stub(async state => state), close: stub(async () => {}) };
    tracker.store = null;
    tracker.ready = tracker.initialized = false;
    tracker.storeFactory = () => store;
    await tracker.restore();
    await tracker.stop();
    assert.equal(store.save.calls.length, 0);
    assert.equal(store.close.calls.length, 1);
    assert.equal(tracker.ready, false);
});

test('an initialization failure is reported and leaves invite tracking unavailable', async () => {
    const { tracker, console: logs } = trackerFixture();
    tracker.store = null;
    tracker.ready = tracker.initialized = false;
    tracker.storeFactory = () => {
        throw new Error('Invite tracking requires configured DB settings when STORAGE_MODE=mysql.');
    };
    await tracker.restore();
    assert.equal(tracker.ready, false);
    assert.match(logs.error.calls[0][0], /Invite tracking could not initialize/);
    await assert.rejects(tracker.read(), /initializing or unavailable/);
    tracker.start();
    assert.equal(tracker.loopPromise, null);
});

test('rapid departures need a minimum sample', () => {
    const { tracker, guild } = worker();
    for (let userId = 123; userId < 132; userId++) {
        const record = addReferral(tracker, guild, userId);
        record.left_at = record.joined_at;
    }
    tracker.evaluate();
    assert.ok(!Object.values(tracker.data.incidents).some(caseRecord => caseRecord.kind === 'churn'));
    const record = addReferral(tracker, guild, 132);
    record.left_at = record.joined_at;
    tracker.evaluate();
    assert.ok(Object.values(tracker.data.incidents).some(caseRecord => caseRecord.kind === 'churn'));
});

test('a canceled invite request propagates', async () => {
    const { tracker, guild, queueJoin } = worker();
    queueJoin();
    guild.invites.fetch.rejects(Object.assign(new Error('canceled'), { code: 'BOT_SHUTTING_DOWN' }));
    await assert.rejects(tracker.step(), { code: 'BOT_SHUTTING_DOWN' });
});

test('a failed review keeps counts, evidence and audit history unchanged', async () => {
    for (const decision of ['approve', 'exclude', 'correct']) {
        const { tracker, guild } = trackerFixture();
        const record = addReferral(tracker, guild, 123, { spammer: true });
        tracker.evaluate();
        await tracker.lock.run(() => tracker.persist());
        const before = structuredClone(tracker.data);
        const save = tracker.store.save.bind(tracker.store);
        tracker.store.save = async () => {
            throw Object.assign(new Error('disk unavailable'), { code: 'EIO' });
        };
        await assert.rejects(tracker.review(record.id, decision, 'Reviewed the referral evidence.', '777', '901'), /disk unavailable/);
        assert.deepEqual(tracker.data, before, decision);
        assert.deepEqual(tracker.store.state, before);
        tracker.store.save = save;
        await tracker.lock.run(() => tracker.persist());
        assert.deepEqual(tracker.store.state.sessions, before.sessions);
    }
});

test('an inviter correction does not close an unresolved risk case', async () => {
    const { tracker, guild } = worker();
    const record = addReferral(tracker, guild, 123, { spammer: true });
    record.attribution = 'inferred';
    tracker.incident('source', 'attribution', [record], ['Unconfirmed source.'], 0);
    tracker.evaluate();
    const riskId = `r${record.id.slice(1)}`;
    await tracker.review(record.id, 'correct', 'Verified the intended inviter.', '777', '901');
    assert.equal(tracker.data.incidents.source.status, 'corrected');
    assert.equal(tracker.data.incidents[riskId].status, 'open');
    assert.equal(referralCounts(tracker.data, 901).pending_review, 1);
    await tracker.review(record.id, 'approve', 'Account verified separately.', '777');
    assert.equal(tracker.data.incidents[riskId].status, 'approve');
    assert.equal(referralCounts(tracker.data, 901).qualified, 1);
});

test('individual reviews update a group and close it after the last decision', async () => {
    const { tracker, guild } = worker();
    const records = [123, 124].map(userId => addReferral(tracker, guild, userId, { spammer: true }));
    tracker.incident('case', 'cohort', records, ['Test group'], 60);
    const initialVersion = tracker.data.incidents.case.version;
    await tracker.review(records[0].id, 'approve', 'First account checked.', '777');
    assert.equal(tracker.data.incidents.case.status, 'open');
    assert.ok(tracker.data.incidents.case.version > initialVersion);
    await tracker.review(records[1].id, 'exclude', 'Second account confirmed abusive.', '777');
    assert.equal(tracker.data.incidents.case.status, 'reviewed');
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    assert.equal(referralCounts(tracker.data, 900).fake, 1);
});

test('a partial inviter correction keeps the other possible inviters open', async () => {
    const { tracker, guild } = worker();
    const records = [123, 124].map(userId => addReferral(tracker, guild, userId));
    for (const record of records) record.attribution = 'inferred';
    tracker.incident('sources', 'attribution', records, ['Unconfirmed sources.'], 0);
    await tracker.review(records[0].id, 'correct', 'Verified the first inviter.', '777', '901');
    assert.equal(tracker.data.incidents.sources.status, 'open');
    await tracker.review(records[1].id, 'correct', 'Verified the second inviter.', '777', '902');
    assert.equal(tracker.data.incidents.sources.status, 'corrected');
});

test('corrected and approved possible inviters close the group case', async () => {
    const { tracker, guild } = worker();
    const records = [123, 124].map(userId => addReferral(tracker, guild, userId));
    for (const record of records) record.attribution = 'inferred';
    tracker.incident('sources', 'attribution', records, ['Unconfirmed sources.'], 0);
    await tracker.review(records[0].id, 'correct', 'Verified the first inviter.', '777', '901');
    await tracker.review(records[1].id, 'approve', 'Confirmed the inferred source.', '777');
    assert.equal(tracker.data.incidents.sources.status, 'corrected');
});

test('delayed joins processed together are not a false burst', () => {
    const { tracker, guild } = worker();
    const now = Date.now();
    for (let index = 0; index < 10; index++) {
        addReferral(tracker, guild, 1000 + index, { ageDays: 4, joined: new Date(now - (10 + index) * 60_000) });
    }
    tracker.evaluate();
    assert.ok(!Object.values(tracker.data.incidents).some(caseRecord => caseRecord.kind === 'cohort'));
    assert.equal(referralCounts(tracker.data, 900).qualified, 10);
});

test('delayed separate rejoins do not become a false hourly cluster', () => {
    const { tracker, guild } = worker();
    const now = Date.now();
    for (let index = 0; index < 3; index++) addReferral(tracker, guild, 123, { joined: new Date(now - (10 - index * 3) * 3_600_000) });
    tracker.evaluate();
    assert.ok(!Object.values(tracker.data.sessions).some(record => record.reasons.some(reason => reason.includes('joined at least three times'))));
});

test('old departures found today do not create current rapid departures', () => {
    const { tracker, guild } = worker();
    const now = Date.now();
    for (let index = 0; index < 10; index++) {
        const record = addReferral(tracker, guild, 1000 + index, { ageDays: 100 + index, joined: new Date(now - 2 * 86_400_000 - index * 60_000) });
        record.left_at = record.joined_at;
    }
    tracker.evaluate();
    assert.ok(!Object.values(tracker.data.incidents).some(caseRecord => caseRecord.kind === 'churn'));
});

test('an approval records who decided and why', async () => {
    const { tracker, guild } = worker();
    const record = addReferral(tracker, guild, 123, { spammer: true });
    tracker.evaluate();
    await tracker.review(record.id, 'approve', 'Reviewed the account manually.', '777');
    const saved = tracker.data.sessions[record.id];
    assert.equal(saved.review.actor_id, '777');
    assert.equal(saved.review_history.length, 1);
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
});

test('a group review updates every join in it', async () => {
    const { tracker, guild } = worker();
    const records = [123, 124].map(userId => addReferral(tracker, guild, userId, { spammer: true }));
    tracker.incident('case', 'cohort', records, ['Test group'], 60);
    await tracker.review('case', 'exclude', 'Confirmed coordinated abuse.', '777');
    assert.equal(referralCounts(tracker.data, 900).fake, 2);
    assert.equal(tracker.data.incidents.case.status, 'exclude');
});

test('a correction keeps the original evidence and records the inviter roles', async () => {
    const { tracker, guild } = worker();
    const record = addReferral(tracker, guild, 123);
    record.evidence = { original: 'retained' };
    setRoles(guild.addMember(member(901, guild)), '111', '444');
    await tracker.review(record.id, 'correct', 'Confirmed the intended referral owner.', '777', '901');
    const saved = tracker.data.sessions[record.id];
    assert.deepEqual([saved.inviter_id, saved.attribution], ['901', 'staff_corrected']);
    assert.equal(saved.review_history[0].previous_inviter_id, '900');
    assert.deepEqual(saved.evidence, { original: 'retained' });
    assert.deepEqual(saved.inviter_roles, ['111', '444']);
});

test('a review refuses an unknown record, a short reason and self-credit', async () => {
    const { tracker, guild } = worker();
    const record = addReferral(tracker, guild, 123);
    for (const args of [['missing', 'approve', 'Valid reason', '777'], [record.id, 'approve', 'x', '777'],
        [record.id, 'correct', 'Valid reason', '777', '123']]) {
        await assert.rejects(tracker.review(...args), { name: 'InviteError' });
    }
});

test('unchanged settings do not save or create audit entries', async () => {
    const { tracker } = worker();
    tracker.persist = stub(async () => {});
    await tracker.configure({ young_days: 7 }, '777');
    assert.equal(tracker.persist.calls.length, 0);
    assert.equal(Object.hasOwn(tracker.data, 'configuration_history'), false);
});

test('the settings audit records only values that changed', async () => {
    const { tracker } = worker();
    await tracker.configure({ young_days: 9, leaderboard_public: true }, '777');
    assert.deepEqual(Object.values(tracker.data.configuration_history)[0].changes, { young_days: 9 });
});

test('settings changes are validated and audited', async () => {
    const { tracker } = worker();
    await tracker.configure({ young_days: 9 }, '777');
    assert.equal(tracker.data.settings.young_days, 9);
    assert.equal(Object.keys(tracker.data.configuration_history).length, 1);
    await assert.rejects(tracker.configure({ young_days: -1 }, '777'), { name: 'InviteError' });
    assert.equal(tracker.data.settings.young_days, 9);
});

test('turning risk detection off stops new risk cases while invite counting continues', async () => {
    const { tracker, guild, queueJoin } = worker();
    await tracker.configure({ detection_enabled: false }, '777');
    assert.deepEqual(Object.values(tracker.data.configuration_history)[0].changes, { detection_enabled: false });
    queueJoin(123, { spammer: true, ageDays: 0.1, avatar: false });
    guild.setInvites([invite({ uses: 1 })]);
    await tracker.step();
    for (let index = 0; index < 10; index++) addReferral(tracker, guild, 300 + index, { owner: 901, ageDays: 0.2 });
    for (let index = 0; index < 10; index++) {
        const record = addReferral(tracker, guild, 400 + index, { owner: 902 });
        record.left_at = record.joined_at;
    }
    tracker.evaluate();
    assert.deepEqual(Object.values(tracker.data.incidents).filter(caseRecord => caseRecord.kind !== 'attribution'), []);
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    assert.equal(referralCounts(tracker.data, 901).qualified, 10);
    await tracker.sendAlerts();
    assert.equal(Object.values(tracker.data.incidents).filter(caseRecord => caseRecord.delivery_started).length, 0);
});

test('turning risk detection back on checks the recorded joins again', async () => {
    const { tracker, guild } = worker();
    await tracker.configure({ detection_enabled: false }, '777');
    addReferral(tracker, guild, 123, { spammer: true });
    tracker.evaluate();
    assert.deepEqual(tracker.data.incidents, {});
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    await tracker.configure({ detection_enabled: true }, '777');
    tracker.evaluate();
    const cases = Object.values(tracker.data.incidents);
    assert.deepEqual(cases.map(caseRecord => caseRecord.kind), ['member']);
    assert.equal(referralCounts(tracker.data, 900).pending_review, 1);
});

test('cases opened before risk detection was turned off stay open for staff', async () => {
    const { tracker, guild } = worker();
    const record = addReferral(tracker, guild, 123, { spammer: true });
    tracker.evaluate();
    const caseId = `r${record.id.slice(1)}`;
    assert.equal(tracker.data.incidents[caseId].status, 'open');
    await tracker.configure({ detection_enabled: false }, '777');
    tracker.evaluate();
    assert.equal(tracker.data.incidents[caseId].status, 'open');
    assert.equal(incidentRequiresReview(tracker.data, tracker.data.incidents[caseId]), true);
    assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    await tracker.review(caseId, 'exclude', 'Confirmed spam account.', '777');
    assert.equal(referralCounts(tracker.data, 900).fake, 1);
});

function patternCases() {
    const fixture = trackerFixture();
    const { tracker, guild } = fixture;
    // Adds a referral whose account was `ageDays` old when it joined `hoursAgo` hours ago.
    const referral = (userId, { owner = 900, hoursAgo = 1, ageDays = 2 } = {}) => addReferral(tracker, guild, userId,
        { owner, joined: new Date(uniqueNow().getTime() - hoursAgo * 3_600_000), ageDays: ageDays + hoursAgo / 24 });
    // Three young accounts made on different days, so only the young-account pattern applies.
    const youngBatch = (first = 201) => [1, 3, 5].map((ageDays, index) => referral(first + index, { ageDays }));
    const flags = () => Object.values(tracker.data.incidents).filter(caseRecord => caseRecord.kind === 'inviter');
    return { ...fixture, referral, youngBatch, flags };
}

test('three young referrals in a day open one flag without holding credit', () => {
    const { tracker, youngBatch, flags } = patternCases();
    const records = youngBatch();
    tracker.evaluate();
    const [flag] = flags();
    assert.equal(flags().length, 1);
    assert.equal(flag.scope, '900');
    assert.deepEqual(flag.records, records.map(record => record.id).sort());
    assert.equal(flag.reasons.length, 1);
    assert.match(flag.reasons[0], /3 of 3 referrals credited to <@900> within 24 hours/);
    assert.equal(incidentRequiresReview(tracker.data, flag), true);
    assert.ok(records.every(record => record.score < REVIEW_THRESHOLD));
    const counts = referralCounts(tracker.data, 900);
    assert.deepEqual([counts.qualified, counts.pending], [3, 0]);
    tracker.evaluate();
    assert.equal(flags()[0].version, 1);
});

test('two young referrals or mostly established accounts are not flagged', () => {
    const { tracker, referral, flags } = patternCases();
    referral(201, { ageDays: 1 });
    referral(202, { ageDays: 3 });
    tracker.evaluate();
    assert.deepEqual(flags(), []);
    referral(203, { ageDays: 5 });
    for (const [userId, ageDays] of [[204, 400], [205, 500], [206, 600]]) referral(userId, { ageDays });
    tracker.evaluate();
    assert.deepEqual(flags(), []);
});

test('only confirmed original referrals of the same inviter count', () => {
    const { tracker, referral, flags } = patternCases();
    referral(201).attribution = 'inferred';
    referral(202);
    tracker.data.members['202'].referral_id = 'earlier-join';
    referral(203);
    referral(204, { owner: 901 });
    referral(205, { owner: 901 });
    tracker.evaluate();
    assert.deepEqual(flags(), []);
});

test('an open flag grows with further young referrals instead of opening another', () => {
    const { tracker, referral, youngBatch, flags } = patternCases();
    youngBatch();
    tracker.evaluate();
    const added = referral(204, { ageDays: 6.5 });
    tracker.evaluate();
    const [flag] = flags();
    assert.equal(flags().length, 1);
    assert.ok(flag.records.includes(added.id));
    assert.deepEqual([flag.records.length, flag.version], [4, 2]);
    assert.match(flag.reasons[0], /4 of 4 referrals/);
});

test('a reviewed flag stays closed until a new batch reaches the limit', async () => {
    const { tracker, referral, youngBatch, flags } = patternCases();
    youngBatch();
    tracker.evaluate();
    const first = flags()[0].id;
    await tracker.review(first, 'approve', 'Known new players.', '777');
    tracker.evaluate();
    assert.deepEqual(flags().map(caseRecord => [caseRecord.id, caseRecord.status]), [[first, 'approve']]);
    const later = [referral(204, { ageDays: 2 }), referral(205, { ageDays: 4 })];
    tracker.evaluate();
    assert.equal(flags().length, 1);
    later.push(referral(206, { ageDays: 6 }));
    tracker.evaluate();
    const second = flags().find(caseRecord => caseRecord.id !== first);
    assert.deepEqual(second.records, later.map(record => record.id).sort());
    assert.equal(tracker.data.incidents[first].status, 'approve');
    assert.equal(referralCounts(tracker.data, 900).qualified, 6);
});

test('a slow weekly pattern is flagged once the fifth young referral arrives', () => {
    const { tracker, referral, flags } = patternCases();
    for (let index = 0; index < 4; index++) referral(201 + index, { hoursAgo: 30 * (index + 1) });
    tracker.evaluate();
    assert.deepEqual(flags(), []);
    referral(205, { hoursAgo: 150 });
    tracker.evaluate();
    const [flag] = flags();
    assert.equal(flag.records.length, 5);
    assert.match(flag.reasons[0], /within 7 days/);
});

test('joins already in a burst group do not also open an inviter flag', () => {
    const { tracker, referral, flags } = patternCases();
    for (const userId of [201, 202, 203]) referral(userId).cohort_reasons = ['Join burst: 10 joins within 60 seconds.'];
    tracker.evaluate();
    assert.deepEqual(flags(), []);
});

test('established accounts made together are flagged across weeks without holding credit', () => {
    const { tracker, referral, flags } = patternCases();
    const created = uniqueNow().getTime() - 400 * 86_400_000;
    const records = [];
    for (const [index, hoursAgo] of [5, 200, 600].entries()) {
        const record = referral(201 + index, { hoursAgo, ageDays: 300 });
        record.created_at = new Date(created + index * 4 * 3_600_000).toISOString();
        records.push(record);
        tracker.evaluate();
    }
    const [flag] = flags();
    assert.deepEqual(flag.records, records.map(record => record.id).sort());
    assert.deepEqual(flag.reasons, ['Inviter pattern: 3 accounts credited to <@900> within 30 days were created within 24 hours of each other.']);
    assert.equal(referralCounts(tracker.data, 900).qualified, 3);
});

test('a trusted inviter is not flagged until the trust is removed', async () => {
    const { tracker, referral, youngBatch, flags } = patternCases();
    await tracker.updateTrustedInviters(['900'], [], '777');
    youngBatch();
    for (const [index, ageDays] of [1, 3, 5].entries()) referral(301 + index, { owner: 901, ageDays });
    tracker.evaluate();
    assert.deepEqual(flags().map(flag => flag.scope), ['901']);
    await tracker.updateTrustedInviters([], ['900'], '777');
    tracker.evaluate();
    assert.deepEqual(flags().map(flag => flag.scope).sort(), ['900', '901']);
});

test('trusted inviter changes are audited and limited to one picker', async () => {
    const { tracker } = patternCases();
    await tracker.updateTrustedInviters(['900', '901'], [], '777');
    assert.deepEqual(tracker.data.settings.trusted_inviters, ['900', '901']);
    const history = Object.values(tracker.store.state.configuration_history);
    assert.deepEqual([history.at(-1).actor_id, history.at(-1).changes], ['777', { trusted_inviters: ['900', '901'] }]);
    await assert.rejects(tracker.updateTrustedInviters(Array.from({ length: 24 }, (_, index) => String(1000 + index)), [], '777'),
        /At most 25 trusted inviters/);
    assert.deepEqual(tracker.data.settings.trusted_inviters, ['900', '901']);
});
