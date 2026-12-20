// Verify gateway shard hardening against orphaned handshakes, transient errors and overlapping teardown.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { WebSocketShard, WebSocketShardDestroyRecovery, WebSocketShardStatus } = require('@discordjs/ws');
const { buildGatewayStrategy, createGatewayStrategy, hardenGatewayManager, hardenGatewayShard } = require('../utils/discordGateway.js');

function delay(ms) {
    return new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
    });
}

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            resolve(server.address().port);
        });
    });
}

function closeServer(server) {
    return new Promise(resolve => server.close(() => resolve()));
}

function createStrategy(url, overrides = {}) {
    return {
        options: {
            version: '10',
            encoding: 'json',
            compression: null,
            handshakeTimeout: 250,
            helloTimeout: 100,
            readyTimeout: 100,
            gatewayInformation: { url },
            shardCount: 1,
            intents: 1,
            token: 'fake-token',
            identifyProperties: {},
            ...overrides.options
        },
        retrieveSessionInfo: overrides.retrieveSessionInfo || (async () => null),
        updateSessionInfo: overrides.updateSessionInfo || (async () => {}),
        waitForIdentify: overrides.waitForIdentify || (async () => {})
    };
}

test('orphaned connecting handshake timeouts are terminated cleanly without uncaught exceptions', async t => {
    const sockets = new Set();
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    const port = await listen(server);
    const uncaught = [];
    const unhandled = [];
    const onUncaught = error => uncaught.push(error);
    const onUnhandled = error => unhandled.push(error);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);

    let attempts = 0;
    const shard = hardenGatewayShard(new WebSocketShard(createStrategy(`wss://127.0.0.1:${port}`, {
        retrieveSessionInfo: async () => {
            attempts++;
            return null;
        }
    }), 0), { reconnectBackoffMs: 0 });
    shard.initialConnectResolved = true;

    t.after(async () => {
        process.removeListener('uncaughtException', onUncaught);
        process.removeListener('unhandledRejection', onUnhandled);
        await shard.destroy();
        for (const socket of sockets) socket.destroy();
        await closeServer(server);
    });

    const firstErrors = [];
    shard.on('error', ({ error }) => firstErrors.push(error));
    void shard.internalConnect();

    await delay(850);
    assert.ok(attempts >= 2, `expected reconnect attempts, got ${attempts}`);
    assert.deepEqual(uncaught, []);
    assert.deepEqual(unhandled, []);
    assert.deepEqual(firstErrors, []);

    await shard.destroy();
    const attemptsAtStop = attempts;
    await delay(650);
    assert.equal(attempts, attemptsAtStop, 'stopped shard must not reconnect');
    assert.equal(shard.status, WebSocketShardStatus.Idle);
    assert.deepEqual(uncaught, []);
    assert.deepEqual(unhandled, []);
});

test('transient handshake failures mark network error for reconnect while HTTP 401 still emits shard error', async t => {
    let responseStatus = 502;
    const server = http.createServer((req, res) => {
        res.writeHead(responseStatus, { 'Content-Type': 'text/plain' });
        res.end('status');
    });
    const port = await listen(server);
    const shards = [];
    t.after(async () => {
        await Promise.all(shards.map(s => s.destroy()));
        await closeServer(server);
    });

    for (const status of [502, 521, 429]) {
        responseStatus = status;
        const cleared = [];
        const errors = [];
        const shard = hardenGatewayShard(new WebSocketShard(createStrategy(`ws://127.0.0.1:${port}`, {
            options: { handshakeTimeout: 2000, helloTimeout: 2000 },
            retrieveSessionInfo: async () => ({
                resumeURL: `ws://127.0.0.1:${port}`,
                sequence: 1,
                sessionId: 'session',
                shardId: 0,
                shardCount: 1
            }),
            updateSessionInfo: async (_id, info) => cleared.push(info)
        }), 0));
        shards.push(shard);
        shard.initialConnectResolved = true;
        shard.on('error', ({ error }) => errors.push(error));

        let closed;
        const closedPromise = new Promise(resolve => { closed = resolve; });
        shard.once('closed', closed);
        void shard.internalConnect();
        await closedPromise;
        await delay(20);
        assert.deepEqual(errors, [], `HTTP ${status} should be treated as transient`);
        assert.ok(cleared.includes(null), `HTTP ${status} should clear session info to fall back from resumeURL`);
        await shard.destroy();
    }

    // Transient error codes and handshake timeout strings share the same handling.
    for (const error of [
        new Error('Opening handshake has timed out'),
        Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
    ]) {
        const errors = [];
        const shard = hardenGatewayShard(new WebSocketShard(createStrategy('ws://127.0.0.1:1'), 0));
        shards.push(shard);
        shard.on('error', event => errors.push(event.error));
        shard.onError(error);
        assert.deepEqual(errors, []);
    }

    responseStatus = 401;
    const fatalErrors = [];
    const fatalShard = hardenGatewayShard(new WebSocketShard(createStrategy(`ws://127.0.0.1:${port}`, {
        options: { handshakeTimeout: 2000, helloTimeout: 2000 }
    }), 0));
    shards.push(fatalShard);
    fatalShard.initialConnectResolved = true;
    fatalShard.on('error', ({ error }) => fatalErrors.push(error));
    let fatalClosed;
    const fatalClosedPromise = new Promise(resolve => { fatalClosed = resolve; });
    fatalShard.once('closed', fatalClosed);
    void fatalShard.internalConnect();
    await fatalClosedPromise;
    await delay(20);
    await fatalShard.destroy();
    assert.equal(fatalErrors.length, 1);
    assert.match(fatalErrors[0].message, /Unexpected server response: 401/u);
});

