// Checks what the bot catches up on after it was offline or lost its Discord session, and that nothing counts twice.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { AuditLogEvent, Collection, Events, MessageType, PermissionFlagsBits, PermissionsBitField, REST, SnowflakeUtil } = require('discord.js');
const missedEvents = require('../events/missedEvents.js');
const { catchUpLogs } = require('../features/missed-events/logs.js');
const { catchUpMembers } = require('../features/missed-events/members.js');
const { catchUpMessages } = require('../features/missed-events/messages.js');
const { SavedQueue } = require('../features/missed-events/queue.js');
const { BotState } = require('../utils/botState.js');
const { MemberAuditHistory } = require('../utils/memberAuditHistory.js');
const { RetryingTask } = require('../utils/retryingTask.js');
const { messageOperationId } = require('../utils/xpStore.js');

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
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
    const guild = { id: 'guild', client, available: true, memberCount: 0, channels: { cache: new Collection() }, audits: [] };
    const cache = new Collection();
    guild.members = { cache, me: { id: 'bot' }, _add: data => cache.get(data.user.id), fetch: async id => {
        if (!cache.has(id)) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return cache.get(id);
    } };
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
        guild.channels.cache.set(name, { id: name, isTextBased: () => true, permissionsFor: () => ({ has: () => false }),
            send: async payload => { sent[name].push(payload); },
            messages: { fetch: async () => new Collection(sent[name].map((payload, index) => [index, { author: { id: 'bot' }, content: '', components: [], ...payload }])) } });
    }
    guild.fetchAuditLogs = async ({ type, after = '0', limit }) => ({ entries: new Collection(guild.audits
        .filter(entry => (type === undefined || entry.type === type) && BigInt(entry.id ?? 1) > BigInt(after)).slice(0, limit)
        .map((entry, index) => [index, entry]).reverse()) });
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
        botState: new BotState({ storageMode: 'json' }), ignoredLogChannels: [], giveawayStore: { listGiveaways: async () => [] },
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

function reaction(name, userIds) {
    return { partial: false, emoji: { id: null, name }, users: { fetch: async ({ after = '', limit }) =>
        new Collection(userIds.filter(id => id > after).slice(0, limit).map(id => [id, { id, bot: false }])) } };
}

function react(target, ...reactions) {
    for (const entry of reactions) entry.message = target;
    target.reactions = { cache: new Collection(reactions.map(entry => [entry.emoji.name, entry])) };
    return target;
}

function openQueues(state = new BotState({ storageMode: 'json' })) {
    return Object.fromEntries(['joined', 'left'].map(name => [name, new SavedQueue(state, `missed_${name}`)]));
}

const awarded = config => config.db.xpStore.operations.filter(operation => operation.kind === 'award').map(operation => operation.userId);
const description = payload => payload.embeds[0].data.description;

test('members who joined unnoticed are welcomed and logged, and departures are listed with their reason', async () => {
    const { guild, client, sent } = createGuild([{ id: 'stays' }, { id: 'left' }, { id: 'kicked' }, { id: 'banned' }]);
    const config = createConfig(client), consoleObject = quietConsole(), queues = openQueues();
    await catchUpMembers(guild, config, { ...queues, consoleObject });
    assert.deepEqual([sent.welcome, sent.log], [[], []], 'the first member list announces nobody');
    assert.deepEqual(consoleObject.lines.splice(0), ['log [CC LOG] Member catch-up: nobody joined or left unnoticed.']);

    guild.audits = [{ type: AuditLogEvent.MemberKick, targetId: 'kicked', createdTimestamp: NOW - 5 * MINUTE, executor: { id: 'officer' } },
        { type: AuditLogEvent.MemberBanAdd, targetId: 'banned', createdTimestamp: NOW - 4 * MINUTE, executor: { id: 'leader' } }];
    guild.setMembers([{ id: 'stays' }, { id: 'new', joinedAt: NOW - 30 * MINUTE }]);
    await catchUpMembers(guild, config, { ...queues, consoleObject });
    assert.equal(sent.welcome.length, 1);
    assert.deepEqual(sent.welcome[0].allowedMentions, { users: ['new'] });
    assert.equal(sent.log.length, 2);
    assert.match(description(sent.log[0]), /<@new> joined/u);
    assert.match(description(sent.log[1]), /<@left> \(`name-left`\) left\n- <@kicked> \(`name-kicked`\) was kicked by <@officer>\n- <@banned> \(`name-banned`\) was banned by <@leader>/u);
    assert.deepEqual(sent.log[1].allowedMentions, { parse: [] });
    assert.deepEqual(['left', 'kicked', 'banned'].map(id => config.memberHistory.entry('guild', id).lastDeparture.kind), ['left', 'kicked', 'banned']);
    assert.deepEqual(consoleObject.lines, ['log [CC LOG] Member catch-up: 1 joined and 3 left while the bot received no events.']);

    await catchUpMembers(guild, config, { ...queues, consoleObject });
    assert.deepEqual([sent.welcome.length, sent.log.length], [1, 2], 'a repeated catch-up announces nothing again');
});

