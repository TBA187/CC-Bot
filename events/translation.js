// Feed message, typing and channel events to the auto-translation service.
'use strict';

function register(client, config) {
    const feature = config.translation;
    const service = feature?.service;
    if (!service) return;
    const stopping = () => Boolean(config.shutdownSignal?.aborted);
    const run = (label, work) => {
        if (stopping()) return;
        try {
            return Promise.resolve(work()).catch(error =>
                console.error(`[CC LOG] Translation ${label} failed:`, error));
        } catch (error) {
            console.error(`[CC LOG] Translation ${label} failed:`, error);
        }
    };

    client.on('messageCreate', message => run('message handling', () => service.handleMessage(message)));
    client.on('typingStart', typing => {
        if (stopping() || !typing?.channel || !typing?.user) return;
        try {
            service.recordTyping(typing.channel, typing.user);
        } catch (error) {
            console.error('[CC LOG] Translation typing tracking failed:', error);
        }
    });
    client.on('messageUpdate', (before, after) => run('edit handling', () => service.handleMessageEdit(before, after)));
    client.on('messageDelete', message => run('delete handling', () => service.handleMessageDelete(message)));
    const inBotGuild = channel => String(channel?.guildId ?? channel?.guild?.id ?? '') === String(service.guildId ?? '');
    client.on('channelDelete', channel => {
        if (inBotGuild(channel)) run('channel cleanup', () => service.handleChannelDelete(channel.id));
    });
    client.on('threadDelete', thread => {
        if (inBotGuild(thread)) run('thread cleanup', () => service.handleChannelDelete(thread.id));
    });
}

module.exports = { register };