test('concurrent destroys coalesce, upgrade Resume to Reconnect, and unblock stopping open sockets', async t => {
    const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
    const HELLO = Buffer.from('{"op":10,"d":{"heartbeat_interval":45000}}');
    const HELLO_FRAME = Buffer.concat([Buffer.from([0x81, HELLO.length]), HELLO]);

    const sockets = new Set();
    const server = http.createServer();
    server.on('upgrade', (req, socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        const accept = crypto.createHash('sha1')
            .update(req.headers['sec-websocket-key'] + WS_GUID)
            .digest('base64');
        socket.write(
            'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
        );
        socket.write(HELLO_FRAME);
        // Ignore incoming close frames to simulate a stalled close handshake after OPEN.
    });
    const port = await listen(server);
    const shards = [];
    t.after(async () => {
        await Promise.all(shards.map(s => s.destroy()));
        for (const socket of sockets) socket.destroy();
        await closeServer(server);
    });

    const cleared = [];
    let attempts = 0;
    const shard = hardenGatewayShard(new WebSocketShard(createStrategy(`ws://127.0.0.1:${port}`, {
        options: { handshakeTimeout: 2000, helloTimeout: 5000, readyTimeout: 5000 },
        retrieveSessionInfo: async () => {
            attempts++;
            return {
                resumeURL: `ws://127.0.0.1:${port}`,
                sequence: 1,
                sessionId: 'session',
                shardId: 0,
                shardCount: 1
            };
        },
        updateSessionInfo: async (_id, info) => cleared.push(info)
    }), 0));
    shards.push(shard);
    shard.initialConnectResolved = true;

    let helloSeen;
    const helloPromise = new Promise(resolve => { helloSeen = resolve; });
    shard.once('hello', helloSeen);
    void shard.internalConnect();
    await helloPromise;
    await delay(10);

    const started = Date.now();
    const first = shard.destroy({ code: 4200, recover: WebSocketShardDestroyRecovery.Resume });
    await delay(15);
    assert.deepEqual(cleared, [], 'Resume alone keeps session info');

    const second = shard.destroy({ code: 1000, recover: WebSocketShardDestroyRecovery.Reconnect });
    await delay(15);
    assert.deepEqual(cleared, [null], 'concurrent Reconnect upgrades Resume to clear session info');

    const stop = shard.destroy();
    await Promise.all([first, second, stop]);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `expected fast termination, took ${elapsed}ms`);

    await delay(100);
    assert.equal(attempts, 1, 'stopped shard must skip internalConnect after backoff');
    assert.equal(shard.status, WebSocketShardStatus.Idle);
});

test('buildGatewayStrategy spawns shards hardened against transient errors and duplicate teardown', async () => {
    const manager = {
        options: {
            version: '10',
            encoding: 'json',
            compression: null,
            handshakeTimeout: 1000,
            helloTimeout: 1000,
            readyTimeout: 1000,
            shardCount: 1,
            intents: 1,
            token: 'fake-token',
            identifyProperties: {},
            buildIdentifyThrottler: async () => ({ waitForIdentify: async () => {} }),
            retrieveSessionInfo: async () => null,
            updateSessionInfo: async () => {}
        },
        fetchGatewayInformation: async () => ({
            url: 'wss://127.0.0.1:1',
            shards: 1,
            session_start_limit: { total: 1000, remaining: 1000, reset_after: 5000, max_concurrency: 1 }
        }),
        getShardCount: async () => 1,
        emit() {}
    };
    const strategy = buildGatewayStrategy(manager);
    await strategy.spawn([0]);
    const shard = strategy.shards.get(0);
    assert.ok(shard);
    const descriptor = Object.getOwnPropertyDescriptor(shard, 'connection');
    assert.equal(typeof descriptor?.get, 'function');
    assert.equal(typeof descriptor?.set, 'function');
    const errors = [];
    shard.on('error', event => errors.push(event.error));
    shard.onError(new Error('Opening handshake has timed out'));
    assert.deepEqual(errors, []);
});

