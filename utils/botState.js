// Keeps small values that the next start needs on any host: in MySQL, and in a local file while MySQL is unavailable.
'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { readJsonObject, writeJsonIfChanged } = require('./jsonFile.js');

const BEAT_MS = 60_000;
const COPY_KEY = 'running_copy';
const SYSTEMS = { win32: 'Windows', linux: 'Linux', darwin: 'macOS' };

const parsed = json => (typeof json === 'string' || Buffer.isBuffer(json) ? JSON.parse(json) : json);

class BotState {
    constructor({ db, filePath, storageMode = process.env.STORAGE_MODE, now = () => Date.now(), consoleObject = console }) {
        Object.assign(this, { db, filePath, now, console: consoleObject });
        this.useMysql = String(storageMode || 'auto').toLowerCase() !== 'json' && Boolean(db?.hasRequiredConfig);
        // Each entry holds { value, updatedAt } and, until MySQL has it, pending: true.
        this.entries = {};
        this.schemaReady = false;
        this.saving = Promise.resolve();
        // Time of the last sign that Discord events arrive, reported by the gateway. It stands still while paused.
        this.onlineAt = null;
        this.paused = false;
        // The same time of the process before this one, or null if it is unknown.
        this.previousOnlineAt = null;
        // Whether the values of every host are known. Without MySQL only those of this host are.
        this.complete = !this.useMysql;
        this.copy = { id: randomUUID(), system: SYSTEMS[process.platform] ?? process.platform, startedAt: now() };
        this.copySaved = false;
        // How often in a row another copy of the bot had replaced the entry of this one.
        this.copyReplaced = 0;
    }

    // Reads the saved values. While MySQL is unavailable, those of the local file apply.
    async load() {
        try {
            const saved = this.filePath && readJsonObject(this.filePath, value => value.entries && typeof value.entries === 'object');
            this.entries = { ...saved?.entries };
        } catch (error) { this.console.error('[CC LOG] The local bot state could not be read:', error); }
        try { if (this.useMysql) await this.loadMysql(); }
        catch (error) {
            if (!this.db.isClosed && !this.db.isDatabaseUnavailableError?.(error)) {
                this.console.error('[CC LOG] Bot state could not be read from MySQL; the local file is used:', error);
            }
        }
        this.previousOnlineAt = this.get('online');
    }

    async loadMysql() {
        await this.ensureSchema();
        const [rows] = await this.db.query('SELECT state_key, state_json, updated_at_ms FROM cc_bot_state');
        const saved = Object.fromEntries(rows.map(({ state_key: key, state_json: json, updated_at_ms: updatedAt }) =>
            [key, { value: parsed(json), updatedAt: Number(updatedAt) }]));
        // Another host may have changed or cleared what this one saved, so only values that MySQL does not know yet stay.
        for (const [key, entry] of Object.entries(this.entries)) {
            if (entry.pending && entry.updatedAt > (saved[key]?.updatedAt ?? 0)) saved[key] = entry;
        }
        this.entries = saved;
        this.complete = true;
    }

    async ensureSchema() {
        if (this.schemaReady) return;
        await this.db.query(fs.readFileSync(path.join(__dirname, '../sql/create_bot_state_table.sql'), 'utf8'));
        this.schemaReady = true;
    }

    get(key) { return this.entries[key]?.value ?? null; }

    // The saved jobs of a kind as [name, data]. A job is saved before its first step and cleared after its last one.
    jobs(kind) {
        const prefix = `job:${kind}:`;
        return Object.keys(this.entries).filter(key => key.startsWith(prefix) && this.get(key)).map(key => [key.slice(prefix.length), this.get(key)]);
    }

    setJob(kind, name, data) { return this.set(`job:${kind}:${name}`, data); }

    // Saves a value for the next start. null clears it. Never rejects: the local file keeps what MySQL cannot take yet.
    set(key, value) {
        const updatedAt = Math.max(this.now(), (this.entries[key]?.updatedAt || 0) + 1);
        if (this.useMysql) this.entries[key] = { value: value ?? null, updatedAt, pending: true };
        else if (value === null || value === undefined) delete this.entries[key];
        else this.entries[key] = { value, updatedAt };
        this.writeFile();
        this.saving = this.saving.then(() => this.savePending());
        return this.saving;
    }