test('announcements that fail during an outage are sent later, each once, and a missing permission stops none of the others', async () => {
    const { guild, client, sent } = createGuild([{ id: 'stays' }, { id: 'left' }]);
    const config = createConfig(client), consoleObject = quietConsole(), state = new BotState({ storageMode: 'json' });
    // Each attempt can follow a restart, so it only knows what was saved.
    const saved = () => openQueues(Object.assign(state, { entries: JSON.parse(JSON.stringify(state.entries)) }));
    const open = () => Object.values(saved()).map(queue => queue.items.length);
    const run = () => catchUpMembers(guild, config, { ...saved(), consoleObject });
    await run();
    guild.setMembers([{ id: 'stays' }, { id: 'first', joinedAt: NOW - 30 * MINUTE }, { id: 'second', joinedAt: NOW - 20 * MINUTE }]);
    const log = guild.channels.cache.get('log'), welcome = guild.channels.cache.get('welcome');
    const sendLog = log.send, sendWelcome = welcome.send;
    const outage = async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); };
    log.send = outage;
    await assert.rejects(run(), /ECONNRESET/u);
    assert.deepEqual([sent.welcome.length, sent.log.length, ...open()], [1, 0, 2, 1]);
    log.send = sendLog;
    welcome.send = outage;
    await assert.rejects(run(), /ECONNRESET/u);
    assert.deepEqual([sent.welcome.length, sent.log.length, ...open()], [1, 1, 1, 1], 'the first member is not welcomed again');
    welcome.send = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013, status: 403 }); };
    await run();
    assert.deepEqual([sent.welcome.length, sent.log.length, ...open()], [1, 3, 0, 0]);
    assert.match(description(sent.log[2]), /<@left> \(`name-left`\) left/u);
    assert.equal(config.memberHistory.entry('guild', 'left').lastDeparture.kind, 'left');
    assert.deepEqual(consoleObject.lines, ['log [CC LOG] Member catch-up: nobody joined or left unnoticed.',
        'log [CC LOG] Member catch-up: 2 joined and 1 left while the bot received no events.',
        'error [CC LOG] Missed welcome of second failed: Missing Permissions']);
    welcome.send = sendWelcome;
    await run();
    assert.deepEqual([sent.welcome.length, sent.log.length], [1, 3]);
});

test('nobody is welcomed again from an old local member list while MySQL is down at the start', async t => {
    const { guild, client, sent } = createGuild([{ id: 'old' }, { id: 'known', joinedAt: NOW - 2 * DAY }, { id: 'new', joinedAt: NOW - 30 * MINUTE }]);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-old-members-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const entry = (userId, updatedAt, extra) => ({ guildId: 'guild', userId, knownMember: true, inServer: true,
        lastJoinedAt: guild.members.cache.get(userId)?.joinedTimestamp ?? NOW - 90 * DAY, updatedAt, ...extra });
    // This host was last used three days ago. Another one has welcomed "known" and seen "gone" leave since then.
    const filePath = path.join(directory, 'members.json');
    fs.writeFileSync(filePath, JSON.stringify({ version: 2, members: [entry('old', 1), entry('gone', 1)], pending: [] }));
    const stored = [entry('old', 2), entry('known', 2), entry('gone', 2, { inServer: false })];
    let offline = true;
    const query = async sql => {
        if (offline) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
        return [/^\s*SELECT/u.test(sql) ? stored.map(value => ({ guild_id: value.guildId, user_id: value.userId, state_json: JSON.stringify(value) })) : []];
    };
    const memberHistory = new MemberAuditHistory({ db: { hasRequiredConfig: true, query }, filePath, onError() {} });
    await memberHistory.restore();
    const config = createConfig(client, { memberHistory }), queues = openQueues();
    const run = () => catchUpMembers(guild, config, { ...queues, consoleObject: quietConsole() });
    await assert.rejects(run(), { code: 'DATABASE_UNAVAILABLE' });
    assert.deepEqual([sent.welcome, sent.log], [[], []]);
    offline = false;
    await memberHistory.restore();
    await run();
    assert.deepEqual(sent.welcome.map(payload => payload.allowedMentions.users), [['new']]);
    assert.equal(sent.log.length, 1);
});

