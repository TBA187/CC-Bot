'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, Collection, MessageFlags } = require('discord.js');
const Giveaways = require('../commands/giveaways');
const {
    GIVEAWAY_THUMBNAIL_MAX_BYTES, GIVEAWAY_THUMBNAIL_READ_ERROR, giveawayEditPacer, giveawayThumbnailUpload, refreshGiveawayMessage
} = require('../events/giveaways');

const CHANNEL = '1148499020038295600';
const LOGO = 'cc_logo.webp';
const officer = { id: '1148499020038295601', name: 'Officer' };
const guild = { id: '1148499020038295595', roles: { cache: new Collection([[officer.id, officer]]) } };
const userId = '291142291073269761';
let fixtureNumber = 0;

// Discord shows a file referenced as attachment://name inside the embed and returns it as a signed link.
function fileLink(name, expiresAt = Date.now() + 3_600_000, fileId = '1500000000000000001') {
    return `https://cdn.discordapp.com/attachments/${CHANNEL}/${fileId}/${name}?ex=${Math.floor(expiresAt / 1000).toString(16)}&is=1&hm=abc&`;
}

function upload({ id = '1500000000000000100', name = 'prize.png', contentType = 'image/png', size = 2048 } = {}) {
    return { id, name, contentType, size,
        url: `https://cdn.discordapp.com/ephemeral-attachments/1/${id}/${name}?ex=1`,
        proxyURL: `https://media.discordapp.net/ephemeral-attachments/1/${id}/${name}?ex=1` };
}

const thumbnailName = (file = upload()) => `giveaway-thumbnail-${file.id}.png`;

function fixture(t) {
    t.mock.method(giveawayEditPacer, 'delay', async () => {});
    t.after(() => {
        giveawayEditPacer.lastEditAt = -Infinity;
        giveawayEditPacer.lastMessageEditAt.clear();
    });
    const downloads = [];
    let download = async () => new Response('thumbnail bytes');
    t.mock.method(globalThis, 'fetch', async url => { downloads.push(url); return download(url); });

    let record;
    const message = {
        id: `thumbnail-message-${++fixtureNumber}`, channelId: CHANNEL, content: '', embeds: [],
        attachments: new Collection(), held: new Set(), edits: [], failures: [],
        url: 'https://discord.com/channels/1/2/3',
        // Applies an edit as Discord does: sent files replace the held ones, and attachment://name must name a held file.
        apply(payload) {
            if (payload.files) message.held = new Set(payload.files.map(file => file.name));
            const embed = payload.embeds[0].toJSON();
            const shown = url => {
                if (!url?.startsWith('attachment://')) return url;
                const name = url.slice('attachment://'.length);
                assert.ok(message.held.has(name), `the message holds ${name}`);
                return fileLink(name);
            };
            message.embeds = [{ thumbnail: embed.thumbnail && { url: shown(embed.thumbnail.url) },
                footer: { text: embed.footer.text, icon_url: shown(embed.footer.icon_url) } }];
            if ('content' in payload) message.content = payload.content;
        },
        async edit(payload) {
            message.edits.push(payload);
            const failure = message.failures.shift();
            if (failure) throw failure;
            message.apply(payload);
            return message;
        }
    };
    const fetches = [];
    const channel = { id: CHANNEL, type: ChannelType.GuildText, send() {}, messages: { async fetch(options) {
        fetches.push(options);
        if (message.missing) throw Object.assign(new Error('Unknown Message'), { code: 10008, status: 404 });
        return options?.force && message.fresh ? message.fresh() : message;
    } } };
    const client = { channels: { cache: { get: () => channel } } };
    const store = {
        async createGiveaway(value) { record = structuredClone(value); return structuredClone(record); },
        async updateGiveaway(_id, updates) { record = { ...record, ...structuredClone(updates) }; return structuredClone(record); },
        async getGiveaway() { return record ? structuredClone(record) : null; },
        async listEntries() { return []; }
    };
    const config = { giveawayStore: store, officerRoleID: officer.id };
    const command = new Giveaways(config);
    const interaction = (values = {}) => ({
        client, guild, guildId: guild.id, channelId: CHANNEL, channel, responses: [],
        user: { id: userId, username: 'Host', toString: () => `<@${userId}>` },
        member: { roles: { cache: new Collection([[officer.id, officer]]) } },
        options: {
            getString: name => values[name] ?? null,
            getInteger: name => values[name] ?? null,
            getAttachment: name => values[name] ?? null,
            getBoolean: name => values[name] ?? null
        },
        async deferReply(options) { this.deferred = true; this.responses.push(['deferReply', options]); },
        async reply(payload) { this.replied = true; this.responses.push(['reply', payload]); },
        async editReply(payload) {
            this.responses.push(['editReply', payload]);
            if (payload?.embeds?.length) message.apply(payload);
        },
        async fetchReply() { return message; },
        async deleteReply() { this.responses.push(['deleteReply']); },
        async followUp(payload) { this.responses.push(['followUp', payload]); }
    });
    const create = async (values = {}) => {
        const created = interaction({ duration: '24h', winners: 1, prize: 'Prize', ...values });
        await command.create(created);
        return created;
    };
    const edit = async values => {
        const edited = interaction({ giveaway: record.giveaway_id, ...values });
        await command.edit(edited);
        return edited;
    };
    return {
        command, store, message, channel, downloads, fetches, create, edit,
        get record() { return record; },
        setRecord(value) { record = structuredClone(value); },
        setDownload(value) { download = value; },
        refresh: () => refreshGiveawayMessage(client, config, record)
    };
}