    async savePending() {
        if (!this.useMysql) return;
        try {
            await this.ensureSchema();
            for (const [key, entry] of Object.entries(this.entries).filter(([, { pending }]) => pending)) {
                if (entry.value === null) {
                    await this.db.query('DELETE FROM cc_bot_state WHERE state_key = ? AND updated_at_ms <= ?', [key, entry.updatedAt]);
                    if (this.entries[key] === entry) delete this.entries[key];
                    continue;
                }
                await this.db.query(`INSERT INTO cc_bot_state (state_key, state_json, updated_at_ms) VALUES (?, ?, ?)
                    ON DUPLICATE KEY UPDATE state_json = IF(VALUES(updated_at_ms) >= updated_at_ms, VALUES(state_json), state_json),
                    updated_at_ms = GREATEST(updated_at_ms, VALUES(updated_at_ms))`, [key, JSON.stringify(entry.value), entry.updatedAt]);
                if (this.entries[key] === entry) this.entries[key] = { value: entry.value, updatedAt: entry.updatedAt };
            }
            this.failed = false;
            this.writeFile();
        } catch (error) {
            // A MySQL outage raises its own alert, and the next beat repeats the save.
            if (!this.failed && !this.db.isClosed && !this.db.isDatabaseUnavailableError?.(error)) {
                this.console.error('[CC LOG] Bot state could not be saved in MySQL; the local file keeps it:', error);
            }
            this.failed = true;
        }
    }

    writeFile() {
        if (!this.filePath) return;
        try { writeJsonIfChanged(this.filePath, `${this.filePath}.tmp`, { version: 1, entries: this.entries }); }
        catch (error) {
            if (!this.fileFailed) this.console.error('[CC LOG] Bot state could not be saved in its local file:', error);
            this.fileFailed = true;
        }
    }

    // Called with the time of each sign that Discord events arrive.
    seen(at) {
        if (!this.stopping && !this.paused) this.onlineAt = at;
    }

    // From now on the bot refuses new events, so the time that the next start has to catch up on begins here.
    beginStop({ connected }) {
        if (connected) this.seen(this.now());
        this.stopping = true;
    }

    // Renews the entry of this process in MySQL, as every running copy of the bot does once a minute. A copy that is just
    // stopping can replace the entry once. Twice in a row means that it keeps running.
    async checkCopies() {
        if (!this.useMysql) return;
        try {
            await this.ensureSchema();
            const [[row]] = await this.db.query('SELECT state_json FROM cc_bot_state WHERE state_key = ?', [COPY_KEY]);
            const other = row && parsed(row.state_json);
            if (this.copySaved && other && other.id !== this.copy.id) {
                if (++this.copyReplaced === 2) this.reportCopy(other);
            } else {
                if (this.copyReplaced > 1) this.console.log('[CC LOG] The other copy of the bot has stopped.');
                this.copyReplaced = 0;
            }
            await this.db.query(`INSERT INTO cc_bot_state (state_key, state_json, updated_at_ms) VALUES (?, ?, ?)
                ON DUPLICATE KEY UPDATE state_json = VALUES(state_json), updated_at_ms = VALUES(updated_at_ms)`,
            [COPY_KEY, JSON.stringify(this.copy), this.now()]);
            this.copySaved = true;
        } catch {
            // savePending reports a failing MySQL. The next entry can be an old one of another copy.
            this.copySaved = false;
        }
    }

    reportCopy(other) {
        const startedAt = new Date(other.startedAt).toISOString().slice(0, 16).replace('T', ' ');
        const text = `[CC LOG] Another copy of the bot is running on ${other.system} since ${startedAt} UTC. `
            + 'Discord sends every command and event to both copies, so members can get messages twice. Stop one of them.';
        // Both copies notice each other. A warning raises a staff alert, so only the copy that started later logs one.
        if (other.startedAt <= this.copy.startedAt) this.console.warn(text);
        else this.console.log(text);
    }

    // Records every minute when Discord events last arrived. onBeat can save more values with it.
    startBeat(onBeat = () => {}) {
        this.beat = () => {
            onBeat();
            return this.onlineAt === null ? this.saving : this.set('online', this.onlineAt);
        };
        const everyMinute = () => {
            void this.checkCopies();
            return this.beat();
        };
        this.timer ??= setInterval(() => { void everyMinute(); }, BEAT_MS);
        this.timer.unref?.();
        return everyMinute();
    }

    async stop() {
        if (!this.timer) return;
        clearInterval(this.timer);
        this.timer = null;
        await this.beat();
    }
}

module.exports = { BotState };