test('missed members are announced although the stored member list is not fully usable', async t => {
    const known = { guildId: 'guild', userId: 'old', knownMember: true, inServer: true, lastJoinedAt: NOW - 90 * DAY, updatedAt: 1 };
    const row = (userId, state_json) => ({ guild_id: 'guild', user_id: userId, state_json });
    const refused = async () => { throw Object.assign(new Error('CREATE command denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR' }); };
    for (const [problem, answer] of [
        ['two unreadable rows', async sql => [/^\s*SELECT/u.test(sql) ? [row('gone', '{"guildId":"guild"'), row('else', '{}'), row('old', JSON.stringify(known))] : []]],
        ['a refused table', refused]
    ]) {
        await t.test(problem, async t => {
            const { guild, client, sent } = createGuild([{ id: 'old' }, { id: 'new', joinedAt: NOW - 30 * MINUTE }]);
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-unusable-members-'));
            t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
            const filePath = path.join(directory, 'members.json'), alerts = [];
            fs.writeFileSync(filePath, JSON.stringify({ version: 2, members: [known], pending: [] }));
            const db = { hasRequiredConfig: true, query: answer, isDatabaseUnavailableError: error => error.code === 'ETIMEDOUT' };
            const memberHistory = new MemberAuditHistory({ db, filePath, onError: error => alerts.push(error.message) });
            await memberHistory.restore();
            await memberHistory.restore();
            await catchUpMembers(guild, createConfig(client, { memberHistory }), { ...openQueues(), consoleObject: quietConsole() });
            assert.deepEqual(sent.welcome.map(payload => payload.allowedMentions.users), [['new']]);
            assert.equal(alerts.length, 1);
        });
    }
});

test('a departure keeps its reason open while the audit log cannot be read', async () => {
    const { guild, client, sent } = createGuild([{ id: 'stays' }, { id: 'banned' }]);
    // Audit log answers are shared for a moment within a server.
    guild.id = 'unreadable guild';
    const config = createConfig(client), queues = openQueues();
    const run = () => catchUpMembers(guild, config, { ...queues, consoleObject: quietConsole() });
    await run();
    guild.setMembers([{ id: 'stays' }]);
    guild.fetchAuditLogs = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
    await assert.rejects(run(), /Service Unavailable/u);
    assert.deepEqual([sent.log.length, queues.left.items.length], [0, 1], 'a temporary failure is tried again');
    guild.fetchAuditLogs = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013, status: 403 }); };
    await run();
    assert.match(description(sent.log[0]), /<@banned> \(`name-banned`\) left/u);
    assert.equal(config.memberHistory.entry(guild.id, 'banned').lastDeparture.kind, 'unknown');
});

test('a join that a killed bot had recorded still gets the messages that are missing', async () => {
    const online = NOW - 3 * 60 * MINUTE;
    const { guild, client, sent } = createGuild([{ id: 'old' }, { id: 'complete', joinedAt: online - 4 * MINUTE },
        { id: 'unlogged', joinedAt: online - MINUTE }, { id: 'silent', joinedAt: online - 1_000 }]);
    const config = createConfig(client), consoleObject = quietConsole();
    config.memberHistory.seedMembers(guild.members.cache);
    sent.welcome.push({ embeds: [{ description: '<@complete>' }] }, { content: '<@unlogged>' });
    sent.log.push({ embeds: [{ description: '<@complete> joined' }] });
    const run = () => catchUpMembers(guild, config, { ...openQueues(), onlineAt: online, consoleObject });
    await run();
    assert.deepEqual(sent.welcome.slice(2).map(payload => payload.allowedMentions), [{ users: ['silent'] }]);
    assert.deepEqual(sent.log.slice(1).map(payload => /<@(\w+)> joined/u.exec(description(payload))[1]), ['unlogged', 'silent']);
    assert.deepEqual(consoleObject.lines, ['log [CC LOG] Member catch-up: the last stop interrupted the messages for 2 join(s).']);

    await run();
    assert.deepEqual([sent.welcome.length, sent.log.length], [3, 3], 'nothing is announced twice');
    for (const name of ['welcome', 'log']) {
        sent[name].length = 0;
        guild.channels.cache.get(name).messages.fetch = async () => { throw Object.assign(new Error('Missing Access'), { code: 50001, status: 403 }); };
    }
    await run();
    assert.deepEqual([sent.welcome.length, sent.log.length], [0, 0], 'an unreadable channel never leads to a second welcome');
});