const lastResponse = interaction => interaction.responses.at(-1)[1];
const embedOf = payload => payload.embeds[0].toJSON();
const fileNames = payload => payload.files?.map(file => file.name);

function activeRecord(f, values = {}) {
    f.setRecord({ giveaway_id: `giveaway-thumbnail-${fixtureNumber}`, guild_id: guild.id, channel_id: CHANNEL,
        message_id: f.message.id, prize: 'Prize', winners_total: 1, status: 'active', host_text: 'Host',
        starts_at: new Date(Date.now() - 60_000).toISOString(), ends_at: new Date(Date.now() + 86_400_000).toISOString(),
        thumbnail_url: null, winner_user_ids: [], ...values });
}

test('a thumbnail upload must be an image by extension or content type and at most 10 MB', () => {
    assert.equal(giveawayThumbnailUpload(upload({ name: 'prize.PNG', contentType: null })).name, thumbnailName());
    assert.equal(giveawayThumbnailUpload(upload({ name: 'prize.webp', contentType: null })).name,
        'giveaway-thumbnail-1500000000000000100.webp');
    assert.equal(giveawayThumbnailUpload(upload({ name: 'prize', contentType: 'image/jpeg; charset=binary' })).name,
        'giveaway-thumbnail-1500000000000000100.jpg', 'the content type names a file without an image extension');
    assert.equal(giveawayThumbnailUpload(upload({ size: GIVEAWAY_THUMBNAIL_MAX_BYTES })).name, thumbnailName());
    for (const [name, contentType] of [['notes.txt', 'text/plain'], ['drawing', 'image/svg+xml'], ['scan.bmp', 'image/bmp']]) {
        assert.throws(() => giveawayThumbnailUpload(upload({ name, contentType })),
            /^Error: The thumbnail must be an image file \(PNG, JPG, GIF, WebP or AVIF\)\.$/u, name);
    }
    assert.throws(() => giveawayThumbnailUpload(upload({ size: GIVEAWAY_THUMBNAIL_MAX_BYTES + 1 })),
        /^Error: The thumbnail must be 10 MB or smaller\.$/u);
});

test('create sends the uploaded thumbnail with the logo and stores a reference to the message file', async t => {
    const f = fixture(t);
    const file = upload();
    const created = await f.create({ thumbnail: file });
    const published = created.responses.find(([kind, payload]) => kind === 'editReply' && payload.embeds?.length)[1];
    assert.deepEqual(fileNames(published), [LOGO, thumbnailName(file)]);
    assert.equal(embedOf(published).thumbnail.url, `attachment://${thumbnailName(file)}`);
    assert.equal(f.record.thumbnail_url, `attachment://${thumbnailName(file)}`);
    assert.equal(f.record.message_id, f.message.id);
    assert.deepEqual(f.downloads, [file.url]);

    await f.refresh();
    assert.equal(f.message.edits.length, 1);
    assert.equal(f.message.edits[0].files, undefined);
    assert.equal(embedOf(f.message.edits[0]).thumbnail.url, `attachment://${thumbnailName(file)}`);
    assert.equal(f.fetches.filter(options => options?.force).length, 0);
});

