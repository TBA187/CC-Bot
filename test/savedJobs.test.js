// Checks that saved values and unfinished jobs reach the next start on any host, and that finished steps never run twice.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BotState } = require('../utils/botState.js');
const { SavedJobs } = require('../utils/savedJobs.js');

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const settle = async () => { for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve)); };
const outage = () => Object.assign(new Error('MySQL is down'), { code: 'DATABASE_UNAVAILABLE' });

function fakeMysql() {
    const rows = new Map();
    const db = { hasRequiredConfig: true, down: false, rows, isDatabaseUnavailableError: error => error.code === 'DATABASE_UNAVAILABLE',
        query: async (sql, params = []) => {
            await new Promise(resolve => setImmediate(resolve));
            if (db.down) throw outage();
            if (/^SELECT/u.test(sql)) {
                return [[...rows].filter(([key]) => !params.length || params.includes(key))
                    .map(([key, { json, at }]) => ({ state_key: key, state_json: JSON.parse(json), updated_at_ms: String(at) }))];
            }
            const [key, json, at] = params, old = rows.get(key);
            if (/^DELETE/u.test(sql) && old?.at <= json) rows.delete(key);
            if (/^INSERT/u.test(sql)) rows.set(key, { json: at >= (old?.at ?? 0) ? json : old.json, at: Math.max(at, old?.at ?? 0) });
            return [{}];
        } };
    return db;
}

function createHosts(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bot-state-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = fakeMysql(), errors = [], clock = { now: 1_000_000 };
    const start = async host => {
        const state = new BotState({ db, filePath: path.join(dir, `${host}.json`), storageMode: 'auto', now: () => clock.now,
            consoleObject: { log() {}, error: (...args) => errors.push(args.join(' ')) } });
        await state.load();
        return state;
    };
    return { db, errors, clock, start, dir };
}

test('values reach the next start on any host, and a cleared value stays cleared', async t => {
    const { db, clock, errors, start } = createHosts(t);
    const remote = await start('remote');
    assert.deepEqual([remote.complete, remote.previousOnlineAt, remote.get('voice')], [true, null, null]);
    await remote.set('voice', { amy: { since: 5 } });
    await remote.setJob('crown_gold', 'latest', { done: {} });

    clock.now += MINUTE;
    const local = await start('local');
    assert.deepEqual(local.get('voice'), { amy: { since: 5 } });
    assert.deepEqual(local.jobs('crown_gold'), [['latest', { done: {} }]]);
    assert.deepEqual(local.jobs('crown'), [], 'another kind that starts the same is not mixed up');
    await local.set('voice', null);
    await local.setJob('crown_gold', 'latest', null);
    assert.equal(db.rows.size, 0);

    const again = await start('remote');
    assert.deepEqual([again.get('voice'), again.jobs('crown_gold')], [null, []], 'the old file of this host does not bring them back');
    assert.deepEqual(errors, []);
});

test('during a MySQL outage the local file keeps newer values, and older ones never replace those of another host', async t => {
    const { db, clock, errors, start, dir } = createHosts(t);
    const local = await start('local');
    await local.set('online', 100);
    await local.set('voice', { from: 'local' });
    db.down = true;
    clock.now += MINUTE;
    await local.set('voice', { from: 'local', later: true });
    await local.setJob('crown_gold', 'latest', { done: { saved: 1 } });
    await local.set('unused', null);

    // Without MySQL, the same host continues from its file and knows that it may miss something.
    const offline = await start('local');
    assert.deepEqual([offline.complete, offline.previousOnlineAt, offline.get('voice').later], [false, 100, true]);
    assert.deepEqual(offline.jobs('crown_gold'), [['latest', { done: { saved: 1 } }]]);

    db.down = false;
    clock.now += MINUTE;
    const remote = await start('remote');
    await remote.set('voice', { from: 'remote' });
    clock.now += MINUTE;
    const back = await start('local');
    assert.deepEqual([back.complete, back.get('voice')], [true, { from: 'remote' }], 'the newer value of the other host wins');
    assert.deepEqual(back.jobs('crown_gold'), [['latest', { done: { saved: 1 } }]]);
    await back.set('online', 200);
    assert.ok(db.rows.has('job:crown_gold:latest'), 'what MySQL missed follows with the next save');
    assert.equal(JSON.parse(db.rows.get('voice').json).from, 'remote');

    fs.writeFileSync(path.join(dir, 'local.json'), '{ broken');
    assert.deepEqual((await start('local')).get('voice'), { from: 'remote' });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /local bot state could not be read/u);
});

