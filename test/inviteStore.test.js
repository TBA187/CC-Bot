// Checks durable invite storage: the JSON fallback, uncertain commits, outage recovery and the two MySQL tables.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeJsonIfChanged } = require('../utils/jsonFile.js');
const {
    INVITE_JOINS_TABLE_SQL, INVITE_TABLE_SQL, InviteStore, MySQLInviteBackend, emptyState
} = require('../features/invites/store.js');
const { mysqlDatetime, parseUtcDatetime } = require('../features/invites/dates.js');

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

const TRANSIENT = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST']);
const COLUMNS = ['guild_id', 'join_id', 'member_id', 'inviter_id', 'invite_code', 'attribution', 'joined_at', 'left_at',
    'risk_score', 'record_json'];

function databaseError(code, message = code) {
    return Object.assign(new Error(message), { code });
}

function fakeDb(extra = {}) {
    return {
        hasRequiredConfig: true,
        isTransientDbError: error => TRANSIENT.has(error?.code),
        isDatabaseUnavailableError: error => TRANSIENT.has(error?.code),
        getErrorCode: error => error?.code ?? 'UNKNOWN',
        ...extra
    };
}

class FakeBackend {
    constructor() {
        this.remote = null;
        this.fail = false;
        this.failAfterCommit = false;
        this.writes = 0;
    }

    async load() {
        if (this.fail) throw databaseError('ECONNREFUSED', 'offline');
        return structuredClone(this.remote);
    }

    async save(guildId, state) {
        this.writes += 1;
        if (this.fail) throw databaseError('ECONNREFUSED', 'offline');
        this.remote = structuredClone(state);
        if (this.failAfterCommit) throw databaseError('PROTOCOL_CONNECTION_LOST', 'connection lost after commit');
    }

    close() {}
}

function temporaryFile(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'invite-store-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return { directory, filePath: path.join(directory, 'invites.json') };
}

function storeFixture(t, { storageMode = 'mysql' } = {}) {
    const { directory, filePath } = temporaryFile(t);
    const backend = new FakeBackend();
    const consoleObject = recordingConsole();
    const db = fakeDb();
    const make = (options = {}) => new InviteStore({ filePath, db, storageMode, guildId: '111', consoleObject,
        backendFactory: () => backend, ...options });
    const readFile = () => JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return { directory, filePath, backend, consoleObject, db, make, readFile };
}

test('a healthy write is confirmed and clears the local payload', async t => {
    const { make, backend, readFile } = storeFixture(t);
    const store = make();
    const state = await store.load();
    state.members['123'] = { present: true };
    await store.save(state);
    const mirror = readFile();
    assert.equal(mirror.pending_mysql, false);
    assert.deepEqual(mirror.state, {});
    assert.deepEqual(backend.remote, state);
    assert.equal(store.available, true);
});

test('snapshot-only changes stay in memory until another change is saved', async t => {
    const { make, backend, filePath } = storeFixture(t);
    const store = make();
    const state = await store.load();
    state.members['123'] = { present: true };
    await store.save(state);
    const writes = backend.writes, mirror = fs.readFileSync(filePath, 'utf8');
    const routine = structuredClone(state);
    routine.snapshot = { abc: { code: 'abc', uses: 4 } };
    routine.snapshot_at = '2026-11-27T10:00:00.000Z';
    const returned = await store.save(routine);
    assert.deepEqual(returned, routine);
    assert.equal(backend.writes, writes);
    assert.equal(fs.readFileSync(filePath, 'utf8'), mirror);
    assert.equal(Object.hasOwn(backend.remote.snapshot, 'abc'), false);
    const changed = structuredClone(returned);
    changed.members['456'] = { present: true };
    await store.save(changed);
    assert.equal(backend.writes, writes + 1);
    assert.deepEqual(backend.remote, changed);
});

