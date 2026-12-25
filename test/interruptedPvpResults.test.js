// Interrupts a PvP result at every single effect, and checks that the bot or its next start completes it.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Collection, REST, ThreadChannel } = require('discord.js');
const appConfig = require('../config.json');
const PvpKingStorage = require('../commands/pvp-king/utils/pvpKingStorage.js');
const { PvpChallengeText } = require('../commands/pvp-king/utils/pvpChallengeText.js');
const { BotState } = require('../utils/botState.js');
const { RunningWork } = require('../utils/runningWork.js');
const { SavedJobs } = require('../utils/savedJobs.js');

const KING_ROLE = appConfig.pvpKingRoleID, KING_CHANNEL = appConfig.pvpKingChannelID, THREAD = appConfig.historyThreadID;
const MEMBERS = { old: 'Old King', next: 'New King', waiting: 'Waiting Challenger', officer: 'Officer' };
const never = () => new Promise(() => {});
const plainEmbed = embed => (typeof embed.toJSON === 'function' ? embed.toJSON() : embed);

// What outlives a process of the bot: the Discord server and the files.
function createWorld(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-pvp-kill-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return { dir, state: {}, nextId: 1000, nonces: new Map(), messages: new Map([KING_CHANNEL, THREAD, 'log'].map(id => [id, new Map()])),
        roles: new Map([[KING_ROLE, new Set(['old'])], ['warrior', new Set(['old'])], ['officers', new Set(['officer'])]]) };
}

