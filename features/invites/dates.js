// UTC instants for stored invite records, typed dates and times, and Discord timestamps for displays.
'use strict';

const { InviteError } = require('./errors.js');

// ISO 8601 four-digit years, 1 to 9999. The upper bound is also the end of the MySQL DATETIME range.
const MIN_DATE_MS = new Date(0).setUTCFullYear(1, 0, 1);
const MAX_DATE_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
// ISO 8601 dates with an optional time and offset. A one-digit month or day is accepted, as in `2026-3-5`.
const ISO_PATTERN = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[Tt ](\d{2})(?::(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?)?(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;

function utcTimestamp(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
    const date = new Date(0);
    // setUTCFullYear avoids Date.UTC's mapping of years 0-99 to 1900-1999.
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, ms);
    return date.getTime();
}

function daysInMonth(year, month) {
    return new Date(utcTimestamp(year, month + 1, 0)).getUTCDate();
}

// Returns the instant as milliseconds, or null when the text is not a readable ISO datetime.
function parseIsoMs(value) {
    const match = ISO_PATTERN.exec(String(value).trim());
    if (!match) return null;
    const [, yearText, monthText, dayText, hourText, minuteText, secondText, fraction, offset] = match;
    const [year, month, day] = [yearText, monthText, dayText].map(Number);
    const [hour, minute, second] = [hourText, minuteText, secondText].map(part => Number(part || 0));
    if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
    if (hour > 23 || minute > 59 || second > 59) return null;
    const ms = Number(`${fraction || ''}000`.slice(0, 3));
    let offsetMinutes = 0;
    if (offset && offset.toUpperCase() !== 'Z') {
        const digits = offset.slice(1).replace(':', '');
        const hours = Number(digits.slice(0, 2));
        const minutes = Number(digits.slice(2) || 0);
        if (hours > 23 || minutes > 59) return null;
        offsetMinutes = (offset.startsWith('-') ? -1 : 1) * (hours * 60 + minutes);
    }
    const instant = utcTimestamp(year, month, day, hour, minute, second, ms) - offsetMinutes * 60_000;
    return instant >= MIN_DATE_MS && instant <= MAX_DATE_MS ? instant : null;
}

// Reads a stored timestamp. A value without an offset, such as a MySQL DATETIME, is UTC.
function parseUtcDatetime(value) {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? new Date(value.getTime()) : null;
    const instant = parseIsoMs(value);
    return instant === null ? null : new Date(instant);
}

// Reads a datetime typed by a member; one without an offset, or ending in `UTC`, is UTC.
function parseUtcInput(value) {
    let entry = String(value).trim();
    if (entry.toUpperCase().endsWith('UTC')) entry = entry.slice(0, -3).trim();
    const instant = parseIsoMs(entry);
    if (instant === null) throw new InviteError('The datetime is not a supported ISO datetime in the UTC range.');
    return new Date(instant);
}

function toIso(value) {
    return new Date(value instanceof Date ? value.getTime() : value).toISOString();
}

// Discord reports join times with microseconds in join events but only milliseconds in member lists, so one join
// can arrive as two slightly different values. Leaving and rejoining always takes longer than a second.
function sameJoinTime(first, second) {
    const a = parseUtcDatetime(first), b = parseUtcDatetime(second);
    return a !== null && b !== null && Math.abs(a.getTime() - b.getTime()) < 1000;
}

function mysqlDatetime(value, now = Date.now()) {
    const iso = (parseUtcDatetime(value) ?? new Date(now)).toISOString();
    return `${iso.slice(0, 10)} ${iso.slice(11, 23)}000`;
}

// A Discord timestamp, shown in each viewer's own time zone.
function formatDt(value, style = 'f') {
    const ms = value instanceof Date ? value.getTime() : Number(value);
    return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

// Fixed UTC text for places that cannot show Discord timestamps, such as select menus.
function utcText(value) {
    const iso = toIso(value);
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function utcDateKey(value) {
    return toIso(value).slice(0, 10);
}

module.exports = {
    MIN_DATE_MS,
    MAX_DATE_MS,
    parseUtcDatetime,
    parseUtcInput,
    toIso,
    sameJoinTime,
    mysqlDatetime,
    formatDt,
    utcText,
    utcDateKey
};
