// Checks what the bot catches up on after it was offline or lost its Discord session, and that nothing counts twice.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AuditLogEvent, Collection, Events, MessageType, SnowflakeUtil } = require('discord.js');
const missedEvents = require('../events/missedEvents.js');
const { catchUpMembers } = require('../features/missed-events/members.js');
const { catchUpMessages } = require('../features/missed-events/messages.js');
const { MemberAuditHistory } = require('../utils/memberAuditHistory.js');
const { RetryingTask } = require('../utils/retryingTask.js');
const { messageOperationId } = require('../utils/xpStore.js');

const MINUTE = 60_000;
const NOW = Date.now();
const idAt = (at, offset = 0n) => String(SnowflakeUtil.generate({ timestamp: at }) + offset);
const settle = async () => { for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve)); };

function quietConsole() {
    const lines = [];
    const add = level => (...args) => lines.push(`${level} ${args.map(value => value?.message ?? value).join(' ')}`);
    return { lines, log: add('log'), warn: add('warn'), error: add('error') };
}

function createGuild(members = []) {
    const client = Object.assign(new EventEmitter(), { user: { id: 'bot', username: 'Crow Control' },
        users: { fetch: async id => ({ id, username: `name-${id}` }) } });
    const sent = { welcome: [], log: [] };
    const guild = { id: 'guild', client, memberCount: 0, channels: { cache: new Collection() }, audits: [] };
    const cache = new Collection();
    guild.members = { cache, me: { id: 'bot' }, _add: data => cache.get(data.user.id) };
    guild.setMembers = list => {
        cache.clear();
        for (const { id, joinedAt = NOW - 90 * 24 * 60 * MINUTE, bot = false } of list) {
            cache.set(id, { id, guild, joinedTimestamp: joinedAt, displayName: id, roles: { cache: new Collection() },
                displayAvatarURL: () => 'https://cdn.example/avatar.webp',
                user: { id, bot, username: id, createdTimestamp: NOW - 900 * 24 * 60 * MINUTE, displayAvatarURL: () => 'https://cdn.example/avatar.webp' } });
        }
        guild.memberCount = cache.size;
    };
    client.rest = { get: async () => [...cache.keys()].map(id => ({ user: { id } })) };
    client.guilds = { cache: new Collection([['guild', guild]]) };
    for (const name of ['welcome', 'log']) {
        guild.channels.cache.set(name, { id: name, isTextBased: () => true, send: async payload => { sent[name].push(payload); } });
    }
    guild.fetchAuditLogs = async ({ type }) => ({ entries: new Collection(guild.audits.filter(entry => entry.type === type).map((entry, index) => [index, entry])) });
    guild.voiceStates = { cache: new Collection() };
    guild.setMembers(members);
    return { guild, client, sent };
}

function createConfig(client, extra = {}) {
    const operations = [];
    const xpStore = {
        operations, lastActivityAt: async () => null, getSpecialTracks: () => null, saveSpecialTracks() {},
        recorded: async ids => new Set(ids.filter(id => operations.some(operation => operation.id === id))),
        record: async operation => { if (!operations.some(({ id }) => id === operation.id)) operations.push(operation); }
    };
    return { client, guildId: 'guild', welcomeChannelID: 'welcome', logChannelID: 'log', memberHistory: new MemberAuditHistory(),
        guildSettingsCache: new Map([['guild', { xpEnabled: true }]]),
        db: { hasRequiredConfig: true, xpStore, query: async () => [[]] }, onCooldown: () => assert.fail('live cooldowns are not used'), ...extra };
}

function addChannel(guild, id, messages, { readable = true } = {}) {
    const channel = { id, name: id, isTextBased: () => true, isThread: () => false, isVoiceBased: () => false, requests: [],
        permissionsFor: () => ({ has: () => readable }), lastMessageId: null,
        messages: { fetch: async ({ limit, after }) => {
            channel.requests.push(after);
            const page = messages.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit);
            return new Collection(page.reverse().map(message => [message.id, message]));
        } } };
    channel.add = message => {
        messages.push(Object.assign(message, { channel, channelId: id }));
        channel.lastMessageId = message.id;
    };
    for (const message of messages.splice(0)) channel.add(message);
    guild.channels.cache.set(id, channel);
    return channel;
}

