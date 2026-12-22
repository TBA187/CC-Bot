/**
 * @fileoverview Format UTC log timestamps and normalize bot prefixes.
 * Keep useful component labels and message contents intact across console and file output.
 */
'use strict';

function formatTimestamp(date = new Date()) {
    return '[' + date.toISOString().slice(0, 19).replace('T', ' ') + ']';
}

// For example "45s", "1m 9s" or "10h 9m".
function formatDuration(ms) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    const [size, unit, restSize, restUnit] = seconds < 3600 ? [60, 'm', 1, 's'] : [3600, 'h', 60, 'm'];
    const rest = Math.floor(seconds % size / restSize);
    return `${Math.floor(seconds / size)}${unit}${rest ? ` ${rest}${restUnit}` : ''}`;
}

// For example "2026-12-18 08:49:21 to 18:58:20 UTC (10h 8m)". The end shows its date only when it differs.
function formatTimeSpan(from, to) {
    const [start, end] = [from, to].map(at => new Date(at).toISOString().slice(0, 19).replace('T', ' '));
    return `${start} to ${end.slice(0, 10) === start.slice(0, 10) ? end.slice(11) : end} UTC (${formatDuration(to - from)})`;
}

// Keep component labels and quoted message contents; remove only a line's bot tag.
function stripBotLogPrefix(text) {
    return String(text).replace(/^\[CC LOG\] ?/gmu, '');
}

module.exports = { formatDuration, formatTimeSpan, formatTimestamp, stripBotLogPrefix };
