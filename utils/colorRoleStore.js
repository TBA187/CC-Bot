// Persist saved preset and personal color role IDs in JSON.
'use strict';

const { readJsonObject, writeJsonIfChanged } = require('./jsonFile.js');

const STATE_VERSION = 1;

function validIdMap(value, keyPattern = null) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.entries(value).every(([key, roleId]) => (
        (!keyPattern || keyPattern.test(key))
        && typeof roleId === 'string'
        && /^\d+$/.test(roleId)
    ));
}

function validState(value) {
    return value.version === STATE_VERSION
        && validIdMap(value.presets)
        && validIdMap(value.custom, /^\d+$/);
}

class ColorRoleStore {
    constructor({ filePath } = {}) {
        if (!filePath) throw new TypeError('The color role store needs a state file path.');
        this.filePath = filePath;
        this.tempFilePath = `${filePath}.tmp`;
        this.state = null;
    }

    load() {
        if (this.state) return this.state;
        const saved = readJsonObject(this.filePath, validState);
        this.state = {
            presets: saved ? { ...saved.presets } : {},
            custom: saved ? { ...saved.custom } : {}
        };
        return this.state;
    }

    save(nextState) {
        const snapshot = {
            presets: { ...nextState.presets },
            custom: { ...nextState.custom }
        };
        writeJsonIfChanged(this.filePath, this.tempFilePath, {
            version: STATE_VERSION,
            presets: snapshot.presets,
            custom: snapshot.custom
        });
        this.state = snapshot;
    }

    getPresetRoleId(presetId) {
        const key = String(presetId ?? '');
        if (!key) return null;
        return this.load().presets[key] ?? null;
    }

    getAllPresetRoleIds() {
        return Object.values(this.load().presets);
    }

    getPresetEntries() {
        return Object.entries(this.load().presets);
    }

    setPresetRoleId(presetId, roleId) {
        const key = String(presetId ?? '');
        if (!key) throw new TypeError('Preset ID is required.');
        const state = this.load();
        const nextRoleId = roleId == null ? null : String(roleId);
        if (nextRoleId !== null && !/^\d+$/.test(nextRoleId)) {
            throw new TypeError('Preset role ID must be a numeric string.');
        }
        const current = state.presets[key] ?? null;
        if (current === nextRoleId) return false;
        const presets = { ...state.presets };
        if (nextRoleId === null) delete presets[key];
        else presets[key] = nextRoleId;
        this.save({ presets, custom: state.custom });
        return true;
    }

    getCustomRoleId(memberId) {
        const key = String(memberId ?? '');
        if (!key) return null;
        return this.load().custom[key] ?? null;
    }

    getAllCustomRoleIds() {
        return Object.values(this.load().custom);
    }

    getCustomEntries() {
        return Object.entries(this.load().custom);
    }

    isCustomRoleId(roleId) {
        const target = String(roleId ?? '');
        if (!target) return false;
        return Object.values(this.load().custom).includes(target);
    }

    setCustomRoleId(memberId, roleId) {
        const key = String(memberId ?? '');
        if (!/^\d+$/.test(key)) throw new TypeError('Member ID must be a numeric string.');
        const state = this.load();
        const nextRoleId = roleId == null ? null : String(roleId);
        if (nextRoleId !== null && !/^\d+$/.test(nextRoleId)) {
            throw new TypeError('Personal color role ID must be a numeric string.');
        }
        const current = state.custom[key] ?? null;
        if (current === nextRoleId) return false;
        const custom = { ...state.custom };
        if (nextRoleId === null) delete custom[key];
        else custom[key] = nextRoleId;
        this.save({ presets: state.presets, custom });
        return true;
    }
}

module.exports = { ColorRoleStore };