test('server changes from the audit log are listed once, without the ones of the bot itself', async () => {
    const { guild, client, sent } = createGuild([{ id: 'amy' }]);
    const config = createConfig(client, { ignoredLogChannels: ['secret'], ownerID: 'owner', ignoreLogPrivateChannelCreate: 1 }), consoleObject = quietConsole();
    const start = NOW - 60 * MINUTE;
    const audit = (minutes, action, targetId, extra = {}) => ({ id: idAt(start + minutes * MINUTE), createdTimestamp: start + minutes * MINUTE,
        action, targetId, executorId: 'officer', executor: { id: 'officer' }, target: { name: `name-${targetId}` }, changes: [], ...extra });
    guild.audits = [
        audit(-5, AuditLogEvent.RoleCreate, 'before'),
        audit(1, AuditLogEvent.ChannelCreate, 'room'),
        audit(2, AuditLogEvent.ChannelUpdate, 'room', { changes: [{ key: 'name', old: 'room', new: 'hall' }] }),
        audit(3, AuditLogEvent.MemberRoleUpdate, 'amy', { changes: [{ key: '$add', new: [{ id: 'member', name: 'Member' }] }] }),
        audit(4, AuditLogEvent.MemberRoleUpdate, 'amy', { executorId: 'bot', changes: [{ key: '$add', new: [{ id: 'king', name: 'King' }] }] }),
        audit(5, AuditLogEvent.ChannelDelete, 'secret'),
        audit(6, AuditLogEvent.MemberKick, 'ben'),
        audit(7, AuditLogEvent.MemberUpdate, 'amy', { changes: [{ key: 'nick', old: 'Amy', new: undefined }] }),
        audit(8, AuditLogEvent.ChannelCreate, 'private', { executorId: 'owner', changes: [{ key: 'permission_overwrites', new: [{ id: 'guild', deny: '1024' }] }] }),
        audit(9, AuditLogEvent.MemberBanRemove, 'cleo'),
        audit(10, AuditLogEvent.ThreadCreate, 'talk', { target: { name: 'talk', parentId: 'room' } }),
        audit(11, AuditLogEvent.ThreadUpdate, 'plans', { target: { name: 'plans', parentId: 'secret' } }),
        audit(12, AuditLogEvent.ThreadUpdate, 'secret', { target: { name: 'ignored itself', parentId: 'room' } }),
        audit(13, AuditLogEvent.WebhookCreate, 'hidden hook', { target: { name: 'hidden hook', channelId: 'secret' } }),
        audit(14, AuditLogEvent.WebhookDelete, 'hook', { target: { name: 'hook', channelId: 'room' } }),
        audit(61, AuditLogEvent.RoleDelete, 'after')
    ];
    await catchUpLogs(guild, config, { since: start, until: NOW, consoleObject });
    assert.equal(sent.log.length, 1);
    const text = description(sent.log[0]);
    assert.deepEqual(text.match(/^- <t:.+$/gmu).map(line => line.replace(/^- <t:\d+:t> /u, '')), [
        '<@officer> created the channel <#room> (`name-room`)',
        '<@officer> changed the channel <#room> (`name-room`): name `room` ➜ `hall`',
        '<@officer> gave <@&member> to <@amy>',
        '<@officer> changed the nickname of <@amy>: `Amy` ➜ none',
        '<@officer> unbanned <@cleo>',
        '<@officer> created the thread <#talk> (`talk`)',
        '<@officer> deleted the webhook `hook`']);
    assert.deepEqual(sent.log[0].allowedMentions, { parse: [] });
    assert.deepEqual(consoleObject.lines, ['log [CC LOG] Log catch-up: 7 server change(s) found in the audit log.']);

    // A long absence is split over several messages, and a failed one continues where it stopped.
    sent.log.length = 0;
    guild.audits = Array.from({ length: 250 }, (_, index) => audit(index / 10, AuditLogEvent.RoleCreate, `role${index}`));
    const log = guild.channels.cache.get('log'), send = log.send, spans = [];
    log.send = async payload => {
        if (sent.log.length === 2 && !spans.failed) { spans.failed = true; throw new Error('read ECONNRESET'); }
        return send(payload);
    };
    await assert.rejects(catchUpLogs(guild, config, { since: start - 1, until: NOW, onProgress: at => spans.push(at), consoleObject }), /ECONNRESET/u);
    await catchUpLogs(guild, config, { since: spans.at(-1), until: NOW, consoleObject });
    const listed = sent.log.flatMap(payload => description(payload).match(/<@&role\d+>/gu));
    assert.deepEqual(listed, Array.from({ length: 250 }, (_, index) => `<@&role${index}>`));
});