test('a clean MySQL start clears an old full fallback', async t => {
    const { make, backend, filePath, readFile } = storeFixture(t);
    const old = emptyState();
    old.history_complete = true;
    old.members['123'] = { present: true };
    backend.remote = structuredClone(old);
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, state: old, pending_mysql: false }));
    const store = make();
    assert.deepEqual(await store.load(), old);
    assert.deepEqual(readFile().state, {});
    assert.ok(fs.statSync(filePath).size < 200);
    assert.deepEqual(backend.remote, old);
});

test('an outage keeps the full state until recovery confirms the write', async t => {
    const { make, backend, readFile } = storeFixture(t);
    const store = make();
    const state = await store.load();
    state.members['123'] = { present: true };
    backend.fail = true;
    await store.save(state);
    const fallback = readFile();
    assert.equal(fallback.pending_mysql, true);
    assert.deepEqual(fallback.state, state);
    backend.fail = false;
    store.retryAt = 0;
    assert.deepEqual(await store.load(), state);
    assert.deepEqual(backend.remote, state);
    assert.deepEqual(readFile().state, {});
});

test('a restart without saved history waits for database recovery', async t => {
    const { make, backend, readFile } = storeFixture(t);
    const store = make();
    const state = await store.load();
    state.members['123'] = { present: true, referral_id: 'old' };
    state.sessions.old = { id: 'old' };
    await store.save(state);
    backend.fail = true;
    const restarted = make();
    const offline = await restarted.load();
    assert.equal(offline.history_complete, false);
    offline.sessions.new = { id: 'new' };
    await restarted.save(offline);
    backend.fail = false;
    restarted.retryAt = 0;
    const recovered = await restarted.load();
    assert.deepEqual(Object.keys(recovered.sessions).sort(), ['new', 'old']);
    assert.equal(recovered.history_complete, true);
    assert.deepEqual(readFile().state, {});
});

test('a failed cleanup keeps a replayable file after the database commit', async t => {
    const { make, backend, readFile } = storeFixture(t);
    const failingClear = (filePath, tempPath, value) => {
        if (!Object.keys(value.state).length) throw Object.assign(new Error('could not clear fallback'), { code: 'EIO' });
        return writeJsonIfChanged(filePath, tempPath, value);
    };
    const store = make();
    const state = await store.load();
    state.members['123'] = { present: true };
    store.writeJson = failingClear;
    await store.save(state);
    const fallback = readFile();
    assert.equal(fallback.pending_mysql, true);
    assert.deepEqual(fallback.state, backend.remote);
    const restarted = make();
    assert.deepEqual(await restarted.load(), state);
    assert.equal(restarted.pendingMysql, false);
    assert.deepEqual(readFile().state, {});
});

test('the pending flag is durable before the database write', async t => {
    const { make, backend, readFile } = storeFixture(t);
    const store = make();
    const state = await store.load();
    const original = backend.save.bind(backend);
    backend.save = async (guildId, value) => {
        assert.equal(readFile().pending_mysql, true);
        return original(guildId, value);
    };
    state.settings = { young_days: 12 };
    await store.save(state);
});

test('a write made during an outage survives a restart and replays', async t => {
    const { make, backend } = storeFixture(t);
    const store = make();
    const state = await store.load();
    backend.fail = true;
    state.sessions['join-1'] = { member_id: '123' };
    await store.save(state);
    assert.equal(store.pendingMysql, true);
    const restarted = make();
    backend.fail = false;
    const recovered = await restarted.load();
    assert.ok(Object.hasOwn(recovered.sessions, 'join-1'));
    assert.equal(restarted.pendingMysql, false);
    assert.deepEqual(backend.remote, recovered);
});

test('replaying an uncertain commit does not duplicate joins', async t => {
    const { make, backend } = storeFixture(t);
    const store = make();
    const state = await store.load();
    state.sessions['stable-id'] = { member_id: '123' };
    backend.failAfterCommit = true;
    await store.save(state);
    assert.equal(store.pendingMysql, true);
    backend.failAfterCommit = false;
    await make().load();
    assert.deepEqual(Object.keys(backend.remote.sessions), ['stable-id']);
});

test('a healthy restart reads the database instead of a stale fallback', async t => {
    const { make, backend } = storeFixture(t);
    const store = make();
    const state = await store.load();
    state.settings = { young_days: 4 };
    await store.save(state);
    backend.remote.settings = { young_days: 9 };
    assert.equal((await make().load()).settings.young_days, 9);
});