function message(guild, author, at, extra = {}) {
    return { id: idAt(at), author: guild.members.cache.get(author)?.user ?? { id: author, bot: false }, member: guild.members.cache.get(author) ?? null,
        guild, createdTimestamp: at, content: 'hello', attachments: new Collection(), type: MessageType.Default, ...extra };
}

const awarded = config => config.db.xpStore.operations.filter(operation => operation.kind === 'award').map(operation => operation.userId);
const description = payload => payload.embeds[0].data.description;

test('members who joined unnoticed are welcomed and logged, and departures are listed with their reason', async () => {
    const { guild, client, sent } = createGuild([{ id: 'stays' }, { id: 'left' }, { id: 'kicked' }, { id: 'banned' }]);
    const config = createConfig(client), consoleObject = quietConsole();
    await catchUpMembers(guild, config, { consoleObject });
    assert.deepEqual([sent.welcome, sent.log], [[], []], 'the first member list announces nobody');
    assert.deepEqual(consoleObject.lines.splice(0), ['log [CC LOG] Member catch-up: nobody joined or left unnoticed.']);

    guild.audits = [{ type: AuditLogEvent.MemberKick, targetId: 'kicked', createdTimestamp: NOW - 5 * MINUTE, executor: { id: 'officer' } },
        { type: AuditLogEvent.MemberBanAdd, targetId: 'banned', createdTimestamp: NOW - 4 * MINUTE, executor: { id: 'leader' } }];
    guild.setMembers([{ id: 'stays' }, { id: 'new', joinedAt: NOW - 30 * MINUTE }]);
    await catchUpMembers(guild, config, { consoleObject });
    assert.equal(sent.welcome.length, 1);
    assert.deepEqual(sent.welcome[0].allowedMentions, { users: ['new'] });
    assert.equal(sent.log.length, 2);
    assert.match(description(sent.log[0]), /<@new> joined/u);
    assert.match(description(sent.log[1]), /<@left> \(`name-left`\) left\n- <@kicked> \(`name-kicked`\) was kicked by <@officer>\n- <@banned> \(`name-banned`\) was banned by <@leader>/u);
    assert.deepEqual(sent.log[1].allowedMentions, { parse: [] });
    assert.deepEqual(['left', 'kicked', 'banned'].map(id => config.memberHistory.entry('guild', id).lastDeparture.kind), ['left', 'kicked', 'banned']);
    assert.deepEqual(consoleObject.lines, ['log [CC LOG] Member catch-up: 1 joined and 3 left while the bot received no events.']);

    await catchUpMembers(guild, config, { consoleObject });
    assert.deepEqual([sent.welcome.length, sent.log.length], [1, 2], 'a repeated catch-up announces nothing again');
});

test('announcements that fail during an outage are sent later, each once, and a missing permission stops none of the others', async () => {
    const { guild, client, sent } = createGuild([{ id: 'stays' }, { id: 'left' }]);
    const config = createConfig(client), consoleObject = quietConsole(), open = { joined: [], left: [] };
    const run = () => catchUpMembers(guild, config, { open, consoleObject });
    await run();
    guild.setMembers([{ id: 'stays' }, { id: 'first', joinedAt: NOW - 30 * MINUTE }, { id: 'second', joinedAt: NOW - 20 * MINUTE }]);
    const log = guild.channels.cache.get('log'), welcome = guild.channels.cache.get('welcome');
    const sendLog = log.send, sendWelcome = welcome.send;
    const outage = async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); };
    log.send = outage;
    await assert.rejects(run(), /ECONNRESET/u);
    assert.deepEqual([sent.welcome.length, sent.log.length, open.joined.length, open.left.length], [1, 0, 2, 1]);
    log.send = sendLog;
    welcome.send = outage;
    await assert.rejects(run(), /ECONNRESET/u);
    assert.deepEqual([sent.welcome.length, sent.log.length, open.joined.length], [1, 1, 1], 'the first member is not welcomed again');
    welcome.send = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013, status: 403 }); };
    await run();
    assert.deepEqual([sent.welcome.length, sent.log.length, open], [1, 3, { joined: [], left: [] }]);
    assert.match(description(sent.log[2]), /<@left> \(`name-left`\) left/u);
    assert.equal(config.memberHistory.entry('guild', 'left').lastDeparture.kind, 'left');
    assert.deepEqual(consoleObject.lines, ['log [CC LOG] Member catch-up: nobody joined or left unnoticed.',
        'log [CC LOG] Member catch-up: 2 joined and 1 left while the bot received no events.',
        'error [CC LOG] Missed welcome of second failed: Missing Permissions']);
    welcome.send = sendWelcome;
    await run();
    assert.deepEqual([sent.welcome.length, sent.log.length], [1, 3]);
});

