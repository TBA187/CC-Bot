'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, embedLength } = require('discord.js');
const {
    AUTHOR_NAME_LIMIT,
    DESCRIPTION_LIMIT,
    EMBEDS_PER_MESSAGE,
    FIELDS_PER_EMBED,
    FIELD_NAME_LIMIT,
    FIELD_VALUE_LIMIT,
    FOOTER_TEXT_LIMIT,
    MESSAGE_EMBED_TEXT_LIMIT,
    TITLE_LIMIT,
    addSplitField,
    continuedFieldName,
    fitsOneMessage,
    sendEmbedMessages,
    splitEmbed,
    splitText
} = require('../utils/embedSplit.js');

function flattenEmbeds(messages) {
    return messages.flatMap(group => group);
}

test('splitText ends parts at line breaks first and moves whole lines forward', () => {
    const lines = Array.from({ length: 40 }, (_, index) => (
        `Line ${index}: 252 Atk / 252 Spe / 4 HP. Jolly nature.`
    ));
    const input = lines.join('\n');
    const parts = splitText(input, FIELD_VALUE_LIMIT);

    assert.ok(parts.length > 1);
    assert.ok(parts.every(part => part.length <= FIELD_VALUE_LIMIT));
    assert.ok(parts.every(part => part.endsWith('nature.')));
    assert.equal(parts.join('\n'), input);
});

test('splitText splits a line longer than the limit at sentence boundaries, then between words', () => {
    const sentences = Array.from({ length: 40 }, (_, index) => (
        `Sentence number ${index} explains one detail clearly.`
    ));
    const sentenceInput = sentences.join(' ');
    const sentenceParts = splitText(sentenceInput, FIELD_VALUE_LIMIT);

    assert.ok(sentenceParts.length > 1);
    assert.ok(sentenceParts.every(part => part.length <= FIELD_VALUE_LIMIT));
    assert.ok(sentenceParts.every(part => part.endsWith('clearly.')));
    assert.equal(sentenceParts.join(' '), sentenceInput);

    const words = Array.from({ length: 350 }, (_, index) => `word${index}`).join(' ');
    const wordParts = splitText(words, FIELD_VALUE_LIMIT);
    assert.ok(wordParts.length > 1);
    assert.ok(wordParts.every(part => part.length <= FIELD_VALUE_LIMIT));
    assert.equal(wordParts.join(' '), words);
});

test('splitText breaks at an earlier line break rather than cutting the first word of a long line', () => {
    const prefix = `${'a'.repeat(1015)}\n`;
    const input = `${prefix}superlongwordwithoutanyspacesbeforethelimit ${'b'.repeat(40)}`;
    const parts = splitText(input, FIELD_VALUE_LIMIT);

    assert.equal(parts[0], 'a'.repeat(1015));
    assert.equal(parts[1], `superlongwordwithoutanyspacesbeforethelimit ${'b'.repeat(40)}`);
});

test('splitText uses the full limit without open fences and handles exact-boundary spaces', () => {
    const exactSpace = `${'x'.repeat(1024)} ${'y'.repeat(10)}`;
    const exactParts = splitText(exactSpace, FIELD_VALUE_LIMIT);
    assert.deepEqual(exactParts, ['x'.repeat(1024), 'y'.repeat(10)]);

    const singleLongWord = 'A'.repeat(2500);
    const wordParts = splitText(singleLongWord, FIELD_VALUE_LIMIT);
    assert.deepEqual(wordParts.map(part => part.length), [1024, 1024, 452]);
    assert.equal(wordParts.join(''), singleLongWord);
});

test('splitText cuts single oversized words without splitting UTF-16 surrogate pairs', () => {
    const emojis = '🎉'.repeat(600); // 1200 UTF-16 code units
    const parts = splitText(emojis, FIELD_VALUE_LIMIT);

    assert.equal(parts.length, 2);
    assert.equal(parts[0].length, 1024);
    assert.equal(parts[1].length, 176);
    assert.equal(parts.join(''), emojis);

    const shifted = `a${'🎉'.repeat(600)}`;
    const shiftedParts = splitText(shifted, FIELD_VALUE_LIMIT);
    assert.equal(shiftedParts[0].length, 1023);
    assert.equal(shiftedParts.join(''), shifted);
});