test('starting offline without a fallback keeps history incomplete', async t => {
    const { make, backend } = storeFixture(t);
    backend.fail = true;
    assert.equal((await make().load()).history_complete, false);
});

test('recovery merges unavailable database history before the replay', async t => {
    const { make, backend } = storeFixture(t);
    const remote = emptyState();
    Object.assign(remote, { history_complete: true, baseline_at: '2025-01-01T00:00:00.000Z' });
    remote.sessions.old = { id: 'old' };
    const creditHistory = [{ at: '2025-01-01T00:00:00.000Z', inviter_id: '900' }];
    remote.members['123'] = { referral_id: 'old', baseline: false, credit_history: creditHistory };
    backend.remote = remote;
    backend.fail = true;
    const store = make();
    const state = await store.load();
    state.members['123'] = { present: true, baseline: true, credit_history: [] };
    state.sessions.new = { id: 'new' };
    state.settings = { young_days: 8 };
    await store.save(state);
    backend.fail = false;
    store.retryAt = 0;
    const merged = await store.load();
    assert.deepEqual(Object.keys(merged.sessions).sort(), ['new', 'old']);
    assert.equal(merged.members['123'].referral_id, 'old');
    assert.deepEqual(merged.members['123'].credit_history, creditHistory);
    assert.equal(merged.members['123'].pending_reconciliation, true);
    assert.equal(merged.history_complete, true);
    assert.deepEqual(backend.remote, merged);
});

test('a lost connection is one log line and the recovery is logged once', async t => {
    const { make, backend, consoleObject } = storeFixture(t);
    let now = 1_000_000;
    const lost = databaseError('PROTOCOL_CONNECTION_LOST', 'Lost connection to MySQL server during query');
    const originalLoad = backend.load.bind(backend);
    backend.load = async () => {
        throw lost;
    };
    const store = make({ monotonic: () => now });
    await store.load();
    assert.equal(store.available, false);
    // A failed retry later in the same outage is not logged again.
    now += 15_000;
    await store.load();
    backend.load = originalLoad;
    now += 30_000;
    await store.load();
    await store.load();
    assert.equal(store.available, true);
    assert.equal(consoleObject.warn.calls.length, 1);
    assert.deepEqual(consoleObject.warn.calls[0], ['[CC LOG] Invite MySQL storage unavailable; the local fallback retains '
        + 'pending work. Retrying in 15 seconds: PROTOCOL_CONNECTION_LOST']);
    assert.deepEqual(consoleObject.log.calls, [['[CC LOG] Invite MySQL storage restored.']]);
});

test('unexpected storage errors keep their stack in the warning', async t => {
    const { make, backend, consoleObject } = storeFixture(t);
    backend.remote = { version: 2 };
    const store = make();
    await store.load();
    assert.equal(store.available, false);
    assert.ok(consoleObject.warn.calls[0][1] instanceof Error);
    assert.deepEqual(consoleObject.log.calls, []);
});

test('a database failure during shutdown is not reported as an outage', async t => {
    const { make, backend, consoleObject, db } = storeFixture(t);
    backend.load = async () => {
        throw Object.assign(new Error('Bot startup or background work was canceled for shutdown.'), { code: 'BOT_SHUTTING_DOWN' });
    };
    db.isClosed = true;
    await make().load();
    assert.deepEqual(consoleObject.warn.calls, []);
});

test('JSON mode never contacts MySQL', async t => {
    const { filePath, readFile } = storeFixture(t);
    const factory = () => assert.fail('No database calls expected');
    const store = new InviteStore({ filePath, db: fakeDb(), storageMode: 'json', guildId: '111', backendFactory: factory });
    const state = await store.load();
    state.settings = { young_days: 3 };
    await store.save(state);
    assert.equal(state.history_complete, true);
    assert.equal(readFile().pending_mysql, false);
    assert.equal(readFile().state.settings.young_days, 3);
});

