// Checks that a giveaway whose creation was cut off by a kill is completed once at the next start.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Collection, SnowflakeUtil } = require('discord.js');
const { createGiveawayStore, publishInterruptedGiveaways, updateInterruptedGiveawayMessages } = require('../events/giveaways.js');

const HOUR = 3_600_000;
const NOW = Date.now();
const iso = at => new Date(at).toISOString();

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-giveaway-interrupted-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const giveawayStore = createGiveawayStore({ storageMode: 'json', dataFile: path.join(dir, 'giveaways.json') });
    const channels = new Map(), logs = [];
    for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => logs.push(`${level} ${args.map(value => value?.message ?? value).join(' ')}`));
    let sequence = 0n;
    const addChannel = id => {
        const channel = { id, sent: [], pins: [], messages: { fetch: async query => {
            if (query.after) return new Collection(channel.sent.filter(message => BigInt(message.id) > BigInt(query.after)).map(message => [message.id, message]).reverse());
            const found = channel.sent.find(message => message.id === (query.message ?? query));
            if (!found) throw Object.assign(new Error('Unknown Message'), { code: 10008, status: 404 });
            return found;
        } } };
        channel.post = (payload, at = NOW) => {
            const message = { id: String(SnowflakeUtil.generate({ timestamp: at }) + sequence++), author: { id: 'bot' }, ...payload,
                components: (payload.components ?? []).map(row => row.toJSON?.() ?? row), pin: async () => { channel.pins.push(message.id); },
                delete: async () => { channel.sent = channel.sent.filter(other => other !== message); },
                edit: async changes => Object.assign(message, changes, { components: changes.components.map(row => row.toJSON()) }) };
            channel.sent.push(message);
            return message;
        };
        channel.send = async payload => channel.post(payload);
        channels.set(id, channel);
        return channel;
    };
    const client = { user: { id: 'bot' }, channels: { cache: new Map(), fetch: async id => {
        if (channels.get(id) instanceof Error) throw channels.get(id);
        return channels.get(id);
    } } };
    const create = (giveaway_id, fields = {}) => giveawayStore.createGiveaway({ giveaway_id, status: 'active', guild_id: 'guild', channel_id: 'giveaways', message_id: null,
        title: giveaway_id, prize: 'Shiny', winner_count: 1, hosted_by_id: '1148499020038295601', starts_at: iso(NOW - HOUR), ends_at: iso(NOW + HOUR), ...fields });
    const run = () => publishInterruptedGiveaways(client, { giveawayStore }, { startedAt: new Date(NOW - 60_000) });
    const update = () => updateInterruptedGiveawayMessages(client, { giveawayStore }, { since: NOW });
    return { store: giveawayStore, channels, addChannel, create, run, update, logs };
}

test('an unposted giveaway is posted once, and a posted one only gets its message ID', async t => {
    const { store, addChannel, create, run, logs } = fixture(t);
    const channel = addChannel('giveaways');
    await create('complete', { message_id: 'known' });
    await create('own', { starts_at: iso(NOW) });
    await create('unposted', { pin_giveaway: true, thumbnail_url: 'attachment://giveaway-thumbnail-1.png' });
    await run();
    assert.equal(channel.sent.length, 1);
    const [first] = channel.sent;
    assert.deepEqual([(await store.getGiveaway('unposted')).message_id, channel.pins], [first.id, [first.id]]);
    assert.equal((await store.getGiveaway('unposted')).thumbnail_url, null, 'the uploaded file is gone');
    assert.match(JSON.stringify(first.embeds[0].toJSON()), /unposted|Shiny/u);
    assert.equal((await store.getGiveaway('own')).message_id, null, 'this process is still creating it');

    await store.updateGiveaway('unposted', { message_id: null });
    channel.post({ components: [] });
    await run();
    assert.equal(channel.sent.length, 2, 'its message is found again');
    assert.equal((await store.getGiveaway('unposted')).message_id, first.id);

    await create('second');
    await run();
    assert.equal(channel.sent.length, 3, 'the message of another giveaway is not taken');
    assert.equal((await store.getGiveaway('second')).message_id, channel.sent[2].id);
    assert.equal(logs.filter(line => /It is complete now/u.test(line)).length, 3);
});

test('messages of giveaways that changed right before the bot was gone are brought up to date, older ones are left alone', async t => {
    const { channels, addChannel, create, update, logs } = fixture(t);
    const channel = addChannel('giveaways'), posted = {};
    const post = async (id, fields) => {
        posted[id] = channel.post({ embeds: [], components: [] });
        await create(id, { message_id: posted[id].id, ...fields });
    };
    await post('active');
    await post('ended', { status: 'ended', ended_at: iso(NOW - 5 * 60_000) });
    await post('deleted', { status: 'deleted', deleted_at: iso(NOW - 5 * 60_000) });
    await post('old', { status: 'ended', ended_at: iso(NOW - 3 * HOUR) });
    await create('gone', { message_id: '5', status: 'deleted', deleted_at: iso(NOW) });
    await update();
    const isOpen = id => posted[id].components[0]?.components.some(button => button.custom_id === 'cc_giveaway:join_leave' && !button.disabled);
    assert.deepEqual(channel.sent, [posted.active, posted.ended, posted.old]);
    assert.deepEqual([posted.active, posted.ended, posted.old].map(({ components }) => components.length > 0), [true, true, false]);
    assert.deepEqual([isOpen('active'), isOpen('ended')], [true, false]);
    assert.deepEqual(logs, []);

    channels.set('giveaways', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    await assert.rejects(update(), /ECONNRESET/u);
});

test('members who were pinged before the kill are not pinged again', async t => {
    const { store, addChannel, create, run } = fixture(t);
    const channel = addChannel('giveaways');
    await create('pinged', { ping_role_ids: ['1148499020038295777'] });
    const ping = channel.post({ content: '<@&1148499020038295777>\n**🎉  Active Giveaway!  🎉**', components: [] });
    await run();
    assert.equal(channel.sent.length, 1);
    assert.equal((await store.getGiveaway('pinged')).message_id, ping.id);
    assert.match(JSON.stringify(ping.embeds[0].toJSON()), /pinged|Shiny/u);
});

test('an unposted giveaway that would have ended is removed, and a lost channel does not hold back the others', async t => {
    const { store, channels, addChannel, create, run, logs } = fixture(t);
    const channel = addChannel('giveaways');
    channels.set('deleted', Object.assign(new Error('Unknown Channel'), { code: 10003, status: 404 }));
    await create('lost', { channel_id: 'deleted' });
    await create('late', { ends_at: iso(NOW - 1000) });
    await create('fine');
    await run();
    assert.deepEqual([(await store.getGiveaway('late')).status, channel.sent.length], ['deleted', 1]);
    assert.equal((await store.getGiveaway('fine')).message_id, channel.sent[0].id);
    assert.ok(logs.some(line => /^error .*Completion of giveaway lost failed: Unknown Channel/u.test(line.replace('[CC LOG] ', ''))), logs.join('\n'));

    // A lost connection is reported to the task that repeats the completion.
    channels.set('deleted', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    await assert.rejects(run(), /ECONNRESET/u);
});
