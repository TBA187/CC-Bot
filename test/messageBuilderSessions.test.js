// Checks that open message builders keep working after a restart, with their files, pages and forms.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Collection, MessageFlagsBitField } = require('discord.js');
const SendMessage = require('../commands/send_message.js');

const OFFICER = { user: { id: 'owner', username: 'officer' }, member: { roles: ['officer-role'] } };
const unknown = code => Object.assign(new Error('Unknown'), { code, status: 404 });

function fixture(t) {
    const directory = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-drafts-')), 'message_drafts');
    t.after(() => fs.rmSync(path.dirname(directory), { recursive: true, force: true }));
    t.mock.method(console, 'log', () => {});
    const warnings = t.mock.method(console, 'warn', () => {});
    const downloads = [];
    t.mock.method(globalThis, 'fetch', async url => { downloads.push(url); return new Response(`bytes of ${url}`); });
    const sent = [], messages = new Collection();
    const channels = new Map(['origin', 'news'].map(id => [id, { id, isTextBased: () => true, send: async payload => {
        sent.push([id, payload]);
        return { id: 'sent', url: 'https://discord.test/sent' };
    }, messages: { fetch: async messageId => { if (!messages.has(messageId)) throw unknown(10008); return messages.get(messageId); } } }]));
    const client = { user: { id: 'bot' }, channels: { cache: new Collection(channels), fetch: async id => {
        if (!channels.has(id)) throw unknown(10003);
        return channels.get(id);
    } } };
    // Each command instance stands for a process of the bot.
    const start = () => new SendMessage({ officerRoleID: 'officer-role', ignoredLogChannels: ['origin'], messageDraftDirectory: directory });
    const interaction = (extra = {}) => {
        const calls = [];
        return { calls, ...OFFICER, client, guild: {}, channel: channels.get('origin'), attachmentSizeLimit: 10 * 1024 * 1024, deferred: false, replied: false,
            async deferReply() { this.deferred = true; }, async deferUpdate() { this.deferred = true; }, async editReply(payload) { calls.push(payload); return { id: 'preview' }; },
            async reply(payload) { this.replied = true; calls.push(payload); }, async followUp(payload) { calls.push(payload); },
            async showModal(modal) { this.replied = true; calls.push(modal); }, isMessageContextMenuCommand: () => false, ...extra };
    };
    // Finds a control of the last preview by its label.
    const control = (shown, label) => shown.calls.at(-1).components.flatMap(row => row.toJSON().components).find(item => item.label === label).custom_id;
    const click = async (bot, customId, extra) => { const clicked = interaction({ customId, ...extra }); await bot.handleButton(clicked); return clicked; };
    const submit = async (bot, modal, values, files = {}) => {
        const submitted = interaction({ customId: modal.toJSON().custom_id, fields: { getTextInputValue: id => values[id] ?? '', getCheckbox: () => false, getRadioGroup: () => 'yes',
            getUploadedFiles: id => new Collection((files[id] ?? []).map(file => [file.id, file])) } });
        await bot.handleModal(submitted);
        return submitted;
    };
    const open = async (bot, options = {}) => {
        const command = interaction({ options: { getChannel: () => channels.get('news'), getString: name => options[name] ?? null } });
        await bot.execute(command);
        return command;
    };
    return { directory, start, open, click, submit, control, interaction, sent, messages, channels, downloads, warnings, files: () => (fs.existsSync(directory) ? fs.readdirSync(directory) : []) };
}

test('a draft with files survives restarts between every step and is sent complete', async t => {
    const f = fixture(t);
    let shown = await f.open(f.start(), { message_content: 'Hello' });
    const picture = { id: '77', name: 'map.png', contentType: 'image/png', size: 500, url: 'https://cdn.discordapp.com/attachments/1/77/map.png' };
    for (const [label, values, uploads] of [
        ['Embed Title', { title: 'War tonight', title_url: 'https://example.com' }],
        ['Embed Image', {}, { image_upload: [picture] }],
        ['Embed Footer', { footer_text: 'See you', timestamp: '2026-12-24 18:00 CET' }],
        ['Embed Description', { description: 'Meet at the gate' }]
    ]) {
        const opened = await f.click(f.start(), f.control(shown, label));
        shown = await f.submit(f.start(), opened.calls[0], values, uploads);
    }
    const fields = await f.click(f.start(), f.control(shown, 'Embed Fields'));
    const form = await f.click(f.start(), f.control(fields, 'Add Field'));
    shown = await f.submit(f.start(), form.calls[0], { field_name: 'Where', field_value: 'Lavender Town' });
    shown = await f.click(f.start(), f.control(shown, 'Back to embed builder'));
    const loads = f.downloads.length;
    await f.click(f.start(), f.control(shown, 'Send'));

    const [[channelId, message], ...more] = f.sent;
    assert.deepEqual([channelId, more.length, message.content], ['news', 0, 'Hello']);
    const embed = message.embeds[0].toJSON();
    assert.deepEqual([embed.title, embed.url, embed.description, embed.footer.text], ['War tonight', 'https://example.com', 'Meet at the gate', 'See you']);
    assert.equal(new Date(embed.timestamp).toISOString(), '2026-12-24T17:00:00.000Z');
    assert.deepEqual(embed.fields.map(({ name, value }) => [name, value]), [['Where', 'Lavender Town']]);
    assert.deepEqual([message.files.length, String(message.files[0].attachment), embed.image.url],
        [1, `bytes of ${picture.url}`, `attachment://${message.files[0].name}`]);
    assert.equal(f.downloads.length, loads, 'the picture is read from disk after a restart');
    assert.deepEqual(f.files(), [], 'nothing is left of a sent message');
    assert.equal(f.warnings.mock.callCount(), 0);
});