test('an invalid nested state is preserved', async t => {
    const { make, filePath } = storeFixture(t);
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, state: { members: [] }, pending_mysql: true }));
    const before = fs.readFileSync(filePath);
    assert.throws(() => make(), /Invalid invite state/);
    assert.deepEqual(fs.readFileSync(filePath), before);
});

test('an unreadable fallback pauses recovery and stays in place with a preserved copy', async t => {
    const { make, filePath, directory } = storeFixture(t);
    const copies = () => fs.readdirSync(directory).filter(name => name.startsWith('invites.json.corrupt-'));
    for (const content of ['{broken', JSON.stringify({ version: 1, state: [], pending_mysql: true }),
        JSON.stringify({ version: 1, state: {} })]) {
        for (const name of copies()) fs.unlinkSync(path.join(directory, name));
        fs.writeFileSync(filePath, content);
        assert.throws(() => make(), error => error.code === 'JSON_STORE_CORRUPT', content);
        assert.equal(fs.readFileSync(filePath, 'utf8'), content);
        assert.deepEqual(copies().map(name => fs.readFileSync(path.join(directory, name), 'utf8')), [content]);
    }
});

test('a failed local write prevents the database write', async t => {
    const { make, backend } = storeFixture(t);
    const store = make();
    const state = await store.load();
    state.settings.young_days = 11;
    store.writeJson = () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    };
    await assert.rejects(store.save(state), /disk full/);
    assert.equal(backend.writes, 0);
});

test('a failed local save restores memory and keeps existing pending work', async t => {
    for (const storageMode of ['json', 'mysql']) {
        const { make, backend, filePath } = storeFixture(t, { storageMode });
        backend.fail = storageMode === 'mysql';
        const store = make();
        const state = await store.load();
        state.settings.young_days = 5;
        await store.save(state);
        const previous = structuredClone(store.state);
        const pending = store.pendingMysql;
        const disk = fs.readFileSync(filePath);
        const writes = backend.writes;
        const changed = structuredClone(previous);
        changed.settings.young_days = 11;
        store.writeJson = () => {
            throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        };
        await assert.rejects(store.save(changed), /disk full/);
        assert.deepEqual(store.state, previous, storageMode);
        assert.equal(store.pendingMysql, pending);
        assert.deepEqual(fs.readFileSync(filePath), disk);
        assert.equal(backend.writes, writes);
    }
});

test('an unchanged state does not write the database again', async t => {
    const { make, backend } = storeFixture(t);
    const store = make();
    const state = await store.load();
    state.settings.young_days = 11;
    await store.save(state);
    const writes = backend.writes;
    await store.save(state);
    assert.equal(backend.writes, writes);
});

test('mysql mode requires database settings', async t => {
    const { filePath } = storeFixture(t);
    assert.throws(() => new InviteStore({ filePath, db: fakeDb({ hasRequiredConfig: false }), storageMode: 'mysql', guildId: '111' }),
        /configured DB settings when STORAGE_MODE=mysql/);
});

test('the runtime schema matches the setup SQL file', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'sql', 'create_invite_tracking_tables.sql'), 'utf8');
    const statements = sql.split(';').filter(statement => statement.trim()).map(statement => statement.split(/\s+/).join(' ').trim());
    assert.deepEqual(statements, [INVITE_TABLE_SQL, INVITE_JOINS_TABLE_SQL].map(statement => statement.split(/\s+/).join(' ').trim()));
});

// Models transaction boundaries and interrupted commits without a database.
class TransactionalConnection {
    constructor() {
        this.tracking = new Map();
        this.joins = new Map();
        this.working = null;
        this.calls = [];
        this.joinWrites = 0;
        this.rollbacks = 0;
        this.released = 0;
        this.failTracking = false;
        this.failJoins = false;
        this.commitError = null;
    }

    async beginTransaction() {
        this.working = structuredClone({ tracking: this.tracking, joins: this.joins });
    }

    async commit() {
        ({ tracking: this.tracking, joins: this.joins } = structuredClone(this.working));
        this.working = null;
        if (this.commitError) {
            const error = this.commitError;
            this.commitError = null;
            throw error;
        }
    }

