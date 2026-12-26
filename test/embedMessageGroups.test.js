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
                // Simulate Discord emitting a gateway messageDelete echo for the bot's own delete call.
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

test('GuildApplicationNotifier retries failed attachment replies without duplicating the alert or batches', async t => {
    const filePath = tempStorePath(t);
    const store = new EmbedMessageGroupStore({ filePath });
    const messagesById = new Map();
    const sentMessages = [];
    const client = new EventEmitter();
    client.user = { id: 'bot-1' };
    client.embedMessageGroups = store;

    let failSecondReplyBatch = true;
    const channel = {
        id: 'officer-chan',
        type: ChannelType.GuildText,
        isTextBased: () => true,
        client,
        messages: {
            async fetch(arg) {
                if (typeof arg === 'string') {
                    return messagesById.get(arg) || null;
                }
                return messagesById;
            }
        },
        async send(payload) {
            const id = `officer-${sentMessages.length + 1}`;
            const message = {
                id,
                channelId: channel.id,
                channel,
                client,
                author: client.user,
                url: `https://discord.com/channels/g/officer-chan/${id}`,
                payload,
                content: payload.content || '',
                embeds: payload.embeds || [],
                replyCount: 0,
                deleted: false,
                async edit(patch) {
                    this.content = patch.content;
                    return this;
                },
                async reply(replyPayload) {
                    this.replyCount += 1;
                    if (failSecondReplyBatch && this.replyCount === 2) {
                        throw Object.assign(new Error('Service Unavailable'), { status: 503 });
                    }
                    const replyId = `reply-${id}-${messagesById.size + 1}`;
                    const replyMsg = {
                        id: replyId,
                        channelId: channel.id,
                        channel,
                        author: client.user,
                        reference: { messageId: id },
                        content: replyPayload.content,
                        payload: replyPayload,
                        deleted: false,
                        async delete() {
                            this.deleted = true;
                            messagesById.delete(this.id);
                        }
                    };
                    messagesById.set(replyId, replyMsg);
                    return replyMsg;
                },
                async delete() {
                    this.deleted = true;
                    messagesById.delete(this.id);
                }
            };
            sentMessages.push(message);
            messagesById.set(id, message);
            return message;
        }
    };
    client.channels = { cache: new Map([[channel.id, channel]]), fetch: async id => channel };

    const notifier = new GuildApplicationNotifier({
        client,
        guildId: 'guild',
        officerChannelID: channel.id,
        officerRoleID: 'officer-role',
        messageGroupStore: store
    });

    const record = {
        postId: '777',
        postUrl: 'https://example.com/forum/#findComment-777',
        ign: null,
        ignConfidence: 0,
        interests: 'Word '.repeat(1600)
    };
    // 15 images => 1 main embed image + 14 remaining (2 reply batches of 10 and 4).
    const images = Array.from({ length: 15 }, (_, index) => ({
        buffer: Buffer.from(`img-${index}`),
        name: `img-${index}.png`
    }));

    let officerSavedCount = 0;
    await assert.rejects(
        notifier.notify(record, {
            downloadedImages: images,
            onOfficerMessage: async () => { officerSavedCount += 1; }
        }),
        /Service Unavailable/
    );

    assert.equal(officerSavedCount, 0);
    assert.notEqual(record.notificationStatus, 'officer_sent');
    assert.ok(sentMessages.length >= 2);
    // Partial first attachment batch must be rolled back on second batch failure.
    assert.equal([...messagesById.values()].filter(m => String(m.content).startsWith('**Additional Images:**')).length, 0);
    assert.deepEqual(store.groups[0].childIds, []);

    // Retry after monitor marks notificationStatus = 'error': skips resending the alert, sends the missing attachment batches once.
    record.notificationStatus = 'error';
    failSecondReplyBatch = false;
    const countBeforeRetry = sentMessages.length;
    await notifier.notify(record, {
        downloadedImages: images,
        onOfficerMessage: async () => { officerSavedCount += 1; }
    });

    assert.equal(sentMessages.length, countBeforeRetry);
    assert.equal(officerSavedCount, 1);
    assert.equal(record.notificationStatus, 'notified_no_poll');
    const attachedChildren = store.groups[0].childIds;
    assert.equal(attachedChildren.length, 2);
    assert.equal(messagesById.get(attachedChildren[0]).reference.messageId, sentMessages.at(-1).id);

    // Another retry with childIds absent from memory still detects recent Discord replies without duplicating.
    store.groups[0].childIds = [];
    store.save();
    await notifier.notify({ ...record, notificationStatus: 'error' }, { downloadedImages: images });
    assert.equal(
        [...messagesById.values()].filter(m => String(m.content).startsWith('**Additional Images:**')).length,
        2
    );
});