test('an invalid or unreadable upload on create saves nothing', async t => {
    t.mock.method(console, 'warn', () => {});
    const f = fixture(t);
    const invalid = await f.create({ thumbnail: upload({ name: 'notes.txt', contentType: 'text/plain' }) });
    assert.deepEqual(invalid.responses, [['reply', { content: 'The thumbnail must be an image file (PNG, JPG, GIF, WebP or AVIF).', flags: MessageFlags.Ephemeral }]]);
    assert.equal(f.record, undefined);

    f.setDownload(async () => new Response('gone', { status: 404 }));
    const file = upload();
    const unreadable = await f.create({ thumbnail: file });
    assert.deepEqual(f.downloads, [file.url, file.proxyURL]);
    assert.deepEqual(unreadable.responses, [['deferReply', undefined], ['deleteReply'],
        ['followUp', { content: GIVEAWAY_THUMBNAIL_READ_ERROR, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }]],
    'the placeholder, which pinged nobody, is replaced privately');
    assert.equal(f.record, undefined);
    assert.equal(f.message.embeds.length, 0);

    const pinged = await f.create({ thumbnail: upload(), ping_roles: `<@${userId}>` });
    assert.equal(pinged.responses[0][0], 'reply');
    assert.deepEqual(lastResponse(pinged), { content: GIVEAWAY_THUMBNAIL_READ_ERROR, embeds: [], components: [], attachments: [],
        allowedMentions: { parse: [] } }, 'members who were pinged see why no giveaway follows');
    assert.equal(f.record, undefined);
});

test('edit uploads a new thumbnail once and later redraws keep it without sending files', async t => {
    const f = fixture(t);
    await f.create();
    assert.equal(f.message.embeds[0].thumbnail.url, fileLink(LOGO));
    const file = upload({ id: '1500000000000000200' });
    const edited = await f.edit({ thumbnail: file, title: 'New title' });
    assert.equal(lastResponse(edited), 'Updated **Unknown (Prize)**.');
    assert.equal(f.record.thumbnail_url, `attachment://${thumbnailName(file)}`);
    assert.deepEqual(fileNames(f.message.edits[0]), [LOGO, thumbnailName(file)]);
    assert.equal(embedOf(f.message.edits[0]).thumbnail.url, `attachment://${thumbnailName(file)}`);

    await f.refresh();
    await f.refresh();
    assert.equal(f.message.edits.length, 3);
    for (const payload of f.message.edits.slice(1)) {
        assert.equal(payload.files, undefined);
        assert.equal(embedOf(payload).thumbnail.url, `attachment://${thumbnailName(file)}`);
    }
    assert.deepEqual(f.downloads, [file.url]);
});

test('a redraw that fails on the network keeps the upload for the next redraw', async t => {
    const f = fixture(t);
    activeRecord(f);
    f.message.held = new Set([LOGO]);
    f.message.failures.push(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }));
    const file = upload({ id: '1500000000000000300' });
    const edited = await f.edit({ thumbnail: file });
    assert.equal(lastResponse(edited), 'Updated **Host (Prize)**.\nThe new thumbnail will be added the next time the giveaway message updates.');
    assert.deepEqual(fileNames(f.message.edits[0]), [LOGO, thumbnailName(file)]);

    await f.refresh();
    assert.deepEqual(fileNames(f.message.edits[1]), [LOGO, thumbnailName(file)]);
    await f.refresh();
    assert.equal(f.message.edits[2].files, undefined);
    assert.equal(embedOf(f.message.edits[2]).thumbnail.url, `attachment://${thumbnailName(file)}`);
});

