// Checks invite risk signals, unique referral counts, false-positive boundaries and the risk detection switch.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { referralCounts } = require('../features/invites/render.js');
const {
    REVIEW_THRESHOLD, cohortRisk, individualRisk, inviterPattern, referralAssessment, trackerSettings, usernameCluster
} = require('../features/invites/risk.js');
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

const settings = trackerSettings({});

function setup() {
    const fixture = trackerFixture();
    const record = (userId = 123, options = {}) => addReferral(fixture.tracker, fixture.guild, userId, options);
    return { ...fixture, record, state: fixture.tracker.data };
}

test('an old account with an avatar has no risk', () => {
    const { record } = setup();
    assert.deepEqual(individualRisk(record(), settings), [0, []]);
});

test('account age bands are mutually exclusive', () => {
    const { record } = setup();
    for (const [index, [ageDays, expected]] of [[0.1, 15], [3, 10], [30, 0]].entries()) {
        assert.equal(individualRisk(record(1000 + index, { ageDays }), settings)[0], expected, `age ${ageDays}`);
    }
});

test('a missing avatar alone cannot trigger review', () => {
    const { record } = setup();
    const [score, reasons] = individualRisk(record(123, { avatar: false }), settings);
    assert.equal(score, 5);
    assert.match(reasons[0], /weak/);
});

test('the spammer flag is strong, and its absence does not claim safety', () => {
    const { record } = setup();
    const [score, reasons] = individualRisk(record(123, { spammer: true }), settings);
    assert.equal(score, 60);
    assert.match(reasons[0], /not proof of fraud/);
});

test('a young account with the default avatar does not require review', () => {
    for (const ageDays of [0.1, 3]) {
        const { tracker, guild } = trackerFixture();
        const referral = addReferral(tracker, guild, 123, { ageDays, avatar: false });
        [referral.score, referral.reasons] = individualRisk(referral, settings);
        assert.ok(referral.score < REVIEW_THRESHOLD);
        assert.equal(referralCounts(tracker.data, 900).qualified, 1);
    }
});

test('multiple independent signals can still require review', () => {
    const { record, state } = setup();
    const referral = record(123, { ageDays: 0.1, avatar: false });
    referral.quarantined_username = true;
    [referral.score, referral.reasons] = individualRisk(referral, settings);
    assert.equal(referral.score, REVIEW_THRESHOLD);
    assert.equal(referralCounts(state, 900).pending_review, 1);
});

