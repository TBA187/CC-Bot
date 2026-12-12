'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelType, EmbedBuilder } = require('discord.js');
const { EmbedMessageGroupStore } = require('../utils/embedMessageGroups.js');
const { sendEmbedMessages } = require('../utils/embedSplit.js');
const embedMessageGroupsEvent = require('../events/embedMessageGroups.js');
const { GuildApplicationNotifier } = require('../features/guild-applications/discord/GuildApplicationNotifier.js');

function tempStorePath(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-embed-groups-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, 'embed_message_groups.json');
}

function fakeGuildSetup(store) {
    const deleted = [];
    const client = new EventEmitter();
    client.embedMessageGroups = store;
    const channel = {
        id: 'channel-1',
        type: ChannelType.GuildText,
        isTextBased: () => true,
        client,
        messages: {
            async delete(id) {
                deleted.push(id);
                // Simulate Discord emitting a gateway messageDelete echo for our own delete call.
                await Promise.resolve();
                client.emit('messageDelete', { id, channel });
            }
        },
        async send(payload) {
            const id = `sent-${channel.sentCount = (channel.sentCount || 0) + 1}`;
            return {
                id,
                channelId: channel.id,
                channel,
                client,
                payload,
                replies: [],
                async edit() { return this; },
                async reply(replyPayload) {
                    const replyId = `reply-${channel.sentCount}-${this.replies.length + 1}`;
                    const reply = { id: replyId, channelId: channel.id, channel, payload: replyPayload };
                    this.replies.push(reply);
                    return reply;
                }
            };
        }
    };
    client.channels = { cache: new Map([[channel.id, channel]]), fetch: async id => (id === channel.id ? channel : null) };
    embedMessageGroupsEvent.register(client, { embedMessageGroups: store });
    return { client, channel, deleted };
}

test('deleting any primary part removes all remaining primary and child parts and survives restarts', async t => {
    const filePath = tempStorePath(t);
    const store = new EmbedMessageGroupStore({ filePath });
    store.registerGroup({
        channelId: 'channel-1',
        primaryIds: ['msg-1', 'msg-2', 'msg-3'],
        childIds: ['img-1', 'img-2']
    });

    // Simulate restart by loading from disk into a fresh store instance.
    const reloaded = new EmbedMessageGroupStore({ filePath });
    const { client, channel, deleted } = fakeGuildSetup(reloaded);

    client.emit('messageDelete', { id: 'msg-2', channel });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(deleted.sort(), ['img-1', 'img-2', 'msg-1', 'msg-3']);
    assert.equal(reloaded.byMessageId.size, 0);

    const afterRestart = new EmbedMessageGroupStore({ filePath });
    afterRestart.load();
    assert.equal(afterRestart.groups.length, 0);
});

test('deleting only a child image batch leaves the primary embed messages intact', async t => {
    const filePath = tempStorePath(t);
    const store = new EmbedMessageGroupStore({ filePath });
    store.registerGroup({
        channelId: 'channel-1',
        primaryIds: ['msg-1', 'msg-2'],
        childIds: ['img-1']
    });
    const { client, channel, deleted } = fakeGuildSetup(store);

    client.emit('messageDelete', { id: 'img-1', channel });
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(deleted, []);
    assert.equal(store.groups.length, 1);
    assert.deepEqual(store.groups[0].childIds, []);
    assert.equal(store.byMessageId.has('img-1'), false);
    assert.equal(store.byMessageId.has('msg-1'), true);
});

test('messageDeleteBulk removes only group peers not already in the bulk batch', async t => {
    const filePath = tempStorePath(t);
    const store = new EmbedMessageGroupStore({ filePath });
    store.registerGroup({
        channelId: 'channel-1',
        primaryIds: ['msg-1', 'msg-2', 'msg-3'],
        childIds: ['img-1']
    });
    const { client, channel, deleted } = fakeGuildSetup(store);

    const bulk = new Map([
        ['msg-1', { id: 'msg-1', channel }],
        ['msg-2', { id: 'msg-2', channel }]
    ]);
    client.emit('messageDeleteBulk', bulk, channel);
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(deleted.sort(), ['img-1', 'msg-3']);
    assert.equal(store.groups.length, 0);
});

test('corrupt index file is preserved and replaced cleanly without throwing', t => {
    const filePath = tempStorePath(t);
    fs.writeFileSync(filePath, '{not-valid-json', 'utf8');
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => warnings.push(args));

    const store = new EmbedMessageGroupStore({ filePath });
    const loaded = store.load();

    assert.deepEqual(loaded, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][0], /Multi-part embed message groups could not be read/);
    const corruptCopies = fs.readdirSync(path.dirname(filePath)).filter(name => name.includes('.corrupt-'));
    assert.equal(corruptCopies.length, 1);
});

