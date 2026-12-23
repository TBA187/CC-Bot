const assert = require('node:assert/strict');
const test = require('node:test');

const { Collection } = require('discord.js');
const {
    recentlyNotifiedCooldownUsers,
    shouldNotifyExpiredCooldown,
    startServerCooldownNotifier
} = require('../tasks/cooldownNotifier.js');

const HOUR_MS = 60 * 60 * 1000;
const COOLDOWN_MS = 48 * HOUR_MS;
const NOW = Date.UTC(2026, 5, 20, 12, 0, 0);

function rowExpiredAgo(hours) {
    const lastChallenge = new Date(NOW - COOLDOWN_MS - (hours * HOUR_MS));

    return {
        last_challenge: lastChallenge.toISOString().slice(0, 19).replace('T', ' ')
    };
}

test('cooldown notifier pings expirations that a bot missed for up to 30 days', () => {
    assert.equal(shouldNotifyExpiredCooldown(rowExpiredAgo(0.5), NOW), true);
    assert.equal(shouldNotifyExpiredCooldown(rowExpiredAgo(30 * 24), NOW), true);
    assert.equal(shouldNotifyExpiredCooldown(rowExpiredAgo(30 * 24 + 0.01), NOW), false);
});

test('cooldown notifier recognizes a recent bot ping after a crash', async () => {
    const messages = new Map([
        ['message-1', {
            author: { id: 'bot-id' },
            content: '<@challenger-1>',
            createdTimestamp: NOW - 1000,
            embeds: [{ data: { title: '🔔 PvP Cooldown Expired!' } }]
        }],
        ['message-3', {
            author: { id: 'bot-id' },
            content: '<@challenger-3>',
            createdTimestamp: NOW - 3 * HOUR_MS,
            embeds: [{ data: { title: '🔔 PvP Cooldown Expired!' } }]
        }],
        ['message-2', {
            author: { id: 'someone-else' },
            content: '<@challenger-2>',
            createdTimestamp: NOW - 1000,
            embeds: [{ data: { title: '🔔 PvP Cooldown Expired!' } }]
        }]
    ]);
    const channel = { messages: { fetch: async () => messages } };

    const notified = await recentlyNotifiedCooldownUsers(
        channel,
        ['challenger-1', 'challenger-2', 'challenger-3'].map(id => ({ ...rowExpiredAgo(2), challenger_id: id })),
        'bot-id'
    );

    // The ping of the third challenger is older than this expiry, so it announced an earlier cooldown.
    assert.deepEqual([...notified], ['challenger-1']);
});

test('without a king, rows past the notification window are cleared and recent rows wait for a king', async () => {
    const sqlTime = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const now = Date.now();
    const rows = [
        { id: 1, challenger_id: 'stale', king_id: 'king', last_challenge: sqlTime(now - COOLDOWN_MS - 31 * 24 * HOUR_MS) },
        { id: 2, challenger_id: 'recent', king_id: 'king', last_challenge: sqlTime(now - COOLDOWN_MS - 10 * 60000) }
    ];
    const resets = [], sent = [];
    const channel = { send: async payload => sent.push(payload) };
    const guild = { id: 'guild', channels: { cache: new Map([['channel', channel]]) },
        roles: { cache: new Map([['king-role', { members: new Collection() }]]) }, members: { _add: () => null } };
    guild.client = { rest: { get: async () => [] } };
    const client = { guilds: { cache: new Map([['guild', guild]]) }, user: { id: 'bot' } };
    const controller = new AbortController();
    const task = startServerCooldownNotifier(client, { guildId: 'guild', pvpKingChannelID: 'channel', pvpKingRoleID: 'king-role',
        pvpServerName: 'Gold', pvpServerEmoji: '', pvpServerColor: 0, shutdownSignal: controller.signal,
        pvpKingStorage: { findExpiredNotifiableCooldowns: async () => rows, resetCooldownsByIds: async ids => resets.push(ids) } });
    try {
        for (let turn = 0; turn < 50 && !resets.length; turn++) await new Promise(resolve => setImmediate(resolve));
    } finally { task.stop(); controller.abort(); }
    assert.deepEqual(resets, [[1]]);
    assert.deepEqual(sent, []);
});