test('many joins in one gap are summarized without pinging anyone', async () => {
    const { guild, client, sent } = createGuild([{ id: 'stays' }]);
    const config = createConfig(client);
    await catchUpMembers(guild, config, { consoleObject: quietConsole() });
    guild.setMembers([{ id: 'stays' }, ...Array.from({ length: 40 }, (_, index) => ({ id: `raid${index}`, joinedAt: NOW - MINUTE }))]);
    await catchUpMembers(guild, config, { consoleObject: quietConsole() });
    assert.deepEqual([sent.welcome.length, sent.log.length], [0, 1]);
    assert.match(description(sent.log[0]), /<@raid0>[\s\S]*…and 15 more/u);
    assert.deepEqual(sent.log[0].allowedMentions, { parse: [] });
});

test('missed messages earn XP once, with cooldowns that follow the time of each message', async () => {
    const { guild, client, sent } = createGuild([{ id: 'amy' }, { id: 'ben' }, { id: 'robot', bot: true }]);
    const config = createConfig(client), consoleObject = quietConsole(), start = NOW - 60 * MINUTE;
    const at = (minutes, seconds = 0) => start + minutes * MINUTE + seconds * 1000;
    const live = message(guild, 'ben', at(1));
    config.db.xpStore.operations.push({ id: messageOperationId('activity', live.id, 'global'), kind: 'activity', userId: 'ben' });
    const general = addChannel(guild, 'general', [message(guild, 'amy', at(-1)), live, message(guild, 'amy', at(2)),
        message(guild, 'amy', at(2, 1)), message(guild, 'robot', at(3)), message(guild, 'former', at(4)), message(guild, 'amy', at(20))]);
    addChannel(guild, 'boosts', [message(guild, 'ben', at(5), { type: MessageType.GuildBoost })]);
    addChannel(guild, 'hidden', [message(guild, 'amy', at(6))], { readable: false });
    const quiet = addChannel(guild, 'quiet', [message(guild, 'amy', at(-30))]);

    await catchUpMessages(guild, config, { since: start, now: NOW, consoleObject });
    assert.deepEqual(awarded(config), ['amy', 'ben', 'amy'], 'oldest first; the message one second later is on cooldown');
    assert.equal(config.db.xpStore.operations.filter(operation => operation.kind === 'activity' && operation.userId === 'amy').length, 3);
    assert.equal(sent.welcome.length, 1);
    assert.match(sent.welcome[0].content, /<@ben>/u);
    assert.deepEqual([general.requests.length, quiet.requests.length], [1, 0]);
    assert.match(consoleObject.lines[0], /^log \[CC LOG\] Message catch-up: 4 message\(s\) in 2 channel\(s\) from .+ \(1h\) counted for XP\.$/u);

    await catchUpMessages(guild, config, { since: start, now: NOW, consoleObject });
    assert.equal(awarded(config).length, 3);
    assert.equal(sent.welcome.length, 1);
    assert.match(consoleObject.lines[1], /^log \[CC LOG\] Message catch-up: no uncounted messages from .+ \(1h\)\.$/u);

    general.add(message(guild, 'amy', at(30), { attachments: null }));
    general.add(message(guild, 'ben', at(31)));
    await catchUpMessages(guild, config, { since: start, now: NOW, consoleObject });
    assert.deepEqual(awarded(config).slice(3), ['ben'], 'one message that fails does not hold back the others');
    assert.match(consoleObject.lines[2], /^error \[CC LOG\] Count of missed message \d+ failed:/u);
});