test('EmbedMessageGroupStore retains unconfirmed peers on transient failures and shutdown, and delete listeners catch corrupt store errors', async t => {
    const filePath = tempStorePath(t);
    const store = new EmbedMessageGroupStore({ filePath });
    store.registerGroup({ channelId: 'chan-fail', primaryIds: ['f1', 'f2', 'f3'] });
    store.registerGroup({ channelId: 'chan-partial', primaryIds: ['p1', 'p2', 'p3', 'p4'] });

    const logs = [];
    const errors = [];
    t.mock.method(console, 'log', (...args) => logs.push(args));
    t.mock.method(console, 'error', (...args) => errors.push(args));

    let failRemaining = true;
    const deleted = [];
    const partialChannel = {
        id: 'chan-partial',
        messages: {
            async delete(id) {
                if (id === 'p2') {
                    deleted.push(id);
                    return;
                }
                if (failRemaining) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
                deleted.push(id);
            }
        }
    };
    const client = {
        channels: {
            cache: new Map([['chan-partial', partialChannel]]),
            async fetch(id) {
                if (id === 'chan-fail') throw Object.assign(new Error('Service Unavailable'), { status: 503 });
                return null;
            }
        }
    };

    // Transient channel fetch failure retains surviving primary peers for later cleanup.
    await store.deleteGroupPeers(client, 'f1');
    assert.deepEqual(store.getGroupForMessage('f2')?.primaryIds, ['f2', 'f3']);

    // Partial peer deletion removes confirmed p2 while retaining unconfirmed p3 and p4.
    await store.deleteGroupPeers(client, 'p1');
    assert.deepEqual(deleted, ['p2']);
    assert.deepEqual(store.getGroupForMessage('p3')?.primaryIds, ['p3', 'p4']);

    // Shutdown abort before remaining deletes also retains unconfirmed peers on disk.
    const abortController = new AbortController();
    abortController.abort();
    await store.deleteGroupPeers(client, 'p3', { shutdownSignal: abortController.signal });
    assert.deepEqual(store.getGroupForMessage('p3')?.primaryIds, ['p3', 'p4']);

    // Once transient error clears, deleting p3 removes p4 and retires the group.
    failRemaining = false;
    await store.deleteGroupPeers(client, 'p3');
    assert.deepEqual(deleted, ['p2', 'p4']);
    assert.equal(store.getGroupForMessage('p3'), null);
    assert.equal(store.getGroupForMessage('p4'), null);

    // channelDelete and threadDelete catch synchronous store errors cleanly.
    const listenerClient = new EventEmitter();
    const throwingStore = {
        removeChannel() {
            throw Object.assign(new Error('Corrupt JSON'), { code: 'JSON_STORE_CORRUPT' });
        }
    };
    embedMessageGroupsEvent.register(listenerClient, { embedMessageGroups: throwingStore });
    listenerClient.emit('channelDelete', { id: 'chan-1' });
    listenerClient.emit('threadDelete', { id: 'thread-1' });
    assert.equal(errors.length, 2);
});

test('deleteGroupPeers tracks inFlightDeletes per peer attempt so unattempted peers remain deletable', async t => {
    const filePath = tempStorePath(t);
    const store = new EmbedMessageGroupStore({ filePath });
    assert.equal(store.consumeTriggeredDeletion, undefined);

    store.registerGroup({
        channelId: 'chan-slow',
        primaryIds: ['s1', 's2', 's3']
    });

    let releaseFirstDelete;
    const firstDeleteGate = new Promise(resolve => { releaseFirstDelete = resolve; });
    const deleted = [];
    const client = new EventEmitter();
    const channel = {
        id: 'chan-slow',
        messages: {
            async delete(id) {
                if (id === 's2') {
                    await firstDeleteGate;
                }
                deleted.push(id);
            }
        }
    };
    client.channels = { cache: new Map([[channel.id, channel]]) };

    const cleanupPromise = store.deleteGroupPeers(client, 's1', { channel });
    await new Promise(resolve => setImmediate(resolve));

    // s2 is in-flight right now, while unattempted peer s3 is NOT blocked in inFlightDeletes.
    assert.equal(store.inFlightDeletes.has('s2'), true);
    assert.equal(store.inFlightDeletes.has('s3'), false);

    // Concurrent deletion on s3 proceeds directly because s3 is not prematurely suppressed.
    await store.deleteGroupPeers(client, 's3', { channel });
    releaseFirstDelete();
    await cleanupPromise;

    assert.equal(store.inFlightDeletes.size, 0);
    assert.equal(store.getGroupForMessage('s1'), null);
    assert.equal(store.getGroupForMessage('s2'), null);
    assert.equal(store.getGroupForMessage('s3'), null);
});