// At the effect with the number fail, the process is killed after the effect, or before it, it loses Discord (outage),
// logs out because the bot stops (stop), or gets one error from Discord (hiccup).
async function startProcess(world, { fail = 0, mode } = {}) {
    const process = { effects: 0, dead: false, offline: false, loggedOut: false };
    const act = async (apply, { discord = true } = {}) => {
        if (process.dead) return never();
        const hit = ++process.effects === fail;
        if (hit && mode === 'outage') process.offline = true;
        if (hit && mode === 'stop') process.loggedOut = true;
        if (process.offline && discord) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        // A REST client without a token fails like the one of a destroyed client.
        if (process.loggedOut && discord) await new REST().get('/gateway');
        if (hit && mode === 'hiccup' && discord) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
        const result = await apply();
        if (hit && mode === 'kill') process.dead = true;
        return process.dead ? never() : result;
    };
    const post = (channelId, payload) => {
        if (payload.enforceNonce && world.nonces.has(payload.nonce)) return world.nonces.get(payload.nonce);
        const id = String(world.nextId++);
        const message = { id, url: `https://discord.com/channels/guild/${channelId}/${id}`, author: { id: 'bot' }, createdTimestamp: Date.now(),
            content: payload.content ?? '', embeds: (payload.embeds ?? []).map(plainEmbed), loading: payload.loading };
        world.messages.get(channelId).set(id, message);
        if (payload.nonce) world.nonces.set(payload.nonce, message);
        return message;
    };
    const edit = (channelId, id, payload) => {
        const message = world.messages.get(channelId).get(id);
        if (!message) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
        if (typeof payload === 'string') payload = { content: payload };
        return Object.assign(message, { loading: undefined, content: payload.content ?? message.content, embeds: (payload.embeds ?? message.embeds).map(plainEmbed) });
    };
    const createChannel = id => ({ id, isThread: () => id === THREAD, isTextBased: () => true, send: payload => act(() => post(id, payload)), messages: {
        fetch: () => act(() => new Collection([...world.messages.get(id)].reverse())),
        edit: (messageId, payload) => act(() => edit(id, messageId, payload)),
        delete: messageId => act(() => { world.messages.get(id).delete(messageId); })
    } });
    const channels = new Collection([[KING_CHANNEL, createChannel(KING_CHANNEL)], ['log', createChannel('log')],
        [THREAD, Object.assign(Object.create(ThreadChannel.prototype), createChannel(THREAD))]]);
    const members = new Collection();
    const roles = new Collection([...world.roles.keys()].map(id => [id, { id, get members() { return members.filter(member => world.roles.get(id).has(member.id)); } }]));
    for (const [id, name] of Object.entries(MEMBERS)) {
        const role = change => target => act(() => { world.roles.get(target.id ?? target)[change](id); });
        members.set(id, { id, displayName: name, username: name, user: { id, username: name }, displayAvatarURL: () => 'https://cdn.example/avatar.png',
            roles: { add: role('add'), remove: role('delete'), get cache() { return roles.filter(({ id: roleId }) => world.roles.get(roleId).has(id)); } } });
    }
    const guild = { id: 'guild', roles: { cache: roles }, channels: { cache: channels, fetch: async id => channels.get(id) },
        members: { cache: members, fetch: async id => members.get(id), _add: data => members.get(data.user.id) } };
    const client = { user: { id: 'bot' }, channels: guild.channels, guilds: { cache: new Map([['guild', guild]]) },
        rest: { get: async () => [...members.keys()].map(id => ({ user: { id } })) } };
    guild.client = client;

    const stores = Object.fromEntries(['gold', 'silver'].map(server => [server, new PvpKingStorage({ server, storageMode: 'json',
        dataFile: path.join(world.dir, `${server}.json`) })]));
    await stores.gold.restore();
    for (const name of ['recordCrownEvent', 'reverseLatestCrownEvent', 'upsertChallengeCooldown']) {
        const write = stores.gold[name].bind(stores.gold);
        stores.gold[name] = (...args) => act(() => write(...args), { discord: false });
    }
    const botState = Object.assign(new BotState({ storageMode: 'json' }), { entries: structuredClone(world.state) });
    const save = botState.set.bind(botState);
    botState.set = (...args) => act(async () => { await save(...args); world.state = structuredClone(botState.entries); }, { discord: false });
    const savedJobs = new SavedJobs({ state: botState, consoleObject: { log() {}, error: (...args) => { throw args.at(-1); } } });
    const config = { ...appConfig, guildId: 'guild', client, logChannelID: 'log', officerRoleID: 'officers', pvpWarriorRoleID: 'warrior', savedJobs,
        pvpKingStores: stores, pvpKingStorage: stores.gold, pvpChallengeTimeouts: { gold: new Map(), silver: new Map() }, onCooldown: () => false,
        runningWork: new RunningWork({ consoleObject: { log() {} } }), pvpChallengeText: new PvpChallengeText({ filePath: path.join(world.dir, 'text.json') }) };
    const commands = Object.fromEntries(['pvp_crown', 'pvp_reverse', 'pvp_challenge'].map(name => [name, new (require(`../commands/pvp-king/${name}.js`))(config)]));
    const interaction = (userId, extra = {}) => {
        let replyId = extra.message?.id;
        const collector = new EventEmitter();
        return { guild, client, channel: channels.get(KING_CHANNEL), channelId: KING_CHANNEL, user: { ...members.get(userId) }, member: members.get(userId), collector,
            options: { getMember: () => members.get(extra.target), getUser: () => members.get(extra.target) },
            async deferReply({ flags } = {}) {
                // Private answers are not part of the server.
                await act(() => { if (!flags) replyId = post(KING_CHANNEL, { loading: true }).id; });
                this.deferred = true;
                return { resource: { message: { id: replyId } } };
            },
            async editReply(payload) {
                const message = await act(() => (replyId ? edit(KING_CHANNEL, replyId, payload) : {}));
                return { url: message.url, createMessageComponentCollector: () => collector };
            },
            reply: () => act(() => {}), followUp: () => act(() => {}), deleteReply: () => act(() => { world.messages.get(KING_CHANNEL).delete(replyId); }),
            update: () => act(() => {}), ...extra };
    };
    return Object.assign(process, { commands, interaction, savedJobs, stores, isOpen: () => Object.keys(botState.entries).some(key => key.startsWith('job:')) });
}

// Waits until the work ends or the process is dead.
async function finish(process, work, { interrupted = process.offline } = {}) {
    let done = false;
    const settled = work.then(() => { done = true; }, error => { done = true; if (!(interrupted || process.offline)) throw error; });
    while (!done && !process.dead) await new Promise(resolve => setImmediate(resolve));
    if (done) await settled;
}