test('a name blocked by AutoMod has its own meaning', () => {
    const { record } = setup();
    const referral = record();
    referral.quarantined_username = true;
    const [score, reasons] = individualRisk(referral, settings);
    assert.equal(score, 10);
    assert.match(reasons[0], /server's AutoMod/);
});

test('a large burst of old accounts is not a young-account raid', () => {
    const { record } = setup();
    const records = Array.from({ length: 10 }, (_, index) => record(2000 + index));
    records.forEach((referral, index) => {
        referral.created_at = new Date(Date.now() - (30 + index) * 86_400_000).toISOString();
    });
    assert.deepEqual(cohortRisk(records, settings), []);
});

test('a burst needs the configured count and young-account share', () => {
    const { record } = setup();
    const records = Array.from({ length: 10 }, (_, index) => record(123, { ageDays: index + 1 }));
    assert.ok(cohortRisk(records, settings).some(reason => reason.includes('Join burst')));
    assert.ok(!cohortRisk(records.slice(0, 9), settings).some(reason => reason.includes('Join burst')));
});

test('a creation cluster is detected without relying on names', () => {
    const { record } = setup();
    const records = Array.from({ length: 5 }, () => structuredClone(record(123, { ageDays: 2 })));
    assert.ok(cohortRisk(records, settings).some(reason => reason.includes('created within one hour')));
});

test('similar names are only a group signal', () => {
    assert.equal(usernameCluster(Array(3).fill({ username: 'trainer1' })), false);
    assert.equal(usernameCluster(Array.from({ length: 4 }, (_, index) => ({ username: `trainer${index}` }))), true);
    assert.equal(usernameCluster(Array(10).fill({ username: '1234' })), false);
});

test('a qualified member counts once', () => {
    const { record, state } = setup();
    record();
    const counts = referralCounts(state, 900);
    assert.deepEqual([counts.qualified, counts.regular, counts.observed], [1, 1, 1]);
});

test('a departure removes active credit without a negative total', () => {
    const { record, state } = setup();
    record();
    state.members['123'].present = false;
    const counts = referralCounts(state, 900);
    assert.deepEqual([counts.regular, counts.left, counts.qualified], [1, 1, 0]);
});

test('an excluded member who left is not subtracted twice', () => {
    const { record, state } = setup();
    record().review = { decision: 'exclude' };
    state.members['123'].present = false;
    const counts = referralCounts(state, 900);
    assert.deepEqual([counts.regular, counts.left, counts.fake], [1, 0, 1]);
});

test('pending is not fake and does not count as regular', () => {
    const { record, state } = setup();
    record().score = 35;
    const counts = referralCounts(state, 900);
    assert.deepEqual([counts.pending, counts.fake, counts.regular], [1, 0, 0]);
});

test('completed membership screening releases credit at once', () => {
    const { record, state } = setup();
    const referral = record(123, { pending: true });
    const member = state.members['123'];
    assert.deepEqual(referralAssessment(state, member), ['pending', 'screening']);
    referral.screening_pending = false;
    assert.equal(referralAssessment(state, member)[0], 'qualified');
});

test('an old account without an avatar counts at once and an old retention setting is ignored', () => {
    const { record, state } = setup();
    const referral = record(123, { avatar: false });
    [referral.score, referral.reasons] = individualRisk(referral, settings);
    state.settings.retention_hours = 168;
    assert.equal(referral.score, 5);
    assert.equal(referralCounts(state, 900).qualified, 1);
    assert.equal(referralCounts(state, 900).pending, 0);
});

test('the review threshold is exact and a low score does not need approval', () => {
    const { record, state } = setup();
    const referral = record();
    const member = state.members['123'];
    for (const [score, expected] of [[0, 'qualified'], [5, 'qualified'], [29, 'qualified'], [30, 'pending'], [60, 'pending']]) {
        referral.score = score;
        assert.equal(referralAssessment(state, member)[0], expected, `score ${score}`);
    }
    assert.equal(REVIEW_THRESHOLD, 30);
});

test('pending counters separate review, screening and reconciliation', () => {
    const { tracker, guild, state } = setup();
    addReferral(tracker, guild, 123).score = 30;
    addReferral(tracker, guild, 124, { pending: true });
    addReferral(tracker, guild, 125);
    state.members['125'].pending_reconciliation = true;
    const counts = referralCounts(state, 900);
    assert.deepEqual([counts.pending, counts.pending_review, counts.pending_screening, counts.pending_reconciliation], [3, 1, 1, 1]);
});

test('retention is not an active setting and old values are ignored', () => {
    assert.equal(Object.hasOwn(trackerSettings({}), 'retention_hours'), false);
    assert.equal(Object.hasOwn(trackerSettings({ retention_hours: 24 }), 'retention_hours'), false);
});

test('approval cannot fill in an unknown inviter', () => {
    const { record, state } = setup();
    Object.assign(record(), { inviter_id: null, review: { decision: 'approve' } });
    assert.equal(referralAssessment(state, state.members['123'])[0], 'unknown');
});

test('an inferred link owner needs review before the referral counts', () => {
    const { record, state } = setup();
    const referral = record();
    referral.attribution = 'inferred';
    const member = state.members['123'];
    assert.equal(referralAssessment(state, member)[0], 'pending');
    referral.review = { decision: 'approve' };
    assert.equal(referralAssessment(state, member)[0], 'qualified');
});

test('an exclusion takes precedence over the inferred-link review', () => {
    const { record, state } = setup();
    Object.assign(record(), { attribution: 'inferred', review: { decision: 'exclude' } });
    assert.equal(referralAssessment(state, state.members['123'])[0], 'excluded');
});

test('an exclusion of the current join takes precedence over an old risk review', () => {
    const { record, state } = setup();
    const original = record();
    original.score = 35;
    const current = structuredClone(original);
    Object.assign(current, { id: 'another-session', review: { decision: 'exclude' } });
    state.sessions['another-session'] = current;
    state.members['123'].current_session = 'another-session';
    assert.equal(referralAssessment(state, state.members['123'])[0], 'excluded');
});

test('self-invites are excluded, but leaderboard filters keep the credit', () => {
    const { record, state } = setup();
    const referral = record();
    const member = state.members['123'];
    referral.inviter_id = '123';
    assert.equal(referralAssessment(state, member)[0], 'excluded');
    referral.inviter_id = '900';
    state.settings.excluded_members = ['900'];
    assert.equal(referralAssessment(state, member)[0], 'qualified');
    referral.inviter_roles = ['444'];
    state.settings.excluded_roles = ['444'];
    assert.equal(referralAssessment(state, member)[0], 'qualified');
    const counts = referralCounts(state, 900);
    assert.deepEqual([counts.qualified, counts.regular, counts.fake], [1, 1, 0]);
});

test('the period filter uses the original join time', () => {
    const { record, state } = setup();
    record().joined_at = new Date(Date.now() - 30 * 86_400_000).toISOString();
    assert.equal(referralCounts(state, 900, { since: new Date(Date.now() - 7 * 86_400_000) }).observed, 0);
});

test('invalid thresholds and switches are rejected', () => {
    const cases = [{ young_days: 0 }, { young_ratio: 101 }, { burst_count: 2 }, { burst_seconds: 0 },
        { leaderboard_public: 'true' }, { excluded_members: ['not-an-id'] }, { young_days: true },
        { inviter_day_count: 1 }, { inviter_week_count: 501 }, { inviter_month_count: '10' }, { inviter_cluster_count: 1 },
        { trusted_inviters: ['not-an-id'] }, { trusted_inviters: Array.from({ length: 26 }, (_, index) => String(index + 1)) },
        { detection_enabled: 'false' }, { detection_enabled: 0 }];
    for (const changes of cases) assert.throws(() => trackerSettings(changes), undefined, JSON.stringify(changes));
});

test('risk detection is on by default, and turning it off releases score holds but not other holds', () => {
    assert.equal(trackerSettings({}).detection_enabled, true);
    const { record, tracker, guild, state } = setup();
    record().score = 60;
    addReferral(tracker, guild, 124).attribution = 'inferred';
    addReferral(tracker, guild, 125, { pending: true });
    state.settings.detection_enabled = false;
    assert.equal(referralAssessment(state, state.members['123'])[0], 'qualified');
    assert.deepEqual(referralAssessment(state, state.members['124']), ['pending', 'attribution_review']);
    assert.deepEqual(referralAssessment(state, state.members['125']), ['pending', 'screening']);
    state.settings.detection_enabled = true;
    assert.deepEqual(referralAssessment(state, state.members['123']), ['pending', 'review']);
});

test('a case about rapid departures continues after midnight, and a decided case is not opened again', () => {
    const { tracker, record, state } = setup();
    const midnight = Date.UTC(2026, 10, 18);
    let userId = 200;
    // Joins that each left after five minutes.
    const departures = (count, minutes) => Array.from({ length: count }, () => {
        const joined = midnight + minutes * 60_000;
        return Object.assign(record(++userId), { joined_at: new Date(joined).toISOString(),
            left_at: new Date(joined + 300_000).toISOString() });
    });
    const casesAt = minutes => {
        tracker.evaluateRisk(settings, midnight + minutes * 60_000);
        return Object.values(state.incidents).filter(({ kind }) => kind === 'churn')
            .map(({ id, records }) => [id, records.length]);
    };
    const first = departures(10, -20);
    assert.deepEqual(casesAt(-5), [['d20261117', 10]]);
    const second = departures(1, 5);
    assert.deepEqual(casesAt(15), [['d20261117', 11]]);
    for (const item of [...first, ...second]) item.review = { decision: 'exclude' };
    departures(10, 600);
    assert.deepEqual(casesAt(620), [['d20261117', 11], ['d20261118', 21]]);
});

function patternFixture() {
    const now = new Date(Date.UTC(2026, 10, 17, 12)).getTime();
    const batchDay = now - 400 * 86_400_000;
    let count = 0;
    const referral = ({ hoursAgo = 1, ageDays = 2, created = null, decision = null, burst = false } = {}) => {
        count += 1;
        const joined = now - hoursAgo * 3_600_000;
        const record = { id: `j${count}-1`, member_id: String(count), joined_at: new Date(joined).toISOString(),
            created_at: new Date(created ?? joined - ageDays * 86_400_000).toISOString() };
        if (decision) record.review = { decision };
        if (burst) record.cohort_reasons = ['Join burst.'];
        return record;
    };
    const check = records => {
        const [reasons, flagged] = inviterPattern('900', records, settings, now);
        return [reasons, flagged.map(record => record.id)];
    };
    return { now, batchDay, referral, check };
}

test('the default inviter pattern limits follow the documented counts', () => {
    assert.deepEqual(['inviter_day_count', 'inviter_week_count', 'inviter_month_count', 'inviter_cluster_count']
        .map(key => settings[key]), [3, 5, 10, 3]);
});

test('three young referrals within a day are flagged and two are not', () => {
    const { referral, check } = patternFixture();
    const records = [referral({ hoursAgo: 1, ageDays: 1 }), referral({ hoursAgo: 9, ageDays: 3 })];
    assert.deepEqual(check(records), [[], []]);
    records.push(referral({ hoursAgo: 23, ageDays: 5 }));
    const [reasons, flagged] = check(records);
    assert.deepEqual(reasons, ['Inviter pattern: 3 of 3 referrals credited to <@900> within 24 hours used accounts younger than 7 days.']);
    assert.deepEqual(flagged, records.map(record => record.id));
});

test('the young-account share protects an inviter with mostly established accounts', () => {
    const { referral, check } = patternFixture();
    const young = [[1, 1], [2, 3], [3, 5]].map(([hoursAgo, ageDays]) => referral({ hoursAgo, ageDays }));
    const established = [[4, 400], [5, 500], [6, 600]].map(([hoursAgo, ageDays]) => referral({ hoursAgo, ageDays }));
    assert.deepEqual(check([...young, ...established]), [[], []]);
    const [reasons, flagged] = check([...young, ...established.slice(0, 2)]);
    assert.match(reasons[0], /3 of 5 referrals/);
    assert.deepEqual(flagged, young.map(record => record.id));
});

test('an account at the young age limit is not young', () => {
    const { referral, check } = patternFixture();
    const records = [[1, 7], [2, 9], [3, 11]].map(([hoursAgo, ageDays]) => referral({ hoursAgo, ageDays }));
    assert.deepEqual(check(records), [[], []]);
});

test('slow patterns are caught by the weekly and monthly periods', () => {
    const { referral, check } = patternFixture();
    const weekly = Array.from({ length: 5 }, (_, index) => referral({ hoursAgo: 30 * (index + 1) }));
    let [reasons, flagged] = check(weekly);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /5 of 5 referrals credited to <@900> within 7 days/);
    assert.equal(flagged.length, 5);
    assert.deepEqual(check(weekly.slice(0, 4)), [[], []]);
    const monthly = Array.from({ length: 10 }, (_, index) => referral({ hoursAgo: 66 * (index + 1) }));
    [reasons, flagged] = check(monthly);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /10 of 10 referrals credited to <@900> within 30 days/);
    assert.equal(flagged.length, 10);
    assert.deepEqual(check(monthly.slice(0, 9)), [[], []]);
});