test('the last time online is saved every minute and at a stop, but not from events after the stop began', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { db, clock, start } = createHosts(t);
    const state = await start('remote');
    const online = () => JSON.parse(db.rows.get('online')?.json ?? 'null');
    let beats = 0;
    await state.startBeat(() => { beats++; });
    assert.equal(online(), null, 'nothing was received yet');
    state.seen(clock.now);
    t.mock.timers.tick(MINUTE);
    await settle();
    assert.deepEqual([online(), beats], [clock.now, 2]);

    clock.now += 10_000;
    state.beginStop({ connected: true });
    const stopped = clock.now;
    clock.now += 5_000;
    state.seen(clock.now);
    await state.stop();
    assert.deepEqual([online(), beats], [stopped, 3]);
    t.mock.timers.tick(10 * MINUTE);
    await settle();
    assert.equal(beats, 3);
    assert.equal((await start('local')).previousOnlineAt, stopped);

    const lost = await start('local');
    lost.seen(stopped + 1);
    lost.beginStop({ connected: false });
    assert.equal(lost.onlineAt, stopped + 1, 'without a connection, the bot was last online at its last event');
});

test('two running copies are noticed, but not a normal change of the host', async t => {
    const { db, clock, start } = createHosts(t);
    const lines = [], consoleObject = Object.fromEntries(['log', 'warn', 'error'].map(level => [level, line => lines.push([level, line])]));
    const launch = async (host, system) => {
        clock.now += MINUTE;
        const state = Object.assign(await start(host), { console: consoleObject });
        Object.assign(state.copy, { system, startedAt: clock.now });
        return state;
    };
    const check = async (...copies) => { for (const copy of copies) { clock.now += MINUTE / 2; await copy.checkCopies(); } };
    let remote = await launch('remote', 'Linux');
    await check(remote, remote);
    const local = await launch('local', 'Windows');
    // The remote copy renews its entry once more before it has stopped.
    await check(local, remote, local, local, local);
    db.down = true;
    await check(local, local);
    db.down = false;
    await check(local, local);
    assert.deepEqual(lines, []);

    remote = await launch('remote', 'Linux');
    for (let minute = 0; minute < 6; minute++) await check(remote, local);
    assert.deepEqual(lines.map(([level]) => level).toSorted(), ['log', 'warn'], 'only the newer copy raises an alert');
    assert.match(lines.find(([level]) => level === 'warn')[1], /^\[CC LOG\] Another copy of the bot is running on Windows since 1970-01-01 \d\d:\d\d UTC\./u);
    await check(remote, remote, remote);
    assert.deepEqual(lines.slice(2), [['log', '[CC LOG] The other copy of the bot has stopped.']]);
});

function createJobs({ entries = {}, now = () => Date.now() } = {}) {
    const lines = [], controller = new AbortController();
    const state = Object.assign(new BotState({ storageMode: 'json' }), { entries });
    const jobs = new SavedJobs({ state, signal: controller.signal, now,
        consoleObject: { log: line => lines.push(line), error: (...args) => lines.push(args.map(value => value?.message ?? value).join(' ')) } });
    return { jobs, state, lines, controller };
}