test('many joins in one gap are summarized without pinging anyone', async () => {
    const { guild, client, sent } = createGuild([{ id: 'stays' }]);
    const config = createConfig(client);
    await catchUpMembers(guild, config, { ...openQueues(), consoleObject: quietConsole() });
    guild.setMembers([{ id: 'stays' }, ...Array.from({ length: 40 }, (_, index) => ({ id: `raid${index}`, joinedAt: NOW - MINUTE }))]);
    await catchUpMembers(guild, config, { ...openQueues(), consoleObject: quietConsole() });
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
    assert.match(consoleObject.lines[0], /^log \[CC LOG\] Message catch-up: 4 message\(s\) in 2 channel\(s\) and 0 reaction\(s\) from .+ \(1h\) counted for XP\.$/u);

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

test('a channel that refuses access does not hold back the messages of the others', async () => {
    const { guild, client } = createGuild([{ id: 'amy' }, { id: 'ben' }]);
    const config = createConfig(client), consoleObject = quietConsole(), start = NOW - 60 * MINUTE;
    addChannel(guild, 'general', [message(guild, 'amy', start + MINUTE), message(guild, 'ben', start + 3 * MINUTE)]);
    const locked = addChannel(guild, 'locked', [message(guild, 'amy', start + 2 * MINUTE)]);
    locked.messages.fetch = async () => { throw Object.assign(new Error('Missing Access'), { code: 50001, status: 403 }); };
    // Discord also requires the Connect permission for the messages of a voice channel.
    const voice = addChannel(guild, 'voice', [message(guild, 'amy', start + 2 * MINUTE)]);
    voice.isVoiceBased = () => true;
    voice.permissionsFor = () => new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
    await catchUpMessages(guild, config, { since: start, now: NOW, consoleObject });
    assert.deepEqual(awarded(config), ['amy', 'ben']);
    assert.deepEqual(voice.requests, []);
    assert.deepEqual(consoleObject.lines.filter(line => line.startsWith('error')), ['error [CC LOG] Message catch-up in channel locked failed: Missing Access']);

    locked.messages.fetch = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
    await assert.rejects(catchUpMessages(guild, config, { since: start, now: NOW, consoleObject }), /Service Unavailable/u, 'an outage is tried again');
});

test('missed reactions earn XP once, also on messages of bots and of members who left', async () => {
    const { guild, client } = createGuild([{ id: 'amy' }, { id: 'ben' }, { id: 'robot', bot: true }]);
    const config = createConfig(client), consoleObject = quietConsole(), start = NOW - 60 * MINUTE;
    const run = () => catchUpMessages(guild, config, { since: start, now: NOW, consoleObject });
    addChannel(guild, 'general', [react(message(guild, 'robot', start + MINUTE), reaction('👍', ['amy', 'former']), reaction('🎉', ['amy', 'ben'])),
        react(message(guild, 'former', start + 30 * MINUTE), reaction('👍', ['amy']))]);
    const counted = () => config.db.xpStore.operations.filter(({ kind }) => kind === 'activity').map(({ userId }) => userId);
    await run();
    assert.deepEqual(counted(), ['amy', 'amy', 'ben', 'amy']);
    assert.deepEqual(awarded(config), ['amy', 'ben', 'amy'], 'the second reaction of the same minute is on cooldown');
    assert.match(consoleObject.lines[0], /: 0 message\(s\) in 0 channel\(s\) and 4 reaction\(s\) from /u);
    await run();
    assert.deepEqual([counted().length, awarded(config).length], [4, 3]);
    assert.match(consoleObject.lines[1], /no uncounted messages/u);
});

test('long channels are read page by page, up to 30 days back', async () => {
    const { guild, client } = createGuild([{ id: 'amy' }]);
    const config = createConfig(client);
    const old = message(guild, 'amy', NOW - 31 * DAY);
    const recent = Array.from({ length: 230 }, (_, index) => message(guild, 'amy', NOW - 300 * MINUTE + index * MINUTE));
    const channel = addChannel(guild, 'general', [old, ...recent]);
    const consoleObject = quietConsole();
    const run = () => catchUpMessages(guild, config, { since: NOW - 40 * DAY, now: NOW, consoleObject });
    await run();
    assert.equal(channel.requests.length, 3);
    assert.equal(config.db.xpStore.operations.filter(operation => operation.kind === 'activity').length, 230);
    assert.equal(consoleObject.lines.length, 1);

    // A connection that breaks in between leaves a later start, so the next attempt does not read everything again.
    const raided = addChannel(guild, 'raided', Array.from({ length: 1_050 }, (_, index) => message(guild, 'amy', NOW - 60 * MINUTE + index * 1_000)));
    const fetch = raided.messages.fetch, progress = [];
    raided.messages.fetch = async options => {
        if (raided.requests.length === 8) { raided.requests.length = 0; throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); }
        return fetch(options);
    };
    const continued = since => catchUpMessages(guild, config, { since, now: NOW, consoleObject, onProgress: at => progress.push(at) });
    await assert.rejects(continued(NOW - 40 * DAY), /ECONNRESET/u);
    assert.ok(progress.length && progress.at(-1) > NOW - 60 * MINUTE);
    await continued(progress.at(-1));
    assert.ok(raided.requests.length < 8, 'only the rest is read again');
    assert.equal(config.db.xpStore.operations.filter(operation => operation.kind === 'activity').length, 1_280);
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
    assert.deepEqual(lines.lines.toSorted(), ['log [CC LOG] Giveaway message catch-up is waiting for a connection (ETIMEDOUT); trying again in 1m.',
        'log [CC LOG] Log catch-up is waiting for a connection (ETIMEDOUT); trying again in 1m.',
        'log [CC LOG] Member catch-up: nobody joined or left unnoticed.',
        'log [CC LOG] Message catch-up is waiting for a connection (ETIMEDOUT); trying again in 1m.',
        'log [CC LOG] Translation catch-up is waiting for a connection (ETIMEDOUT); trying again in 1m.']);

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
    assert.deepEqual(['messages', 'logs', 'translations', 'giveaways'].map(key => config.botState.get(`missed_${key}`)), [null, null, null, null]);
});

test('a bot that is killed during a catch-up continues it after the next start', async t => {
    const start = async ({ previous, online, broken }) => {
        const { guild, client, sent } = createGuild([{ id: 'amy' }]);
        const controller = new AbortController();
        const botState = Object.assign(new BotState({ storageMode: 'json' }), { entries: structuredClone(previous), previousOnlineAt: previous.online.value });
        const config = createConfig(client, { shutdownSignal: controller.signal, botState });
        guild.audits = [{ id: idAt(NOW - 50 * MINUTE), createdTimestamp: NOW - 50 * MINUTE, action: AuditLogEvent.RoleCreate, targetId: 'new',
            executorId: 'officer', executor: { id: 'officer' }, changes: [] }];
        addChannel(guild, 'general', [message(guild, 'amy', NOW - 50 * MINUTE)]);
        if (broken) guild.channels.cache.get('general').messages.fetch = guild.fetchAuditLogs = () => new Promise(() => {});
        missedEvents.register(client, config);
        client.emit(Events.ClientReady);
        botState.seen(online);
        await settle();
        controller.abort();
        return { entries: structuredClone(botState.entries), sent, config };
    };
    const lines = quietConsole();
    for (const level of ['log', 'error']) t.mock.method(console, level, lines[level]);
    const killed = await start({ previous: { online: { value: NOW - 60 * MINUTE, updatedAt: 1 } }, online: NOW - 5 * MINUTE, broken: true });
    assert.deepEqual(killed.sent.log, []);
    assert.equal(killed.entries.missed_messages.value[0].since, NOW - 60 * MINUTE);
    const restarted = await start({ previous: killed.entries, online: NOW });
    assert.deepEqual(awarded(restarted.config), ['amy']);
    assert.match(description(restarted.sent.log[0]), /<@officer> created the role <@&new>/u);
    assert.equal(restarted.sent.log.length, 1);
});

test('welcomes and voice sessions that a stop cuts off are completed after the next start', async t => {
    const lines = quietConsole();
    for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, lines[level]);
    const session = { since: NOW - 180 * MINUTE, channelId: 'voice', streaming: false, selfVideo: false };
    const people = ['amy', 'ben', 'cat', 'dan'].map(id => ({ id }));
    // The third voice operation saves the minutes of the second session, and the stop comes before its XP.
    for (const [cutOff, stopAt] of [['welcomed', 2], ['paid', 3]]) {
        const memberHistory = new MemberAuditHistory();
        memberHistory.seedMembers(createGuild(people).guild.members.cache);
        const world = { entries: { online: { value: NOW - 60 * MINUTE, updatedAt: 1 },
            voice: { value: Object.fromEntries(people.map(({ id }) => [id, session])), updatedAt: 1 } }, welcomed: [], paid: [], receipts: new Set() };
        const start = async stopping => {
            const { guild, client } = createGuild([...people, ...['new1', 'new2', 'new3'].map(id => ({ id, joinedAt: NOW - 30 * MINUTE }))]);
            const controller = new AbortController();
            const botState = Object.assign(new BotState({ storageMode: 'json' }), { entries: structuredClone(world.entries), previousOnlineAt: NOW - 60 * MINUTE });
            const config = createConfig(client, { shutdownSignal: controller.signal, botState, memberHistory });
            let loggedOut = false;
            const done = (kind, ...entries) => {
                world[kind].push(...entries);
                if (!stopping || kind !== cutOff || world[kind].length !== stopAt) return;
                loggedOut = true;
                controller.abort();
            };
            guild.channels.cache.get('welcome').send = async payload => {
                if (loggedOut) await new REST().get('/gateway');
                done('welcomed', ...payload.allowedMentions.users);
            };
            config.db.xpStore.recorded = async ids => new Set(ids.filter(id => world.receipts.has(id)));
            config.db.xpStore.record = async operation => {
                // The XP store takes no more work once the bot stops.
                if (controller.signal.aborted) return;
                assert.ok(!world.receipts.has(operation.id), `${operation.id} is counted twice`);
                world.receipts.add(operation.id);
                done('paid', `${operation.userId} ${operation.kind}`);
            };
            missedEvents.register(client, config);
            client.emit(Events.ClientReady);
            for (let turn = 0; turn < 10; turn++) await settle();
            controller.abort();
            world.entries = structuredClone(botState.entries);
        };
        await start(true);
        assert.equal(world[cutOff].length, stopAt);
        await start(false);
        assert.deepEqual(world.welcomed.toSorted(), ['new1', 'new2', 'new3']);
        assert.deepEqual(world.paid.toSorted(), ['amy', 'ben', 'cat', 'dan'].flatMap(id => [`${id} activity`, `${id} award`]));
        assert.deepEqual(lines.lines.filter(line => line.startsWith('error')), []);
    }
});

