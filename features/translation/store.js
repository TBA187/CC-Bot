// Persists translation rules, provider usage quotas, learned state and cached phrases in MySQL with JSON recovery.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { readJsonObject, writeTextIfChanged } = require('../../utils/jsonFile.js');
const { _caseFold } = require('./languages.js');

const MAX_LOCAL_CACHE_ENTRIES = 1000;
const MAX_DAILY_USAGE_DAYS = 60;
const MAX_MONTHLY_USAGE_MONTHS = 18;
const MYSQL_CACHE_RETENTION_DAYS = 90;
const MAX_LEARNED_USER_ENTRIES = 500;
const MAX_SPEAKER_LANGUAGES = 5000;
const MAX_QUOTA_ALERTS = 200;
const CACHE_HIT_FLUSH_COUNT = 10;
const CACHE_HIT_FLUSH_MS = 30_000;
const INITIAL_RETRY_MS = 15_000;
const MAX_RETRY_MS = 300_000;
const DEFAULT_SYNC_INTERVAL_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULT_SENSITIVITY = 'standard';
const LESS_CHATTER = 'less_chatter';
const SENSITIVITY_LABELS = Object.freeze({
    [DEFAULT_SENSITIVITY]: 'Standard',
    [LESS_CHATTER]: 'Less Chatter'
});
const MAX_FILTER_LETTERS = 50;
const MAX_IGNORED_LANGUAGES = 10;
const MAX_SKIP_WORDS = 50;
const MAX_SKIP_WORD_LENGTH = 50;

const TABLE_NAMES = ['cc_translation_rules', 'cc_translation_state', 'cc_translation_usage', 'cc_translation_cache'];
const RULE_COLUMN_KEYS = new Set(['rule_key', 'target_type', 'target_id', 'target_language',
    'counterpart_language', 'bidirectional', 'paused']);
const EDITABLE_RULE_FIELDS = ['target_language', 'counterpart_language', 'bidirectional',
    'translate_other_languages', 'provider_mode', 'sensitivity', 'min_letters', 'short_check_letters',
    'ignored_languages', 'skip_words', 'profanity_filter', 'typo_tolerance', 'paused'];
const LEARNED_BUCKETS = ['channel', 'user', 'user_channel', 'role_channel', 'speaker'];
const JSON_OBJECT_KEYS = ['rules', 'usage', 'cooldowns', 'quota_alerts', 'learned',
    'cache', 'pending_mysql_rules', 'pending_mysql_state', 'pending_mysql_usage', 'pending_mysql_cache'];
const HORIZONTAL_SPACE_PATTERN = /[ \t]+/gu;
const DIGITS_PATTERN = /^\d+$/u;
const INTEGER_TEXT_PATTERN = /^-?\d+$/u;

let tableDefinitions = null;