test('splitText closes and reopens code blocks cleanly and terminates on unclosed fences without newlines', () => {
    const codeLines = Array.from({ length: 120 }, (_, index) => `    const value${index} = ${index};`);
    const input = `Intro\n\`\`\`js\n${codeLines.join('\n')}\n   \`\`\`\nAfter`;
    const parts = splitText(input, FIELD_VALUE_LIMIT);

    assert.ok(parts.length > 1);
    for (const part of parts) {
        assert.ok(part.length <= FIELD_VALUE_LIMIT);
        assert.equal((part.match(/```/g) || []).length % 2, 0);
        assert.doesNotMatch(part, /```js\s*```/);
    }
    assert.ok(parts[1].startsWith('```js\n    const '));
    assert.ok(parts.at(-1).endsWith('After'));

    const unclosedNoNewline = `\`\`\`${'A'.repeat(2500)}`;
    const fenceParts = splitText(unclosedNoNewline, FIELD_VALUE_LIMIT);
    assert.ok(fenceParts.length >= 3);
    assert.ok(fenceParts.every(part => part.length <= FIELD_VALUE_LIMIT));
    for (const part of fenceParts.slice(0, -1)) {
        assert.equal((part.match(/```/g) || []).length % 2, 0);
    }
});

test('continuedFieldName preserves colons, avoids duplicate suffixes, and caps at 256 characters', () => {
    assert.equal(continuedFieldName('Interests in game'), 'Interests in game (continued)');
    assert.equal(continuedFieldName('Quoted Message:'), 'Quoted Message (continued):');
    assert.equal(continuedFieldName('Interests (continued)'), 'Interests (continued)');
    assert.equal(continuedFieldName('Quoted (continued):'), 'Quoted (continued):');
    const longContinued = continuedFieldName('X'.repeat(300));
    assert.equal(longContinued.length, FIELD_NAME_LIMIT);
    assert.ok(longContinued.endsWith(' (continued)'));
});

test('addSplitField normalizes empty values and preserves inline only on the first field', () => {
    const embed = new EmbedBuilder();
    addSplitField(embed, 'Details', '   ', { inline: true, emptyValue: '*N/A*' });
    addSplitField(embed, 'Long', Array.from({ length: 220 }, (_, i) => `word${i}`).join(' '), { inline: true });

    const fields = embed.toJSON().fields;
    assert.deepEqual(fields[0], { name: 'Details', value: '*N/A*', inline: true });
    assert.equal(fields[1].name, 'Long');
    assert.equal(fields[1].inline, true);
    assert.equal(fields[2].name, 'Long (continued)');
    assert.equal(fields[2].inline, false);
});

test('splitEmbed returns fitting embeds unchanged and splits oversized embeds with title first and footer last', () => {
    const small = new EmbedBuilder().setTitle('Small').setDescription('Fits');
    assert.equal(fitsOneMessage(small), true);
    assert.deepEqual(splitEmbed(small), [[small]]);

    const timestamp = new Date('2026-12-11T12:00:00.000Z');
    const large = new EmbedBuilder({ description: 'First sentence of description. '.repeat(220) })
        .setTitle('Application')
        .setURL('https://example.com')
        .setColor(0x452366)
        .setAuthor({ name: 'Author', iconURL: 'https://example.com/author.png' })
        .setThumbnail('https://example.com/thumb.png')
        .setFooter({ text: 'Footer text', iconURL: 'attachment://cc_logo.webp' })
        .setTimestamp(timestamp)
        .setImage('attachment://card.png');

    for (let index = 0; index < 30; index++) {
        addSplitField(large, `Field ${index}`, `Answer ${index}. `.repeat(30), { inline: index % 2 === 0 });
    }

    const messages = splitEmbed(large);
    const embeds = flattenEmbeds(messages);

    assert.ok(messages.length > 1);
    assert.equal(embeds[0].toJSON().title, 'Application');
    assert.equal(embeds[0].toJSON().url, 'https://example.com');
    assert.equal(embeds[0].toJSON().author.name, 'Author');
    assert.equal(embeds[0].toJSON().thumbnail.url, 'https://example.com/thumb.png');
    for (const part of embeds.slice(1)) {
        const json = part.toJSON();
        assert.equal(json.title, undefined);
        assert.equal(json.url, undefined);
        assert.equal(json.author, undefined);
        assert.equal(json.thumbnail, undefined);
        assert.equal(json.color, 0x452366);
    }

    const lastJson = embeds.at(-1).toJSON();
    assert.equal(lastJson.footer.text, 'Footer text');
    assert.equal(lastJson.footer.icon_url, 'attachment://cc_logo.webp');
    assert.equal(new Date(lastJson.timestamp).toISOString(), timestamp.toISOString());
    assert.equal(lastJson.image.url, 'attachment://card.png');
    for (const part of embeds.slice(0, -1)) {
        const json = part.toJSON();
        assert.equal(json.footer, undefined);
        assert.equal(json.timestamp, undefined);
        assert.equal(json.image, undefined);
    }

    for (const group of messages) {
        assert.ok(group.length <= EMBEDS_PER_MESSAGE);
        const totalChars = group.reduce((sum, item) => sum + embedLength(item.toJSON()), 0);
        assert.ok(totalChars <= MESSAGE_EMBED_TEXT_LIMIT);
        for (const item of group) {
            const json = item.toJSON();
            assert.ok((json.description || '').length <= DESCRIPTION_LIMIT);
            assert.ok((json.fields || []).length <= FIELDS_PER_EMBED);
            assert.ok((json.fields || []).every(field => field.value.length <= FIELD_VALUE_LIMIT));
        }
    }
});

test('splitEmbed keeps description + large footer within 6000 characters per message', () => {
    const embed = new EmbedBuilder()
        .setTitle('T'.repeat(250))
        .setDescription('D'.repeat(4096))
        .setFooter({ text: 'F'.repeat(1800) });

    const messages = splitEmbed(embed);
    assert.equal(messages.length, 2);
    for (const group of messages) {
        const total = group.reduce((sum, item) => sum + embedLength(item.toJSON()), 0);
        assert.ok(total <= MESSAGE_EMBED_TEXT_LIMIT);
    }
    assert.equal(messages[0][0].toJSON().title, 'T'.repeat(250));
    assert.equal(messages[0][0].toJSON().description, 'D'.repeat(4096));
    assert.equal(messages.at(-1).at(-1).toJSON().footer.text, 'F'.repeat(1800));
});

test('sendEmbedMessages puts content first, components and referenced files properly, and rolls back on failure', async () => {
    const sent = [];
    const channel = {
        async send(payload) {
            const msg = {
                id: `msg-${sent.length + 1}`,
                payload,
                deleted: false,
                async delete() { this.deleted = true; }
            };
            sent.push(msg);
            return msg;
        }
    };
    const embed = new EmbedBuilder()
        .setTitle('Alert')
        .setFooter({ text: 'Footer', iconURL: 'attachment://cc_logo.webp' })
        .setImage('attachment://card.png');
    for (let i = 0; i < 12; i++) {
        embed.addFields({ name: `Field ${i}`, value: 'Word '.repeat(180) });
    }
    const buttons = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('btn').setLabel('Action').setStyle(ButtonStyle.Primary)
    );
    const files = [
        { attachment: Buffer.from('logo'), name: 'cc_logo.webp' },
        { attachment: Buffer.from('card'), name: 'card.png' },
        { attachment: Buffer.from('extra'), name: 'extra.json' }
    ];

    const result = await sendEmbedMessages(channel, {
        content: '<@&role> alert',
        embed,
        files,
        components: [buttons],
        allowedMentions: { parse: [], roles: ['role'] },
        reply: { messageReference: 'parent-1' }
    });

    assert.ok(result.length > 1);
    assert.equal(sent[0].payload.content, '<@&role> alert');
    assert.deepEqual(sent[0].payload.allowedMentions, { parse: [], roles: ['role'] });
    assert.deepEqual(sent[0].payload.reply, { messageReference: 'parent-1' });
    assert.equal(sent[0].payload.components, undefined);
    assert.equal(sent[0].payload.files, undefined);

    for (const msg of sent.slice(1, -1)) {
        assert.equal(msg.payload.content, undefined);
        assert.equal(msg.payload.components, undefined);
        assert.deepEqual(msg.payload.allowedMentions, { parse: [] });
    }

    const last = sent.at(-1).payload;
    assert.deepEqual(last.components, [buttons]);
    assert.deepEqual(last.files.map(file => file.name), ['cc_logo.webp', 'card.png', 'extra.json']);

    // Failure on a later message deletes all earlier sent messages.
    const created = [];
    const failingChannel = {
        async send(payload) {
            if (created.length === 1) throw new Error('Discord unavailable');
            const msg = {
                id: `created-${created.length + 1}`,
                payload,
                deleted: false,
                async delete() { this.deleted = true; }
            };
            created.push(msg);
            return msg;
        }
    };
    await assert.rejects(
        sendEmbedMessages(failingChannel, { embed, files }),
        /Discord unavailable/
    );
    assert.equal(created.length, 1);
    assert.equal(created[0].deleted, true);
});

test('sendEmbedMessages forwards nonce and enforceNonce on multi-message sends with deterministic part nonces', async () => {
    const sentPayloads = [];
    const channel = {
        async send(payload) {
            sentPayloads.push(payload);
            return { id: `m-${sentPayloads.length}`, payload };
        }
    };
    const embed = new EmbedBuilder().setTitle('Large');
    for (let i = 0; i < 12; i++) embed.addFields({ name: `F${i}`, value: 'Word '.repeat(180) });

    await sendEmbedMessages(channel, { embed, nonce: 'post-42', enforceNonce: true });

    assert.ok(sentPayloads.length > 1);
    assert.equal(sentPayloads[0].nonce, 'post-42');
    assert.equal(sentPayloads[0].enforceNonce, true);
    const seen = new Set([sentPayloads[0].nonce]);
    for (const payload of sentPayloads.slice(1)) {
        assert.equal(payload.enforceNonce, true);
        assert.equal(typeof payload.nonce, 'string');
        assert.ok(payload.nonce.length > 0 && payload.nonce.length <= 25);
        assert.equal(seen.has(payload.nonce), false);
        seen.add(payload.nonce);
    }

    const repeatPayloads = [];
    const repeatChannel = {
        async send(payload) {
            repeatPayloads.push(payload);
            return { id: `r-${repeatPayloads.length}`, payload };
        }
    };
    await sendEmbedMessages(repeatChannel, { embed, nonce: 'post-42', enforceNonce: true });
    assert.deepEqual(
        repeatPayloads.map(p => p.nonce),
        sentPayloads.map(p => p.nonce)
    );
});

test('fitsOneMessage and splitEmbed guard oversized title, author.name, and footer.text without breaking surrogate pairs', () => {
    const oversized = {
        data: {
            title: `${'🎉'.repeat(127)}abcde`,
            author: { name: 'A'.repeat(300) },
            footer: { text: 'F'.repeat(2100) },
            description: 'Short description'
        }
    };

    assert.equal(fitsOneMessage(oversized), false);
    const messages = splitEmbed(oversized);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].length, 1);

    const json = messages[0][0].toJSON();
    assert.ok(json.title.length <= TITLE_LIMIT);
    assert.ok(json.title.endsWith('…'));
    assert.equal(Number.isNaN(json.title.charCodeAt(json.title.length - 2)) === false && (
        json.title.charCodeAt(json.title.length - 2) < 0xD800 || json.title.charCodeAt(json.title.length - 2) > 0xDBFF
    ), true);
    assert.equal(json.author.name.length, AUTHOR_NAME_LIMIT);
    assert.ok(json.author.name.endsWith('…'));
    assert.equal(json.footer.text.length, FOOTER_TEXT_LIMIT);
    assert.ok(json.footer.text.endsWith('…'));
});

test('splitText !head fallback with an open code fence stays within limit', () => {
    const spacedFence = `${' '.repeat(17)}\`\`\`${'A'.repeat(50)}`;
    const spacedParts = splitText(spacedFence, 20);
    assert.ok(spacedParts.length > 1);
    assert.ok(spacedParts.every(part => part.length <= 20));
    assert.ok(spacedParts.slice(0, -1).every(part => (part.match(/```/g) || []).length % 2 === 0));

    const closedFence = `${' '.repeat(17)}\`\`\`${'A'.repeat(30)}\n\`\`\``;
    const closedParts = splitText(closedFence, 20);
    assert.ok(closedParts.length > 1);
    assert.ok(closedParts.every(part => part.length <= 20));
    assert.ok(closedParts.every(part => (part.match(/```/g) || []).length % 2 === 0));

    const narrowFence = `\`\`\`\n${'🎉'.repeat(10)}`;
    const narrowParts = splitText(narrowFence, 9);
    assert.ok(narrowParts.length > 1);
    assert.ok(narrowParts.every(part => part.length <= 9));
});