    async rollback() {
        this.rollbacks += 1;
        this.working = null;
    }

    release() {
        this.released += 1;
    }

    async query(sql, params = []) {
        const statement = sql.split(/\s+/).join(' ').trim();
        this.calls.push([statement, structuredClone(params)]);
        if (statement.startsWith('CREATE TABLE')) return [[]];
        const { tracking, joins } = this.working;
        if (statement.startsWith('SELECT state_json')) {
            return [tracking.has(params[0]) ? [{ state_json: JSON.stringify(tracking.get(params[0])) }] : []];
        }
        if (statement.startsWith('SELECT join_id')) {
            const rows = [...joins.values()].filter(row => row.guild_id === params[0])
                .sort((a, b) => (a.joined_at < b.joined_at ? -1 : a.joined_at > b.joined_at ? 1 : a.join_id < b.join_id ? -1 : 1))
                .map(row => ({ join_id: row.join_id, member_id: row.member_id, inviter_id: row.inviter_id, invite_code: row.invite_code,
                    attribution: row.attribution, joined_at_utc: row.joined_at, left_at_utc: row.left_at,
                    risk_score: row.risk_score, record_json: row.record_json }));
            return [rows];
        }
        if (statement.startsWith('INSERT INTO cc_invite_joins')) {
            for (let index = 0; index < params.length; index += COLUMNS.length) {
                const row = Object.fromEntries(COLUMNS.map((column, offset) => [column, params[index + offset]]));
                joins.set(`${row.guild_id}:${row.join_id}`, row);
                this.joinWrites += 1;
                if (this.failJoins) throw new Error('simulated interrupted join batch');
            }
            return [{}];
        }
        if (statement.startsWith('INSERT INTO cc_invite_tracking')) {
            if (this.failTracking) throw new Error('simulated tracking write failure');
            tracking.set(params[0], JSON.parse(params[1]));
            return [{}];
        }
        throw new Error(`Unexpected SQL: ${statement}`);
    }
}

function sqlFixture() {
    const connection = new TransactionalConnection();
    const db = fakeDb({ getConnection: async () => connection });
    const backend = new MySQLInviteBackend({ db });
    const state = emptyState();
    state.history_complete = true;
    state.members['123'] = { present: true, referral_id: 'join-1', current_session: 'join-1' };
    state.sessions['join-1'] = {
        id: 'join-1', member_id: '123', inviter_id: '900', invite_code: 'abc', attribution: 'matched',
        joined_at: '2026-10-25T00:00:00.000Z', left_at: null, username: "trainer'123", score: 35, bot: false,
        evidence: { candidates: [{ code: 'abc', delta: 1 }] },
        review_history: [{ decision: 'approve', reason: 'Reviewed account evidence', actor_id: '777' }]
    };
    state.configuration_history = { 'config-1': { changes: { young_days: 5 }, actor_id: '777' } };
    state.leaderboards = { 'stable-board': { channel_id: '222', message_id: '555', publication_id: 'stable-board' } };
    const trackingWrites = () => connection.calls.filter(([statement]) => statement.startsWith('INSERT INTO cc_invite_tracking')).length;
    return { connection, db, backend, state, trackingWrites };
}

test('startup creates exactly the two invite tables', async () => {
    const { connection, backend } = sqlFixture();
    await backend.ready();
    assert.equal(connection.calls.length, 2);
    assert.match(connection.calls[0][0], /cc_invite_tracking/);
    assert.match(connection.calls[1][0], /cc_invite_joins/);
    await backend.ready();
    assert.equal(connection.calls.length, 2);
});

