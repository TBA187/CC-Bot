// Markdown and mention escaping for member names, codes and reasons shown in invite embeds.
'use strict';

const { formatDt, parseUtcDatetime } = require('./dates.js');

// The rules match discord.py's escape_markdown, which the PokéLink bot uses for the same texts: markdown characters,
// quotes, headings, list markers and masked links are escaped, and plain URLs are left unchanged.
const URL_PATTERN = String.raw`<[^: >]+:\/[^ >]+>|(?:https?|steam):\/\/[^\s<]+[^<.,:;"'\]\s]`;
const MARKDOWN_PATTERN = String.raw`[_\\~|*` + '`' + String.raw`]|^>(?:>>)?\s|\[.+\]\(.+\)|^#{1,3}|^\s*-`;
const ESCAPE_PATTERN = new RegExp(`(?<url>${URL_PATTERN})|(?<markdown>${MARKDOWN_PATTERN})`, 'gm');
const MENTION_PATTERN = /@(everyone|here|[!&]?[0-9]{17,20})/g;

function escapeMarkdown(value) {
    return String(value).replace(ESCAPE_PATTERN, (...args) => {
        const groups = args.at(-1);
        return groups.url ?? `\\${groups.markdown}`;
    });
}

function escapeMentions(value) {
    return String(value).replace(MENTION_PATTERN, '@\u200b$1');
}

function text(value) {
    return escapeMentions(escapeMarkdown(String(value)));
}

function stamp(value) {
    const parsed = parseUtcDatetime(value);
    return parsed ? formatDt(parsed, 'f') : 'Unknown';
}

// discord.js validates embed limits with String#length, so text is cut by UTF-16 units without splitting a character.
function clip(value, limit) {
    const content = String(value ?? '');
    if (content.length <= limit) return content;
    let end = limit;
    const last = content.charCodeAt(end - 1);
    if (last >= 0xD800 && last <= 0xDBFF) end -= 1;
    return content.slice(0, end);
}

module.exports = { escapeMarkdown, escapeMentions, text, stamp, clip };
