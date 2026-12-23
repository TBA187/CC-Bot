// Checks that a crash stops the bot cleanly, starts it again in place and never loops without end.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Events } = require('discord.js');
const { BotApplication } = require('../app/BotApplication.js');
const { StartupLifecycle } = require('../utils/abortable.js');
const { CrashRestart, restartAfterFailedLoad } = require('../utils/crashRestart.js');
const { BotState } = require('../utils/botState.js');
const { RunningWork } = require('../utils/runningWork.js');

function fakeProcess({ env = {}, platform = 'linux', execve = true, uptimeSeconds = 60 } = {}) {
    const calls = [];
    return Object.assign(new EventEmitter(), {
        calls, uptime: () => uptimeSeconds, env: { ...env }, platform, execPath: '/usr/local/bin/node', execArgv: [], argv: ['/usr/local/bin/node', '/home/container/index.js'],
        exit(code) { calls.push(['exit', code]); },
        ...(execve ? { execve(file, args, nextEnv) { calls.push(['execve', file, args, nextEnv]); } } : {})
    });
}

function silentConsole() {
    const lines = [];
    const add = level => (...args) => lines.push(`${level} ${args.map(value => value?.message ?? value).join(' ')}`);
    return { lines, log: add('log'), warn: add('warn'), error: add('error') };
}

function createApplication(processObject, { delay = async () => {}, databaseCheck = new Promise(() => {}) } = {}) {
    const events = [];
    const consoleObject = silentConsole();
    const service = { stop() {}, stopSyncLoop() {}, flush: async () => {} };
    const client = Object.assign(new EventEmitter(), { isReady: () => true, destroy() { events.push('client destroyed'); } });
    const application = new BotApplication({
        client, processObject, consoleObject, lifecycle: new StartupLifecycle(), runningWork: new RunningWork({ consoleObject }),
        botState: new BotState({ storageMode: 'json' }),
        commandMap: new Map(), commandConfig: {}, pvpKingStores: {},
        db: { initPromise: databaseCheck, end: async () => { events.push('database closed'); } },
        runtimeLogging: { stop() { events.push('logging stopped'); } },
        ...Object.fromEntries(['runtimeHealth', 'notificationStore', 'xpStore', 'memberHistory', 'guildSettings', 'guildApplicationMonitor',
            'tbaForumShopMonitor', 'auctionMonitor', 'translation', 'invites', 'scoutServers', 'discordTransport', 'botDiagnostics',
            'interactionDiagnostics', 'scoutAuditLogger'].map(name => [name, service])),
        crashRestart: new CrashRestart({ hostEnv: { PATH: '/usr/bin' }, processObject, consoleObject, delay })
    });
    void application.start();
    return { application, client, console: consoleObject, events };
}

test('an uncaught exception shuts the bot down cleanly and starts it again with the host environment', async () => {
    const processObject = fakeProcess({ env: { PATH: '/usr/bin', TOKEN: 'from-env-file' } });
    const { application, console, events } = createApplication(processObject);
    processObject.emit('uncaughtException', new Error('Opening handshake has timed out'));
    await application.shutdownPromise;

    assert.deepEqual(events, ['client destroyed', 'database closed', 'logging stopped']);
    const [name, file, args, env] = processObject.calls[0];
    assert.deepEqual([name, file, args], ['execve', '/usr/local/bin/node', ['/usr/local/bin/node', '/home/container/index.js']]);
    assert.deepEqual(Object.keys(env), ['PATH', 'BOT_CRASH_STATE'], 'values from .env are read again by the new process');
    assert.ok(console.lines.includes('error [CC LOG] Unexpected error; the bot is stopping: Opening handshake has timed out'));
    // Reached only because the fake execve returns.
    assert.deepEqual(processObject.calls[1], ['exit', 1]);

    const restarted = fakeProcess({ env });
    const next = createApplication(restarted);
    assert.deepEqual(next.console.lines.filter(line => line.startsWith('warn')),
        ['warn [CC LOG] The bot restarted after an unexpected error: Error: Opening handshake has timed out']);
    assert.equal(restarted.env.BOT_CRASH_STATE, undefined, 'child processes do not receive the crash state');
    await next.application.shutdown('test');
});

