'use strict';

// Splits oversized embed text and embeds across continuation fields, embeds, and messages within Discord's limits.
const crypto = require('node:crypto');
const path = require('node:path');
const { ChannelType, EmbedBuilder, embedLength } = require('discord.js');

const TITLE_LIMIT = 256;
const AUTHOR_NAME_LIMIT = 256;
const FOOTER_TEXT_LIMIT = 2048;
const FIELD_NAME_LIMIT = 256;
const FIELD_VALUE_LIMIT = 1024;
const DESCRIPTION_LIMIT = 4096;
const FIELDS_PER_EMBED = 25;
const EMBEDS_PER_MESSAGE = 10;
// Discord counts this 6,000-character limit across every embed in a single message.
const MESSAGE_EMBED_TEXT_LIMIT = 6000;
const CLOSING_FENCE = '\n```';

function stepBackSurrogate(text, index) {
    if (index > 0 && index < text.length) {
        const high = text.charCodeAt(index - 1);
        const low = text.charCodeAt(index);
        if (high >= 0xD800 && high <= 0xDBFF && low >= 0xDC00 && low <= 0xDFFF) {
            return index - 1;
        }
    }
    return index;
}

function clampFieldName(value) {
    const base = String(value || '\u200B');
    if (base.length <= FIELD_NAME_LIMIT) return base;
    return base.slice(0, stepBackSurrogate(base, FIELD_NAME_LIMIT));
}

function clampMetadata(value, limit) {
    const text = String(value ?? '');
    if (text.length <= limit) return text;
    if (limit <= 1) return text.slice(0, stepBackSurrogate(text, limit));
    const cut = stepBackSurrogate(text, limit - 1);
    return `${text.slice(0, cut).trimEnd()}…`;
}

function partNonce(nonce, index) {
    if (nonce === undefined || nonce === null) return undefined;
    if (index === 0) return nonce;
    return crypto.createHash('sha256').update(`${nonce}\x1f${index}`).digest('hex').slice(0, 24);
}

function continuedFieldName(name) {
    const base = String(name || '\u200B');
    if (/\(continued\):?$/i.test(base)) return clampFieldName(base);
    const hasColon = base.endsWith(':');
    const stem = hasColon ? base.slice(0, -1) : base;
    const suffix = hasColon ? ' (continued):' : ' (continued)';
    const maxStem = FIELD_NAME_LIMIT - suffix.length;
    const clampedStem = stem.length <= maxStem ? stem : stem.slice(0, stepBackSurrogate(stem, maxStem));
    return `${clampedStem}${suffix}`;
}

