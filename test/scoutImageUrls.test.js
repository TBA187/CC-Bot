// Checks how saved scout screenshot links are renewed for reports from this guild and the other guild.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SCREENSHOT_DELETED, downloadImageAttachment, refreshImageAttachments } = require('../features/pvp-scouting/ScoutImageUrls.js');

const OWN_GUILD = '100000000000000001';
const OTHER_GUILD = '200000000000000001';
const LIVE = '100000000000000002';
const STALE = 'ex=1';
const FRESH = 'ex=ffffffff';

const cdn = (id, query) => `https://cdn.discordapp.com/attachments/300/${id}/shot.png?${query}`;
const proxy = (id, query) => `https://media.discordapp.net/attachments/300/${id}/shot.png?${query}`;
const image = (id, query = STALE) => ({ id: String(id), name: 'shot.png', contentType: 'image/png',
    url: cdn(id, query), proxyURL: proxy(id, query) });

function client({ resign = urls => urls.map(original => ({ original, refreshed: original.replace(STALE, FRESH) })) } = {}) {
    const calls = { fetches: [], resigns: [] };
    const channel = id => ({ messages: { fetch: async ({ message }) => {
        calls.fetches.push([id, message]);
        throw Object.assign(new Error('Unknown Message'), { code: 10008 });
    } } });
    return { calls, guilds: { cache: new Map([[OWN_GUILD, {}]]) },
        channels: { cache: new Map([[LIVE, channel(LIVE)]]), fetch: async id => channel(id) },
        rest: { async post(route, { body }) {
            assert.equal(route, '/attachments/refresh-urls');
            calls.resigns.push(body.attachment_urls);
            return { refreshed_urls: await resign(body.attachment_urls) };
        } } };
}

test('an imported report renews its screenshot from the retired channel its source link names', async () => {
    const retired = '4000';
    const fresh = image(8101, FRESH);
    const fetched = [];
    const channel = id => ({ messages: { fetch: async ({ message }) => {
        fetched.push([id, message]);
        if (id !== retired) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
        return { channelId: retired, author: { id: 'member', bot: false }, attachments: new Map([[fresh.id, fresh]]) };
    } } });
    const discord = { guilds: { cache: new Map([[OWN_GUILD, {}]]) },
        channels: { cache: new Map([[LIVE, channel(LIVE)], [retired, channel(retired)]]) } };
    const row = { message_id: '8101', channel_id: LIVE, guild_id: OWN_GUILD, attachments: [image(8101)],
        source_url: `https://discord.com/channels/${OWN_GUILD}/${retired}/8101` };
    assert.equal(await refreshImageAttachments(discord, row), true);
    assert.equal(row.attachments[0].url, fresh.url);
    // A link to another message or guild never redirects the renewal.
    for (const [id, source] of [[8102, `${OWN_GUILD}/${retired}/9999`], [8103, `${OTHER_GUILD}/${retired}/8103`]]) {
        await refreshImageAttachments(discord, { message_id: String(id), channel_id: LIVE, guild_id: OWN_GUILD,
            attachments: [image(id)], source_url: `https://discord.com/channels/${source}` });
    }
    assert.deepEqual(fetched, [[retired, '8101'], [LIVE, '8102'], [LIVE, '8103']]);
});

test('screenshots from the other guild are re-signed without reading its messages', async () => {
    const discord = client();
    const row = { message_id: '8201', channel_id: '900', guild_id: OTHER_GUILD,
        attachments: [image(8201), image(8202, FRESH), { id: '8203', name: 'notes.txt', url: cdn(8203, STALE) },
            { id: '8204', name: 'elsewhere.png', url: `https://example.com/8204.png?${STALE}` }] };
    assert.equal(await refreshImageAttachments(discord, row), true);
    assert.deepEqual(discord.calls.fetches, []);
    assert.deepEqual(discord.calls.resigns, [[cdn(8201, STALE), proxy(8201, STALE)]]);
    assert.equal(row.attachments[0].url, cdn(8201, FRESH));
    assert.equal(row.attachments[0].proxyURL, proxy(8201, FRESH));
    assert.equal(row.attachments[1].url, cdn(8202, FRESH));
    assert.equal(row.attachments[2].url, cdn(8203, STALE));
    assert.equal(row.attachments[3].url, `https://example.com/8204.png?${STALE}`);
});

test('re-signing sends at most 50 links per request', async () => {
    const discord = client();
    const attachments = Array.from({ length: 26 }, (_, index) => image(8300 + index));
    const row = { message_id: '8300', channel_id: '900', guild_id: OTHER_GUILD, attachments };
    assert.equal(await refreshImageAttachments(discord, row), true);
    assert.deepEqual(discord.calls.resigns.map(batch => batch.length), [50, 2]);
    assert.ok(row.attachments.every(item => item.url.endsWith(FRESH) && item.proxyURL.endsWith(FRESH)));
});

test('a screenshot whose message this bot cannot read is re-signed instead', async () => {
    const discord = client();
    const row = { message_id: '8500', channel_id: LIVE, guild_id: OWN_GUILD, attachments: [image(8500)] };
    assert.equal(await refreshImageAttachments(discord, row), true);
    assert.deepEqual(discord.calls.fetches, [[LIVE, '8500']]);
    assert.deepEqual(discord.calls.resigns, [[cdn(8500, STALE), proxy(8500, STALE)]]);
    assert.equal(row.attachments[0].url, cdn(8500, FRESH));
});

test('a 404 counts as deleted only when the link was still valid', async t => {
    t.mock.method(globalThis, 'fetch', async () => new Response('This content is no longer available.', { status: 404 }));
    await assert.rejects(downloadImageAttachment(image(8600, FRESH)), error => error.code === SCREENSHOT_DELETED);
    await assert.rejects(downloadImageAttachment(image(8601, STALE)), error => error.code !== SCREENSHOT_DELETED && /HTTP 404/u.test(error.message));
});

test('a failed re-sign keeps the saved link', async () => {
    const discord = client({ resign: async () => { throw new Error('Discord unavailable'); } });
    const row = { message_id: '8400', channel_id: '900', guild_id: OTHER_GUILD, attachments: [image(8400)] };
    assert.equal(await refreshImageAttachments(discord, row), true);
    assert.equal(row.attachments[0].url, cdn(8400, STALE));
    assert.equal(discord.calls.resigns.length, 1);
});