test('a server that Discord reports as unavailable is caught up as soon as it is back, with exact voice times', async t => {
    const { guild, client } = createGuild([{ id: 'amy' }, { id: 'ben' }]);
    const lines = quietConsole(), controller = new AbortController();
    t.after(() => controller.abort());
    for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, lines[level]);
    const session = since => ({ since, channelId: 'voice', streaming: false, selfVideo: false });
    const entries = { online: { value: NOW - 90 * MINUTE, updatedAt: 1 }, voice: { value: { amy: session(NOW - 120 * MINUTE), ben: session(NOW - 100 * MINUTE) }, updatedAt: 1 } };
    const start = async (saved, previousOnlineAt) => {
        const botState = Object.assign(new BotState({ storageMode: 'json' }), { entries: structuredClone(saved), previousOnlineAt });
        const config = createConfig(client, { shutdownSignal: controller.signal, botState });
        missedEvents.register(client, config);
        client.emit(Events.ClientReady);
        botState.seen(NOW);
        await botState.beat();
        await settle();
        return { botState, config };
    };
    const activity = ({ config }) => config.db.xpStore.operations.filter(({ kind }) => kind === 'activity')
        .map(({ userId, actionType, statCount }) => `${userId} ${actionType} ${statCount}`).toSorted();

    // The first start is killed before the server is back. Its own time online must not be paid.
    guild.available = false;
    guild.voiceStates.cache.set('amy', { id: 'amy', guild, member: guild.members.cache.get('amy'), channelId: 'voice' });
    const killed = await start(entries, NOW - 90 * MINUTE);
    client.removeAllListeners();
    assert.deepEqual([activity(killed), lines.lines], [[], []]);
    const next = await start(killed.botState.entries, NOW);
    guild.available = true;
    client.emit(Events.GuildAvailable, guild);
    await settle();
    assert.deepEqual(activity(next), ['amy voice 30', 'ben voice 10']);
    assert.equal(next.botState.get('voice_interrupted'), null);
    assert.deepEqual(Object.keys(next.botState.get('voice')), ['amy'], 'she is still in the channel, so a new session began');

    // An outage of the server alone keeps the Discord session, but its events are missing too.
    guild.available = false;
    client.emit(Events.GuildUnavailable, guild);
    assert.deepEqual(Object.keys(next.botState.get('voice_interrupted').sessions), ['amy']);
    addChannel(guild, 'general', [message(guild, 'ben', Date.now() + 1)]);
    await new Promise(resolve => setTimeout(resolve, 20));
    guild.available = true;
    client.emit(Events.GuildAvailable, guild);
    await settle();
    assert.deepEqual(activity(next), ['amy voice 30', 'ben message 1', 'ben voice 10']);
    assert.deepEqual(Object.keys(next.botState.get('voice')), ['amy']);
    assert.deepEqual(lines.lines.filter(line => line.startsWith('error')), []);
});