const crown = (process, target) => process.commands.pvp_crown.execute(process.interaction('officer', { target }));
async function reverse(process) {
    const command = process.interaction('officer');
    await process.commands.pvp_reverse.execute(command);
    await Promise.all(command.collector.listeners('collect').map(listener =>
        (listener.listener ?? listener)(process.interaction('officer', { customId: 'confirm_reverse' }))));
}
const answer = action => (process, world) => process.commands.pvp_challenge.handleButton(process.interaction('old', {
    customId: `pvp_${action}_old_next`, message: { ...world.messages.get(KING_CHANNEL).get('challenge') } }));

async function seedKing(world) {
    const process = await startProcess(world);
    await process.stores.gold.recordCrownEvent({ newKingId: 'old', newKingName: 'Old King', isDefense: false });
    await process.stores.gold.upsertChallengeCooldown('waiting', 'Waiting Challenger', 'old', 'Old King');
    await process.stores.gold.setCooldownNotification('waiting', true);
}

const FLOWS = {
    'a new King': { prepare: seedKing, run: process => crown(process, 'next') },
    'a defense': { prepare: seedKing, run: process => crown(process, 'old') },
    'a reversal': { prepare: async world => { await seedKing(world); await crown(await startProcess(world), 'next'); }, run: reverse },
    'an accepted challenge': { prepare: async world => { await seedKing(world); world.messages.get(KING_CHANNEL).set('challenge', { id: 'challenge', content: 'Challenge', embeds: [] }); },
        run: answer('accept') },
    'a declined challenge': { prepare: async world => { await seedKing(world); world.messages.get(KING_CHANNEL).set('challenge', { id: 'challenge', content: 'Challenge', embeds: [] }); },
        run: answer('decline') }
};

const STORAGE_WRITES = { 'a new King': 'recordCrownEvent', 'a reversal': 'reverseLatestCrownEvent' };

