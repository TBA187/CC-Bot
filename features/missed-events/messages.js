// Awards XP and boost thanks for messages that the bot did not receive.
'use strict';

const { PermissionFlagsBits, SnowflakeUtil } = require('discord.js');
const { CommandCooldowns } = require('../../app/CommandCooldowns.js');
const { fetchGuildMemberRoster } = require('../../utils/guildMemberRoster.js');
const { formatTimeSpan } = require('../../utils/logFormat.js');
const { runPart } = require('../../utils/retryingTask.js');
const boostThanks = require('../../events/boostThanks.js');
const messageXp = require('../../events/levels/xpMessageHandler.js');

const MAX_AGE_MS = 24 * 60 * 60_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const READ_PERMISSIONS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];

const newerThan = (first, second) => BigInt(first) > BigInt(second);

async function messagesAfter(channel, after) {
    const messages = [];
    for (let page = 0; page < MAX_PAGES; page++) {
        const batch = [...(await channel.messages.fetch({ limit: PAGE_SIZE, after, cache: false })).values()];
        messages.push(...batch);
        if (batch.length < PAGE_SIZE) break;
        after = batch.reduce((newest, message) => (newerThan(message.id, newest) ? message.id : newest), after);
    }
    return messages;
}

async function catchUpMessages(guild, config, { since, now = Date.now(), consoleObject = console }) {
    // Message authors resolve to members only from the cache.
    await fetchGuildMemberRoster(guild, { signal: config.shutdownSignal });
    since = Math.max(since, now - MAX_AGE_MS);
    const after = String(SnowflakeUtil.generate({ timestamp: since }));
    const channels = [...guild.channels.cache.values()].filter(channel => channel.lastMessageId && newerThan(channel.lastMessageId, after)
        && channel.isTextBased() && channel.permissionsFor(guild.members.me)?.has(READ_PERMISSIONS));
    const found = [], cutOff = [];
    for (const channel of channels) {
        const messages = await messagesAfter(channel, after);
        if (messages.length === PAGE_SIZE * MAX_PAGES) cutOff.push(`#${channel.name}`);
        found.push(...messages);
    }
    const processed = await messageXp.processedMessages(found, config.db);
    const missed = found.filter(message => !processed.has(message.id) && !message.author.bot && message.member)
        .sort((first, second) => (newerThan(first.id, second.id) ? 1 : -1));

    let current;
    // Cooldowns follow the time of each message, as they would have when it was sent.
    const cooldowns = new CommandCooldowns({ now: () => current.createdTimestamp });
    const replayConfig = { ...config, onCooldown: cooldowns.onCooldown.bind(cooldowns) };
    for (current of missed) {
        if (config.shutdownSignal?.aborted) return;
        await runPart(`Count of missed message ${current.id}`, async () => {
            await boostThanks.execute(current, config);
            await messageXp.execute(current, replayConfig);
        }, consoleObject);
    }
    const span = formatTimeSpan(since, now);
    consoleObject.log(missed.length
        ? `[CC LOG] Message catch-up: ${missed.length} message(s) in ${new Set(missed.map(message => message.channelId)).size} channel(s) from ${span} counted for XP.`
        : `[CC LOG] Message catch-up: no uncounted messages from ${span}.`);
    if (cutOff.length) consoleObject.log(`[CC LOG] Message catch-up: only the first ${PAGE_SIZE * MAX_PAGES} messages were read in ${cutOff.join(', ')}.`);
}

module.exports = { catchUpMessages };