test('a job is repeated after a lost connection without its finished steps, and is dropped after a lasting error', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { jobs, lines } = createJobs();
    const calls = [], results = [outage(), outage(), 'sent'];
    jobs.register('greeting', async job => {
        const count = await job.step('count', () => { calls.push(job.live ? 'live' : 'repeated'); return 7; });
        await job.step('empty', () => {});
        const sent = await job.step('send', () => { const next = results.shift(); if (next instanceof Error) throw next; return next; });
        calls.push([count, await job.step('empty', () => assert.fail('a step without a result is finished too')), sent]);
    });
    await assert.rejects(jobs.start('greeting', 'amy', { text: 'hi' }, { interaction: {} }), /MySQL is down/u);
    assert.equal(jobs.isOpen('greeting', 'amy'), true);
    t.mock.timers.tick(MINUTE); await settle();
    assert.equal(jobs.isOpen('greeting', 'amy'), true);
    t.mock.timers.tick(2 * MINUTE); await settle();
    assert.deepEqual(calls, ['live', [7, null, 'sent']]);
    assert.equal(jobs.isOpen('greeting', 'amy'), false);
    assert.deepEqual(lines, ['[CC LOG] Unfinished jobs is waiting for a connection (DATABASE_UNAVAILABLE); trying again in 1m.',
        '[CC LOG] Finishing an interrupted job: greeting amy.',
        '[CC LOG] Unfinished jobs is waiting for a connection (DATABASE_UNAVAILABLE); trying again in 2m.',
        '[CC LOG] Finishing an interrupted job: greeting amy.', '[CC LOG] Unfinished jobs succeeded after 2 failed attempt(s).']);

    results.push(new Error('Missing Permissions'));
    await assert.rejects(jobs.start('greeting', 'ben', {}), /Missing Permissions/u);
    assert.equal(jobs.isOpen('greeting', 'ben'), false, 'a repetition would fail the same way');
});

test('the jobs of an earlier process are finished one by one, and one that fails does not hold back the others', async () => {
    const now = 100 * DAY;
    const saved = (name, age) => [`job:work:${name}`, { value: { startedAt: now - age, done: { first: name } }, updatedAt: 1 }];
    const { jobs, state, lines } = createJobs({ now: () => now, entries: Object.fromEntries([saved('ancient', 31 * DAY), saved('broken', DAY),
        saved('gone', 29 * DAY), saved('busy', MINUTE), ['job:unknown:x', { value: { startedAt: now, done: {} }, updatedAt: 1 }]]) });
    const finished = [];
    jobs.register('work', async job => {
        const first = await job.step('first', () => assert.fail('finished steps are not repeated'));
        if (first === 'broken') throw new Error('Unknown Member');
        finished.push(first);
    });
    jobs.running.add('work_busy');
    await jobs.finishAll();
    assert.deepEqual(finished, ['gone']);
    assert.deepEqual(Object.keys(state.entries), ['job:work:busy', 'job:unknown:x']);
    assert.deepEqual(lines, ['[CC LOG] Finishing an interrupted job: work broken.',
        '[CC LOG] The interrupted job work broken could not be finished: Unknown Member', '[CC LOG] Finishing an interrupted job: work gone.']);
});

test('a job that is cut off by the stop stays saved for the next start', async () => {
    const { jobs, state, controller } = createJobs();
    jobs.register('work', async job => { await job.step('first', () => 1); controller.abort(); throw new Error('The bot is stopping.'); });
    await assert.rejects(jobs.start('work', 'latest', {}), /stopping/u);
    assert.deepEqual(state.jobs('work').map(([name, { done }]) => [name, done]), [['latest', { first: 1 }]]);
});

test('a message keeps its nonce when its step is repeated, and every other message has its own', async () => {
    const nonces = [], channel = { send: async ({ content, nonce, enforceNonce }) => { nonces.push([content, nonce, enforceNonce]); return { url: `link-${content}` }; } };
    const { jobs } = createJobs({ now: () => 5 });
    jobs.register('work', async job => {
        assert.equal(await job.send('log', channel, () => ({ content: 'log' })), 'link-log');
        delete job.data.done.log;
        await job.send('log', channel, () => ({ content: 'log' }));
        await job.send('public', channel, () => ({ content: 'public' }));
    });
    await jobs.start('work', 'first', {});
    await jobs.start('work', 'second', {});
    assert.equal(nonces[0][1], nonces[1][1]);
    assert.equal(new Set(nonces.map(([, nonce]) => nonce)).size, 4);
    assert.ok(nonces.every(([, nonce, enforced]) => nonce.length <= 25 && enforced));
});