test('an upload Discord rejects, or a deleted message, stops later redraws from sending it', async t => {
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });
    const f = fixture(t);
    const previous = 'giveaway-thumbnail-1500000000000000001.png';
    activeRecord(f, { thumbnail_url: `attachment://${previous}` });
    f.message.held = new Set([LOGO, previous]);
    f.message.embeds = [{ thumbnail: { url: fileLink(previous) } }];
    f.message.failures.push(Object.assign(new Error('Missing Permissions'), { code: 50013, status: 403 }));
    const edited = await f.edit({ thumbnail: upload({ id: '1500000000000000400' }) });
    assert.equal(lastResponse(edited),
        'Updated **Host (Prize)**.\nDiscord did not accept the new thumbnail, so the giveaway message keeps its current thumbnail.');
    assert.match(warnings.join('\n'), /Discord error 50013 Missing Permissions/u);

    await f.refresh();
    assert.equal(f.message.edits[1].files, undefined);
    assert.equal(embedOf(f.message.edits[1]).thumbnail.url, `attachment://${previous}`);

    f.message.missing = true;
    await f.edit({ thumbnail: upload({ id: '1500000000000000500' }) });
    f.message.missing = false;
    await f.refresh();
    assert.equal(f.message.edits.length, 3);
    assert.equal(f.message.edits[2].files, undefined);
    assert.equal(embedOf(f.message.edits[2]).thumbnail.url, `attachment://${previous}`);
});

test('a stored thumbnail the message does not hold falls back to the file it shows, or to the logo', async t => {
    const f = fixture(t);
    const lost = 'giveaway-thumbnail-1500000000000000600.png';
    activeRecord(f, { thumbnail_url: `attachment://${lost}` });

    // A restart lost the edit's file: the message still shows its previous thumbnail.
    const previous = 'giveaway-thumbnail-1500000000000000001.png';
    f.message.held = new Set([LOGO, previous]);
    f.message.embeds = [{ thumbnail: { url: fileLink(previous) } }];
    await f.refresh();
    assert.equal(embedOf(f.message.edits[0]).thumbnail.url, `attachment://${previous}`);
    assert.equal(f.message.edits[0].files, undefined);

    // A message that shows none of its own files draws the logo after a fresh fetch confirms it.
    f.message.held = new Set([LOGO]);
    f.message.embeds = [{ thumbnail: { url: fileLink(previous, Date.now() - 1000) } }];
    await f.refresh();
    assert.deepEqual(f.fetches.filter(options => options?.force).map(options => options.message), [f.message.id]);
    assert.equal(embedOf(f.message.edits[1]).thumbnail.url, `attachment://${LOGO}`);
    assert.equal(f.message.edits[1].files, undefined);

    // A cached copy with an expired link is checked against a fresh fetch before the thumbnail is replaced.
    f.message.held = new Set([LOGO, lost]);
    f.message.embeds = [{ thumbnail: { url: fileLink(lost, Date.now() - 1000) } }];
    f.message.fresh = () => ({ ...f.message, embeds: [{ thumbnail: { url: fileLink(lost) } }] });
    await f.refresh();
    assert.equal(embedOf(f.message.edits[2]).thumbnail.url, `attachment://${lost}`);
    assert.equal(f.message.edits[2].files, undefined);
});

test('a thumbnail stored as a link is drawn as before', async t => {
    const f = fixture(t);
    activeRecord(f, { thumbnail_url: 'https://example.com/prize.png' });
    f.message.held = new Set([LOGO]);
    await f.refresh();
    assert.equal(embedOf(f.message.edits[0]).thumbnail.url, 'https://example.com/prize.png');
    assert.equal(f.message.edits[0].files, undefined);
    assert.equal(f.fetches.filter(options => options?.force).length, 0);
});

test('an invalid or unreadable upload on edit changes nothing', async t => {
    t.mock.method(console, 'warn', () => {});
    const f = fixture(t);
    activeRecord(f);
    const before = structuredClone(f.record);
    const invalid = await f.edit({ thumbnail: upload({ size: GIVEAWAY_THUMBNAIL_MAX_BYTES + 1 }), title: 'New title' });
    assert.equal(lastResponse(invalid), 'The thumbnail must be 10 MB or smaller.');
    f.setDownload(async () => { throw new TypeError('fetch failed'); });
    const unreadable = await f.edit({ thumbnail: upload({ id: '1500000000000000700' }), title: 'New title' });
    assert.deepEqual(unreadable.responses, [['deferReply', { flags: MessageFlags.Ephemeral }], ['editReply', GIVEAWAY_THUMBNAIL_READ_ERROR]]);
    assert.deepEqual(f.record, before);
    assert.equal(f.message.edits.length, 0);

    f.message.held = new Set([LOGO]);
    await f.refresh();
    assert.equal(f.message.edits[0].files, undefined);
});