test('an edited message keeps its own files after a restart, and a deleted one ends the session', async t => {
    const f = fixture(t);
    const own = { id: '5', name: 'rules.pdf', url: 'https://cdn.discordapp.com/attachments/1/5/rules.pdf', size: 500 };
    const edits = [];
    const message = { id: 'post', content: 'Old', author: { id: 'bot' }, channel: f.channels.get('news'), channelId: 'news', embeds: [{ title: 'Rules' }, { title: 'Second' }],
        attachments: new Collection([[own.id, own]]), flags: new MessageFlagsBitField(), edit: async payload => { edits.push(payload); return message; } };
    f.messages.set('post', message);
    const command = f.interaction({ isMessageContextMenuCommand: () => true, targetMessage: message });
    await f.start().execute(command);
    const form = await f.click(f.start(), f.control(command, 'Embed Title'));
    const shown = await f.submit(f.start(), form.calls[0], { title: 'New rules' });
    await f.click(f.start(), f.control(shown, 'Save'));
    assert.deepEqual(edits[0].embeds.map(embed => (embed.toJSON?.() ?? embed).title), ['New rules', 'Second']);
    assert.deepEqual([edits[0].content, edits[0].attachments, edits[0].files], ['Old', [own], []]);

    const again = f.interaction({ isMessageContextMenuCommand: () => true, targetMessage: message });
    await f.start().execute(again);
    f.messages.delete('post');
    const lost = await f.click(f.start(), f.control(again, 'Save'));
    assert.match(lost.calls[0].content, /Embed builder session ended/u);
    assert.equal(edits.length, 1);
});

test('only the owner reaches a restored draft, two quick clicks share it, and a canceled one is gone', async t => {
    const f = fixture(t);
    const shown = await f.open(f.start(), { message_content: 'Hello' });
    const bot = f.start();
    const stranger = await f.click(bot, f.control(shown, 'Send'), { user: { id: 'other' } });
    assert.match(stranger.calls[0].content, /belongs to another user/u);
    const restarted = f.start();
    await Promise.all([f.click(restarted, f.control(shown, 'Send')), f.click(restarted, f.control(shown, 'Send'))]);
    assert.equal(f.sent.length, 1);

    const second = await f.open(restarted, { message_content: 'Never sent' });
    await f.click(f.start(), f.control(second, 'Cancel'));
    assert.deepEqual(f.files(), []);
    const late = await f.click(f.start(), f.control(second, 'Send'));
    assert.match(late.calls[0].content, /Embed builder session ended/u);
    assert.equal(f.sent.length, 1);
});

test('damaged and old drafts are ignored', async t => {
    const f = fixture(t);
    const shown = await f.open(f.start(), { message_content: 'Hello' });
    const old = await f.open(f.start(), { message_content: 'Old' });
    const [, oldId] = f.control(old, 'Send').split(':');
    const monthAgo = new Date(Date.now() - 31 * 24 * 60 * 60_000);
    fs.utimesSync(path.join(f.directory, `${oldId}.json`), monthAgo, monthAgo);
    fs.writeFileSync(path.join(f.directory, `${f.control(shown, 'Send').split(':')[1]}.json`), '{ broken');
    await f.open(f.start(), { message_content: 'New' });
    for (const preview of [shown, old]) {
        const answer = await f.click(f.start(), f.control(preview, 'Send'));
        assert.match(answer.calls[0].content, /Embed builder session ended/u);
    }
    assert.equal(f.sent.length, 0);
});