// The visible result without IDs, links and times. The texts of accepted challenges rotate.
function snapshot(world) {
    const text = value => JSON.stringify(value).replace(/https:\/\/discord\.com\/channels\/[^)\s"\\]+/gu, 'link').replace(/<t:\d+:\w>/gu, 'time')
        .replace(/\(\d{4}-\d\d-\d\d \d\d:\d\d\)/gu, 'time').replace(/"timestamp":"[^"]+"/gu, 'time').replace(/The Crows Are Watching.*?"color"/gu, 'color');
    const { state } = JSON.parse(fs.readFileSync(path.join(world.dir, 'gold.json'), 'utf8'));
    const rows = list => list.map(row => JSON.stringify({ ...row, id: 0, sync_event_id: 0 }).replace(/\d{4}-\d\d-\d\d[ T][\d:.]+/gu, 'time')).toSorted();
    return { messages: Object.fromEntries([...world.messages].map(([id, messages]) => [id, [...messages.values()].map(({ content, embeds, loading }) => text([content, embeds, loading ? 'loading' : 'sent'])).toSorted()])),
        roles: Object.fromEntries([...world.roles].map(([id, holders]) => [id, [...holders].toSorted()])),
        stats: rows(state.stats), history: rows(state.history), cooldowns: rows(state.cooldowns) };
}

// Kills the bot right after it saved the job, before the storage changes, and returns the next process.
async function startAfterUnsavedResult(world, name) {
    const process = await startProcess(world);
    process.stores.gold[STORAGE_WRITES[name]] = () => { process.dead = true; return never(); };
    void FLOWS[name].run(process, world);
    while (!process.dead) await new Promise(resolve => setImmediate(resolve));
    return startProcess(world);
}

test('an interrupted result waits until the storage accepts it', async t => {
    for (const level of ['log', 'warn']) t.mock.method(console, level, () => {});
    for (const [name, write] of Object.entries(STORAGE_WRITES)) {
        const undisturbed = createWorld(t), world = createWorld(t);
        await FLOWS[name].prepare(undisturbed);
        await FLOWS[name].run(await startProcess(undisturbed), undisturbed);
        await FLOWS[name].prepare(world);
        const next = await startAfterUnsavedResult(world, name), { gold } = next.stores, original = gold[write];
        gold[write] = async () => { throw Object.assign(new Error('MySQL is unavailable.'), { code: 'DATABASE_UNAVAILABLE' }); };
        await assert.rejects(next.savedJobs.finishAll(), { code: 'DATABASE_UNAVAILABLE' });
        assert.equal(next.isOpen(), true, name);
        gold[write] = original;
        await next.savedJobs.finishAll();
        assert.equal(next.isOpen(), false, name);
        assert.deepEqual(snapshot(world), snapshot(undisturbed), name);
    }
});

test('an interrupted result is dropped once a newer one was recorded', async t => {
    for (const level of ['log', 'warn']) t.mock.method(console, level, () => {});
    for (const name of ['a new King', 'a reversal']) {
        const world = createWorld(t);
        await FLOWS[name].prepare(world);
        const next = await startAfterUnsavedResult(world, name);
        assert.equal(next.isOpen(), true);
        await next.stores.gold.recordCrownEvent({ newKingId: 'waiting', newKingName: 'Waiting Challenger', oldKingId: 'old', oldKingName: 'Old King',
            isDefense: false, createdAt: new Date(Date.now() + 5_000) });
        const expected = snapshot(world);
        await assert.rejects(next.savedJobs.finishAll(), /newer PvP result was recorded/u);
        assert.deepEqual(snapshot(world), expected, name);
        assert.equal(next.isOpen(), false);
    }
});

for (const [name, flow] of Object.entries(FLOWS)) {
    test(`${name} survives a kill, a stop, a lost connection and a failed request at every step`, async t => {
        for (const level of ['log', 'warn']) t.mock.method(console, level, () => {});
        const errors = t.mock.method(console, 'error', () => {});
        const setup = async options => {
            const world = createWorld(t);
            await flow.prepare(world);
            return { world, initial: snapshot(world), process: await startProcess(world, options) };
        };
        const complete = await setup();
        await flow.run(complete.process, complete.world);
        const expected = snapshot(complete.world), total = complete.process.effects;
        assert.equal(complete.process.isOpen(), false);
        assert.notDeepEqual(expected, complete.initial);

        for (const mode of ['kill', 'stop', 'outage', 'hiccup']) {
            let unsaved = 0;
            for (let fail = 1; fail <= total; fail++) {
                const { world, initial, process } = await setup({ fail, mode });
                await finish(process, flow.run(process, world), { interrupted: mode !== 'kill' });
                process.offline = false;
                const next = ['outage', 'hiccup'].includes(mode) ? process : await startProcess(world);
                const saved = next.isOpen();
                await next.savedJobs.finishAll();
                assert.equal(next.isOpen(), false);
                const result = snapshot(world), where = `${mode} at effect ${fail} of ${total}`;
                if (saved || JSON.stringify(result) === JSON.stringify(expected)) {
                    assert.deepEqual(result, expected, where);
                    assert.equal(errors.mock.callCount(), 0, where);
                } else {
                    // A command that is interrupted before it is saved has changed nothing yet and can be repeated.
                    unsaved++;
                    result.messages[KING_CHANNEL] = result.messages[KING_CHANNEL].filter(message => !message.endsWith('"loading"]'));
                    assert.deepEqual(result, initial, where);
                    errors.mock.resetCalls();
                }
            }
            assert.ok(unsaved <= 3, `${mode}: ${unsaved} interruptions came before the first save`);
        }
    });
}

test('a resumed crown waits for the old King instead of leaving them the role', async t => {
    for (const level of ['log', 'warn']) t.mock.method(console, level, () => {});
    const world = createWorld(t);
    await seedKing(world);
    const next = await startAfterUnsavedResult(world, 'a new King');
    const { members } = next.interaction('officer').guild, { fetch } = members;
    members.fetch = async id => { if (id === 'old') throw Object.assign(new Error('Service Unavailable'), { status: 503 }); return fetch(id); };
    await assert.rejects(next.savedJobs.finishAll(), /Service Unavailable/u);
    assert.equal(next.isOpen(), true);
    members.fetch = fetch;
    await next.savedJobs.finishAll();
    assert.deepEqual([...world.roles.get(KING_ROLE)], ['next']);
});
