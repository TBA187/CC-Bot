// Checks gateway recovery against a local stand-in for Discord that stalls, refuses, resets or ignores connections.
'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { WebSocketManager } = require('@discordjs/ws');
const { Client, Events, GatewayIntentBits } = require('discord.js');
const { WebSocketServer } = require('ws');
const { createGatewayStrategy, onEventsRestored, passOnRepeatedMemberEvents, watchGatewayLogs } = require('../utils/discordGateway.js');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const settled = (promise, ms) => Promise.race([promise.then(() => true, () => true), wait(ms).then(() => false)]);

// One gateway address. The mode decides how it answers a connection: 'ok', 'stall' (the handshake never finishes),
// 'reset' or an HTTP status.
async function createHost(t, serve) {
    const host = { mode: 'ok', attempts: 0, sockets: new Set() };
    const server = http.createServer();
    const gateway = new WebSocketServer({ noServer: true });
    server.on('connection', socket => {
        host.sockets.add(socket);
        socket.on('error', () => {});
        socket.on('close', () => host.sockets.delete(socket));
    });
    server.on('upgrade', (request, socket, head) => {
        host.attempts++;
        if (host.mode === 'stall') return;
        if (host.mode === 'reset') { socket.resetAndDestroy(); return; }
        if (typeof host.mode === 'number') { socket.end(`HTTP/1.1 ${host.mode} Refused\r\nContent-Length: 0\r\n\r\n`); return; }
        gateway.handleUpgrade(request, socket, head, serve);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    host.url = `ws://127.0.0.1:${server.address().port}`;
    t.after(() => { for (const socket of host.sockets) socket.destroy(); server.close(); });
    return host;
}

// Keeps sessions and replays missed events like Discord. A new session is resumed through the regional address.
async function createDiscord(t) {
    const sessions = new Map();
    const discord = { sessions, identifies: 0, resumes: 0, answersIdentify: true, answersResume: true, identifyCloseCode: null,
        heartbeatMs: 45_000, silent: false, ready: {}, gapMs: 0 };
    let current = null;
    const serve = client => {
        const send = payload => client.send(JSON.stringify(payload));
        client.on('error', () => {});
        send({ op: 10, d: { heartbeat_interval: discord.heartbeatMs } });
        client.on('message', async text => {
            const { op, d } = JSON.parse(text);
            if (op === 1) discord.onHeartbeat?.();
            if (discord.silent) return;
            if (op === 1) send({ op: 11 });
            if (op === 2) {
                const id = `session-${++discord.identifies}`;
                if (discord.identifyCloseCode) { client.close(discord.identifyCloseCode); return; }
                if (!discord.answersIdentify) return;
                sessions.set(id, []);
                current = { client, id };
                send({ op: 0, s: 1, t: 'READY', d: { ...discord.ready, session_id: id, resume_gateway_url: discord.regional.url } });
            }
            if (op === 6) {
                discord.resumes++;
                if (!discord.answersResume) return;
                const missed = sessions.get(d.session_id);
                if (!missed) { send({ op: 9, d: false }); return; }
                current = { client, id: d.session_id };
                for (const event of missed.filter(event => event.s > d.seq)) {
                    send(event);
                    if (discord.gapMs) await wait(discord.gapMs);
                }
                send({ op: 0, s: missed.length + 1, t: 'RESUMED', d: {} });
            }
        });
    };
    discord.main = await createHost(t, serve);
    discord.regional = await createHost(t, serve);
    discord.setMode = mode => { discord.main.mode = mode; discord.regional.mode = mode; };
    discord.cut = () => { for (const host of [discord.main, discord.regional]) for (const socket of host.sockets) socket.destroy(); };
    discord.publish = (data, type = 'TEST') => {
        const events = sessions.get(current.id);
        events.push({ op: 0, s: events.length + 2, t: type, d: data });
        if (current.client.readyState === current.client.OPEN) current.client.send(JSON.stringify(events.at(-1)));
    };
    return discord;
}

function createBot(t, discord, { lookup, ...options } = {}) {
    let session = null;
    const bot = { received: [], errors: [], logs: [], missed: [] };
    const log = line => bot.logs.push(line);
    bot.manager = new WebSocketManager({
        token: 'test-token', intents: 0, handshakeTimeout: 400,
        rest: { get: lookup || (async () => ({ url: discord.main.url, shards: 1,
            session_start_limit: { total: 1000, remaining: 1000, reset_after: 60_000, max_concurrency: 1 } })) },
        retrieveSessionInfo: () => session,
        updateSessionInfo: (_shardId, next) => { session = next; },
        buildIdentifyThrottler: async () => ({ waitForIdentify: async () => {} }),
        buildStrategy: createGatewayStrategy({ consoleObject: { log, warn: log }, retryMs: 20, maxRetryMs: 50, maxResumeRetryMs: 50,
            lookupRetryMs: 10, maxLookupRetryMs: 20, attemptTimeoutMs: 300, resumeAttemptTimeoutMs: 300, readyTimeoutMs: 5_000, resumeTimeoutMs: 5_000,
            closeTimeoutMs: 100, onMissedEvents: missed => bot.missed.push(missed), onReceived: at => { bot.receivedAt = at; }, ...options })
    });
    bot.manager.on('dispatch', ({ data }) => { if (data.t === 'TEST') bot.received.push(data.d); });
    bot.manager.on('error', ({ error }) => bot.errors.push([error.message, error.attempt]));
    // The library delivers replayed events just after it reports the resumed session.
    bot.next = event => new Promise(resolve => bot.manager.once(event, resolve)).then(() => wait(30));
    bot.connect = () => { const ready = bot.next('ready'); return Promise.all([bot.manager.connect(), ready]); };
    t.after(() => bot.manager.destroy());
    return bot;
}

describe('Discord gateway recovery', { concurrency: true, timeout: 20_000 }, () => {
    for (const mode of ['stall', 'reset', 502, 403]) test(`an outage answered with ${mode} keeps the process alive and resumes the session`, async t => {
        const discord = await createDiscord(t);
        const bot = createBot(t, discord);
        await bot.connect();
        const resumed = bot.next('resumed');
        discord.setMode(mode);
        discord.cut();
        discord.publish('sent during the outage');
        // Long enough for a second attempt, and for the first abandoned handshake to time out.
        while (discord.main.attempts + discord.regional.attempts < 3) await wait(20);
        discord.setMode('ok');
        await resumed;
        assert.deepEqual(bot.received, ['sent during the outage']);
        assert.equal(discord.identifies, 1);
        assert.deepEqual([bot.missed, bot.logs], [[], []], 'a resumed session misses nothing');
    });

    test('joins, departures and member updates during a short disconnect reach the bot', async t => {
        const discord = await createDiscord(t);
        const user = id => ({ id, username: `user-${id}`, discriminator: '0', avatar: null });
        const member = (id, nick = null) => ({ user: user(id), nick, roles: [], joined_at: '2026-01-01T00:00:00Z' });
        discord.ready = { user: user('1'), application: { id: '1', flags: 0 }, guilds: [{ id: '10', unavailable: true }] };
        // Discord repeats the events one after the other, and only then reports the resumed session.
        discord.gapMs = 20;
        const silent = { log() { }, warn() { } };
        const client = new Client({
            intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
            ws: { buildStrategy: createGatewayStrategy({ consoleObject: silent, retryMs: 20, maxRetryMs: 50, maxResumeRetryMs: 50 }) },
            rest: { makeRequest: async () => Response.json({ url: discord.main.url, shards: 1,
                session_start_limit: { total: 1000, remaining: 1000, reset_after: 60_000, max_concurrency: 1 } }) }
        });
        t.after(() => client.destroy());
        passOnRepeatedMemberEvents(client);
        const seen = [];
        client.on(Events.GuildMemberAdd, ({ id }) => seen.push(`${id} joined`));
        client.on(Events.GuildMemberRemove, ({ id }) => seen.push(`${id} left`));
        client.on(Events.GuildMemberUpdate, (_before, { id, nickname }) => seen.push(`${id} is ${nickname}`));
        const once = event => new Promise(resolve => { client.once(event, resolve); });

        const ready = once(Events.ClientReady);
        await client.login('test-token');
        discord.publish({ id: '10', name: 'Guild', member_count: 3, members: ['1', '2', '3'].map(id => member(id)),
            roles: [{ id: '10', name: '@everyone', permissions: '0', position: 0 }], channels: [], threads: [], emojis: [], stickers: [],
            presences: [], voice_states: [], stage_instances: [], guild_scheduled_events: [] }, 'GUILD_CREATE');
        await ready;
        const resumed = once(Events.ShardResume);
        discord.setMode('reset');
        discord.cut();
        discord.publish({ guild_id: '10', ...member('4') }, 'GUILD_MEMBER_ADD');
        discord.publish({ guild_id: '10', user: user('2') }, 'GUILD_MEMBER_REMOVE');
        discord.publish({ guild_id: '10', ...member('3', 'Renamed') }, 'GUILD_MEMBER_UPDATE');
        discord.setMode('ok');
        await resumed;
        await wait(30);
        assert.deepEqual(seen, ['4 joined', '2 left', '3 is Renamed']);
        assert.equal(discord.identifies, 1);
    });

    test('an attempt to resume is cut short, while a first connection gets more time', async t => {
        const discord = await createDiscord(t);
        discord.setMode('stall');
        const bot = createBot(t, discord, { attemptTimeoutMs: 3_000, resumeAttemptTimeoutMs: 100 });
        const connected = bot.connect();
        while (!discord.main.attempts) await wait(10);
        await wait(700);
        assert.equal(discord.main.attempts, 1);
        for (const socket of discord.main.sockets) socket.destroy();
        discord.setMode('ok');
        await connected;

        const before = discord.main.attempts + discord.regional.attempts;
        const resumed = bot.next('resumed');
        discord.setMode('stall');
        discord.cut();
        const cutAt = Date.now();
        while (discord.main.attempts + discord.regional.attempts < before + 3) await wait(10);
        assert.ok(Date.now() - cutAt < 2_800, 'three attempts fit into the time of one longer attempt');
        discord.setMode('ok');
        await resumed;
    });

    test('an unreachable session address falls back to the main gateway without losing the session', async t => {
        const discord = await createDiscord(t);
        const bot = createBot(t, discord);
        await bot.connect();
        const resumed = bot.next('resumed');
        discord.regional.mode = 'stall';
        discord.cut();
        discord.publish('replayed');
        await resumed;
        assert.deepEqual([discord.regional.attempts, discord.main.attempts, discord.identifies], [1, 2, 1]);
        assert.deepEqual(bot.received, ['replayed']);

        // The session's own address is tried first again after the recovery.
        discord.regional.mode = 'ok';
        const again = bot.next('resumed');
        discord.cut();
        await again;
        assert.deepEqual([discord.regional.attempts, discord.main.attempts], [2, 2]);
    });

    test('a session Discord has ended is replaced by a new one, which reports the time span without events', async t => {
        const discord = await createDiscord(t);
        const bot = createBot(t, discord);
        await bot.connect();
        assert.deepEqual(bot.missed, [], 'the first session of a process replaces none');
        discord.publish('last event');
        await wait(50);
        const cutAt = Date.now();
        await wait(50);
        const { receivedAt } = bot;
        assert.ok(receivedAt <= cutAt && receivedAt > cutAt - 1_000, 'the bot was last online when this event arrived');
        const replaced = bot.next('ready');
        discord.sessions.clear();
        discord.cut();
        await replaced;
        assert.deepEqual([discord.resumes, discord.identifies, bot.missed.length], [1, 2, 1]);
        const [{ since, until }] = bot.missed;
        assert.ok(since <= cutAt && since > cutAt - 1_000, 'starts at the last event that arrived');
        assert.ok(until > cutAt && until <= Date.now());
        assert.ok(since === receivedAt && bot.receivedAt >= until);
        assert.equal(bot.logs[0], '[CC LOG] Discord did not resume the previous session; starting a new one.');
        assert.match(bot.logs[1], /^\[CC LOG\] Discord started a new session\. Events from [\d: -]+ to [\d:]+ UTC \(1s\) were not delivered\.$/u);
        assert.deepEqual(bot.errors, [['Close code 1006 (AbnormalClosure)', 0]], 'a refused session is not a failed connection');
    });

    test('an outage longer than the session lifetime asks for a new session right away', async t => {
        const discord = await createDiscord(t);
        const bot = createBot(t, discord, { sessionLifetimeMs: 100 });
        await bot.connect();
        const renewed = bot.next('ready');
        discord.cut();
        await renewed;
        assert.deepEqual([discord.resumes, discord.identifies], [0, 2]);
    });

    test('a gateway that stops answering is dropped without waiting for its close handshake', async t => {
        const discord = await createDiscord(t);
        discord.heartbeatMs = 150;
        const bot = createBot(t, discord);
        await bot.connect();
        const closed = bot.next('closed');
        const resumed = bot.next('resumed');
        discord.silent = true;
        for (const socket of discord.main.sockets) socket.pause();
        const startedAt = Date.now();
        await closed;
        assert.ok(Date.now() - startedAt < 5_000, 'ws alone waits 30 seconds for the close confirmation');
        discord.silent = false;
        await resumed;
        assert.equal(discord.identifies, 1);
    });

    test('an unanswered heartbeat ends the connection long before the next one is due', async t => {
        const discord = await createDiscord(t);
        discord.heartbeatMs = 2_000;
        const bot = createBot(t, discord, { heartbeatAckTimeoutMs: 100 });
        let lastHeartbeatAt = 0;
        bot.manager.on('debug', ({ message }) => { if (/did not answer a heartbeat/u.test(message)) bot.reason ??= Date.now(); });
        await bot.connect();
        discord.onHeartbeat = () => { lastHeartbeatAt = Date.now(); };
        await bot.next('heartbeat');
        assert.equal(bot.reason, undefined, 'an answered heartbeat keeps the connection');
        const resumed = bot.next('resumed');
        discord.silent = true;
        while (!bot.reason) await wait(10);
        discord.silent = false;
        assert.ok(bot.reason - lastHeartbeatAt < 1_500);
        await resumed;
        assert.equal(discord.identifies, 1);
    });

    test('a resume that is never answered ends in a new session', async t => {
        const discord = await createDiscord(t);
        const bot = createBot(t, discord, { resumeTimeoutMs: 400 });
        await bot.connect();
        discord.answersResume = false;
        const renewed = bot.next('ready');
        discord.cut();
        await renewed;
        assert.deepEqual([discord.resumes, discord.identifies], [1, 2]);
        assert.match(bot.logs[0], /did not resume the previous session/u);
    });

    test('login waits through refused connections, reports each attempt and fails only when Discord rejects the bot', async t => {
        const discord = await createDiscord(t);
        discord.setMode(403);
        const bot = createBot(t, discord);
        const connected = bot.connect();
        while (discord.main.attempts < 3) await wait(20);
        assert.deepEqual(bot.errors, [['Unexpected server response: 403', 1], ['Unexpected server response: 403', 2]]);
        discord.setMode('ok');
        await connected;

        discord.identifyCloseCode = 4014;
        const rejected = createBot(t, discord);
        await assert.rejects(rejected.manager.connect(), /disallowed intents/u);
        const attempts = discord.main.attempts;
        await wait(700);
        assert.equal(discord.main.attempts, attempts, 'a rejected bot does not reconnect');
    });

    test('the log explains an outage from its cause to the recovery', async t => {
        const discord = await createDiscord(t);
        discord.heartbeatMs = 2_000;
        const bot = createBot(t, discord, { heartbeatAckTimeoutMs: 100 });
        const client = new EventEmitter(), lines = [];
        const print = line => lines.push(line.replace(/\d+\.\ds|\b\d+s/gu, '#s'));
        t.after(watchGatewayLogs(client, { consoleObject: { log: print, warn: print, error: print }, logPrefix: 'LOG' }));
        // discord.js passes these events on like this.
        bot.manager.on('closed', ({ shardId }) => client.emit(Events.ShardReconnecting, shardId));
        bot.manager.on('error', ({ error, shardId }) => client.emit(Events.ShardError, error, shardId));
        bot.manager.on('ready', ({ shardId }) => client.emit(Events.ShardReady, shardId));
        bot.manager.on('resumed', ({ shardId }) => client.emit(Events.ShardResume, shardId));
        await bot.connect();
        assert.deepEqual(lines, [], 'a normal start needs no connection messages');

        let resumed = bot.next('resumed');
        discord.setMode('reset');
        discord.cut();
        while (discord.main.attempts + discord.regional.attempts < 4) await wait(10);
        discord.setMode('ok');
        await resumed;
        const failures = Number(/failed attempts: (\d+)/u.exec(lines.at(-1))[1]);
        assert.ok(failures >= 2);
        assert.deepEqual(lines.splice(0), [
            'LOG Discord gateway shard 0 disconnected; automatic reconnects remain active. Close code 1006 (AbnormalClosure).',
            'LOG Discord gateway shard 0 cannot connect (ECONNRESET). Failed attempts: 1 in #s; retrying automatically.',
            `LOG Discord gateway shard 0 connection restored. Downtime #s, failed attempts: ${failures}; previous session resumed without missed events.`
        ]);

        resumed = bot.next('resumed');
        const silent = bot.next('closed');
        discord.silent = true;
        await silent;
        discord.silent = false;
        await resumed;
        assert.deepEqual(lines, [
            'LOG Discord gateway shard 0 disconnected; automatic reconnects remain active. Discord did not answer a heartbeat.',
            'LOG Discord gateway shard 0 connection restored. Downtime #s; previous session resumed without missed events.'
        ]);
    });

    test('destroy() ends every phase of a connection for good', async t => {
        const phases = {
            'waiting for READY': async discord => {
                discord.answersIdentify = false;
                return () => discord.identifies === 1;
            },
            'during the handshake': async discord => {
                discord.setMode('stall');
                return () => discord.main.attempts === 1;
            },
            'before the next attempt': async discord => {
                discord.setMode(502);
                return () => discord.main.attempts === 2;
            }
        };
        await Promise.all(Object.entries(phases).map(async ([phase, prepare]) => {
            const discord = await createDiscord(t);
            const reached = await prepare(discord);
            const bot = createBot(t, discord, { attemptTimeoutMs: 5_000, readyTimeoutMs: 5_000, retryMs: 5_000, maxRetryMs: 5_000,
                ...(phase === 'before the next attempt' ? { delay: (ms, signal) => new Promise((resolve, reject) => {
                    const timer = setTimeout(resolve, discord.main.attempts < 2 ? 0 : ms);
                    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('stopped')); }, { once: true });
                }) } : {}) });
            void bot.manager.connect().catch(() => {});
            while (!reached()) await wait(10);
            await wait(50);
            assert.equal(await settled(bot.manager.destroy(), 1_500), true, `${phase}: destroy() resolves`);
            const attempts = discord.main.attempts;
            await wait(700);
            assert.equal(discord.main.attempts, attempts, `${phase}: no further attempts`);
        }));
    });

    test('waits grow between failed attempts and start over after a connection', async t => {
        const discord = await createDiscord(t);
        const waits = [];
        let passedMs = 0, sessionEnds = false;
        const bot = createBot(t, discord, { retryMs: 1_000, maxResumeRetryMs: 3_000, maxRetryMs: 6_000, random: () => 0.5,
            now: () => passedMs, delay: async ms => { waits.push(ms); if (sessionEnds && waits.length === 4) passedMs += 6 * 60_000; } });
        await bot.connect();
        // In the second outage the session can no longer be resumed after the fourth wait.
        for (const expected of [[1_000, 2_000, 3_000], [1_000, 2_000, 3_000, 3_000, 6_000], [1_000]]) {
            waits.length = 0;
            sessionEnds = expected.length === 5;
            const resumed = bot.next(sessionEnds ? 'ready' : 'resumed');
            discord.setMode(502);
            discord.cut();
            while (waits.length < expected.length) await wait(10);
            discord.setMode('ok');
            await resumed;
            assert.deepEqual(waits.slice(0, expected.length), expected);
        }
    });

    test('the startup lookup repeats until Discord answers, except for a rejected token or a shutdown', async t => {
        const discord = await createDiscord(t);
        const failures = [Object.assign(new Error('getaddrinfo ENOTFOUND discord.com'), { code: 'ENOTFOUND' }),
            Object.assign(new Error('Service Unavailable'), { status: 503 }), Object.assign(new Error('Forbidden'), { status: 403 })];
        const information = { url: discord.main.url, shards: 1,
            session_start_limit: { total: 1000, remaining: 1000, reset_after: 60_000, max_concurrency: 1 } };
        const bot = createBot(t, discord, { lookup: async () => { if (failures.length) throw failures.shift(); return information; } });
        await bot.connect();
        assert.deepEqual(bot.logs, ['[CC LOG] Discord gateway bootstrap unavailable (ENOTFOUND); retrying automatically.',
            '[CC LOG] Discord gateway bootstrap restored.']);

        for (const error of [Object.assign(new Error('Unauthorized'), { status: 401 }), new TypeError('Unexpected value')]) {
            const failing = createBot(t, discord, { lookup: async () => { throw error; } });
            await assert.rejects(failing.manager.connect(), error);
        }

        const shutdown = new AbortController();
        const stopping = createBot(t, discord, { signal: shutdown.signal, lookupRetryMs: 60_000, maxLookupRetryMs: 60_000,
            lookup: async () => { throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }); } });
        const pending = assert.rejects(stopping.manager.connect(), { code: 'BOT_SHUTTING_DOWN' });
        await wait(30);
        shutdown.abort();
        await pending;
    });

    test('a shutdown signal stops reconnecting before the client is destroyed', async t => {
        const discord = await createDiscord(t);
        const shutdown = new AbortController();
        const bot = createBot(t, discord, { signal: shutdown.signal });
        await bot.connect();
        shutdown.abort();
        discord.cut();
        await wait(800);
        assert.deepEqual([discord.main.attempts, discord.regional.attempts], [1, 0]);
    });
});