test('each join has its own row and the review history is stored separately', async () => {
    const { connection, backend, state } = sqlFixture();
    const second = structuredClone(state.sessions['join-1']);
    Object.assign(second, { id: 'join-2', member_id: '124', inviter_id: null, invite_code: null, attribution: 'unknown', review_history: [] });
    state.sessions['join-2'] = second;
    const before = structuredClone(state);
    await backend.save('111', state);
    assert.deepEqual(state, before);
    assert.deepEqual([...connection.joins.keys()].sort(), ['111:join-1', '111:join-2']);
    const row = connection.joins.get('111:join-1');
    assert.deepEqual([row.member_id, row.inviter_id, row.invite_code, row.risk_score], ['123', '900', 'abc', 35]);
    assert.equal(connection.joins.get('111:join-2').inviter_id, null);
    const details = JSON.parse(row.record_json);
    assert.deepEqual(details.evidence, before.sessions['join-1'].evidence);
    assert.equal(Object.hasOwn(details, 'review_history'), false);
    const tracking = connection.tracking.get('111');
    assert.equal(Object.hasOwn(tracking, 'sessions'), false);
    assert.deepEqual(tracking.join_review_history['join-1'], before.sessions['join-1'].review_history);
    assert.deepEqual(tracking.configuration_history, before.configuration_history);
    assert.deepEqual(tracking.leaderboards, before.leaderboards);
});

test('a round trip through both tables restores the complete state and history', async () => {
    const { backend, state } = sqlFixture();
    state.members['123'].credit_history = [
        { at: '2026-10-25T00:00:00.000Z', inviter_id: '900' },
        { at: '2026-10-26T00:00:00.000Z', inviter_id: null },
        { at: '2026-10-27T00:00:00.000Z', inviter_id: '900' }
    ];
    await backend.save('111', state);
    assert.deepEqual(await backend.load('111'), state);
});

test('database datetime text is read as UTC, whatever the process time zone', async t => {
    const { connection, backend, state } = sqlFixture();
    const zone = process.env.TZ;
    t.after(() => {
        if (zone === undefined) delete process.env.TZ;
        else process.env.TZ = zone;
    });
    process.env.TZ = 'Europe/Berlin';
    await backend.save('111', state);
    Object.assign(connection.joins.get('111:join-1'), { joined_at: '2026-10-25 00:00:00', left_at: '2026-10-25 01:00:00.000000' });
    const record = (await backend.load('111')).sessions['join-1'];
    assert.equal(record.joined_at, '2026-10-25T00:00:00.000Z');
    assert.equal(record.left_at, '2026-10-25T01:00:00.000Z');
    assert.equal(mysqlDatetime('2026-06-01T12:00:00.000Z'), '2026-06-01 12:00:00.000000');
    assert.equal(parseUtcDatetime('2026-06-01 12:00:00.000000').toISOString(), '2026-06-01T12:00:00.000Z');
});

test('timestamp offsets are converted to UTC before the SQL write', async () => {
    const { connection, backend, state } = sqlFixture();
    Object.assign(state.sessions['join-1'], { joined_at: '2026-10-25T03:30:00+02:00', left_at: '2026-10-25T04:00:00+02:00' });
    await backend.save('111', state);
    const row = connection.joins.get('111:join-1');
    assert.equal(row.joined_at, '2026-10-25 01:30:00.000000');
    assert.equal(row.left_at, '2026-10-25 02:00:00.000000');
});

test('Discord IDs stay exact strings in both tables', async () => {
    const { connection, backend, state } = sqlFixture();
    const memberId = '1148499020038295582', inviterId = '1180559376499617852';
    state.members[memberId] = { present: true, referral_id: 'join-big', current_session: 'join-big' };
    state.sessions['join-big'] = { ...structuredClone(state.sessions['join-1']), id: 'join-big', member_id: memberId,
        inviter_id: inviterId, review_history: [] };
    await backend.save('1148499020038295582', state);
    const row = connection.joins.get('1148499020038295582:join-big');
    assert.deepEqual([row.guild_id, row.member_id, row.inviter_id], ['1148499020038295582', memberId, inviterId]);
    const loaded = await backend.load('1148499020038295582');
    assert.deepEqual([loaded.sessions['join-big'].member_id, loaded.sessions['join-big'].inviter_id], [memberId, inviterId]);
});

