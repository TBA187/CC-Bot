// Persist invite tracking in MySQL with a durable JSON file that keeps pending writes through outages.
'use strict';

const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const { readJsonObject, writeJsonIfChanged } = require('../../utils/jsonFile.js');
const { mysqlDatetime, parseUtcDatetime } = require('./dates.js');
const { AsyncLock, isPlainObject, isShutdownError, stableStringify } = require('./helpers.js');

const INVITE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS cc_invite_tracking (
    guild_id VARCHAR(32) NOT NULL,
    state_json JSON NOT NULL,
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (guild_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
const INVITE_JOINS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS cc_invite_joins (
    guild_id VARCHAR(32) NOT NULL,
    join_id VARCHAR(64) NOT NULL,
    member_id VARCHAR(32) NOT NULL,
    inviter_id VARCHAR(32) NULL,
    invite_code VARCHAR(255) NULL,
    attribution VARCHAR(32) NOT NULL,
    joined_at DATETIME(6) NOT NULL,
    left_at DATETIME(6) NULL,
    risk_score SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    record_json JSON NOT NULL,
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (guild_id, join_id),
    KEY idx_invite_joins_member (guild_id, member_id, joined_at),
    KEY idx_invite_joins_inviter (guild_id, inviter_id, joined_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
const JOIN_RECORD_COLUMNS = new Set(['id', 'member_id', 'inviter_id', 'invite_code', 'attribution',
    'joined_at', 'left_at', 'score', 'review_history']);
// Invite-use counts, read from Discord after joins and reconnects and otherwise every 15 minutes. The tracker records a
// fresh baseline after every restart before it uses them, so a change to these keys alone does not need to reach storage.
const SNAPSHOT_KEYS = new Set(['snapshot', 'snapshot_at']);
const JOIN_BATCH_SIZE = 200;
const UTC_TEXT = "'%Y-%m-%d %H:%i:%s.%f'";

function withoutSnapshot(state) {
    return Object.fromEntries(Object.entries(state).filter(([key]) => !SNAPSHOT_KEYS.has(key)));
}

function emptyState() {
    return {
        version: 1, members: {}, sessions: {}, incidents: {}, settings: {},
        snapshot: {}, snapshot_at: null, baseline_at: null, history_complete: false
    };
}

// Retains database history when the bot first started offline without a fallback.
function mergeRecoveredState(remote, local) {
    const merged = { ...emptyState(), ...structuredClone(remote), ...structuredClone(local) };
    for (const key of ['sessions', 'incidents', 'settings', 'configuration_history', 'ended_leaderboards']) {
        merged[key] = { ...structuredClone(remote[key] ?? {}), ...structuredClone(local[key] ?? {}) };
    }
    merged.members = structuredClone(remote.members ?? {});
    for (const [memberId, member] of Object.entries(local.members ?? {})) {
        const previous = Object.hasOwn(merged.members, memberId) ? merged.members[memberId] : {};
        const combined = { ...previous, ...structuredClone(member) };
        if (previous.referral_id) {
            combined.referral_id = previous.referral_id;
            combined.baseline = previous.baseline ?? false;
            if (member.referral_id !== previous.referral_id) {
                delete combined.credit_history;
                if (Object.hasOwn(previous, 'credit_history')) combined.credit_history = structuredClone(previous.credit_history);
            }
        }
        if (member.present) combined.pending_reconciliation = true;
        merged.members[memberId] = combined;
    }
    merged.baseline_at = remote.baseline_at || local.baseline_at || null;
    merged.history_complete = true;
    return merged;
}

function validateState(state) {
    if (!isPlainObject(state) || (Object.hasOwn(state, 'version') ? state.version : 1) !== 1) {
        throw new Error('Unsupported invite tracking state; preserve the fallback for recovery.');
    }
    for (const key of ['members', 'sessions', 'incidents', 'settings', 'snapshot']) {
        if (Object.hasOwn(state, key) && !isPlainObject(state[key])) {
            throw new Error(`Invalid invite state field: ${key}. Preserve the fallback for recovery.`);
        }
    }
    for (const key of ['members', 'sessions', 'incidents', 'snapshot']) {
        if (Object.values(state[key] ?? {}).some(record => !isPlainObject(record))) {
            throw new Error(`Invalid invite record in ${key}. Preserve the fallback for recovery.`);
        }
    }
}

function jsonObject(value) {
    const text = Buffer.isBuffer(value) ? value.toString('utf8') : value;
    const parsed = typeof text === 'string' ? JSON.parse(text) : structuredClone(text);
    if (!isPlainObject(parsed)) throw new Error('Invalid invite database document. Preserve the database and local fallback for recovery.');
    return parsed;
}

function joinValues(guildId, joinId, record) {
    if ((record.id ?? joinId) !== joinId || !parseUtcDatetime(record.joined_at)) {
        throw new Error('Invalid invite join identity or timestamp. Preserve the local fallback for recovery.');
    }
    if (record.left_at && !parseUtcDatetime(record.left_at)) {
        throw new Error('Invalid invite departure timestamp. Preserve the local fallback for recovery.');
    }
    if (!/^\d+$/.test(String(record.member_id ?? '')) || (record.inviter_id && !/^\d+$/.test(String(record.inviter_id)))) {
        throw new Error('Invalid invite member or inviter ID. Preserve the local fallback for recovery.');
    }
    const details = Object.fromEntries(Object.entries(record).filter(([key]) => !JOIN_RECORD_COLUMNS.has(key)));
    return [String(guildId), joinId, String(record.member_id), record.inviter_id ? String(record.inviter_id) : null,
        record.invite_code ?? null, record.attribution, mysqlDatetime(record.joined_at),
        record.left_at ? mysqlDatetime(record.left_at) : null, Math.trunc(Number(record.score ?? 0)),
        stableStringify(details)];
}

class MySQLInviteBackend {
    constructor({ db }) {
        this.db = db;
        this.savedRows = new Map();
        this.tablesReady = false;
    }

    // A transaction interrupted by a lost connection runs once more on a new connection; every write is an upsert
    // keyed by stable IDs, so repeating one that the server had already committed changes nothing.
    async run(operation) {
        for (let attempt = 0; ; attempt++) {
            const connection = await this.db.getConnection();
            try {
                return await operation(connection);
            } catch (error) {
                if (attempt >= 1 || !this.db.isTransientDbError?.(error)) throw error;
            } finally {
                connection.release?.();
            }
        }
    }

    async transaction(work) {
        return this.run(async connection => {
            await connection.beginTransaction();
            try {
                const result = await work(connection);
                await connection.commit();
                return result;
            } catch (error) {
                await Promise.resolve().then(() => connection.rollback()).catch(() => {});
                throw error;
            }
        });
    }

    async ready() {
        if (this.tablesReady) return;
        await this.run(async connection => {
            await connection.query(INVITE_TABLE_SQL);
            await connection.query(INVITE_JOINS_TABLE_SQL);
        });
        this.tablesReady = true;
    }

    static prepare(guildId, state) {
        const tracking = structuredClone(state);
        const sessions = tracking.sessions ?? {};
        delete tracking.sessions;
        tracking.join_review_history = Object.fromEntries(Object.entries(sessions)
            .filter(([, record]) => record.review_history?.length).map(([key, record]) => [key, record.review_history]));
        tracking.storage_version = 2;
        tracking.join_count = Object.keys(sessions).length;
        const rows = new Map(Object.entries(sessions).map(([key, record]) => [key, joinValues(guildId, key, record)]));
        return [JSON.stringify(tracking), rows];
    }

    async write(connection, guildId, trackingJson, rows) {
        const previous = this.savedRows.get(guildId) ?? new Map();
        const changed = [...rows].filter(([key, row]) => !isDeepStrictEqual(previous.get(key), row)).map(([, row]) => row);
        for (let start = 0; start < changed.length; start += JOIN_BATCH_SIZE) {
            const batch = changed.slice(start, start + JOIN_BATCH_SIZE);
            await connection.query(`INSERT INTO cc_invite_joins
                    (guild_id, join_id, member_id, inviter_id, invite_code, attribution,
                     joined_at, left_at, risk_score, record_json)
                VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
                ON DUPLICATE KEY UPDATE member_id = VALUES(member_id), inviter_id = VALUES(inviter_id),
                    invite_code = VALUES(invite_code), attribution = VALUES(attribution),
                    joined_at = VALUES(joined_at), left_at = VALUES(left_at),
                    risk_score = VALUES(risk_score), record_json = VALUES(record_json)`, batch.flat());
        }
        await connection.query(`INSERT INTO cc_invite_tracking (guild_id, state_json) VALUES (?, ?)
            ON DUPLICATE KEY UPDATE state_json = VALUES(state_json)`, [guildId, trackingJson]);
    }

    async load(guildId) {
        const id = String(guildId);
        const loaded = await this.transaction(async connection => {
            const [trackingRows] = await connection.query('SELECT state_json FROM cc_invite_tracking WHERE guild_id = ?', [id]);
            // DATE_FORMAT returns the stored UTC text, so neither the driver nor the session time zone can shift it.
            const [joinRows] = await connection.query(`SELECT join_id, member_id, inviter_id, invite_code, attribution,
                    DATE_FORMAT(joined_at, ${UTC_TEXT}) AS joined_at_utc, DATE_FORMAT(left_at, ${UTC_TEXT}) AS left_at_utc,
                    risk_score, record_json
                FROM cc_invite_joins WHERE guild_id = ? ORDER BY joined_at, join_id`, [id]);
            const trackingRow = trackingRows[0];
            if (!trackingRow) {
                if (joinRows.length) throw new Error('Invite join rows exist without tracking state. Preserve both tables for recovery.');
                return null;
            }
            const state = jsonObject(trackingRow.state_json);
            const storageVersion = state.storage_version;
            delete state.storage_version;
            if (storageVersion !== 2 || Object.hasOwn(state, 'sessions')) {
                throw new Error('Unsupported invite database version. Preserve both tables for recovery.');
            }
            const histories = state.join_review_history ?? {};
            delete state.join_review_history;
            const expectedCount = state.join_count ?? 0;
            delete state.join_count;
            const sessions = {};
            for (const row of joinRows) {
                const record = jsonObject(row.record_json);
                Object.assign(record, {
                    id: row.join_id, member_id: String(row.member_id),
                    inviter_id: row.inviter_id !== null && row.inviter_id !== undefined ? String(row.inviter_id) : null,
                    invite_code: row.invite_code ?? null, attribution: row.attribution,
                    joined_at: parseUtcDatetime(row.joined_at_utc).toISOString(),
                    left_at: row.left_at_utc ? parseUtcDatetime(row.left_at_utc).toISOString() : null,
                    score: Number(row.risk_score), review_history: Object.hasOwn(histories, row.join_id) ? histories[row.join_id] : []
                });
                sessions[record.id] = record;
            }
            state.sessions = sessions;
            if (Object.keys(sessions).length < expectedCount) {
                throw new Error('Invite database join history is incomplete. Preserve both tables and the local fallback for recovery.');
            }
            const rows = new Map(Object.entries(sessions).map(([key, record]) => [key, joinValues(id, key, record)]));
            return { state, rows };
        });
        if (loaded === null) return null;
        this.savedRows.set(id, loaded.rows);
        return loaded.state;
    }

    async save(guildId, state) {
        const id = String(guildId);
        const [trackingJson, rows] = MySQLInviteBackend.prepare(id, state);
        await this.transaction(connection => this.write(connection, id, trackingJson, rows));
        this.savedRows.set(id, rows);
    }

    close() {}
}

// One writer at a time: pending writes are saved to the JSON file before MySQL and replayed after confirmation.
class InviteStore {
    constructor({ filePath, db = null, storageMode = 'auto', guildId, consoleObject = console,
        backendFactory = options => new MySQLInviteBackend(options), monotonic = () => performance.now(),
        writeJson = writeJsonIfChanged }) {
        this.filePath = filePath;
        this.db = db;
        this.guildId = String(guildId ?? '');
        this.backendFactory = backendFactory;
        this.writeJson = writeJson;
        this.console = consoleObject;
        this.monotonic = monotonic;
        this.lock = new AsyncLock();
        this.backend = null;
        this.retryAt = 0;
        this.retryDelayMs = 15_000;
        this.available = false;
        this.outageLogged = false;
        this.loaded = false;
        this.state = emptyState();
        const mode = String(storageMode || 'auto').toLowerCase();
        this.storageMode = ['auto', 'mysql', 'json'].includes(mode) ? mode : 'auto';
        this.useMysql = this.storageMode !== 'json' && Boolean(db?.hasRequiredConfig);
        if (this.storageMode === 'mysql' && !this.useMysql) {
            throw new Error('Invite tracking requires configured DB settings when STORAGE_MODE=mysql.');
        }
        const envelope = readJsonObject(filePath, value => isPlainObject(value.state) && typeof value.pending_mysql === 'boolean')
            ?? { version: 1, state: {}, pending_mysql: false };
        validateState(envelope.state);
        Object.assign(this.state, envelope.state);
        this.pendingMysql = envelope.pending_mysql;
        if (!this.useMysql) this.state.history_complete = true;
    }

    writeFallback() {
        const retained = !this.useMysql || this.pendingMysql ? this.state : {};
        this.writeJson(this.filePath, `${this.filePath}.tmp`, {
            version: 1, state: retained, pending_mysql: this.pendingMysql
        });
    }

    async recover() {
        if (!this.useMysql || this.monotonic() < this.retryAt) return;
        try {
            if (this.backend === null) {
                this.backend = this.backendFactory({ db: this.db });
                await this.backend.ready?.();
            }
            if (!this.loaded || !this.state.history_complete) {
                const remote = await this.backend.load(this.guildId);
                if (remote !== null) {
                    validateState(remote);
                    if (this.pendingMysql) {
                        if (!this.state.history_complete) this.state = mergeRecoveredState(remote, this.state);
                    } else {
                        this.state = { ...emptyState(), ...structuredClone(remote) };
                    }
                }
                this.state.history_complete = true;
                this.loaded = true;
            }
            if (this.pendingMysql) {
                this.writeFallback();
                await this.backend.save(this.guildId, this.state);
                this.pendingMysql = false;
            }
            this.available = true;
            this.retryAt = 0;
            this.retryDelayMs = 15_000;
            this.writeFallback();
            if (this.outageLogged) {
                this.outageLogged = false;
                this.console.log('[CC LOG] Invite MySQL storage restored.');
            }
        } catch (error) {
            // Shutdown closes the pool; pending work stays in the fallback for the next start.
            const stopping = isShutdownError(error) || Boolean(this.db?.isClosed);
            if (!stopping && (this.available || !this.retryAt)) {
                this.outageLogged = true;
                const seconds = Math.round(this.retryDelayMs / 1000);
                if (this.db?.isDatabaseUnavailableError?.(error)) {
                    this.console.warn('[CC LOG] Invite MySQL storage unavailable; the local fallback retains pending work. '
                        + `Retrying in ${seconds} seconds: ${this.db.getErrorCode?.(error) ?? error?.code ?? 'UNKNOWN'}`);
                } else {
                    this.console.warn('[CC LOG] Invite MySQL storage unavailable; the local fallback retains pending work.', error);
                }
            }
            this.available = false;
            this.retryAt = this.monotonic() + this.retryDelayMs;
            this.retryDelayMs = Math.min(300_000, this.retryDelayMs * 2);
            if (this.backend !== null) {
                await Promise.resolve().then(() => this.backend.close?.()).catch(() => {});
                this.backend = null;
            }
        }
    }

    load() {
        return this.lock.run(async () => {
            await this.recover();
            return structuredClone(this.state);
        });
    }

    save(state) {
        return this.lock.run(async () => {
            validateState(state);
            if (!this.pendingMysql && isDeepStrictEqual(withoutSnapshot(state), withoutSnapshot(this.state))) {
                // A snapshot-only change stays in memory and is written with the next real change.
                if (!isDeepStrictEqual(state, this.state)) this.state = structuredClone(state);
                await this.recover();
                return structuredClone(this.state);
            }
            const previous = this.state, previousPending = this.pendingMysql;
            this.state = structuredClone(state);
            this.pendingMysql = this.useMysql;
            // The durable pending flag precedes the database write, including uncertain commits.
            try {
                this.writeFallback();
            } catch (error) {
                this.state = previous;
                this.pendingMysql = previousPending;
                throw error;
            }
            await this.recover();
            return structuredClone(this.state);
        });
    }

    close() {
        return this.lock.run(async () => {
            if (this.backend !== null) {
                await Promise.resolve().then(() => this.backend.close?.()).catch(() => {});
                this.backend = null;
            }
        });
    }
}

module.exports = {
    INVITE_TABLE_SQL,
    INVITE_JOINS_TABLE_SQL,
    SNAPSHOT_KEYS,
    emptyState,
    mergeRecoveredState,
    validateState,
    MySQLInviteBackend,
    InviteStore
};