test('missing events are reported after a new session and after an outage of the server alone, each once', () => {
    const guild = { available: true }, client = Object.assign(new EventEmitter(), { guilds: { cache: new Map([['1', guild]]) } });
    let calls = 0;
    const emit = (event, available = guild.available) => {
        guild.available = available;
        client.emit(event, guild);
        return calls;
    };
    const stop = onEventsRestored(client, () => { calls++; });
    // While a new session loads, Discord reports the server as available before the session is ready.
    assert.deepEqual([emit(Events.GuildAvailable), emit(Events.ShardReady)], [0, 1]);
    assert.deepEqual([emit(Events.GuildUnavailable, false), emit(Events.GuildAvailable, true), emit(Events.GuildAvailable)], [1, 2, 2]);
    // A session can also begin while Discord still withholds the server.
    assert.deepEqual([emit(Events.ShardReady, false), emit(Events.GuildAvailable, true)], [3, 4]);
    stop();
    assert.deepEqual([emit(Events.ShardReady), client.eventNames().length], [4, 0]);

    guild.available = false;
    onEventsRestored(client, () => { calls++; });
    assert.equal(emit(Events.GuildAvailable, true), 5);
});

test('connection logs name every cause once, show long outages regularly and end with a summary', () => {
    const lines = [];
    let clock = 0;
    const client = new EventEmitter();
    const print = level => (line, ...details) => lines.push([level, line.replace('[CC LOG] Discord gateway shard 0 ', ''), ...details]);
    const cleanup = watchGatewayLogs(client, {
        consoleObject: { log: print('log'), warn: print('warn'), error: print('error') }, now: () => clock
    });
    const attemptFails = (attempt, error) => client.emit(Events.ShardError, Object.assign(error, { attempt }), 0);
    const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const blocked = () => new Error('Unexpected server response: 403');

    client.emit(Events.ShardResume, 0, 0);
    client.emit(Events.ShardReconnecting, 0);
    client.emit(Events.ShardReconnecting, 0);
    clock += 2_500;
    client.emit(Events.ShardResume, 0, 1);
    assert.deepEqual(lines.splice(0), [
        ['warn', 'disconnected; automatic reconnects remain active.'],
        ['log', 'connection restored. Downtime 2.5s; previous session resumed without missed events.']
    ]);

    attemptFails(0, new Error('Told to reconnect by Discord'));
    client.emit(Events.ShardReconnecting, 0);
    for (let attempt = 1; attempt <= 70; attempt++) {
        clock += 15_000;
        attemptFails(attempt, attempt % 2 ? refused() : blocked());
    }
    client.emit(Events.ShardReady, 0);
    assert.deepEqual(lines.splice(0), [
        ['warn', 'disconnected; automatic reconnects remain active. Told to reconnect by Discord.'],
        ['log', 'cannot connect (ECONNREFUSED). Failed attempts: 1 in 15s; retrying automatically.'],
        ['error', 'cannot connect (Unexpected server response: 403). Failed attempts: 2 in 30s; retrying automatically.'],
        ['log', 'cannot connect (Unexpected server response: 403). Failed attempts: 62 in 15m 30s; retrying automatically.'],
        ['log', 'connection restored. Downtime 17m 30s, failed attempts: 70; new session ready.']
    ]);

    const rejected = new Error('Used disallowed intents');
    client.emit(Events.ShardError, rejected, 0);
    assert.deepEqual(lines, [['error', 'error:', rejected]], 'nothing reconnects after Discord rejects the bot');
    cleanup();
    assert.equal(client.eventNames().length, 0);
});