test('the retired single-document format is rejected without conversion', async () => {
    const { connection, backend, state, trackingWrites } = sqlFixture();
    connection.tracking.set('111', structuredClone(state));
    const before = structuredClone(connection.tracking);
    await assert.rejects(backend.load('111'), /Unsupported/);
    assert.deepEqual(connection.tracking, before);
    assert.equal(connection.joins.size, 0);
    assert.equal(trackingWrites(), 0);
});

test('loading the current format does not write or migrate database rows', async () => {
    const { connection, backend, state, trackingWrites } = sqlFixture();
    await backend.save('111', state);
    const writes = trackingWrites(), joinWrites = connection.joinWrites;
    assert.deepEqual(await backend.load('111'), state);
    assert.equal(trackingWrites(), writes);
    assert.equal(connection.joinWrites, joinWrites);
});

test('an interrupted join batch rolls back both tables', async () => {
    const { connection, backend, state } = sqlFixture();
    connection.failJoins = true;
    await assert.rejects(backend.save('111', state));
    assert.deepEqual([connection.tracking.size, connection.joins.size], [0, 0]);
    assert.equal(backend.savedRows.size, 0);
});

test('a transient commit failure reconnects and replays stable join IDs', async () => {
    const { connection, backend, state, trackingWrites } = sqlFixture();
    connection.commitError = databaseError('PROTOCOL_CONNECTION_LOST', 'Lost connection after commit');
    await backend.save('111', state);
    assert.deepEqual(await backend.load('111'), state);
    assert.equal(connection.joins.size, 1);
    assert.equal(connection.tracking.get('111').join_review_history['join-1'].length, 1);
    assert.equal(trackingWrites(), 2);
    assert.equal(connection.released, 3);
});

test('a settings-only change does not rewrite unchanged join rows', async () => {
    const { connection, backend, state } = sqlFixture();
    await backend.save('111', state);
    state.settings.young_days = 8;
    await backend.save('111', state);
    assert.equal(connection.joinWrites, 1);
    assert.equal(connection.tracking.get('111').settings.young_days, 8);
});

test('corrections and departures update the existing join row', async () => {
    const { connection, backend, state } = sqlFixture();
    await backend.save('111', state);
    const record = state.sessions['join-1'];
    Object.assign(record, { inviter_id: '901', attribution: 'staff_corrected', invite_code: null,
        left_at: '2026-10-25T01:00:00.000Z', score: 60 });
    record.review_history.push({ decision: 'correct', previous_inviter_id: '900', reason: 'Verified inviter' });
    await backend.save('111', state);
    assert.equal(connection.joins.size, 1);
    assert.equal(connection.joins.get('111:join-1').inviter_id, '901');
    assert.equal(connection.joins.get('111:join-1').risk_score, 60);
    assert.deepEqual(await backend.load('111'), state);
});

test('rejoins can have separate rows for the same member', async () => {
    const { connection, backend, state } = sqlFixture();
    const record = structuredClone(state.sessions['join-1']);
    Object.assign(record, { id: 'join-2', joined_at: '2026-10-26T00:00:00.000Z', review_history: [] });
    state.sessions['join-2'] = record;
    await backend.save('111', state);
    assert.equal(connection.joins.size, 2);
    assert.deepEqual([...new Set([...connection.joins.values()].map(row => row.member_id))], ['123']);
});

test('a failed save does not advance the changed-row cache', async () => {
    const { connection, backend, state } = sqlFixture();
    await backend.save('111', state);
    const previousCache = structuredClone(backend.savedRows);
    state.sessions['join-1'].score = 60;
    connection.failTracking = true;
    await assert.rejects(backend.save('111', state));
    assert.deepEqual(backend.savedRows, previousCache);
    assert.equal(connection.joins.get('111:join-1').risk_score, 35);
    connection.failTracking = false;
    await backend.save('111', state);
    assert.equal(connection.joins.get('111:join-1').risk_score, 60);
});

test('server reads and primary keys keep identical join IDs apart', async () => {
    const { connection, backend, state } = sqlFixture();
    await backend.save('111', state);
    const another = structuredClone(state);
    another.sessions['join-1'].inviter_id = '901';
    await backend.save('222', another);
    assert.deepEqual(await backend.load('111'), state);
    assert.deepEqual(await backend.load('222'), another);
    assert.equal(connection.joins.size, 2);
});