test('crashes in a row wait longer each time but never leave the bot stopped', async () => {
    let env = {};
    const waits = [];
    const crashAfter = async uptimeSeconds => {
        const consoleObject = silentConsole();
        const restart = new CrashRestart({ hostEnv: {}, processObject: fakeProcess({ env, uptimeSeconds }), consoleObject,
            delay: async ms => { waits.push(ms / 1000); } });
        env = await restart.waitForRestart(new Error('persistent fault'));
        return consoleObject.lines;
    };
    for (let crash = 1; crash <= 9; crash++) await crashAfter(60);
    assert.deepEqual(waits, [1, 10, 30, 60, 120, 300, 900, 900, 900]);
    assert.deepEqual(await crashAfter(60), ['log [CC LOG] Restarting in 15m (10 crashes in a row).']);
    assert.deepEqual(await crashAfter(30 * 60), ['log [CC LOG] Restarting in 1s.'], 'a stable run starts a new series');
});

test('the bot exits for the host to handle when it cannot replace itself or is asked to stop', async () => {
    for (const options of [{ platform: 'win32' }, { execve: false }]) {
        const processObject = fakeProcess(options);
        const { application } = createApplication(processObject);
        processObject.emit('uncaughtException', new Error('crash'));
        await application.shutdownPromise;
        assert.deepEqual(processObject.calls, [['exit', 1]]);
    }

    const processObject = fakeProcess();
    const { application } = createApplication(processObject, { delay: (_ms, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
        processObject.emit('uncaughtException', new Error('late error'));
        processObject.emit('SIGTERM');
    }) });
    processObject.emit('uncaughtException', new Error('crash'));
    await application.shutdownPromise;
    assert.deepEqual(processObject.calls, [['exit', 1]]);
});

test('a failed start is tried again like a crash', async () => {
    const processObject = fakeProcess();
    const { application, console } = createApplication(processObject, { databaseCheck: Promise.reject(new Error('unreadable recovery file')) });
    await application.startPromise;
    assert.ok(console.lines.includes('error [CC LOG] 🚨 Startup Failed: unreadable recovery file'));
    assert.ok(console.lines.includes('log [CC LOG] Restarting in 1s.'));
    assert.match(JSON.parse(processObject.calls[0][3].BOT_CRASH_STATE).error, /unreadable recovery file/u);
});

test('a bot that cannot be loaded, for example without its packages, is tried again', async () => {
    const consoleObject = silentConsole(), lines = consoleObject.lines;
    const processObject = fakeProcess({ env: { BOT_CRASH_STATE: '{"crashes":1,"error":"Error: before"}' } }), waits = [];
    await restartAfterFailedLoad(new Error("Cannot find module 'dotenv'"), { PATH: '/usr/bin' }, { processObject, delay: async ms => { waits.push(ms); }, consoleObject });
    assert.deepEqual(lines, ["error [CC LOG] The bot could not be loaded: Cannot find module 'dotenv'", 'log [CC LOG] Restarting in 10s (2 crashes in a row).']);
    assert.deepEqual(waits, [10_000]);
    assert.deepEqual(processObject.calls.map(([name]) => name), ['execve', 'exit']);
    assert.deepEqual(processObject.calls[0][3], { PATH: '/usr/bin', BOT_CRASH_STATE: '{"crashes":2,"error":"Error: Cannot find module \'dotenv\'"}' });
});

test('a normal stop never restarts the bot, even when an error follows', async () => {
    const processObject = fakeProcess();
    const { application } = createApplication(processObject);
    processObject.emit('SIGTERM');
    processObject.emit('uncaughtException', new Error('late error'));
    await application.shutdownPromise;
    assert.deepEqual(processObject.calls, [['exit', 0]]);
});

test('the bot restarts when Discord ends the connection for good, but not while it is still logging in', async () => {
    const processObject = fakeProcess();
    const { application, client } = createApplication(processObject);
    client.isReady = () => false;
    client.emit(Events.ShardDisconnect, { code: 4014 }, 0);
    assert.equal(application.shutdownPromise, null);
    client.isReady = () => true;
    client.emit(Events.ShardDisconnect, { code: 4004 }, 0);
    await application.shutdownPromise;
    assert.match(JSON.parse(processObject.calls[0][3].BOT_CRASH_STATE).error, /close code 4004/u);
});

test('a damaged crash state is ignored', () => {
    for (const text of ['', 'not json', '{}', 'null', '{"crashes":"x"}', '{"crashes":-1,"error":"x"}', '{"crashes":[1,2],"error":"x"}']) {
        const restart = new CrashRestart({ hostEnv: {}, processObject: fakeProcess({ env: { BOT_CRASH_STATE: text } }) });
        assert.deepEqual([restart.crashes, restart.previousError], [0, null]);
    }
});