function scanOpenFence(text) {
    let open = null;
    let index = 0;
    while (index < text.length) {
        const fenceAt = text.indexOf('```', index);
        if (fenceAt === -1) break;
        if (open === null) {
            const after = text.slice(fenceAt + 3);
            const langMatch = /^([A-Za-z0-9_+#.-]{1,32})[ \t]*\n/.exec(after);
            if (langMatch) {
                const bodyStart = fenceAt + 3 + langMatch[0].length;
                open = { reopen: `\`\`\`${langMatch[1]}\n`, bodyStart };
                index = bodyStart;
            } else if (/^[A-Za-z0-9_+#.-]{0,32}[ \t]*$/.test(after)) {
                open = { reopen: `\`\`\`${after.trim()}\n`, bodyStart: text.length };
                break;
            } else {
                open = { reopen: '```\n', bodyStart: fenceAt + 3 };
                index = fenceAt + 3;
            }
        } else {
            open = null;
            index = fenceAt + 3;
        }
    }
    return open;
}

function validHead(remaining, index) {
    const head = remaining.slice(0, index).replace(/[ \t\n]+$/g, '');
    if (!head) return false;
    const fence = scanOpenFence(head);
    return !fence || head.slice(fence.bodyStart).trim().length > 0;
}

function findCutIndex(remaining, maxLen) {
    if (remaining[maxLen] === '\n' && validHead(remaining, maxLen)) return maxLen;

    const lastNewline = remaining.lastIndexOf('\n', maxLen - 1);
    const lineStart = lastNewline + 1;
    const nextNewline = remaining.indexOf('\n', maxLen);
    const lineEnd = nextNewline === -1 ? remaining.length : nextNewline;
    const lineLength = lineEnd - lineStart;

    const earlierNewline = () => {
        for (let nl = lastNewline; nl > 0; nl = remaining.lastIndexOf('\n', nl - 1)) {
            if (validHead(remaining, nl)) return nl;
        }
        return -1;
    };

    if (lineLength <= maxLen) {
        const nl = earlierNewline();
        if (nl !== -1) return nl;
    }

    const window = remaining.slice(0, Math.min(remaining.length, maxLen + 1));
    const sentenceRe = /[.!?…]["')\]*_~`]*(?=[ \t\n]|$)/g;
    sentenceRe.lastIndex = lineStart;
    const sentenceEnds = [];
    for (let match = sentenceRe.exec(window); match; match = sentenceRe.exec(window)) {
        const end = match.index + match[0].length;
        if (end <= maxLen) sentenceEnds.push(end);
    }
    for (let i = sentenceEnds.length - 1; i >= 0; i--) {
        if (validHead(remaining, sentenceEnds[i])) return sentenceEnds[i];
    }

    if (lineStart > 0) {
        const lineSample = remaining.slice(0, Math.min(lineEnd, lineStart + maxLen + 1));
        const firstSentenceRe = /[.!?…]["')\]*_~`]*(?=[ \t\n]|$)/g;
        firstSentenceRe.lastIndex = lineStart;
        const firstMatch = firstSentenceRe.exec(lineSample);
        if (firstMatch && firstMatch.index + firstMatch[0].length - lineStart <= maxLen) {
            const nl = earlierNewline();
            if (nl !== -1) return nl;
        }
    }

    if ((remaining[maxLen] === ' ' || remaining[maxLen] === '\t') && validHead(remaining, maxLen)) {
        return maxLen;
    }
    for (let i = maxLen - 1; i >= lineStart; i--) {
        if ((remaining[i] === ' ' || remaining[i] === '\t') && validHead(remaining, i)) return i;
    }

    if (lineStart > 0) {
        const nl = earlierNewline();
        if (nl !== -1) return nl;
    }

    return stepBackSurrogate(remaining, maxLen);
}

function splitText(text, limit = FIELD_VALUE_LIMIT) {
    if (!Number.isInteger(limit) || limit < 1) {
        throw new RangeError('limit must be a positive integer');
    }
    let remaining = String(text ?? '').replace(/\r\n?/g, '\n');
    if (remaining.length <= limit) return [remaining];

    const parts = [];
    while (remaining.length > limit) {
        let cut = findCutIndex(remaining, limit);
        let head = remaining.slice(0, cut).replace(/[ \t\n]+$/g, '');
        let fence = limit >= 10 ? scanOpenFence(head) : null;
        if (fence && head.length + CLOSING_FENCE.length > limit) {
            cut = findCutIndex(remaining, limit - CLOSING_FENCE.length);
            head = remaining.slice(0, cut).replace(/[ \t\n]+$/g, '');
            fence = scanOpenFence(head);
        }
        if (!head) {
            cut = stepBackSurrogate(remaining, Math.min(limit, remaining.length));
            head = remaining.slice(0, cut);
            fence = limit >= 10 ? scanOpenFence(head) : null;
            if (fence && head.length + CLOSING_FENCE.length > limit) {
                cut = stepBackSurrogate(remaining, Math.min(limit - CLOSING_FENCE.length, remaining.length));
                head = remaining.slice(0, cut);
                fence = scanOpenFence(head);
            }
        }

        remaining = remaining.slice(cut).replace(/^[ \t]+/, '').replace(/^\n+/, '');
        if (fence) {
            const closeMatch = /^[ \t]*```[ \t]*(?:\n|$)/.exec(remaining);
            if (closeMatch) {
                remaining = remaining.slice(closeMatch[0].length);
            } else {
                const reopen = fence.reopen.length + CLOSING_FENCE.length + 1 < limit ? fence.reopen : '```\n';
                remaining = reopen + remaining;
            }
            head += CLOSING_FENCE;
        }
        parts.push(head);
    }

    if (remaining.trim().length > 0 || parts.length === 0) {
        parts.push(remaining);
    }
    return parts;
}

function addSplitField(embed, name, value, options = false) {
    const { inline = false, emptyValue = '*N/A*' } = typeof options === 'boolean'
        ? { inline: options }
        : (options || {});
    const fieldName = clampFieldName(name);
    const normalized = String(value ?? '').replace(/\r\n?/g, '\n').trim() || emptyValue;
    const fields = splitText(normalized, FIELD_VALUE_LIMIT).map((part, index) => ({
        name: index === 0 ? fieldName : continuedFieldName(fieldName),
        value: part,
        inline: Boolean(inline) && index === 0
    }));
    const currentCount = embed.data?.fields?.length || 0;
    if (typeof embed.addFields === 'function' && currentCount + fields.length <= FIELDS_PER_EMBED) {
        embed.addFields(...fields);
    } else {
        embed.data ??= {};
        embed.data.fields ??= [];
        embed.data.fields.push(...fields);
    }
    return embed;
}

function toEmbedData(embedOrData) {
    if (typeof embedOrData?.toJSON === 'function') return embedOrData.toJSON();
    return structuredClone(embedOrData?.data || embedOrData || {});
}

function fitsOneMessage(embedOrData) {
    const data = toEmbedData(embedOrData);
    return (
        embedLength(data) <= MESSAGE_EMBED_TEXT_LIMIT
        && (data.title?.length || 0) <= TITLE_LIMIT
        && (data.author?.name?.length || 0) <= AUTHOR_NAME_LIMIT
        && (data.footer?.text?.length || 0) <= FOOTER_TEXT_LIMIT
        && (data.fields?.length || 0) <= FIELDS_PER_EMBED
        && (data.description?.length || 0) <= DESCRIPTION_LIMIT
        && (data.fields || []).every(field => (
            (field.name?.length || 0) <= FIELD_NAME_LIMIT
            && (field.value?.length || 0) <= FIELD_VALUE_LIMIT
        ))
    );
}

function splitEmbed(embed) {
    const data = toEmbedData(embed);
    if (fitsOneMessage(data)) {
        return [[embed instanceof EmbedBuilder ? embed : EmbedBuilder.from(data)]];
    }

    const title = data.title ? clampMetadata(data.title, TITLE_LIMIT) : null;
    const authorName = data.author?.name ? clampMetadata(data.author.name, AUTHOR_NAME_LIMIT) : null;
    const footerText = data.footer?.text ? clampMetadata(data.footer.text, FOOTER_TEXT_LIMIT) : null;

    const messages = [];
    let messageUsed = 0;

    const makePart = isHeader => {
        const part = new EmbedBuilder();
        if (data.color !== undefined && data.color !== null) part.setColor(data.color);
        if (isHeader) {
            if (title) part.setTitle(title);
            if (data.url) part.setURL(data.url);
            if (data.author) {
                part.setAuthor({
                    name: authorName || '',
                    ...(data.author.url ? { url: data.author.url } : {}),
                    ...(data.author.icon_url ? { iconURL: data.author.icon_url } : {})
                });
            }
            if (data.thumbnail?.url) part.setThumbnail(data.thumbnail.url);
        }
        return part;
    };

    const startEmbed = (incomingSize, isHeader = false) => {
        const baseSize = isHeader ? (title?.length || 0) + (authorName?.length || 0) : 0;
        if (
            !messages.length
            || messages.at(-1).length >= EMBEDS_PER_MESSAGE
            || messageUsed + baseSize + incomingSize > MESSAGE_EMBED_TEXT_LIMIT
        ) {
            messages.push([]);
            messageUsed = 0;
        }
        const part = makePart(isHeader);
        messages.at(-1).push(part);
        messageUsed += baseSize;
        return part;
    };

    let current = startEmbed(0, true);
    if (data.description) {
        for (const [index, text] of splitText(data.description, DESCRIPTION_LIMIT).entries()) {
            if (index > 0 || messageUsed + text.length > MESSAGE_EMBED_TEXT_LIMIT) {
                current = startEmbed(text.length, false);
            }
            current.setDescription(text);
            messageUsed += text.length;
        }
    }

    for (const field of data.fields || []) {
        const baseName = clampFieldName(field.name);
        const rawValue = String(field.value ?? '');
        const parts = splitText(rawValue || '\u200B', FIELD_VALUE_LIMIT);
        for (const [index, value] of parts.entries()) {
            const name = index === 0 ? baseName : continuedFieldName(baseName);
            const size = name.length + value.length;
            if ((current.data.fields?.length || 0) >= FIELDS_PER_EMBED || messageUsed + size > MESSAGE_EMBED_TEXT_LIMIT) {
                current = startEmbed(size, false);
            }
            current.addFields({
                name,
                value,
                inline: Boolean(field.inline) && index === 0
            });
            messageUsed += size;
        }
    }

    const hasTrailer = Boolean(footerText || data.footer?.icon_url || data.timestamp || data.image?.url);
    if (hasTrailer) {
        const footerSize = footerText ? footerText.length : (data.footer?.icon_url ? 1 : 0);
        let lastMessage = messages.at(-1);
        let last = lastMessage.at(-1);
        if (messageUsed + footerSize > MESSAGE_EMBED_TEXT_LIMIT) {
            const lastLen = embedLength(last.toJSON());
            if (lastMessage.length > 1 && lastLen + footerSize <= MESSAGE_EMBED_TEXT_LIMIT) {
                lastMessage.pop();
                messages.push([last]);
                messageUsed = lastLen;
            } else {
                last = startEmbed(footerSize, false);
            }
        }
        if (footerText || data.footer?.icon_url) {
            last.setFooter({
                text: footerText || '\u200B',
                ...(data.footer.icon_url ? { iconURL: data.footer.icon_url } : {})
            });
        }
        if (data.timestamp) last.setTimestamp(new Date(data.timestamp));
        if (data.image?.url) last.setImage(data.image.url);
    }

    return messages;
}

function fileAttachmentName(file) {
    if (file?.name) return String(file.name);
    if (typeof file?.attachment === 'string') return path.basename(file.attachment);
    return null;
}

function referencedAttachmentNames(embeds) {
    const names = new Set();
    const visit = value => {
        if (typeof value === 'string') {
            if (value.startsWith('attachment://')) names.add(value.slice('attachment://'.length));
            return;
        }
        if (Array.isArray(value)) {
            for (const item of value) visit(item);
            return;
        }
        if (value && typeof value === 'object') {
            for (const item of Object.values(value)) visit(item);
        }
    };
    for (const embed of embeds) visit(toEmbedData(embed));
    return names;
}

function resolveMessages(options) {
    if (Array.isArray(options.messages) && options.messages.length) return options.messages;
    if (options.embed) return splitEmbed(options.embed);
    if (Array.isArray(options.embeds) && options.embeds.length) {
        if (options.embeds.length === 1) return splitEmbed(options.embeds[0]);
        const packed = [];
        let used = 0;
        for (const item of options.embeds) {
            for (const chunk of splitEmbed(item)) {
                const chunkChars = chunk.reduce((sum, part) => sum + embedLength(toEmbedData(part)), 0);
                if (
                    !packed.length
                    || packed.at(-1).length + chunk.length > EMBEDS_PER_MESSAGE
                    || used + chunkChars > MESSAGE_EMBED_TEXT_LIMIT
                ) {
                    packed.push([...chunk]);
                    used = chunkChars;
                } else {
                    packed.at(-1).push(...chunk);
                    used += chunkChars;
                }
            }
        }
        return packed;
    }
    return [[]];
}

function isDmTarget(target, firstSent) {
    return typeof target?.createDM === 'function'
        || target?.dmChannel !== undefined
        || target?.type === ChannelType.DM
        || firstSent?.channel?.type === ChannelType.DM;
}

function recordSentMessageGroup(target, sent, options = {}) {
    if (sent.length <= 1 || isDmTarget(target, sent[0])) return;
    const store = options.messageGroupStore ?? target?.client?.embedMessageGroups ?? sent[0]?.client?.embedMessageGroups ?? null;
    if (!store || typeof store.registerGroup !== 'function') return;
    const channelId = sent[0]?.channelId || sent[0]?.channel?.id || target?.id;
    const primaryIds = sent.map(message => message?.id).filter(Boolean);
    if (channelId && primaryIds.length > 1) {
        store.registerGroup({ channelId, primaryIds });
    }
}

async function sendEmbedMessages(target, options = {}) {
    const messages = resolveMessages(options);
    if (messages.length === 1) {
        const payload = { embeds: messages[0] };
        if (options.content !== undefined) payload.content = options.content;
        if (options.files !== undefined) payload.files = options.files;
        if (options.components !== undefined) payload.components = options.components;
        if (options.allowedMentions !== undefined) payload.allowedMentions = options.allowedMentions;
        if (options.reply !== undefined) payload.reply = options.reply;
        if (options.nonce !== undefined) payload.nonce = options.nonce;
        if (options.enforceNonce !== undefined) payload.enforceNonce = options.enforceNonce;
        if (options.flags !== undefined) payload.flags = options.flags;
        return [await target.send(payload)];
    }

    const allFiles = Array.isArray(options.files) ? options.files : [];
    const perMessageNames = messages.map(group => referencedAttachmentNames(group));
    const allReferenced = new Set();
    for (const names of perMessageNames) {
        for (const name of names) allReferenced.add(name);
    }
    const unreferencedFiles = allFiles.filter(file => {
        const name = fileAttachmentName(file);
        return !name || !allReferenced.has(name);
    });

    const sent = [];
    try {
        for (const [index, embeds] of messages.entries()) {
            const isFirst = index === 0;
            const isLast = index === messages.length - 1;
            const payload = {
                embeds,
                allowedMentions: isFirst ? (options.allowedMentions ?? { parse: [] }) : { parse: [] }
            };
            if (isFirst && options.content !== undefined) payload.content = options.content;
            if (isFirst && options.reply !== undefined) payload.reply = options.reply;
            if (isFirst && options.flags !== undefined) payload.flags = options.flags;
            if (options.nonce !== undefined && options.nonce !== null) payload.nonce = partNonce(options.nonce, index);
            if (options.enforceNonce !== undefined) payload.enforceNonce = options.enforceNonce;
            if (isLast && options.components !== undefined) payload.components = options.components;

            const names = perMessageNames[index];
            const msgFiles = allFiles.filter(file => {
                const name = fileAttachmentName(file);
                return name && names.has(name);
            });
            if (isLast && unreferencedFiles.length) msgFiles.push(...unreferencedFiles);
            if (msgFiles.length) payload.files = msgFiles;

            sent.push(await target.send(payload));
        }
    } catch (error) {
        for (const message of sent) {
            try {
                await message?.delete?.();
            } catch {
                // Best-effort cleanup so a retried send does not leave a partial sequence behind.
            }
        }
        throw error;
    }
    recordSentMessageGroup(target, sent, options);
    return sent;
}

module.exports = {
    TITLE_LIMIT,
    AUTHOR_NAME_LIMIT,
    FOOTER_TEXT_LIMIT,
    FIELD_NAME_LIMIT,
    FIELD_VALUE_LIMIT,
    DESCRIPTION_LIMIT,
    FIELDS_PER_EMBED,
    EMBEDS_PER_MESSAGE,
    MESSAGE_EMBED_TEXT_LIMIT,
    addSplitField,
    continuedFieldName,
    fitsOneMessage,
    sendEmbedMessages,
    splitEmbed,
    splitText
};