test('an invalid join timestamp fails before any database write', async () => {
    const { connection, backend, state } = sqlFixture();
    state.sessions['join-1'].joined_at = 'not a date';
    await assert.rejects(backend.save('111', state), /timestamp/);
    assert.deepEqual(connection.calls, []);
});

test('join text values are parameters instead of being written into the SQL', async () => {
    const { connection, backend, state } = sqlFixture();
    const dangerous = "abc'); DROP TABLE cc_invite_joins; --";
    state.sessions['join-1'].invite_code = dangerous;
    state.value = "a'quoted value";
    await backend.save('111', state);
    assert.ok(!connection.calls.some(([statement]) => statement.includes(dangerous) || statement.includes("a'quoted")));
    assert.equal(connection.joins.get('111:join-1').invite_code, dangerous);
    const trackingCall = connection.calls.find(([statement]) => statement.startsWith('INSERT INTO cc_invite_tracking'));
    assert.equal(trackingCall[1][0], '111');
    assert.equal(JSON.parse(trackingCall[1][1]).value, "a'quoted value");
});

test('an unsupported storage version is preserved without writes', async () => {
    const { connection, backend, state } = sqlFixture();
    connection.tracking.set('111', { ...structuredClone(state), storage_version: 3 });
    const before = structuredClone(connection.tracking);
    await assert.rejects(backend.load('111'), /Unsupported/);
    assert.deepEqual(connection.tracking, before);
    assert.equal(connection.joins.size, 0);
});

test('missing join rows are reported without overwriting the tracking history', async () => {
    const { connection, backend, state } = sqlFixture();
    await backend.save('111', state);
    connection.joins.clear();
    const before = structuredClone(connection.tracking);
    await assert.rejects(backend.load('111'), /incomplete/);
    assert.deepEqual(connection.tracking, before);
});

test('join rows without tracking state are preserved instead of starting a new empty state', async () => {
    const { connection, backend, state } = sqlFixture();
    await backend.save('111', state);
    connection.tracking.clear();
    const before = structuredClone(connection.joins);
    await assert.rejects(backend.load('111'), /without tracking state/);
    assert.deepEqual(connection.joins, before);
});

test('database operations never delete or drop invite history', async () => {
    const { connection, backend, state } = sqlFixture();
    await backend.save('111', state);
    await backend.load('111');
    assert.ok(!connection.calls.some(([statement]) => /^(DELETE|DROP|TRUNCATE)/u.test(statement)));
});

test('a pending write to both tables survives a restart and replays from JSON', async t => {
    const { connection, db, backend, state } = sqlFixture();
    const { filePath } = temporaryFile(t);
    const make = () => new InviteStore({ filePath, db, storageMode: 'mysql', guildId: '111', consoleObject: recordingConsole(),
        backendFactory: () => backend });
    const store = make();
    await store.load();
    connection.failTracking = true;
    await store.save(state);
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).pending_mysql, true);
    assert.equal(connection.joins.size, 0);
    connection.failTracking = false;
    const restarted = make();
    assert.deepEqual(await restarted.load(), state);
    assert.equal(restarted.pendingMysql, false);
    assert.deepEqual(await backend.load('111'), state);
});

test('an uncertain commit to both tables replays without duplicate rows or reviews', async t => {
    const { connection, db, backend, state } = sqlFixture();
    const { filePath } = temporaryFile(t);
    const make = () => new InviteStore({ filePath, db, storageMode: 'mysql', guildId: '111', consoleObject: recordingConsole(),
        backendFactory: () => backend });
    const store = make();
    await store.load();
    connection.commitError = new Error('commit response unavailable');
    await store.save(state);
    assert.equal(store.pendingMysql, true);
    assert.equal(connection.joins.size, 1);
    const restarted = make();
    assert.deepEqual(await restarted.load(), state);
    assert.equal(restarted.pendingMysql, false);
    assert.equal(connection.joins.size, 1);
    assert.equal(connection.tracking.get('111').join_review_history['join-1'].length, 1);
});
