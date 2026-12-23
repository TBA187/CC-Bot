// Translates what members wrote while the bot received no events.
'use strict';

const { fetchGuildMemberRoster } = require('../../utils/guildMemberRoster.js');
const { runPart } = require('../../utils/retryingTask.js');
const { idAt, newerThan, readableChannels } = require('./messages.js');

// The end of a conversation is enough to follow it, and more late replies would bury the chat. The Translate Message
// menu covers older messages.
const MAX_MESSAGES = 10;
const PAGE_SIZE = 100;

// The last messages of members between two IDs that the bot has not handled.
async function openMessages(channel, after, before) {
    const messages = [...(await channel.messages.fetch({ limit: PAGE_SIZE })).values()];
    const missed = messages.filter(({ id, author, webhookId }) => !author.bot && !webhookId && newerThan(id, after) && newerThan(before, id))
        .sort((first, second) => (newerThan(first.id, second.id) ? 1 : -1));
    const answered = new Set(messages.filter(({ author }) => author.id === channel.client.user.id).map(({ reference }) => reference?.messageId));
    // The bot handles a channel in order, so nothing before a message with an answer is open.
    return missed.slice(missed.findLastIndex(({ id }) => answered.has(id)) + 1).slice(-MAX_MESSAGES);
}

async function catchUpTranslations(guild, config, { since, until, consoleObject = console }) {
    const service = config.translation?.service;
    if (!service) return;
    const after = idAt(since), before = idAt(until);
    const channels = readableChannels(guild, after).filter(channel => service.isTranslationChannel(channel));
    if (!channels.length) return;
    // Rules for roles need the members behind the messages, which resolve only from the cache.
    await fetchGuildMemberRoster(guild, { signal: config.shutdownSignal });
    let count = 0;
    for (const channel of channels) {
        if (config.shutdownSignal?.aborted) return;
        await runPart(`Translation catch-up in channel ${channel.id}`, async () => {
            const messages = await openMessages(channel, after, before);
            count += messages.length;
            // The service merges consecutive messages of a member that arrive together.
            await Promise.all(messages.map(message => service.handleMessage(message)));
        }, consoleObject);
    }
    if (count) consoleObject.log(`[CC LOG] Translation catch-up: ${count} missed message(s) checked against the translation rules.`);
}

module.exports = { catchUpTranslations };