function translationTableStatements() {
    if (!tableDefinitions) {
        const source = fs.readFileSync(path.join(__dirname, '../../sql/create_translation_tables.sql'), 'utf8');
        tableDefinitions = new Map([...source.matchAll(/CREATE TABLE IF NOT EXISTS `([^`]+)`[^;]+;/gu)]
            .map(match => [match[1], match[0]]));
    }
    return TABLE_NAMES.map(table => {
        const statement = tableDefinitions.get(table);
        if (!statement) throw new Error(`Missing translation table definition: ${table}`);
        return statement;
    });
}

function copy(value) {
    return JSON.parse(JSON.stringify(value));
}

function pad2(value) {
    return String(value).padStart(2, '0');
}

function toUtcDate(value) {
    if (value === null || value === undefined) return new Date();
    const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
    if (Number.isNaN(date.getTime())) throw new TypeError('Invalid date value.');
    return date;
}

function utcDayKey(now = null) {
    const current = toUtcDate(now);
    return `${current.getUTCFullYear()}-${pad2(current.getUTCMonth() + 1)}-${pad2(current.getUTCDate())}`;
}

function utcMonthKey(now = null) {
    const current = toUtcDate(now);
    return `${current.getUTCFullYear()}-${pad2(current.getUTCMonth() + 1)}`;
}

function mysqlDateTime(value) {
    const date = toUtcDate(value);
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
        + ` ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`;
}

function parseUtcDateTime(value) {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
    const text = String(value).trim();
    if (!text) return null;
    // MySQL datetimes carry no offset, so treat the stored wall clock as UTC.
    const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(text)
        ? `${text.replace(' ', 'T')}Z` : text;
    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? null : date;
}

function sortedJson(value) {
    if (Array.isArray(value)) return `[${value.map(item => sortedJson(item)).join(',')}]`;
    if (value && typeof value === 'object') {
        const entries = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${sortedJson(value[key])}`);
        return `{${entries.join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

function decodeJsonColumn(raw) {
    if (raw === null || raw === undefined) return {};
    if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch {
            return {};
        }
    }
    return typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

// Discord snowflakes exceed Number's exact integer range, so identifiers are normalized through BigInt.
function toId(value) {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'number') {
        if (!Number.isInteger(value)) throw new TypeError(`Invalid Discord ID: ${value}`);
        return String(value);
    }
    const text = String(value ?? '').trim();
    if (!INTEGER_TEXT_PATTERN.test(text)) throw new TypeError(`Invalid Discord ID: ${text}`);
    return BigInt(text).toString();
}

function ruleScope(channelId) {
    if (channelId === null || channelId === undefined || channelId === '' || channelId === false) return null;
    const id = toId(channelId);
    return id === '0' ? null : id;
}

function idEquals(value, id) {
    if (value === null || value === undefined) return false;
    try {
        return toId(value) === id;
    } catch {
        return false;
    }
}

function makeRuleKey(targetType, targetId, channelId = null) {
    const key = `${String(targetType).trim().toLowerCase()}:${toId(targetId)}`;
    const scope = ruleScope(channelId);
    return scope ? `${key}:channel:${scope}` : key;
}

function ruleChannelId(rule) {
    try {
        const value = toId(rule?.channel_id ?? 0);
        return BigInt(value) > 0n ? value : null;
    } catch {
        return null;
    }
}

function ruleSensitivity(rule) {
    const value = String(rule?.sensitivity ?? '');
    return Object.hasOwn(SENSITIVITY_LABELS, value) ? value : DEFAULT_SENSITIVITY;
}

function filterLetters(value) {
    let number;
    if (typeof value === 'number' && Number.isFinite(value)) {
        number = Math.trunc(value);
    } else if (typeof value === 'string' && /^\s*[+-]?\d+\s*$/u.test(value)) {
        number = Number.parseInt(value, 10);
    } else {
        return 0;
    }
    return Math.max(0, Math.min(MAX_FILTER_LETTERS, number));
}

// Letters a message needs before the rule translates it; 0 when the setting is off.
function ruleMinLetters(rule) {
    return filterLetters(rule?.min_letters);
}

// Length below which a message's detected language must be one the rule expects; 0 when off.
function ruleShortCheckLetters(rule) {
    return filterLetters(rule?.short_check_letters);
}

// Detected source languages that the rule never translates.
function ruleIgnoredLanguages(rule) {
    const raw = rule?.ignored_languages;
    if (!Array.isArray(raw)) return [];
    const codes = [];
    for (const item of raw) {
        const code = String(item ?? '').trim().toLowerCase();
        if (code && !codes.includes(code)) codes.push(code);
    }
    return codes.slice(0, MAX_IGNORED_LANGUAGES);
}

// Whether the rule accepts small typos in chat words, skip words and game terms.
function ruleTypoTolerance(rule) {
    return rule?.typo_tolerance === true;
}

// Whether the rule masks swear words in its translations.
function ruleProfanityFilter(rule) {
    return rule?.profanity_filter === true;
}

// The rule's own words and phrases that a message may consist of and still be skipped.
function ruleSkipWords(rule) {
    const raw = rule?.skip_words;
    if (!Array.isArray(raw)) return [];
    const words = [];
    const seen = new Set();
    for (const item of raw) {
        const word = [...String(item ?? '').split(/\s+/u).filter(Boolean).join(' ')].slice(0, MAX_SKIP_WORD_LENGTH).join('');
        const folded = _caseFold(word);
        if (word && !seen.has(folded)) {
            seen.add(folded);
            words.push(word);
        }
    }
    return words.slice(0, MAX_SKIP_WORDS);
}

function makeUsageKey(periodType, periodKey, provider) {
    return `${periodType}:${periodKey}:${provider}`;
}

function normalizeCacheText(text) {
    return String(text ?? '').trim().replace(HORIZONTAL_SPACE_PATTERN, ' ');
}

function makeCacheKey(sourceLang, targetLang, text, { providerScope = null } = {}) {
    const source = String(sourceLang || 'auto').trim().toLowerCase() || 'auto';
    const target = String(targetLang || '').trim().toLowerCase();
    const normalized = normalizeCacheText(text);
    const scope = String(providerScope || '').trim().toLowerCase();
    const payload = scope
        ? `${scope}\u001f${source}\u001f${target}\u001f${normalized}`
        : `${source}\u001f${target}\u001f${normalized}`;
    return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function emptyLearned() {
    return { channel: {}, user: {}, user_channel: {}, role_channel: {}, speaker: {} };
}

function emptyState() {
    return {
        version: 1,
        rules: {},
        usage: {},
        cooldowns: {},
        quota_alerts: {},
        learned: emptyLearned(),
        cache: {},
        pending_mysql_rules: {},
        pending_mysql_state: {},
        pending_mysql_usage: {},
        pending_mysql_cache: {}
    };
}

class TranslationStore {
    constructor({
        db = null,
        filePath = path.join(__dirname, '../../data/translation.json'),
        storageMode = process.env.STORAGE_MODE,
        guildId = null,
        signal = null,
        logger = console,
        syncIntervalMs = DEFAULT_SYNC_INTERVAL_MS,
        maxSpeakerLanguages = MAX_SPEAKER_LANGUAGES
    } = {}) {
        const mode = String(storageMode || 'auto').toLowerCase();
        this.storageMode = ['auto', 'mysql', 'json'].includes(mode) ? mode : 'auto';
        this.db = db;
        this.filePath = filePath;
        this.guildId = guildId === null || guildId === undefined ? null : String(guildId);
        this.signal = signal;
        this.logger = logger;
        this.syncIntervalMs = syncIntervalMs;
        this.maxSpeakerLanguages = maxSpeakerLanguages;
        this.stopped = false;
        this.restored = false;
        this.mysqlAvailable = null;
        this.unavailableLogged = false;
        this.nextRetryAt = 0;
        this.retryDelayMs = INITIAL_RETRY_MS;
        this.lastMysqlPruneDay = null;
        this.ruleChannelIdSet = new Set();
        this.channelWideRules = false;
        this.dirtyUsageKeys = new Set();
        this.unflushedCacheHits = 0;
        this.lastCacheHitFlush = performance.now();
        this.syncChain = Promise.resolve();
        this.timer = null;
        this.savedText = null;
        this.state = this.loadJson();
        this.pruneLocal();
        this.refreshRuleChannels();
    }

    // Channels with an unpaused rule of their own. Read from the event loop without a database round trip.
    get ruleChannelIds() {
        return this.ruleChannelIdSet;
    }

    // Whether an unpaused user or role rule applies to every channel rather than one channel.
    get hasChannelWideRules() {
        return this.channelWideRules;
    }

    get stopping() {
        return this.stopped || Boolean(this.signal?.aborted);
    }

    canUseMysql() {
        return this.storageMode !== 'json' && typeof this.db?.query === 'function'
            && this.db?.hasRequiredConfig !== false;
    }

    backendName() {
        if (!this.canUseMysql()) return 'json';
        if (this.mysqlAvailable && !this.hasPendingMysql()) return 'mysql';
        return 'mysql+json';
    }

    loadJson() {
        const raw = readJsonObject(this.filePath, value => JSON_OBJECT_KEYS.every(key => value[key] === undefined
            || (value[key] && typeof value[key] === 'object' && !Array.isArray(value[key])))) || {};
        const state = emptyState();
        for (const key of ['rules', 'usage', 'cooldowns', 'quota_alerts', 'cache', 'pending_mysql_rules',
            'pending_mysql_state', 'pending_mysql_usage', 'pending_mysql_cache']) {
            const value = raw[key];
            if (value && typeof value === 'object' && !Array.isArray(value)) state[key] = value;
        }
        for (const [key, rule] of Object.entries(state.rules)) {
            if (!rule || typeof rule !== 'object' || Array.isArray(rule)) delete state.rules[key];
        }
        if (raw.learned && typeof raw.learned === 'object' && !Array.isArray(raw.learned)) {
            for (const bucket of LEARNED_BUCKETS) {
                const values = raw.learned[bucket];
                if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
                const cleaned = {};
                for (const [key, value] of Object.entries(values)) {
                    if (key && typeof value === 'string' && value) cleaned[String(key)] = String(value);
                }
                state.learned[bucket] = cleaned;
            }
        }
        return state;
    }

    saveJson() {
        // Keep up to 1,000 cached phrases in memory and MySQL instead of rewriting them to disk per message.
        const cacheAuthoritative = this.canUseMysql() && this.mysqlAvailable
            && Object.keys(this.state.pending_mysql_cache).length === 0;
        const payload = cacheAuthoritative ? { ...this.state, cache: {} } : this.state;
        const text = JSON.stringify(payload, null, 2);
        // Most saves follow a message that changed nothing on disk; skip the file comparison for those.
        if (text === this.savedText) return;
        writeTextIfChanged(this.filePath, `${this.filePath}.tmp`, text);
        this.savedText = text;
    }

    hasPendingMysql() {
        return Object.keys(this.state.pending_mysql_rules).length > 0
            || Object.keys(this.state.pending_mysql_state).length > 0
            || Object.keys(this.state.pending_mysql_usage).length > 0
            || Object.keys(this.state.pending_mysql_cache).length > 0;
    }

    async runMysql(operation) {
        const connection = await this.db.getConnection();
        try {
            return await operation(connection);
        } finally {
            connection.release();
        }
    }

    markMysqlUp() {
        const wasDown = this.mysqlAvailable === false && this.unavailableLogged;
        this.mysqlAvailable = true;
        this.unavailableLogged = false;
        this.nextRetryAt = 0;
        this.retryDelayMs = INITIAL_RETRY_MS;
        if (wasDown) this.logger.log('[TRANSLATION] MySQL storage recovered and synchronized.');
    }

    markMysqlDown(error) {
        this.mysqlAvailable = false;
        this.nextRetryAt = performance.now() + this.retryDelayMs;
        this.retryDelayMs = Math.min(MAX_RETRY_MS, this.retryDelayMs * 2);
        if (this.unavailableLogged) return;
        this.unavailableLogged = true;
        this.logger.warn('[TRANSLATION] MySQL storage unavailable; using the JSON recovery file:', error);
    }

    isTransientError(error) {
        return Boolean(this.db?.isTransientDbError?.(error) || this.db?.isDatabaseUnavailableError?.(error));
    }

    async restore() {
        if (this.restored) return;
        this.restored = true;
        if (this.canUseMysql()) await this.initMysql();
        this.pruneLocal();
        this.refreshRuleChannels();
        this.saveJson();
    }

    async initMysql() {
        try {
            const statements = translationTableStatements();
            await this.runMysql(async connection => {
                for (const statement of statements) await connection.query(statement);
                await this.replayPendingMysql(connection);
                await this.maybePruneMysql(connection);
                await this.loadMysqlSnapshot(connection);
            });
            this.markMysqlUp();
        } catch (error) {
            this.markMysqlDown(error);
        }
    }

    async replayPendingMysql(connection) {
        for (const [ruleKey, action] of Object.entries({ ...this.state.pending_mysql_rules })) {
            if (action?.action === 'delete') {
                await connection.query('DELETE FROM cc_translation_rules WHERE rule_key = ?', [ruleKey]);
            } else if (action?.rule && typeof action.rule === 'object') {
                await this.upsertRuleSql(connection, action.rule);
            }
            this.clearPending('pending_mysql_rules', ruleKey, action);
        }

        for (const [stateKey, action] of Object.entries({ ...this.state.pending_mysql_state })) {
            const kind = action?.action;
            if (kind === 'delete_channel') {
                await connection.query('DELETE FROM cc_translation_state WHERE channel_id = ?', [toId(action.channel_id)]);
            } else if (kind === 'delete') {
                await connection.query('DELETE FROM cc_translation_state WHERE state_key = ?', [stateKey]);
            } else if (kind === 'upsert') {
                await this.upsertStateSql(connection, stateKey, action.channel_id ?? null, action.value ?? {});
            }
            this.clearPending('pending_mysql_state', stateKey, action);
        }

        for (const [usageKey, row] of Object.entries({ ...this.state.pending_mysql_usage })) {
            if (row && typeof row === 'object') await this.upsertUsageSql(connection, row);
            this.clearPending('pending_mysql_usage', usageKey, row);
        }

        for (const [cacheKey, entry] of Object.entries({ ...this.state.pending_mysql_cache })) {
            if (entry && typeof entry === 'object') await this.upsertCacheSql(connection, cacheKey, entry);
            this.clearPending('pending_mysql_cache', cacheKey, entry);
        }
    }

    // A record is only confirmed once its statement resolved; newer pending work for the same key stays queued.
    clearPending(group, key, handled) {
        const pending = this.state[group];
        if (pending && pending[key] === handled) delete pending[key];
    }

    async maybePruneMysql(connection, now = null) {
        const current = toUtcDate(now);
        const dayKey = utcDayKey(current);
        if (this.lastMysqlPruneDay === dayKey) return;
        const cacheCutoff = mysqlDateTime(new Date(current.getTime() - MYSQL_CACHE_RETENTION_DAYS * DAY_MS));
        const dayCutoff = utcDayKey(new Date(current.getTime() - MAX_DAILY_USAGE_DAYS * DAY_MS));
        await connection.query('DELETE FROM cc_translation_cache WHERE last_used_at < ?', [cacheCutoff]);
        await connection.query("DELETE FROM cc_translation_usage WHERE period_type = 'day' AND period_key < ?", [dayCutoff]);
        this.lastMysqlPruneDay = dayKey;
    }

    async loadMysqlSnapshot(connection) {
        const [ruleRows] = await connection.query(
            'SELECT rule_key, target_type, target_id, target_language, counterpart_language, '
            + 'bidirectional, paused, rule_json FROM cc_translation_rules');
        const rules = {};
        for (const row of ruleRows) {
            const ruleKey = String(row.rule_key);
            rules[ruleKey] = {
                ...decodeJsonColumn(row.rule_json),
                rule_key: ruleKey,
                target_type: String(row.target_type),
                target_id: toId(row.target_id),
                target_language: String(row.target_language),
                counterpart_language: String(row.counterpart_language),
                bidirectional: Boolean(row.bidirectional),
                paused: Boolean(row.paused)
            };
        }
        this.state.rules = rules;

        const [stateRows] = await connection.query(
            'SELECT state_key, channel_id, state_value FROM cc_translation_state');
        const alerts = {};
        const learned = emptyLearned();
        for (const row of stateRows) {
            const stateKey = String(row.state_key);
            const payload = decodeJsonColumn(row.state_value);
            if (stateKey.startsWith('alert:')) {
                const alertKey = stateKey.slice('alert:'.length);
                const sentAt = String(payload.sent_at || '');
                if (alertKey && sentAt) alerts[alertKey] = sentAt;
            } else if (stateKey.startsWith('learned:channel:')) {
                const channelId = stateKey.slice('learned:channel:'.length);
                const lang = String(payload.lang || '');
                if (channelId && lang) learned.channel[channelId] = lang;
            } else if (stateKey.startsWith('learned:user_channel:')) {
                const pair = stateKey.slice('learned:user_channel:'.length);
                const lang = String(payload.lang || '');
                if (pair.includes(':') && lang) learned.user_channel[pair] = lang;
            } else if (stateKey.startsWith('learned:user:')) {
                const userId = stateKey.slice('learned:user:'.length);
                const lang = String(payload.lang || '');
                if (userId && lang) learned.user[userId] = lang;
            } else if (stateKey.startsWith('learned:role_channel:')) {
                const pair = stateKey.slice('learned:role_channel:'.length);
                const lang = String(payload.lang || '');
                if (pair.includes(':') && lang) learned.role_channel[pair] = lang;
            } else if (stateKey.startsWith('learned:speaker:')) {
                const userId = stateKey.slice('learned:speaker:'.length);
                const lang = String(payload.lang || '');
                if (userId && lang) learned.speaker[userId] = lang;
            }
        }
        this.state.quota_alerts = alerts;
        this.state.learned = learned;

        const [usageRows] = await connection.query(
            'SELECT usage_key, period_type, period_key, provider, requests_count, chars_count, '
            + "cache_hits, errors_count, rate_limits_count, DATE_FORMAT(cooldown_until, '%Y-%m-%d %H:%i:%s') "
            + 'AS cooldown_until, last_error FROM cc_translation_usage ORDER BY updated_at DESC LIMIT 400');
        const nowUtc = new Date();
        const usage = {};
        const cooldowns = {};
        for (const row of usageRows) {
            const usageKey = String(row.usage_key);
            const provider = String(row.provider);
            const cooldown = parseUtcDateTime(row.cooldown_until);
            const cooldownIso = cooldown ? cooldown.toISOString() : null;
            usage[usageKey] = {
                usage_key: usageKey,
                period_type: String(row.period_type),
                period_key: String(row.period_key),
                provider,
                requests_count: Number(row.requests_count || 0),
                chars_count: Number(row.chars_count || 0),
                cache_hits: Number(row.cache_hits || 0),
                errors_count: Number(row.errors_count || 0),
                rate_limits_count: Number(row.rate_limits_count || 0),
                cooldown_until: cooldownIso,
                last_error: row.last_error ?? null
            };
            if (cooldownIso && cooldown.getTime() > nowUtc.getTime()) {
                const existing = parseUtcDateTime(cooldowns[provider]?.cooldown_until);
                if (!existing || cooldown.getTime() > existing.getTime()) {
                    cooldowns[provider] = { cooldown_until: cooldownIso, last_error: row.last_error };
                }
            }
        }
        this.state.usage = usage;
        this.state.cooldowns = cooldowns;

        const [cacheRows] = await connection.query(
            'SELECT cache_key, source_lang, target_lang, detected_source_lang, provider, source_text, '
            + "translated_text, hits, DATE_FORMAT(last_used_at, '%Y-%m-%d %H:%i:%s') AS last_used_at, "
            + "DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at "
            + 'FROM cc_translation_cache ORDER BY last_used_at DESC LIMIT ?', [MAX_LOCAL_CACHE_ENTRIES]);
        const cache = {};
        for (const row of cacheRows) {
            const lastUsed = parseUtcDateTime(row.last_used_at);
            const createdAt = parseUtcDateTime(row.created_at);
            cache[String(row.cache_key)] = {
                source_lang: String(row.source_lang),
                target_lang: String(row.target_lang),
                detected_source_lang: row.detected_source_lang ? String(row.detected_source_lang) : null,
                provider: String(row.provider),
                source_text: String(row.source_text),
                translated_text: String(row.translated_text),
                hits: Number(row.hits || 1),
                last_used_at: lastUsed ? lastUsed.toISOString() : new Date().toISOString(),
                created_at: (createdAt || lastUsed || new Date()).toISOString()
            };
        }
        this.state.cache = cache;
    }

    async upsertRuleSql(connection, rule) {
        const meta = {};
        for (const [key, value] of Object.entries(rule)) {
            if (RULE_COLUMN_KEYS.has(key) || value === null || value === undefined) continue;
            meta[key] = value;
        }
        await connection.query(`
            INSERT INTO cc_translation_rules
                (rule_key, target_type, target_id, target_language, counterpart_language,
                 bidirectional, paused, rule_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                target_type = VALUES(target_type),
                target_id = VALUES(target_id),
                target_language = VALUES(target_language),
                counterpart_language = VALUES(counterpart_language),
                bidirectional = VALUES(bidirectional),
                paused = VALUES(paused),
                rule_json = VALUES(rule_json)
        `, [
            rule.rule_key,
            rule.target_type,
            toId(rule.target_id),
            rule.target_language,
            rule.counterpart_language,
            (rule.bidirectional ?? true) ? 1 : 0,
            rule.paused ? 1 : 0,
            sortedJson(meta)
        ]);
    }

    async upsertStateSql(connection, stateKey, channelId, value) {
        await connection.query(`
            INSERT INTO cc_translation_state (state_key, channel_id, state_value)
            VALUES (?, ?, ?)
            ON DUPLICATE KEY UPDATE
                channel_id = VALUES(channel_id),
                state_value = VALUES(state_value)
        `, [stateKey, channelId === null || channelId === undefined ? null : toId(channelId), sortedJson(value ?? {})]);
    }

    async upsertUsageSql(connection, row) {
        const cooldown = row.cooldown_until ? mysqlDateTime(row.cooldown_until) : null;
        await connection.query(`
            INSERT INTO cc_translation_usage
                (usage_key, period_type, period_key, provider, requests_count, chars_count,
                 cache_hits, errors_count, rate_limits_count, cooldown_until, last_error)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                requests_count = GREATEST(requests_count, VALUES(requests_count)),
                chars_count = GREATEST(chars_count, VALUES(chars_count)),
                cache_hits = GREATEST(cache_hits, VALUES(cache_hits)),
                errors_count = GREATEST(errors_count, VALUES(errors_count)),
                rate_limits_count = GREATEST(rate_limits_count, VALUES(rate_limits_count)),
                cooldown_until = VALUES(cooldown_until),
                last_error = VALUES(last_error)
        `, [
            row.usage_key,
            row.period_type,
            row.period_key,
            row.provider,
            Number(row.requests_count || 0),
            Number(row.chars_count || 0),
            Number(row.cache_hits || 0),
            Number(row.errors_count || 0),
            Number(row.rate_limits_count || 0),
            cooldown,
            row.last_error ? String(row.last_error).slice(0, 250) : null
        ]);
    }

    async upsertCacheSql(connection, cacheKey, entry) {
        await connection.query(`
            INSERT INTO cc_translation_cache
                (cache_key, source_lang, target_lang, detected_source_lang, provider,
                 source_text, translated_text, hits, last_used_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                translated_text = VALUES(translated_text),
                detected_source_lang = VALUES(detected_source_lang),
                provider = VALUES(provider),
                hits = GREATEST(hits, VALUES(hits)),
                last_used_at = VALUES(last_used_at)
        `, [
            cacheKey,
            entry.source_lang,
            entry.target_lang,
            entry.detected_source_lang ?? null,
            entry.provider,
            entry.source_text,
            entry.translated_text,
            Number(entry.hits ?? 1),
            mysqlDateTime(entry.last_used_at),
            mysqlDateTime(entry.created_at)
        ]);
    }

    trySyncMysql(operation = null) {
        if (!this.canUseMysql()) return Promise.resolve(false);
        const task = this.syncChain.then(() => this.syncNow(operation));
        this.syncChain = task.then(() => undefined, () => undefined);
        return task;
    }

    async syncNow(operation) {
        if (!this.canUseMysql() || performance.now() < this.nextRetryAt) return false;
        try {
            await this.runMysql(async connection => {
                await this.replayPendingMysql(connection);
                await this.maybePruneMysql(connection);
                if (operation) await operation(connection);
            });
            this.markMysqlUp();
            return true;
        } catch (error) {
            if (!this.isTransientError(error)) this.logger.log('[TRANSLATION] MySQL sync failed:', error);
            this.markMysqlDown(error);
            return false;
        }
    }

    async syncPending() {
        if (this.stopping || !this.canUseMysql()) return false;
        this.promoteDirtyUsage();
        if (!this.hasPendingMysql()) return false;
        const synced = await this.trySyncMysql();
        if (synced) this.saveJson();
        return synced;
    }

    startSyncLoop() {
        if (this.timer !== null || this.stopping) return;
        this.timer = setInterval(() => {
            this.syncPending().catch(error => this.logger.log('[TRANSLATION] MySQL sync loop failed:', error));
        }, this.syncIntervalMs);
        this.timer.unref?.();
    }

    stopSyncLoop() {
        this.stopped = true;
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
    }

    async stop() {
        this.stopSyncLoop();
        if (this.promoteDirtyUsage()) {
            await this.trySyncMysql();
            this.saveJson();
        }
        await this.syncChain;
    }

    refreshRuleChannels() {
        const channelIds = new Set();
        let channelWide = false;
        for (const rule of Object.values(this.state.rules)) {
            if (rule.paused) continue;
            if (rule.target_type === 'channel') {
                channelIds.add(toId(rule.target_id ?? 0));
                continue;
            }
            const scope = ruleChannelId(rule);
            if (scope !== null) channelIds.add(scope);
            else if (rule.target_type === 'user' || rule.target_type === 'role') channelWide = true;
        }
        this.ruleChannelIdSet = channelIds;
        this.channelWideRules = channelWide;
    }

    promoteDirtyUsage() {
        if (this.dirtyUsageKeys.size === 0) return false;
        for (const usageKey of this.dirtyUsageKeys) {
            const row = this.state.usage[usageKey];
            if (row) this.state.pending_mysql_usage[usageKey] = copy(row);
        }
        this.dirtyUsageKeys.clear();
        this.unflushedCacheHits = 0;
        this.lastCacheHitFlush = performance.now();
        return true;
    }

    async pruneRetention() {
        this.pruneLocal();
        await this.trySyncMysql();
        this.saveJson();
    }

    pruneLocal() {
        const cache = this.state.cache;
        const cacheKeys = Object.keys(cache);
        if (cacheKeys.length > MAX_LOCAL_CACHE_ENTRIES) {
            const keep = new Set(cacheKeys
                .map(key => [key, String(cache[key]?.last_used_at || '')])
                .sort((first, second) => first[1] < second[1] ? 1 : first[1] > second[1] ? -1 : 0)
                .slice(0, MAX_LOCAL_CACHE_ENTRIES)
                .map(([key]) => key));
            const kept = {};
            for (const [key, entry] of Object.entries(cache)) if (keep.has(key)) kept[key] = entry;
            this.state.cache = kept;
        }

        const usage = this.state.usage;
        const dailyKeys = [...new Set(Object.values(usage)
            .filter(row => row.period_type === 'day')
            .map(row => row.period_key ?? ''))].sort((first, second) => first < second ? 1 : first > second ? -1 : 0)
            .slice(0, MAX_DAILY_USAGE_DAYS);
        const monthlyKeys = [...new Set(Object.values(usage)
            .filter(row => row.period_type === 'month')
            .map(row => row.period_key ?? ''))].sort((first, second) => first < second ? 1 : first > second ? -1 : 0)
            .slice(0, MAX_MONTHLY_USAGE_MONTHS);
        const keepDays = new Set(dailyKeys);
        const keepMonths = new Set(monthlyKeys);
        const keptUsage = {};
        for (const [key, row] of Object.entries(usage)) {
            if ((row.period_type === 'day' && keepDays.has(row.period_key))
                || (row.period_type === 'month' && keepMonths.has(row.period_key))) keptUsage[key] = row;
        }
        this.state.usage = keptUsage;

        const alerts = this.state.quota_alerts;
        const alertKeys = Object.keys(alerts);
        if (alertKeys.length > MAX_QUOTA_ALERTS) {
            const lifetime = {};
            const periodic = [];
            for (const key of alertKeys) {
                if (key.includes(':lifetime:')) lifetime[key] = alerts[key];
                else periodic.push([key, alerts[key]]);
            }
            periodic.sort((first, second) => {
                const left = String(first[1] || '');
                const right = String(second[1] || '');
                return left < right ? 1 : left > right ? -1 : 0;
            });
            const keptAlerts = { ...lifetime };
            for (const [key, value] of periodic.slice(0, Math.max(0, MAX_QUOTA_ALERTS - Object.keys(lifetime).length))) {
                keptAlerts[key] = value;
            }
            this.state.quota_alerts = keptAlerts;
        }

        const learnedUsers = Object.entries(this.state.learned.user);
        if (learnedUsers.length > MAX_LEARNED_USER_ENTRIES) {
            this.state.learned.user = Object.fromEntries(learnedUsers.slice(-MAX_LEARNED_USER_ENTRIES));
        }
    }

    getRule(targetType, targetId, channelId = null) {
        const rule = this.state.rules[makeRuleKey(targetType, targetId, channelId)];
        return rule ? copy(rule) : null;
    }

    listRules({ targetType = null } = {}) {
        const items = [];
        for (const rule of Object.values(this.state.rules)) {
            if (targetType && rule.target_type !== targetType) continue;
            items.push(copy(rule));
        }
        return items.sort((first, second) => {
            const leftType = String(first.target_type ?? '');
            const rightType = String(second.target_type ?? '');
            if (leftType !== rightType) return leftType < rightType ? -1 : 1;
            const leftId = BigInt(toId(first.target_id ?? 0));
            const rightId = BigInt(toId(second.target_id ?? 0));
            if (leftId !== rightId) return leftId < rightId ? -1 : 1;
            const leftScope = BigInt(ruleChannelId(first) ?? 0);
            const rightScope = BigInt(ruleChannelId(second) ?? 0);
            return leftScope < rightScope ? -1 : leftScope > rightScope ? 1 : 0;
        });
    }

    async saveRule(rule) {
        const key = rule.rule_key;
        this.state.rules[key] = rule;
        this.state.pending_mysql_rules[key] = { action: 'upsert', rule: copy(rule) };
        this.promoteDirtyUsage();
        this.refreshRuleChannels();
        await this.trySyncMysql();
        this.saveJson();
        return copy(rule);
    }

    async upsertRule({
        targetType,
        targetId,
        targetLanguage,
        counterpartLanguage = 'en',
        bidirectional = true,
        translateOtherLanguages = false,
        providerMode = 'auto',
        sensitivity = DEFAULT_SENSITIVITY,
        minLetters = 0,
        shortCheckLetters = 0,
        ignoredLanguages = [],
        skipWords = [],
        profanityFilter = false,
        typoTolerance = false,
        paused = false,
        channelId = null,
        updatedById = null,
        updatedByName = null
    } = {}) {
        const rtype = String(targetType).trim().toLowerCase();
        const scope = ruleScope(channelId);
        const key = makeRuleKey(rtype, targetId, scope);
        const nowIso = new Date().toISOString();
        const existing = this.state.rules[key] || {};
        const rule = {
            rule_key: key,
            target_type: rtype,
            target_id: toId(targetId),
            channel_id: scope,
            target_language: String(targetLanguage).trim().toLowerCase(),
            counterpart_language: String(counterpartLanguage || 'en').trim().toLowerCase(),
            bidirectional: Boolean(bidirectional),
            translate_other_languages: Boolean(translateOtherLanguages),
            provider_mode: String(providerMode || 'auto').trim().toLowerCase() || 'auto',
            sensitivity,
            min_letters: ruleMinLetters({ min_letters: minLetters }),
            short_check_letters: ruleShortCheckLetters({ short_check_letters: shortCheckLetters }),
            ignored_languages: ruleIgnoredLanguages({ ignored_languages: [...(ignoredLanguages ?? [])] }),
            skip_words: ruleSkipWords({ skip_words: [...(skipWords ?? [])] }),
            profanity_filter: Boolean(profanityFilter),
            typo_tolerance: Boolean(typoTolerance),
            paused: Boolean(paused),
            created_at: existing.created_at || nowIso,
            updated_at: nowIso,
            updated_by_id: updatedById ? toId(updatedById) : null,
            updated_by_name: updatedByName !== null && updatedByName !== undefined ? String(updatedByName) : null
        };
        return this.saveRule(rule);
    }

    // Apply the draft only while the saved rule still matches the editor's snapshot.
    async editRule(original, values, { updatedById = null, updatedByName = null } = {}) {
        const existing = this.state.rules[original?.rule_key];
        if (!existing || sortedJson(existing) !== sortedJson(original)) return null;
        const changes = {};
        for (const field of EDITABLE_RULE_FIELDS) {
            if (values && Object.hasOwn(values, field)
                && JSON.stringify(values[field]) !== JSON.stringify(existing[field])) {
                changes[field] = values[field];
            }
        }
        if (Object.keys(changes).length === 0) return copy(existing);
        return this.saveRule({
            ...existing,
            ...changes,
            updated_at: new Date().toISOString(),
            updated_by_id: updatedById === null || updatedById === undefined ? null : toId(updatedById),
            updated_by_name: updatedByName === null || updatedByName === undefined ? null : String(updatedByName)
        });
    }

    // Pause or resume one rule wherever it applies; return the updated rule, or null if it no longer exists.
    async setRulePaused(ruleKey, paused, { updatedById = null, updatedByName = null } = {}) {
        const existing = this.state.rules[ruleKey];
        if (!existing) return null;
        return this.saveRule({
            ...existing,
            paused: Boolean(paused),
            updated_at: new Date().toISOString(),
            updated_by_id: updatedById === null || updatedById === undefined ? null : toId(updatedById),
            updated_by_name: updatedByName === null || updatedByName === undefined ? null : String(updatedByName)
        });
    }

    async deleteRule(targetType, targetId, channelId = null) {
        const key = makeRuleKey(targetType, targetId, channelId);
        const existed = Object.hasOwn(this.state.rules, key);
        delete this.state.rules[key];
        if (!existed) return false;
        this.state.pending_mysql_rules[key] = { action: 'delete' };
        this.promoteDirtyUsage();
        this.refreshRuleChannels();
        await this.trySyncMysql();
        this.saveJson();
        return true;
    }

    clearChannelStateLocked(channelId) {
        const prefix = `${channelId}:`;
        let changed = false;
        const learned = this.state.learned;
        if (Object.hasOwn(learned.channel, channelId)) {
            delete learned.channel[channelId];
            changed = true;
        }
        for (const bucketName of ['user_channel', 'role_channel']) {
            const bucket = learned[bucketName];
            for (const key of Object.keys(bucket)) {
                if (!key.startsWith(prefix)) continue;
                delete bucket[key];
                changed = true;
            }
        }
        for (const [pendingKey, action] of Object.entries({ ...this.state.pending_mysql_state })) {
            if (action?.action !== 'delete_channel' && idEquals(action?.channel_id, channelId)) {
                delete this.state.pending_mysql_state[pendingKey];
            }
        }
        if (changed) {
            this.state.pending_mysql_state[`channel_cleanup:${channelId}`] = {
                action: 'delete_channel',
                channel_id: channelId
            };
        }
        return changed;
    }

    async clearChannelState(channelId) {
        const changed = this.clearChannelStateLocked(toId(channelId));
        if (!changed) return false;
        this.promoteDirtyUsage();
        await this.trySyncMysql();
        this.saveJson();
        return true;
    }

    // Delete the channel's own rule, every rule limited to it, and its learned languages.
    async deleteChannelRules(channelId) {
        const cid = toId(channelId);
        const keys = Object.keys(this.state.rules).filter(key => {
            const rule = this.state.rules[key];
            return (rule.target_type === 'channel' && idEquals(rule.target_id, cid)) || ruleChannelId(rule) === cid;
        });
        for (const key of keys) {
            delete this.state.rules[key];
            this.state.pending_mysql_rules[key] = { action: 'delete' };
        }
        const stateChanged = this.clearChannelStateLocked(cid);
        if (keys.length === 0 && !stateChanged) return 0;
        this.promoteDirtyUsage();
        this.refreshRuleChannels();
        await this.trySyncMysql();
        this.saveJson();
        return keys.length;
    }

    trackedChannelIds() {
        const ids = new Set();
        for (const rule of Object.values(this.state.rules)) {
            if (rule.target_type === 'channel') {
                ids.add(toId(rule.target_id ?? 0));
                continue;
            }
            const scope = ruleChannelId(rule);
            if (scope !== null) ids.add(scope);
        }
        const learned = this.state.learned;
        for (const channelId of Object.keys(learned.channel)) {
            if (DIGITS_PATTERN.test(channelId)) ids.add(channelId);
        }
        for (const bucketName of ['user_channel', 'role_channel']) {
            for (const pair of Object.keys(learned[bucketName])) {
                const channelPart = pair.split(':', 1)[0];
                if (DIGITS_PATTERN.test(channelPart)) ids.add(channelPart);
            }
        }
        ids.delete('0');
        return ids;
    }

    getRuntimeChannelState() {
        const learned = this.state.learned;
        const channelLanguages = {};
        for (const [channelId, lang] of Object.entries(learned.channel)) {
            if (DIGITS_PATTERN.test(channelId)) channelLanguages[channelId] = lang;
        }
        const userLanguages = {};
        for (const [userId, lang] of Object.entries(learned.user)) {
            if (DIGITS_PATTERN.test(userId)) userLanguages[userId] = lang;
        }
        const userChannelLanguages = {};
        for (const [pair, lang] of Object.entries(learned.user_channel)) {
            const parts = pair.split(':');
            if (parts.length === 2 && DIGITS_PATTERN.test(parts[0]) && DIGITS_PATTERN.test(parts[1])) {
                userChannelLanguages[`${parts[0]}:${parts[1]}`] = lang;
            }
        }
        const roleLanguages = {};
        for (const [pair, lang] of Object.entries(learned.role_channel)) {
            const parts = pair.split(':');
            if (parts.length === 2 && DIGITS_PATTERN.test(parts[0]) && DIGITS_PATTERN.test(parts[1])) {
                roleLanguages[`${parts[0]}:${parts[1]}`] = lang;
            }
        }
        return {
            channel_languages: channelLanguages,
            user_languages: userLanguages,
            user_channel_languages: userChannelLanguages,
            role_languages: roleLanguages,
            speaker_languages: Object.fromEntries(
                Object.entries(learned.speaker).filter(([userId]) => DIGITS_PATTERN.test(userId)))
        };
    }

    // Persist newly detected Auto-Detect languages when they differ from stored state.
    async saveLearnedLanguages({
        channelLanguage = null,
        userChannelLanguages = [],
        roleChannelLanguages = []
    } = {}) {
        const learned = this.state.learned;
        let changed = false;
        if (channelLanguage !== null && channelLanguage !== undefined) {
            const cid = toId(channelLanguage[0]);
            const lang = String(channelLanguage[1]);
            if (learned.channel[cid] !== lang) {
                learned.channel[cid] = lang;
                this.state.pending_mysql_state[`learned:channel:${cid}`] = {
                    action: 'upsert',
                    channel_id: cid,
                    value: { lang }
                };
                changed = true;
            }
        }

        for (const entry of userChannelLanguages || []) {
            const cid = toId(entry[0]);
            const uid = toId(entry[1]);
            const lang = String(entry[2]);
            const pair = `${cid}:${uid}`;
            if (learned.user_channel[pair] !== lang) {
                learned.user_channel[pair] = lang;
                this.state.pending_mysql_state[`learned:user_channel:${pair}`] = {
                    action: 'upsert',
                    channel_id: cid,
                    value: { lang }
                };
                changed = true;
            }
            if (learned.user[uid] !== lang) {
                delete learned.user[uid];
                learned.user[uid] = lang;
                this.state.pending_mysql_state[`learned:user:${uid}`] = {
                    action: 'upsert',
                    channel_id: null,
                    value: { lang }
                };
                changed = true;
            }
        }

        for (const entry of roleChannelLanguages || []) {
            const cid = toId(entry[0]);
            const rid = toId(entry[1]);
            const lang = String(entry[2]);
            const pair = `${cid}:${rid}`;
            if (learned.role_channel[pair] !== lang) {
                learned.role_channel[pair] = lang;
                this.state.pending_mysql_state[`learned:role_channel:${pair}`] = {
                    action: 'upsert',
                    channel_id: cid,
                    value: { lang }
                };
                changed = true;
            }
        }

        if (!changed) return false;
        this.pruneLocal();
        await this.trySyncMysql();
        this.saveJson();
        return true;
    }

    // Persist a member's usual language, or forget it when language is null; returns whether storage changed.
    async saveSpeakerLanguage(userId, language) {
        const uid = toId(userId);
        const speakers = this.state.learned.speaker;
        if ((speakers[uid] ?? null) === language) return false;
        const pending = this.state.pending_mysql_state;
        delete speakers[uid];
        if (language) {
            speakers[uid] = language;
            pending[`learned:speaker:${uid}`] = { action: 'upsert', channel_id: null, value: { lang: language } };
        } else {
            pending[`learned:speaker:${uid}`] = { action: 'delete' };
        }
        const members = Object.keys(speakers);
        for (const oldest of members.slice(0, Math.max(0, members.length - this.maxSpeakerLanguages))) {
            delete speakers[oldest];
            pending[`learned:speaker:${oldest}`] = { action: 'delete' };
        }
        await this.trySyncMysql();
        this.saveJson();
        return true;
    }

    ensureUsageRow(periodType, periodKey, provider) {
        const key = makeUsageKey(periodType, periodKey, provider);
        let row = this.state.usage[key];
        if (!row) {
            row = {
                usage_key: key,
                period_type: periodType,
                period_key: periodKey,
                provider,
                requests_count: 0,
                chars_count: 0,
                cache_hits: 0,
                errors_count: 0,
                rate_limits_count: 0,
                cooldown_until: null,
                last_error: null
            };
            this.state.usage[key] = row;
        }
        return row;
    }

    applyUsage(provider, {
        current,
        requests = 0,
        chars = 0,
        cacheHits = 0,
        errors = 0,
        rateLimits = 0,
        cooldownUntil = null,
        lastError = null,
        cacheHitOnly = false
    } = {}) {
        const dayKey = utcDayKey(current);
        const monthKey = utcMonthKey(current);
        const cooldownIso = cooldownUntil === null || cooldownUntil === undefined
            ? null : toUtcDate(cooldownUntil).toISOString();
        for (const [periodType, periodKey] of [['day', dayKey], ['month', monthKey]]) {
            const row = this.ensureUsageRow(periodType, periodKey, provider);
            row.requests_count = Number(row.requests_count || 0) + Number(requests);
            row.chars_count = Number(row.chars_count || 0) + Number(chars);
            row.cache_hits = Number(row.cache_hits || 0) + Number(cacheHits);
            row.errors_count = Number(row.errors_count || 0) + Number(errors);
            row.rate_limits_count = Number(row.rate_limits_count || 0) + Number(rateLimits);
            if (cooldownIso !== null) row.cooldown_until = cooldownIso;
            if (lastError !== null && lastError !== undefined) row.last_error = String(lastError).slice(0, 250);
            if (cacheHitOnly) this.dirtyUsageKeys.add(row.usage_key);
            else this.state.pending_mysql_usage[row.usage_key] = copy(row);
        }
        if (cacheHitOnly) return;
        if (cooldownIso !== null) {
            this.state.cooldowns[provider] = {
                cooldown_until: cooldownIso,
                last_error: lastError ? String(lastError).slice(0, 250) : null
            };
        } else if (Number(requests) > 0 && this.state.cooldowns[provider]) {
            const until = parseUtcDateTime(this.state.cooldowns[provider].cooldown_until);
            if (!until || until.getTime() <= toUtcDate(current).getTime()) delete this.state.cooldowns[provider];
        }
    }

    async recordUsage(provider, {
        requests = 0,
        chars = 0,
        cacheHits = 0,
        errors = 0,
        rateLimits = 0,
        cooldownUntil = null,
        lastError = null,
        now = null
    } = {}) {
        const current = toUtcDate(now);
        const cacheHitOnly = Number(cacheHits) > 0 && Number(requests) === 0 && Number(chars) === 0
            && Number(errors) === 0 && Number(rateLimits) === 0 && cooldownUntil === null && lastError === null;
        this.applyUsage(provider, {
            current,
            requests,
            chars,
            cacheHits,
            errors,
            rateLimits,
            cooldownUntil,
            lastError,
            cacheHitOnly
        });
        if (cacheHitOnly) {
            this.unflushedCacheHits += Number(cacheHits);
            if (this.unflushedCacheHits >= CACHE_HIT_FLUSH_COUNT
                || performance.now() - this.lastCacheHitFlush >= CACHE_HIT_FLUSH_MS) {
                this.promoteDirtyUsage();
                this.pruneLocal();
                await this.trySyncMysql();
                this.saveJson();
            }
            return;
        }
        this.promoteDirtyUsage();
        this.pruneLocal();
        await this.trySyncMysql();
        this.saveJson();
    }

    // Record one live translation's usage and optional cache entry in a single store sync.
    async recordTranslationSuccess(provider, { chars = 0, now = null, cacheEntry = null } = {}) {
        const current = toUtcDate(now);
        const nowIso = current.toISOString();
        this.applyUsage(provider, { current, requests: 1, chars });
        if (cacheEntry) {
            const key = makeCacheKey(cacheEntry.sourceLang, String(cacheEntry.targetLang),
                String(cacheEntry.sourceText), { providerScope: cacheEntry.providerScope });
            const entry = {
                source_lang: String(cacheEntry.sourceLang || 'auto'),
                target_lang: String(cacheEntry.targetLang),
                detected_source_lang: cacheEntry.detectedSourceLang ?? null,
                provider,
                source_text: String(cacheEntry.sourceText),
                translated_text: String(cacheEntry.translatedText),
                hits: 1,
                last_used_at: nowIso,
                created_at: nowIso
            };
            this.state.cache[key] = entry;
            this.state.pending_mysql_cache[key] = copy(entry);
        }
        this.promoteDirtyUsage();
        this.pruneLocal();
        await this.trySyncMysql();
        this.saveJson();
    }

    async clearProviderCooldown(provider) {
        delete this.state.cooldowns[provider];
        for (const [key, row] of Object.entries(this.state.usage)) {
            if (row.provider !== provider) continue;
            if (row.cooldown_until != null || row.last_error != null) {
                row.cooldown_until = null;
                row.last_error = null;
                this.state.pending_mysql_usage[key] = copy(row);
            }
        }
        this.promoteDirtyUsage();
        await this.trySyncMysql(connection => connection.query(
            'UPDATE cc_translation_usage SET cooldown_until = NULL, last_error = NULL '
            + 'WHERE provider = ? AND (cooldown_until IS NOT NULL OR last_error IS NOT NULL)',
            [provider]));
        this.saveJson();
    }

    isQuotaAlertSent(alertKey) {
        return Object.hasOwn(this.state.quota_alerts, alertKey);
    }

    async markQuotaAlertsSent(alertKeys, { now = null } = {}) {
        const stamp = toUtcDate(now).toISOString();
        let changed = false;
        for (const key of alertKeys) {
            if (Object.hasOwn(this.state.quota_alerts, key)) continue;
            this.state.quota_alerts[key] = stamp;
            this.state.pending_mysql_state[`alert:${key}`] = {
                action: 'upsert',
                channel_id: null,
                value: { sent_at: stamp }
            };
            changed = true;
        }
        if (!changed) return;
        this.pruneLocal();
        await this.trySyncMysql();
        this.saveJson();
    }

    // Sum the provider's characters across the monthly usage rows the bot still keeps.
    getTrackedTotalChars(provider) {
        let total = 0;
        for (const row of Object.values(this.state.usage)) {
            if (row.period_type === 'month' && row.provider === provider) total += Number(row.chars_count || 0);
        }
        return total;
    }

    getUsageSnapshot(provider, { now = null } = {}) {
        const current = toUtcDate(now);
        const dayKey = utcDayKey(current);
        const monthKey = utcMonthKey(current);
        const dayRow = copy(this.state.usage[makeUsageKey('day', dayKey, provider)] || {});
        const monthRow = copy(this.state.usage[makeUsageKey('month', monthKey, provider)] || {});
        const cooldown = copy(this.state.cooldowns[provider] || {});
        const until = parseUtcDateTime(cooldown.cooldown_until);
        const activeCooldown = until && until.getTime() > current.getTime() ? until.toISOString() : null;
        return {
            provider,
            day_key: dayKey,
            month_key: monthKey,
            day: {
                requests: Number(dayRow.requests_count || 0),
                chars: Number(dayRow.chars_count || 0),
                cache_hits: Number(dayRow.cache_hits || 0),
                errors: Number(dayRow.errors_count || 0),
                rate_limits: Number(dayRow.rate_limits_count || 0)
            },
            month: {
                requests: Number(monthRow.requests_count || 0),
                chars: Number(monthRow.chars_count || 0),
                cache_hits: Number(monthRow.cache_hits || 0),
                errors: Number(monthRow.errors_count || 0),
                rate_limits: Number(monthRow.rate_limits_count || 0)
            },
            cooldown_until: activeCooldown,
            last_error: activeCooldown ? (cooldown.last_error ?? null) : null
        };
    }

    async getCachedTranslation(sourceLang, targetLang, text, { providerScope = null } = {}) {
        const key = makeCacheKey(sourceLang, targetLang, text, { providerScope });
        const entry = this.state.cache[key];
        if (entry) {
            entry.hits = Number(entry.hits || 1) + 1;
            entry.last_used_at = new Date().toISOString();
            return copy(entry);
        }
        if (!this.canUseMysql() || performance.now() < this.nextRetryAt) return null;

        let loaded = null;
        try {
            loaded = await this.runMysql(async connection => {
                const [rows] = await connection.query(
                    'SELECT source_lang, target_lang, detected_source_lang, provider, source_text, '
                    + "translated_text, hits, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at "
                    + 'FROM cc_translation_cache WHERE cache_key = ?', [key]);
                const row = rows[0];
                if (!row) return null;
                const nowIso = new Date().toISOString();
                const created = parseUtcDateTime(row.created_at);
                const cached = {
                    source_lang: String(row.source_lang),
                    target_lang: String(row.target_lang),
                    detected_source_lang: row.detected_source_lang ? String(row.detected_source_lang) : null,
                    provider: String(row.provider),
                    source_text: String(row.source_text),
                    translated_text: String(row.translated_text),
                    hits: Number(row.hits || 1) + 1,
                    last_used_at: nowIso,
                    created_at: created ? created.toISOString() : nowIso
                };
                await connection.query(
                    'UPDATE cc_translation_cache SET hits = hits + 1, last_used_at = ? WHERE cache_key = ?',
                    [mysqlDateTime(nowIso), key]);
                return cached;
            });
            this.markMysqlUp();
        } catch (error) {
            this.markMysqlDown(error);
            return null;
        }

        if (loaded !== null) {
            this.state.cache[key] = copy(loaded);
            this.pruneLocal();
            this.saveJson();
        }
        return loaded;
    }

    async saveCachedTranslation({
        sourceLang = null,
        targetLang,
        detectedSourceLang = null,
        provider,
        sourceText,
        translatedText,
        providerScope = null
    } = {}) {
        const key = makeCacheKey(sourceLang, targetLang, sourceText, { providerScope });
        const nowIso = new Date().toISOString();
        const entry = {
            source_lang: String(sourceLang || 'auto'),
            target_lang: String(targetLang),
            detected_source_lang: detectedSourceLang ?? null,
            provider,
            source_text: sourceText,
            translated_text: translatedText,
            hits: 1,
            last_used_at: nowIso,
            created_at: nowIso
        };
        this.state.cache[key] = entry;
        this.state.pending_mysql_cache[key] = copy(entry);
        this.promoteDirtyUsage();
        this.pruneLocal();
        await this.trySyncMysql();
        this.saveJson();
    }
}

module.exports = {
    TranslationStore,
    normalizeCacheText,
    makeRuleKey,
    makeUsageKey,
    makeCacheKey,
    ruleChannelId,
    ruleSensitivity,
    ruleMinLetters,
    ruleShortCheckLetters,
    ruleIgnoredLanguages,
    ruleSkipWords,
    ruleProfanityFilter,
    ruleTypoTolerance,
    DEFAULT_SENSITIVITY,
    MAX_FILTER_LETTERS,
    MAX_IGNORED_LANGUAGES,
    MAX_SKIP_WORDS,
    MAX_SKIP_WORD_LENGTH,
    LESS_CHATTER,
    SENSITIVITY_LABELS,
    utcDayKey,
    utcMonthKey
};
