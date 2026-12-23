// Checks that a stop lets running commands and events finish, but never waits for them without end.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { BotApplication } = require('../app/BotApplication.js');
const { registerEvents } = require('../app/moduleLoader.js');
const { StartupLifecycle } = require('../utils/abortable.js');
const { BotState } = require('../utils/botState.js');
const { RunningWork } = require('../utils/runningWork.js');

const turns = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)); };

function command(commandName) {
    const kinds = ['isAutocomplete', 'isButton', 'isStringSelectMenu', 'isUserSelectMenu', 'isChannelSelectMenu', 'isRoleSelectMenu',
        'isModalSubmit', 'isMessageContextMenuCommand'];
    return { commandName, isChatInputCommand: () => true, ...Object.fromEntries(kinds.map(kind => [kind, () => false])) };
}

// A started bot with one command and one event handler, which both run until release() is called.
function startedBot() {
    const steps = [], lines = [];
    let release;
    const released = new Promise(resolve => { release = resolve; });
    const consoleObject = Object.fromEntries(['log', 'warn', 'error'].map(level => [level, line => lines.push(`${level} ${line}`)]));
    const work = name => async () => { steps.push(`${name} started`); await released; steps.push(`${name} finished`); };
    const processObject = Object.assign(new EventEmitter(), { env: {}, exit: code => steps.push(`exit ${code}`) });
    const client = Object.assign(new EventEmitter(), { isReady: () => false, destroy: () => { steps.push('Discord closed'); } });
    const runningWork = new RunningWork({ consoleObject }), lifecycle = new StartupLifecycle();
    runningWork.follow(client);
    lifecycle.signal.addEventListener('abort', () => steps.push('background work canceled'));
    const service = { stop() {}, stopSyncLoop() {}, flush: async () => {}, track() {} };
    const application = new BotApplication({ client, processObject, consoleObject, lifecycle, runningWork, botState: new BotState({ storageMode: 'json' }), commandConfig: {}, pvpKingStores: {},
        commandMap: new Map([['pvp_crown', { execute: work('command') }]]), crashRestart: { previousError: null, waitForRestart: async () => null },
        db: { initPromise: new Promise(() => {}), end: async () => { steps.push('database closed'); } }, runtimeLogging: { stop() {} },
        ...Object.fromEntries(['runtimeHealth', 'notificationStore', 'xpStore', 'memberHistory', 'guildSettings', 'guildApplicationMonitor',
            'tbaForumShopMonitor', 'auctionMonitor', 'translation', 'invites', 'scoutServers', 'discordTransport', 'botDiagnostics',
            'interactionDiagnostics', 'scoutAuditLogger'].map(name => [name, service])) });
    void application.start();
    registerEvents({ client, lifecycle, consoleObject, commandConfig: {},
        modules: [{ file: 'welcome.js', basePath: './events/', event: { name: 'guildMemberAdd', execute: work('event') } }] });
    lines.length = 0;
    return { application, client, processObject, release, steps, lines };
}

test('a stop lets running commands and events finish before anything is closed, and refuses new ones', async () => {
    const { application, client, processObject, release, steps, lines } = startedBot();
    client.emit('interactionCreate', command('pvp_crown'));
    client.emit('guildMemberAdd', {});
    processObject.emit('SIGINT');
    await turns();
    client.emit('interactionCreate', command('pvp_crown'));
    client.emit('guildMemberAdd', {});
    await turns();
    assert.deepEqual(steps, ['command started', 'event started']);
    release();
    await application.shutdownPromise;
    assert.deepEqual(steps.slice(2), ['command finished', 'event finished', 'background work canceled', 'Discord closed', 'database closed', 'exit 0']);
    assert.deepEqual(lines, ['log [CC LOG] SIGINT received. Shutting down cleanly...',
        'log [CC LOG] Finishing before the stop: pvp_crown, guildMemberAdd.']);
});

test('a stop without running work closes the bot at once', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { application, processObject, steps } = startedBot();
    processObject.emit('SIGTERM');
    await application.shutdownPromise;
    assert.equal(steps.at(-1), 'exit 0');
});

test('work that never ends delays a stop by 15 seconds and a restart after a crash by 5', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const [event, limitMs] of [['SIGINT', 15_000], ['uncaughtException', 5_000]]) {
        const { application, client, processObject, steps, lines } = startedBot();
        client.emit('interactionCreate', command('pvp_crown'));
        processObject.emit(event, new Error('crash'));
        await turns();
        t.mock.timers.tick(limitMs - 1);
        await turns();
        assert.deepEqual(steps, ['command started'], event);
        t.mock.timers.tick(1);
        await application.shutdownPromise;
        assert.ok(steps.includes('database closed'), event);
        assert.equal(lines.at(-1), 'warn [CC LOG] The stop interrupted unfinished work: pvp_crown. Check its result.');
    }
});

test('followed listeners can be removed, run once and report their own failures', async () => {
    const emitter = new EventEmitter(), work = new RunningWork({ consoleObject: { log() {} } }), calls = [];
    work.follow(emitter);
    const removed = () => calls.push('removed'), once = value => calls.push(`once ${value}`);
    emitter.on('event', removed);
    emitter.once('event', once);
    emitter.once('event', removed);
    emitter.off('event', removed);
    emitter.off('event', removed);
    emitter.on('event', function (value) { calls.push(`on ${value} ${this === emitter}`); });
    emitter.emit('event', 1);
    emitter.emit('event', 2);
    assert.deepEqual(calls, ['once 1', 'on 1 true', 'on 2 true']);

    const failure = new Error('failed');
    await assert.rejects(work.track('job', Promise.reject(failure)), failure);
    assert.equal(work.track('job', 'no promise'), 'no promise');
    await work.finish(1_000);
});