test('prunes expired and excess groups, clears deleted channels/threads, and honors shutdown', async t => {
    const filePath = tempStorePath(t);
    let nowMs = Date.parse('2026-12-01T00:00:00.000Z');
    const store = new EmbedMessageGroupStore({
        filePath,
        maxGroups: 2,
        maxAgeMs: 10 * 24 * 60 * 60_000,
        now: () => nowMs
    });

    store.registerGroup({ channelId: 'chan-a', primaryIds: ['a1', 'a2'] });
    nowMs += 11 * 24 * 60 * 60_000; // Previous group is now older than 10 days.
    store.registerGroup({ channelId: 'chan-b', primaryIds: ['b1', 'b2'] });
    store.registerGroup({ channelId: 'chan-c', primaryIds: ['c1', 'c2'] });
    store.registerGroup({ channelId: 'chan-d', primaryIds: ['d1', 'd2'] });

    // Only the newest 2 non-expired groups remain.
    assert.deepEqual(store.groups.map(g => g.channelId), ['chan-c', 'chan-d']);

    const controller = new AbortController();
    const { client, deleted } = fakeGuildSetup(store);
    const shutdownClient = new EventEmitter();
    embedMessageGroupsEvent.register(shutdownClient, {
        embedMessageGroups: store,
        shutdownSignal: controller.signal
    });

    shutdownClient.emit('channelDelete', { id: 'chan-c' });
    assert.deepEqual(store.groups.map(g => g.channelId), ['chan-d']);

    controller.abort();
    shutdownClient.emit('threadDelete', { id: 'chan-d' });
    assert.deepEqual(store.groups.map(g => g.channelId), ['chan-d']);

    await store.deleteGroupPeers(client, 'd1', { shutdownSignal: controller.signal });
    assert.deepEqual(deleted, []);

    const activeClient = new EventEmitter();
    embedMessageGroupsEvent.register(activeClient, { embedMessageGroups: store });
    activeClient.emit('threadDelete', { id: 'chan-d' });
    assert.equal(store.groups.length, 0);
});

test('ignores 10008/10003 deletions and logs transient failures with console.log', async t => {
    const filePath = tempStorePath(t);
    const store = new EmbedMessageGroupStore({ filePath });
    store.registerGroup({ channelId: 'missing-channel', primaryIds: ['m1', 'm2'] });
    store.registerGroup({ channelId: 'live-channel', primaryIds: ['l1', 'l2', 'l3'] });

    const logs = [];
    const warns = [];
    t.mock.method(console, 'log', (...args) => logs.push(args));
    t.mock.method(console, 'warn', (...args) => warns.push(args));

    const liveChannel = {
        id: 'live-channel',
        messages: {
            async delete(id) {
                if (id === 'l2') throw Object.assign(new Error('Unknown Message'), { code: 10008 });
                throw Object.assign(new Error('Service Unavailable'), { status: 503 });
            }
        }
    };
    const client = {
        channels: {
            cache: new Map([['live-channel', liveChannel]]),
            async fetch(id) {
                if (id === 'missing-channel') throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
                return null;
            }
        }
    };

    const count1 = await store.deleteGroupPeers(client, 'm1');
    const count2 = await store.deleteGroupPeers(client, 'l1');

    assert.equal(count1, 0);
    assert.equal(count2, 0);
    assert.equal(warns.length, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0][0], /HTTP 503/);
});

test('sendEmbedMessages registers guild multi-message groups and skips single-message and DM sends', async t => {
    const filePath = tempStorePath(t);
    const store = new EmbedMessageGroupStore({ filePath });
    const { channel } = fakeGuildSetup(store);

    const small = new EmbedBuilder().setTitle('Small').setDescription('Fits');
    await sendEmbedMessages(channel, { embed: small });
    assert.equal(store.load().length, 0);

    const large = new EmbedBuilder().setTitle('Large');
    for (let i = 0; i < 12; i++) large.addFields({ name: `F${i}`, value: 'Word '.repeat(180) });
    const sent = await sendEmbedMessages(channel, { embed: large });
    assert.ok(sent.length > 1);
    assert.equal(store.groups.length, 1);
    assert.deepEqual(store.groups[0].primaryIds, sent.map(m => m.id));

    const dmUser = {
        createDM: async () => ({}),
        async send() { return { id: 'dm-1', channel: { type: ChannelType.DM } }; }
    };
    await sendEmbedMessages(dmUser, { embed: large, messageGroupStore: store });
    assert.equal(store.groups.length, 1);
});

test('GuildApplicationNotifier links attachment replies and cleans up surviving parts on offline deletion retry', async t => {
    const filePath = tempStorePath(t);
    const store = new EmbedMessageGroupStore({ filePath });
    const { client, channel, deleted } = fakeGuildSetup(store);

    const missing = new Set();
    channel.messages.fetch = async id => {
        if (typeof id === 'string') {
            if (missing.has(id)) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
            return null;
        }
        return new Map();
    };

    const notifier = new GuildApplicationNotifier({
        client,
        guildId: 'guild',
        officerChannelID: channel.id,
        officerRoleID: 'officer-role',
        messageGroupStore: store
    });

    const record = {
        postId: '501',
        postUrl: 'https://example.com/forum/#findComment-501',
        ign: null,
        ignConfidence: 0,
        interests: 'Word '.repeat(1600)
    };
    const images = [
        { buffer: Buffer.from('one'), name: 'one.png' },
        { buffer: Buffer.from('two'), name: 'two.png' }
    ];

    const firstResult = await notifier.notify({ ...record }, { downloadedImages: images });
    assert.equal(store.groups.length, 1);
    const originalGroup = store.groups[0];
    assert.ok(originalGroup.primaryIds.length >= 2);
    assert.equal(originalGroup.childIds.length, 1);
    const oldPrimaryIds = [...originalGroup.primaryIds];
    const oldChildIds = [...originalGroup.childIds];

    // Simulate officer deleting only the first message while the bot was offline.
    missing.add(firstResult.officerMessageId);
    await notifier.notify(
        { ...record, officerMessageId: firstResult.officerMessageId, notificationStatus: 'pending' },
        { downloadedImages: images }
    );

    const expectedDeleted = [...oldPrimaryIds.slice(1), ...oldChildIds].sort();
    assert.deepEqual(deleted.sort(), expectedDeleted);
    assert.equal(store.groups.length, 1);
    assert.notEqual(store.groups[0].primaryIds[0], firstResult.officerMessageId);
});
