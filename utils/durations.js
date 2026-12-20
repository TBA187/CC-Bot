'use strict';

// Reads typed durations such as "7 days", "1y 2mo", "1.5h", "a week" or
// "2 months and 3 days". Months and years follow the UTC calendar.

const UNIT_GROUPS = [
    ['s sec secs second seconds', { ms: 1000 }],
    ['m min mins minute minutes', { ms: 60_000 }],
    ['h hr hrs hour hours', { ms: 3_600_000 }],
    ['d day days', { ms: 86_400_000 }],
    ['w wk wks week weeks', { ms: 604_800_000 }],
    // "m" means minutes, so months need "mo" or longer.
    ['mo mos mon mth mths month months', { months: 1 }],
    ['y yr yrs year years', { months: 12 }]
];
const UNITS = new Map(UNIT_GROUPS.flatMap(([names, unit]) => names.split(' ').map(name => [name, unit])));
const WORD_AMOUNTS = { a: 1, an: 1, one: 1 };
// Longer names are tried first and a unit cannot run into a letter, so "1mo" is
// never "1m" plus "o". A word amount needs a space after it, so the "and" in
// "2 months and 3 days" is not read as "an d" (one day).
const PART_RE = new RegExp(String.raw`(\d+(?:\.\d+)?|\.\d+|(?:an|a|one)(?=\s))\s*(`
    + [...UNITS.keys()].sort((first, second) => second.length - first.length).join('|') + ')(?![a-z])', 'giu');
const SEPARATOR_RE = /^(?:[\s,+&]|and\b)*$/iu;
// ISO 8601 four-digit years. The upper bound is also the end of the MySQL DATETIME range.
const MIN_SUPPORTED_MS = new Date(0).setUTCFullYear(1, 0, 1);
const MAX_SUPPORTED_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const RANGE_ERROR = 'That duration reaches past the supported date range.';

// Returns { months, ms }, or null when the text is not a duration so callers can
// try other formats. Throws for a duration that is readable but not usable.
function parseRelativeDuration(value) {
    const text = String(value ?? '').trim();
    let position = 0, months = 0, ms = 0, matched = false;
    for (const match of text.matchAll(PART_RE)) {
        if (!SEPARATOR_RE.test(text.slice(position, match.index))) return null;
        const word = match[1].toLowerCase();
        const amount = WORD_AMOUNTS[word] ?? Number(word);
        const unit = UNITS.get(match[2].toLowerCase());
        months += amount * (unit.months || 0);
        ms += amount * (unit.ms || 0);
        matched = true;
        position = match.index + match[0].length;
    }
    if (!matched || !SEPARATOR_RE.test(text.slice(position))) return null;
    if (!Number.isFinite(months) || !Number.isFinite(ms)) throw new Error(RANGE_ERROR);
    const wholeMonths = Math.round(months);
    if (Math.abs(months - wholeMonths) > 1e-9) {
        throw new Error('Months and years must add up to whole months, such as `1.5y` (18 months).');
    }
    const wholeMs = Math.round(ms);
    if (!wholeMonths && wholeMs <= 0) throw new Error('The duration must be more than zero.');
    return { months: wholeMonths, ms: wholeMs };
}

// Shifts by whole calendar months, keeping the time of day and clamping the day
// to the target month (one month after January 31 is the end of February), then
// adds the remaining milliseconds. Negative months and milliseconds shift back.
function addRelativeDuration(start, { months = 0, ms = 0 }) {
    const base = new Date(start instanceof Date ? start.getTime() : start);
    let result = base.getTime();
    if (months) {
        const total = base.getUTCFullYear() * 12 + base.getUTCMonth() + months;
        const year = Math.floor(total / 12), month = total - year * 12;
        // setUTCFullYear avoids Date.UTC's mapping of years 0-99 to 1900-1999.
        const lastDay = new Date(0);
        lastDay.setUTCFullYear(year, month + 1, 0);
        const shifted = new Date(base.getTime());
        shifted.setUTCFullYear(year, month, Math.min(base.getUTCDate(), lastDay.getUTCDate()));
        result = shifted.getTime();
    }
    result += ms;
    if (!Number.isFinite(result) || result < MIN_SUPPORTED_MS || result > MAX_SUPPORTED_MS) throw new Error(RANGE_ERROR);
    return new Date(result);
}

module.exports = { parseRelativeDuration, addRelativeDuration, MIN_SUPPORTED_MS, MAX_SUPPORTED_MS };
