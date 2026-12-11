// Remembers when each member last received the public CC Server Tag shoutout message in the #welcome channel.
'use strict';

const { readJsonObject, writeJsonIfChanged } = require('./jsonFile.js');

const WELCOME_INTERVAL_MS = 30 * 24 * 60 * 60_000;
const STATE_VERSION = 1;

function validState(value) {
    return value.version === STATE_VERSION
        && value.welcomes && typeof value.welcomes === 'object' && !Array.isArray(value.welcomes)
        && Object.entries(value.welcomes).every(
            ([id, at]) => /^\d+$/.test(id) && typeof at === 'string' && Number.isFinite(Date.parse(at))
        );
}

class ServerTagWelcomeLog {
    constructor({ filePath, intervalMs = WELCOME_INTERVAL_MS, now = Date.now } = {}) {
        if (!filePath) throw new TypeError('The CC Server Tag welcome log needs a state file path.');
        Object.assign(this, { filePath, tempFilePath: `${filePath}.tmp`, intervalMs, now });
        this.welcomes = null;
        this.saveFailing = false;
    }

    // A lost history can only repeat a welcome, so an unreadable file starts empty after readJsonObject preserves it.
    load() {
        if (this.welcomes) return this.welcomes;
        let saved = null;
        try {
            saved = readJsonObject(this.filePath, validState);
        } catch (error) {
            console.warn(
                '[CC TAG] CC Server Tag welcome history could not be read; members may be welcomed again.',
                error.preservedPath ? `Original kept at ${error.preservedPath}.` : error.code || error.message
            );
        }
        this.welcomes = new Map(Object.entries(saved?.welcomes ?? {}).map(([id, at]) => [id, Date.parse(at)]));
        return this.welcomes;
    }

    canWelcome(memberId) {
        const last = this.load().get(String(memberId));
        return last === undefined || this.now() - last >= this.intervalMs;
    }

    recordWelcome(memberId) {
        const welcomes = this.load();
        const now = this.now();
        welcomes.set(String(memberId), now);
        for (const [id, at] of welcomes) {
            if (now - at >= this.intervalMs) welcomes.delete(id);
        }
        try {
            writeJsonIfChanged(this.filePath, this.tempFilePath, {
                version: STATE_VERSION,
                welcomes: Object.fromEntries([...welcomes].map(([id, at]) => [id, new Date(at).toISOString()]))
            });
            this.saveFailing = false;
        } catch (error) {
            if (!this.saveFailing) {
                console.warn('[CC TAG] CC Server Tag welcome history could not be saved:', error.code || error.message);
            }
            this.saveFailing = true;
        }
    }
}

module.exports = { ServerTagWelcomeLog, WELCOME_INTERVAL_MS };
