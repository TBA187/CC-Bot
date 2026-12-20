// Small shared helpers for invite tracking: own-property lookups, member roles, locks, deadlines and Discord IDs.
'use strict';

const crypto = require('node:crypto');

const DISCORD_EPOCH_MS = 1420070400000n;

// State documents are plain objects parsed from JSON, so lookups ignore inherited properties.
function own(object, key) {
    if (object === null || typeof object !== 'object' || key === null || key === undefined) return undefined;
    return Object.hasOwn(object, key) ? object[key] : undefined;
}

function isEmpty(value) {
    return !value || (typeof value === 'object' && Object.keys(value).length === 0);
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Role IDs of a discord.js guild member (`roles.cache`) or of raw interaction member data (`roles` array).
function memberRoleIds(member) {
    const roles = member?.roles;
    if (roles?.cache && typeof roles.cache.keys === 'function') return new Set([...roles.cache.keys()].map(String));
    if (Array.isArray(roles)) return new Set(roles.map(role => String(role?.id ?? role)));
    return new Set();
}

function memberHasAnyRole(member, roleIds) {
    const held = memberRoleIds(member);
    return roleIds.some(roleId => roleId !== null && roleId !== undefined && roleId !== '' && held.has(String(roleId)));
}

// Snowflakes are compared as integers without converting them to Number, which would lose precision.
function compareIds(first, second) {
    const a = String(first), b = String(second);
    if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
        const x = BigInt(a), y = BigInt(b);
        return x < y ? -1 : x > y ? 1 : 0;
    }
    return a < b ? -1 : a > b ? 1 : 0;
}

function sortedById(items) {
    return [...items].sort((first, second) => compareIds(first?.id ?? '0', second?.id ?? '0'));
}

function sameSet(first, second) {
    const a = new Set(first), b = new Set(second);
    return a.size === b.size && [...a].every(item => b.has(item));
}

function minString(values) {
    let lowest = null;
    for (const value of values) if (lowest === null || value < lowest) lowest = value;
    return lowest;
}

// JSON with sorted object keys, so equal records always serialize to the same text.
function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(item => stableStringify(item === undefined ? null : item)).join(',')}]`;
    if (isPlainObject(value)) {
        return `{${Object.keys(value).filter(key => value[key] !== undefined).sort()
            .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value === undefined ? null : value);
}

// A first-come, first-served lock for async work. It is not reentrant: a holder must not request it again.
class AsyncLock {
    constructor() {
        this.tail = Promise.resolve();
    }

    run(work) {
        const result = this.tail.then(() => work());
        this.tail = result.then(() => {}, () => {});
        return result;
    }
}

function timeoutError() {
    const error = new Error('');
    error.name = 'TimeoutError';
    return error;
}

// Waits at most `ms` for `work(deadline)`. Discord requests cannot be canceled, so work that continues after the
// deadline calls `deadline.check()` before changing anything.
async function withDeadline(ms, work) {
    const deadline = {
        expired: false,
        check() {
            if (this.expired) throw timeoutError();
        }
    };
    let timer = null;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
            deadline.expired = true;
            reject(timeoutError());
        }, ms);
        timer.unref?.();
    });
    const running = Promise.resolve().then(() => work(deadline));
    try {
        return await Promise.race([running, timeout]);
    } finally {
        clearTimeout(timer);
        running.catch(() => {});
        timeout.catch(() => {});
    }
}

function isShutdownError(error) {
    return error?.code === 'BOT_SHUTTING_DOWN';
}

function isNotFound(error) {
    return Number(error?.status) === 404;
}

function isForbidden(error) {
    return Number(error?.status) === 403;
}

// A Discord-safe idempotency key for one automatic message.
function messageDeliveryNonce(...parts) {
    const digest = crypto.createHash('sha256').update(parts.map(part => String(part ?? '')).join('\x1f'), 'utf8').digest();
    return (digest.readBigUInt64BE(0) & ((1n << 63n) - 1n)).toString();
}

// The lowest snowflake for a moment, for "after" queries of messages and audit log entries.
function snowflakeAt(ms) {
    const offset = BigInt(Math.max(0, Math.floor(ms))) - DISCORD_EPOCH_MS;
    return String(offset > 0n ? offset << 22n : 0n);
}

function channelGuildId(channel) {
    return String(channel?.guildId ?? channel?.guild?.id ?? '');
}

function embedData(embed) {
    if (!embed) return {};
    if (embed.data && typeof embed.data === 'object') return embed.data;
    if (typeof embed.toJSON === 'function') return embed.toJSON();
    return embed;
}

module.exports = {
    own,
    isEmpty,
    isPlainObject,
    memberRoleIds,
    memberHasAnyRole,
    compareIds,
    sortedById,
    sameSet,
    minString,
    stableStringify,
    AsyncLock,
    timeoutError,
    withDeadline,
    isShutdownError,
    isNotFound,
    isForbidden,
    messageDeliveryNonce,
    snowflakeAt,
    channelGuildId,
    embedData
};