test('nothing is lost while Discord withholds the server, even if the bot restarts or loses its connection meanwhile', async t => {
    const { guild, client } = createGuild([{ id: 'amy' }, { id: 'ben' }, { id: 'cat' }, { id: 'dan' }]);
    const controller = new AbortController(), general = addChannel(guild, 'general', []);
    t.after(() => controller.abort());
    for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const pass = minutes => t.mock.timers.tick(minutes * MINUTE);
    const write = author => {
        pass(5);
        general.add(message(guild, author, Date.now()));
        pass(5);
    };
    const start = async entries => {
        const botState = Object.assign(new BotState({ storageMode: 'json' }), { entries: structuredClone(entries) });
        botState.previousOnlineAt = botState.get('online');
        botState.seen(Date.now());
        const config = createConfig(client, { shutdownSignal: controller.signal, botState });
        missedEvents.register(client, config);
        client.emit(Events.ClientReady);
        await settle();
        return { botState, config };
    };
    // Heartbeats are answered all the time, although no events of the server arrive.
    const beat = ({ botState }) => { botState.seen(Date.now()); return botState.beat(); };

    guild.available = false;
    const killed = await start({ online: { value: NOW - 10 * MINUTE, updatedAt: 1 } });
    write('amy');
    await beat(killed);
    client.removeAllListeners();

    const next = await start(killed.botState.entries);
    write('ben');
    client.emit('missedEvents', { since: Date.now(), until: Date.now() });
    client.emit(Events.ShardReady, 0);
    write('cat');
    assert.deepEqual(awarded(next.config), []);
    guild.available = true;
    client.emit(Events.GuildAvailable, guild);
    await settle();
    assert.deepEqual(awarded(next.config), ['amy', 'ben', 'cat']);

    // The same without a new session, and then the time online goes on.
    guild.available = false;
    client.emit(Events.GuildUnavailable, guild);
    const lostAt = Date.now();
    write('dan');
    await beat(next);
    assert.ok(next.botState.get('online') <= lostAt);
    guild.available = true;
    client.emit(Events.GuildAvailable, guild);
    await settle();
    assert.deepEqual(awarded(next.config).slice(3), ['dan']);
    await beat(next);
    assert.equal(next.botState.get('online'), Date.now());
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