test('referrals older than the longest period are ignored', () => {
    const { referral, check } = patternFixture();
    assert.deepEqual(check(Array.from({ length: 10 }, (_, step) => referral({ hoursAgo: 31 * 24 + step }))), [[], []]);
});

test('joins that staff already decided do not trigger the flag again', () => {
    const { referral, check } = patternFixture();
    const decided = [referral({ hoursAgo: 1, ageDays: 1, decision: 'approve' }), referral({ hoursAgo: 2, ageDays: 2.5, decision: 'exclude' })];
    const waiting = [referral({ hoursAgo: 3, ageDays: 4 }), referral({ hoursAgo: 4, ageDays: 5.5 })];
    assert.deepEqual(check([...decided, ...waiting]), [[], []]);
    waiting.push(referral({ hoursAgo: 5, ageDays: 6.9 }));
    const [reasons, flagged] = check([...decided, ...waiting]);
    assert.match(reasons[0], /5 of 5 referrals/);
    assert.deepEqual(flagged, waiting.map(record => record.id));
});

test('joins grouped by burst detection are left to that case', () => {
    const { referral, check } = patternFixture();
    assert.deepEqual(check([1, 2, 3].map(hoursAgo => referral({ hoursAgo, burst: true }))), [[], []]);
});

test('established accounts created within a day of each other are flagged', () => {
    const { referral, check, batchDay } = patternFixture();
    const records = [referral({ hoursAgo: 10, created: batchDay }), referral({ hoursAgo: 200, created: batchDay + 5 * 3_600_000 })];
    assert.deepEqual(check(records), [[], []]);
    records.push(referral({ hoursAgo: 500, created: batchDay + 23 * 3_600_000 }));
    const [reasons, flagged] = check(records);
    assert.deepEqual(reasons, ['Inviter pattern: 3 accounts credited to <@900> within 30 days were created within 24 hours of each other.']);
    assert.deepEqual([...flagged].sort(), records.map(record => record.id).sort());
});

