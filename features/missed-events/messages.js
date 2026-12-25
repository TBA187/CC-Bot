// Awards XP and boost thanks for messages that the bot did not receive, and XP for the reactions to them.
'use strict';

const { PermissionFlagsBits, SnowflakeUtil } = require('discord.js');
const { CommandCooldowns } = require('../../app/CommandCooldowns.js');
const { fetchGuildMemberRoster } = require('../../utils/guildMemberRoster.js');
const { formatTimeSpan } = require('../../utils/logFormat.js');
const { runPart } = require('../../utils/retryingTask.js');
const boostThanks = require('../../events/boostThanks.js');
const messageXp = require('../../events/levels/xpMessageHandler.js');
const reactionXp = require('../../events/levels/xpReactionHandler.js');

const MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const PAGE_SIZE = 100;
const BATCH_SIZE = 500;
const READ_PERMISSIONS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
// Discord also requires this permission for the messages of a voice channel.
const READ_VOICE_PERMISSIONS = [...READ_PERMISSIONS, PermissionFlagsBits.Connect];

const newerThan = (first, second) => BigInt(first) > BigInt(second);
const idAt = timestamp => String(SnowflakeUtil.generate({ timestamp }));

// The channels that have messages after an ID and that the bot can read.
const readableChannels = (guild, after) => [...guild.channels.cache.values()].filter(channel =>
    channel.lastMessageId && newerThan(channel.lastMessageId, after) && channel.isTextBased()
    && channel.permissionsFor(guild.members.me)?.has(channel.isVoiceBased() ? READ_VOICE_PERMISSIONS : READ_PERMISSIONS));

// Yields the messages between two IDs, oldest first, with only one page in memory. A channel that refuses access ends
// there, so that the others are still read.
async function* readMessages(channel, after, before, consoleObject) {
    for (;;) {
        let page = null;
        await runPart(`Message catch-up in channel ${channel.id}`, async () => {
            page = [...(await channel.messages.fetch({ limit: PAGE_SIZE, after, cache: false })).values()]
                .sort((first, second) => (newerThan(first.id, second.id) ? 1 : -1));
        }, consoleObject);
        if (!page) return;
        for (const message of page) {
            if (!newerThan(before, message.id)) return;
            yield message;
        }
        if (page.length < PAGE_SIZE) return;
        after = page.at(-1).id;
    }
}

// Yields the messages of all channels in the order they were sent, because cooldowns apply across channels.
async function* inOrder(readers) {
    const heads = [];
    for (const reader of readers) {
        const { value: message, done } = await reader.next();
        if (!done) heads.push({ reader, message });
    }
    while (heads.length) {
        const head = heads.reduce((first, other) => (newerThan(first.message.id, other.message.id) ? other : first));
        yield head.message;
        const { value: message, done } = await head.reader.next();
        if (done) heads.splice(heads.indexOf(head), 1);
        else head.message = message;
    }
}

async function reactionsOf(message) {
    const found = [];
    for (const reaction of message.reactions?.cache?.values() ?? []) {
        for (let after; ;) {
            const users = await reaction.users.fetch({ limit: PAGE_SIZE, ...(after ? { after } : {}) });
            found.push(...[...users.values()].filter(user => !user.bot).map(user => [reaction, user]));
            if (users.size < PAGE_SIZE) break;
            after = users.lastKey();
        }
    }
    return found;
}

// onProgress receives the time up to which everything is counted, so an interrupted catch-up can continue there.
async function catchUpMessages(guild, config, { since, now = Date.now(), consoleObject = console, onProgress = () => {} }) {
    // Message authors resolve to members only from the cache.
    await fetchGuildMemberRoster(guild, { signal: config.shutdownSignal });
    since = Math.max(since, now - MAX_AGE_MS);
    const after = idAt(since), before = idAt(now);
    const channels = readableChannels(guild, after);

    let current;
    // Cooldowns follow the time of each message, as they would have when it was sent.
    const cooldowns = new CommandCooldowns({ now: () => current.createdTimestamp });
    const replayConfig = { ...config, onCooldown: cooldowns.onCooldown.bind(cooldowns) };
    const counted = { messages: 0, reactions: 0, channels: new Set() };
    const count = async batch => {
        const processed = await messageXp.processedMessages(batch, config.db);
        for (current of batch) {
            if (config.shutdownSignal?.aborted) return;
            const { id, author, member } = current;
            if (!processed.has(id) && !author.bot && member) {
                counted.messages++;
                counted.channels.add(current.channelId);
                await runPart(`Count of missed message ${id}`, async () => {
                    await boostThanks.execute(current, config);
                    await messageXp.execute(current, replayConfig);
                }, consoleObject);
            }
            await runPart(`Count of missed reactions to ${id}`, async () => {
                for (const [reaction, user] of await reactionsOf(current)) {
                    if (await reactionXp.execute(reaction, user, replayConfig)) counted.reactions++;
                }
            }, consoleObject);
        }
        onProgress(batch.at(-1).createdTimestamp);
    };
    let batch = [];
    for await (const message of inOrder(channels.map(channel => readMessages(channel, after, before, consoleObject)))) {
        batch.push(message);
        if (batch.length < BATCH_SIZE) continue;
        await count(batch);
        if (config.shutdownSignal?.aborted) return;
        batch = [];
    }
    if (batch.length) await count(batch);
    if (config.shutdownSignal?.aborted) return;
    const span = formatTimeSpan(since, now);
    consoleObject.log(counted.messages || counted.reactions
        ? `[CC LOG] Message catch-up: ${counted.messages} message(s) in ${counted.channels.size} channel(s) and ${counted.reactions} reaction(s) from ${span} counted for XP.`
        : `[CC LOG] Message catch-up: no uncounted messages from ${span}.`);
}

module.exports = { catchUpMessages, idAt, newerThan, readableChannels };
