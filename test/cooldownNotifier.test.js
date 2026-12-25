const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { Collection } = require('discord.js');
const PvpKingStorage = require('../commands/pvp-king/utils/pvpKingStorage.js');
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

test('a challenger who asked for it is pinged when a cooldown stored in MySQL expires', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-cooldown-'));
    const { DB_HOST, DB_USER, DB_NAME } = process.env;
    Object.assign(process.env, { DB_HOST: 'localhost', DB_USER: 'tester', DB_NAME: 'cc_test' });
    t.after(() => {
        fs.rmSync(dir, { recursive: true, force: true });
        for (const [name, value] of Object.entries({ DB_HOST, DB_USER, DB_NAME })) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    const row = { id: 1, challenger_id: 'challenger', challenger_name: 'Challenger', king_id: 'king', king_name: 'King',
        last_challenge: new Date(Date.now() - COOLDOWN_MS - 60000), notify_on_expire: 1 };
    const cleared = [], sent = [];
    // Like MySQL, this returns only the columns that the query names.
    const query = async (sql, params) => {
        if (/^\s*UPDATE pvp_king_cooldowns/u.test(sql)) return [{ affectedRows: cleared.push(...params) }];
        const columns = /SELECT\s+([\w\s,]+?)\s+FROM pvp_king_cooldowns/u.exec(sql)?.[1].split(/\s*,\s*/u) ?? [];
        return [columns.length ? [Object.fromEntries(columns.map(column => [column, row[column]]))] : []];
    };
    const pvpKingStorage = new PvpKingStorage({ db: { query, isDatabaseUnavailableError: () => false }, storageMode: 'auto',
        dataFile: path.join(dir, 'gold.json') });
    const king = { id: 'king', displayAvatarURL: () => 'https://cdn.example/avatar.webp' };
    const channel = { messages: { fetch: async () => new Collection() }, send: async payload => sent.push(payload.content) };
    const guild = { channels: { cache: new Map([['channel', channel]]) },
        roles: { cache: new Map([['king-role', { members: new Collection([['king', king]]) }]]) } };
    const task = startServerCooldownNotifier({ guilds: { cache: new Map([['guild', guild]]) }, user: { id: 'bot' } }, { guildId: 'guild',
        pvpKingChannelID: 'channel', pvpKingRoleID: 'king-role', pvpServerName: 'Gold', pvpServerEmoji: '', pvpServerColor: 0, pvpKingStorage });
    try {
        for (let turn = 0; turn < 50 && !cleared.length; turn++) await new Promise(resolve => setImmediate(resolve));
    } finally { task.stop(); }
    assert.deepEqual([sent, cleared], [['<@challenger>'], [1]]);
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