test('long channels are read page by page and nothing older than a day is counted', async () => {
    const { guild, client } = createGuild([{ id: 'amy' }]);
    const config = createConfig(client);
    const old = message(guild, 'amy', NOW - 25 * 60 * MINUTE);
    const recent = Array.from({ length: 230 }, (_, index) => message(guild, 'amy', NOW - 300 * MINUTE + index * MINUTE));
    const channel = addChannel(guild, 'general', [old, ...recent]);
    const consoleObject = quietConsole();
    const run = () => catchUpMessages(guild, config, { since: NOW - 72 * 60 * MINUTE, now: NOW, consoleObject });
    await run();
    assert.equal(channel.requests.length, 3);
    assert.equal(config.db.xpStore.operations.filter(operation => operation.kind === 'activity').length, 230);
    assert.equal(consoleObject.lines.length, 1);

    addChannel(guild, 'raided', Array.from({ length: 1_001 }, (_, index) => message(guild, 'amy', NOW - 60 * MINUTE + index * 1_000)));
    await run();
    assert.equal(config.db.xpStore.operations.filter(operation => operation.kind === 'activity').length, 1_230);
    assert.equal(consoleObject.lines.at(-1), 'log [CC LOG] Message catch-up: only the first 1000 messages were read in #raided.');
});

test('a start and every replaced session are caught up, and a failure keeps its gap for the next attempt', async t => {
    const { guild, client } = createGuild([{ id: 'amy' }]);
    const controller = new AbortController();
    t.after(() => controller.abort());
    const config = createConfig(client, { shutdownSignal: controller.signal });
    const lines = quietConsole();
    for (const level of ['log', 'error']) t.mock.method(console, level, lines[level]);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    guild.voiceStates.cache.set('amy', { id: 'amy', guild, member: guild.members.cache.get('amy'), channelId: 'voice' });
    const general = addChannel(guild, 'general', [message(guild, 'amy', NOW - 50 * MINUTE)]);
    let offline = true;
    config.db.xpStore.lastActivityAt = async () => {
        if (offline) throw Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' });
        return NOW - 55 * MINUTE;
    };
    missedEvents.register(client, config);
    client.emit(Events.ClientReady);
    await settle();
    assert.deepEqual(awarded(config), []);
    assert.deepEqual(lines.lines.toSorted(), ['log [CC LOG] Member catch-up: nobody joined or left unnoticed.',
        'log [CC LOG] Message catch-up is waiting for a connection (ETIMEDOUT); trying again in 1m.']);

    // A second gap before the retry must not replace the first one.
    general.add(message(guild, 'amy', NOW - 10 * MINUTE));
    offline = false;
    client.emit('missedEvents', { since: NOW - 12 * MINUTE, until: NOW });
    client.emit(Events.ShardReady, 0);
    await settle();
    assert.deepEqual(awarded(config), ['amy', 'amy']);
    const requests = general.requests.length;
    t.mock.timers.tick(5 * MINUTE);
    await settle();
    assert.equal(general.requests.length, requests, 'the pending retry has nothing left to do');
});

test('a repeated task waits longer after each failure, reports unexpected ones and stops with the bot', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const controller = new AbortController(), consoleObject = quietConsole();
    const results = [new Error('broken'), new Error('broken'), Object.assign(new Error('MySQL is down'), { code: 'DATABASE_UNAVAILABLE' }), null, new Error('broken')];
    let runs = 0;
    const task = new RetryingTask({ name: 'Test task', signal: controller.signal, consoleObject, retryMs: 1_000, maxRetryMs: 1_500,
        work: async () => { runs++; const result = results.shift(); if (result) throw result; } });
    await task.start();
    t.mock.timers.tick(1_000); await settle();
    t.mock.timers.tick(1_499); await settle();
    assert.equal(runs, 2);
    t.mock.timers.tick(1); await settle();
    t.mock.timers.tick(1_500); await settle();
    assert.equal(runs, 4);
    assert.deepEqual(consoleObject.lines.splice(0), ['error [CC LOG] Test task failed; trying again in 1s: broken',
        'log [CC LOG] Test task failed again (broken); trying again in 2s.',
        'log [CC LOG] Test task is waiting for a connection (DATABASE_UNAVAILABLE); trying again in 2s.',
        'log [CC LOG] Test task succeeded after 3 failed attempt(s).']);
    await task.start();
    assert.deepEqual(consoleObject.lines, ['error [CC LOG] Test task failed; trying again in 1s: broken'], 'a later failure alerts again');
    controller.abort();
    t.mock.timers.tick(60_000); await settle();
    assert.equal(runs, 5);
});
