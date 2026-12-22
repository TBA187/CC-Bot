// Catches up on what Discord did not deliver while the bot was offline or had lost its session.
'use strict';

const { Events } = require('discord.js');
const { RetryingTask } = require('../utils/retryingTask.js');
const { catchUpMembers } = require('../features/missed-events/members.js');
const { catchUpMessages } = require('../features/missed-events/messages.js');
const { trackVoiceMembers } = require('./levels/xpVoiceHandler.js');

module.exports = {
    register(client, config) {
        const { shutdownSignal: signal } = config;
        const guild = () => client.guilds.cache.get(config.guildId);
        const xpEnabled = () => Boolean(config.guildSettingsCache.get(config.guildId)?.xpEnabled);
        // Each gap without a completed message catch-up, as a function that returns its start.
        const gaps = [];
        const open = { joined: [], left: [] };
        const members = new RetryingTask({ name: 'Member catch-up', signal, work: () => catchUpMembers(guild(), config, { open }) });
        const messages = new RetryingTask({ name: 'Message catch-up', signal, work: async () => {
            const covered = gaps.splice(0);
            try {
                const starts = (await Promise.all(covered.map(start => start()))).filter(Boolean);
                if (starts.length && xpEnabled()) await catchUpMessages(guild(), config, { since: Math.min(...starts) });
            } catch (error) {
                gaps.push(...covered);
                throw error;
            }
        } });
        const catchUp = () => {
            if (!guild()) return;
            if (xpEnabled()) trackVoiceMembers(guild(), config);
            void members.start();
            if (gaps.length) void messages.start();
        };
        client.on('missedEvents', ({ since }) => { gaps.push(() => since); });
        client.once(Events.ClientReady, () => {
            if (config.db.hasRequiredConfig) gaps.push(() => config.db.xpStore.lastActivityAt());
            client.on(Events.ShardReady, catchUp);
            catchUp();
        });
        signal?.addEventListener('abort', () => client.removeListener(Events.ShardReady, catchUp), { once: true });
    }
};