test('hardenGatewayManager retries transient bootstrap failures once logged, fails fast on 401 and honors abort', async () => {
    const warnings = [];
    const logs = [];
    const delays = [];
    const consoleObject = { warn: msg => warnings.push(msg), log: msg => logs.push(msg) };
    let call = 0;
    const manager = {
        async fetchGatewayInformation() {
            call++;
            if (call === 1) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
            if (call === 2) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
            return { url: 'wss://gateway.discord.gg', shards: 1 };
        }
    };
    hardenGatewayManager(manager, {
        consoleObject,
        bootstrapRetryMs: 100,
        maxBootstrapRetryMs: 500,
        delay: async ms => { delays.push(ms); }
    });
    const info = await manager.fetchGatewayInformation();
    assert.equal(info.url, 'wss://gateway.discord.gg');
    assert.deepEqual(delays, [100, 200]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[CC LOG\] Discord gateway bootstrap unavailable \(ETIMEDOUT\); retrying automatically\.$/u);
    assert.deepEqual(logs, ['[CC LOG] Discord gateway bootstrap restored.']);

    const authManager = {
        async fetchGatewayInformation() {
            throw Object.assign(new Error('Unauthorized'), { status: 401 });
        }
    };
    hardenGatewayManager(authManager, { consoleObject, delay: async () => { throw new Error('must not retry 401'); } });
    await assert.rejects(() => authManager.fetchGatewayInformation(), error => error.status === 401);

    const controller = new AbortController();
    const abortManager = {
        async fetchGatewayInformation() {
            throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
        }
    };
    hardenGatewayManager(abortManager, {
        signal: controller.signal,
        consoleObject,
        bootstrapRetryMs: 10_000,
        delay: (ms, signal) => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'BOT_SHUTTING_DOWN' })), { once: true });
            queueMicrotask(() => controller.abort());
        })
    });
    await assert.rejects(() => abortManager.fetchGatewayInformation(), error => error.code === 'BOT_SHUTTING_DOWN');

    const strategy = createGatewayStrategy({ consoleObject, bootstrapRetryMs: 100 })({
        options: {
            version: '10',
            encoding: 'json',
            compression: null,
            handshakeTimeout: 1000,
            helloTimeout: 1000,
            readyTimeout: 1000,
            shardCount: 1,
            intents: 1,
            token: 'fake-token',
            identifyProperties: {},
            buildIdentifyThrottler: async () => ({ waitForIdentify: async () => {} }),
            retrieveSessionInfo: async () => null,
            updateSessionInfo: async () => {}
        },
        fetchGatewayInformation: async () => ({
            url: 'wss://127.0.0.1:1',
            shards: 1,
            session_start_limit: { total: 1000, remaining: 1000, reset_after: 5000, max_concurrency: 1 }
        }),
        getShardCount: async () => 1,
        emit() {}
    });
    await strategy.spawn([0]);
    assert.ok(strategy.shards.get(0));
});

test('hardenGatewayShard keeps first reconnect immediate, backs off repeated failures, resets on ready or resume and aborts on destroy', async () => {
    const EventEmitter = require('node:events');
    const delays = [];
    let connects = 0;
    const shard = new EventEmitter();
    shard.id = 0;
    shard.status = WebSocketShardStatus.Idle;
    shard.connection = null;
    shard.strategy = { updateSessionInfo: async () => {} };
    shard.debug = () => {};
    shard.onError = () => {};
    shard.connect = async () => shard.internalConnect();
    shard.internalConnect = async () => { connects++; };
    shard.destroy = async () => {};

    let releasePendingDelay = null;
    hardenGatewayShard(shard, {
        reconnectBackoffMs: 1000,
        maxReconnectBackoffMs: 4000,
        random: () => 0.5, // midpoint -> exact 1.0x multiplier
        delay: (ms, signal) => {
            delays.push(ms);
            if (delays.length === 4) {
                return new Promise((_resolve, reject) => {
                    releasePendingDelay = reject;
                    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'BOT_SHUTTING_DOWN' })), { once: true });
                });
            }
            return Promise.resolve();
        }
    });

    await shard.connect();
    shard.emit('ready');
    await shard.internalConnect(); // first reconnect after ready -> 0 ms delay
    assert.deepEqual(delays, []);
    assert.equal(connects, 2);

    await shard.internalConnect(); // failure 1 -> 1000 ms
    await shard.internalConnect(); // failure 2 -> 2000 ms
    await shard.internalConnect(); // failure 3 -> 4000 ms
    assert.deepEqual(delays, [1000, 2000, 4000]);
    assert.equal(connects, 5);

    shard.emit('resumed');
    await shard.internalConnect(); // reset -> 0 ms delay
    assert.deepEqual(delays, [1000, 2000, 4000]);
    assert.equal(connects, 6);

    const pending = shard.internalConnect(); // waits on delay #4
    assert.equal(delays.length, 4);
    await shard.destroy();
    await pending;
    assert.equal(releasePendingDelay !== null, true);
    assert.equal(connects, 6, 'aborted backoff must not call original internalConnect');
});
