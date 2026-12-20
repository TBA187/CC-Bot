'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRelativeDuration, addRelativeDuration, MAX_SUPPORTED_MS, MIN_SUPPORTED_MS } = require('../utils/durations.js');

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR, WEEK = 7 * DAY;
const after = (text, start = '2026-01-31T12:00:00.000Z') => addRelativeDuration(new Date(start), parseRelativeDuration(text)).toISOString();

test('every unit name is read case-insensitively, and "m" always means minutes', () => {
    const groups = [
        ['s sec secs second seconds', { months: 0, ms: 2 * SECOND }],
        ['m min mins minute minutes', { months: 0, ms: 2 * MINUTE }],
        ['h hr hrs hour hours', { months: 0, ms: 2 * HOUR }],
        ['d day days', { months: 0, ms: 2 * DAY }],
        ['w wk wks week weeks', { months: 0, ms: 2 * WEEK }],
        ['mo mos mon mth mths month months', { months: 2, ms: 0 }],
        ['y yr yrs year years', { months: 24, ms: 0 }]
    ];
    for (const [names, expected] of groups) {
        for (const name of names.split(' ')) {
            for (const text of [`2${name}`, `2 ${name}`, `2 ${name.toUpperCase()}`]) {
                assert.deepEqual(parseRelativeDuration(text), expected, text);
            }
        }
    }
    assert.deepEqual(parseRelativeDuration('1m'), { months: 0, ms: MINUTE });
    assert.deepEqual(parseRelativeDuration('1mo'), { months: 1, ms: 0 });
    assert.deepEqual(parseRelativeDuration('1min'), { months: 0, ms: MINUTE });
});

test('parts can be joined directly or separated by spaces, commas, plus, ampersand or "and"', () => {
    const expected = { months: 0, ms: DAY + 5 * HOUR + 30 * MINUTE };
    for (const text of ['1d5h30m', '1d 5h 30m', '1 day, 5 hours, 30 minutes', '1d + 5h + 30m', '1d & 5h & 30m',
        '1 day 5 hours and 30 minutes', '  1D5H30M  ', '1d, 5h and 30m,']) {
        assert.deepEqual(parseRelativeDuration(text), expected, text);
    }
    assert.deepEqual(parseRelativeDuration('1y 2mo 3w'), { months: 14, ms: 3 * WEEK });
});

test('decimals and the words a, an and one are amounts, but "and" is never "an d"', () => {
    assert.deepEqual(parseRelativeDuration('1.5h'), { months: 0, ms: 90 * MINUTE });
    assert.deepEqual(parseRelativeDuration('.5d'), { months: 0, ms: 12 * HOUR });
    assert.deepEqual(parseRelativeDuration('1.5y'), { months: 18, ms: 0 });
    assert.deepEqual(parseRelativeDuration('a week'), { months: 0, ms: WEEK });
    assert.deepEqual(parseRelativeDuration('an hour'), { months: 0, ms: HOUR });
    assert.deepEqual(parseRelativeDuration('One Day'), { months: 0, ms: DAY });
    assert.deepEqual(parseRelativeDuration('a month and a day'), { months: 1, ms: DAY });
    assert.deepEqual(parseRelativeDuration('2 months and 3 days'), { months: 2, ms: 3 * DAY });
    assert.equal(parseRelativeDuration('aweek'), null);
    assert.deepEqual(parseRelativeDuration('2 months and'), { months: 2, ms: 0 }, 'a trailing separator is ignored');
});

test('text that is not a duration returns null so other formats can be tried', () => {
    for (const text of ['', '   ', 'tomorrow', '2026-07-01 18:30', 'May 5', '5', 'h', '5 hourz', '5 hours ago', 'in 5 hours',
        '1.5.5h', '1d banana', '1moo', '5 o', 'and 5h x', '-5h', '5h-3m']) {
        assert.equal(parseRelativeDuration(text), null, text);
    }
    assert.equal(parseRelativeDuration(null), null);
});

test('months and years must be whole, a zero total is refused, and huge amounts fail clearly', () => {
    assert.throws(() => parseRelativeDuration('0.5mo'), /whole months, such as `1\.5y` \(18 months\)/);
    assert.throws(() => parseRelativeDuration('1.1y'), /whole months/);
    for (const text of ['0h', '0 days 0 minutes', '0.0001s', '0mo']) {
        assert.throws(() => parseRelativeDuration(text), { message: 'The duration must be more than zero.' }, text);
    }
    assert.throws(() => parseRelativeDuration(`${'9'.repeat(400)} days`), /supported date range/);
});

test('calendar months clamp to the end of shorter months and follow leap years in UTC', () => {
    assert.equal(after('1mo'), '2026-02-28T12:00:00.000Z', 'January 31 plus one month is not March 3');
    assert.equal(after('1mo', '2028-01-31T12:00:00.000Z'), '2028-02-29T12:00:00.000Z');
    assert.equal(after('1y', '2028-02-29T00:30:00.000Z'), '2029-02-28T00:30:00.000Z');
    assert.equal(after('4y', '2028-02-29T00:30:00.000Z'), '2032-02-29T00:30:00.000Z');
    assert.equal(after('2mo'), '2026-03-31T12:00:00.000Z');
    assert.equal(after('11mo'), '2026-12-31T12:00:00.000Z');
    assert.equal(after('13mo'), '2027-02-28T12:00:00.000Z');
    assert.equal(after('1mo 1d'), '2026-03-01T12:00:00.000Z', 'months first, then the remaining time');
    assert.equal(after('36h'), '2026-02-02T00:00:00.000Z');
    assert.equal(after('1mo', '2026-03-31T23:59:59.999Z'), '2026-04-30T23:59:59.999Z');
});

test('results past the supported date range are refused instead of producing Invalid Date', () => {
    assert.throws(() => after('9000y'), /supported date range/);
    assert.throws(() => after('300000y'), /supported date range/);
    assert.throws(() => addRelativeDuration(new Date(MAX_SUPPORTED_MS), { months: 0, ms: 1 }), /supported date range/);
    assert.equal(addRelativeDuration(new Date(MAX_SUPPORTED_MS - 1), { months: 0, ms: 1 }).getTime(), MAX_SUPPORTED_MS);
    assert.equal(addRelativeDuration(Date.UTC(2026, 0, 1), { months: 0, ms: HOUR }).toISOString(), '2026-01-01T01:00:00.000Z');
});

test('negative durations shift back by calendar months and stop at year 1', () => {
    const start = Date.parse('2026-03-31T12:00:00.000Z');
    assert.equal(addRelativeDuration(start, { months: -1, ms: 0 }).toISOString(), '2026-02-28T12:00:00.000Z');
    assert.equal(addRelativeDuration(start, { months: -12, ms: -HOUR }).toISOString(), '2025-03-31T11:00:00.000Z');
    assert.equal(addRelativeDuration(start, { months: 0, ms: -WEEK }).toISOString(), '2026-03-24T12:00:00.000Z');
    assert.equal(new Date(MIN_SUPPORTED_MS).toISOString(), '0001-01-01T00:00:00.000Z');
    assert.equal(addRelativeDuration(new Date(MIN_SUPPORTED_MS + 1), { months: 0, ms: -1 }).getTime(), MIN_SUPPORTED_MS);
    assert.throws(() => addRelativeDuration(new Date(MIN_SUPPORTED_MS), { months: 0, ms: -1 }), /supported date range/);
    assert.throws(() => addRelativeDuration(start, { months: -2026 * 12, ms: 0 }), /supported date range/);
});