test('accounts created more than a day apart are not one batch', () => {
    const { referral, check, batchDay } = patternFixture();
    const records = [0, 20, 45].map(hours => referral({ hoursAgo: 10, created: batchDay + hours * 3_600_000 }));
    assert.deepEqual(check(records), [[], []]);
});

test('a batch counts every account but flags only joins without a decision', () => {
    const { referral, check, batchDay } = patternFixture();
    const records = [1, 2, 3].map(step => referral({ hoursAgo: 10 * step, created: batchDay + step * 3_600_000,
        decision: step === 1 ? 'approve' : null }));
    assert.deepEqual(check(records), [[], []]);
    records.push(referral({ hoursAgo: 50, created: batchDay + 6 * 3_600_000 }));
    const [reasons, flagged] = check(records);
    assert.match(reasons[0], /4 accounts credited to <@900>/);
    assert.deepEqual([...flagged].sort(), records.slice(1).map(record => record.id).sort());
});

test('young accounts made together report both patterns for the same joins', () => {
    const { referral, check } = patternFixture();
    const [reasons, flagged] = check([1, 2, 3].map(hoursAgo => referral({ hoursAgo, ageDays: 2 })));
    assert.equal(reasons.length, 2);
    assert.match(reasons[0], /younger than 7 days/);
    assert.match(reasons[1], /created within 24 hours of each other/);
    assert.equal(flagged.length, 3);
});
