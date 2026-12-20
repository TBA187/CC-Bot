// Read the times, roles and IDs typed into invite commands and forms.
'use strict';

const { addRelativeDuration, parseRelativeDuration } = require('../../utils/durations.js');
const { InviteError } = require('./errors.js');
const { parseUtcInput } = require('./dates.js');

const ROLE_REFERENCE = /<@&(\d{1,20})>|(?<!\d)(\d{17,20})(?!\d)/g;
const MAX_REQUIRED_ROLES = 10;
const ALL_TIME = new Set(['all', 'all time', 'alltime']);
const BARE_DURATION_UNITS = new Set(['second', 'minute', 'hour', 'day', 'week', 'month', 'year']);

// The shared duration reader explains unusable durations, such as `0d`, with plain errors.
function readDuration(entry) {
    try {
        return parseRelativeDuration(entry);
    } catch (error) {
        throw new InviteError(error.message);
    }
}

function shift(moment, duration, direction) {
    try {
        return addRelativeDuration(moment, { months: direction * duration.months, ms: direction * duration.ms });
    } catch (error) {
        throw new InviteError(error.message);
    }
}

// Reads a live board start: `now`, a time ago such as `7 days`, a UTC date and time, or `all`.
function parseBoardStart(value, { now = new Date() } = {}) {
    let entry = String(value).trim();
    const lowered = entry.toLowerCase();
    if (ALL_TIME.has(lowered)) return null;
    if (lowered === 'now') return new Date(now.getTime());
    if (lowered.endsWith(' ago')) entry = entry.slice(0, -4).trim();
    const duration = readDuration(entry);
    if (duration !== null) return shift(now, duration, -1);
    let start;
    try {
        start = parseUtcInput(entry);
    } catch {
        throw new InviteError('Enter `now`, `all` for all-time, a UTC datetime like `2026-11-20 18:00`, or a past time '
            + 'like `30m`, `7d`, `2w`, `1mo` or `1y`.');
    }
    if (start > now) throw new InviteError('The start time must be in the past.');
    return start;
}

// Reads when a live board ends: a time from now such as `7d` or `1mo`, a UTC date and time, or `never`.
function parseBoardEnd(value, { now = new Date() } = {}) {
    let entry = String(value).trim();
    const lowered = entry.toLowerCase();
    if (['never', 'none', 'no end'].includes(lowered)) return null;
    if (lowered.startsWith('in ')) entry = entry.slice(3).trim();
    const duration = readDuration(entry);
    if (duration !== null) return shift(now, duration, 1);
    let end;
    try {
        end = parseUtcInput(entry);
    } catch {
        throw new InviteError('Use a time from now like `12h`, `7d`, `2w` or `1mo`, a UTC date and time like '
            + '`2027-01-22 18:00`, or `never` for no end.');
    }
    if (end <= now) throw new InviteError('The end time must be in the future.');
    return end;
}

// Reads a past duration such as `7d`, `last 7d`, `2 weeks ago` or `week`; returns null if the text is not one.
function parsePastDuration(entry) {
    let cleaned = entry.trim();
    let lowered = cleaned.toLowerCase();
    for (const prefix of ['last ', 'past ']) {
        if (lowered.startsWith(prefix)) {
            cleaned = cleaned.slice(prefix.length).trim();
            lowered = cleaned.toLowerCase();
            break;
        }
    }
    if (lowered.endsWith(' ago')) {
        cleaned = cleaned.slice(0, -4).trim();
        lowered = cleaned.toLowerCase();
    }
    if (BARE_DURATION_UNITS.has(lowered)) cleaned = `1 ${cleaned}`;
    return readDuration(cleaned);
}

// Reads the optional start and end bounds of `/invites rank` and `/invites leaderboard`.
function parseInviteRange(startTime = null, endTime = null, { now = new Date() } = {}) {
    let since = null;
    const startEntry = startTime === null || startTime === undefined ? '' : String(startTime).trim();
    if (startEntry && !ALL_TIME.has(startEntry.toLowerCase())) {
        const duration = parsePastDuration(startEntry);
        if (duration !== null) {
            since = shift(now, duration, -1);
        } else {
            try {
                since = parseUtcInput(startEntry);
            } catch {
                throw new InviteError('Start time: enter `all`, a UTC datetime like `2026-11-20 18:00`, or a past time '
                    + 'like `1m`, `1h`, `7d`, `2w`, `1mo` or `1y`.');
            }
            if (since >= now) throw new InviteError('The start time must be in the past.');
        }
    }
    let until = null;
    const endEntry = endTime === null || endTime === undefined ? '' : String(endTime).trim();
    if (endEntry && endEntry.toLowerCase() !== 'now') {
        const duration = parsePastDuration(endEntry);
        if (duration !== null) {
            until = shift(now, duration, -1);
        } else {
            try {
                until = parseUtcInput(endEntry);
            } catch {
                throw new InviteError('End time: enter `now` or a UTC datetime like `2026-12-01 18:00`.');
            }
        }
    }
    if (since !== null && until !== null && until <= since) throw new InviteError('The end time must be after the start time.');
    return [since, until];
}

// Reads a live board description; `none` removes it.
function parseBoardDescription(value) {
    const entry = String(value).trim();
    return entry.toLowerCase() === 'none' ? null : entry || null;
}

// Reads the roles that limit a live board from mentions, IDs or names; `all` removes the limit.
function parseRequiredRoles(value, guild) {
    const entry = String(value).trim();
    if (['all', 'everyone'].includes(entry.toLowerCase().replace(/^@+/, ''))) return [];
    const found = [...entry.matchAll(ROLE_REFERENCE)].map(match => match[1] ?? match[2]);
    const roles = [...(guild?.roles?.cache?.values?.() ?? [])];
    // Discord does not suggest every role after "@", so a typed role name is accepted too.
    for (const part of entry.replace(ROLE_REFERENCE, ',').split(/[,@]/)) {
        const name = part.trim();
        if (!name) continue;
        const role = roles.find(item => String(item.name).toLowerCase() === name.toLowerCase());
        if (!role) {
            throw new InviteError(`\`${name.slice(0, 100).replaceAll('`', '')}\` is not a role in this server. Type \`@\` `
                + 'and select each role, separate typed role names with commas, or enter `all`.');
        }
        found.push(String(role.id));
    }
    const selected = [...new Set(found)];
    if (!selected.length || selected.some(role => !guild?.roles?.cache?.get?.(role))) {
        throw new InviteError('Select roles from this server by typing `@`, or enter `all` to show everyone.');
    }
    if (selected.includes(String(guild.id))) return [];
    if (selected.length > MAX_REQUIRED_ROLES) throw new InviteError(`Select up to ${MAX_REQUIRED_ROLES} roles.`);
    return selected;
}

function roleMentions(roles) {
    return roles.map(role => `<@&${role}>`).join(', ');
}

function parseExclusionIds(value) {
    const identifiers = new Set();
    for (const raw of String(value ?? '').replaceAll('\n', ',').split(',')) {
        const part = raw.trim();
        if (!part) continue;
        if (!/^[0-9]+$/.test(part) || part.length > 20 || BigInt(part) <= 0n || BigInt(part) >= 2n ** 64n) {
            throw new InviteError('Enter numeric Discord IDs separated by commas or newlines.');
        }
        identifiers.add(BigInt(part).toString());
    }
    return identifiers;
}

module.exports = {
    MAX_REQUIRED_ROLES,
    parseBoardStart,
    parseBoardEnd,
    parseInviteRange,
    parseBoardDescription,
    parseRequiredRoles,
    roleMentions,
    parseExclusionIds
};
