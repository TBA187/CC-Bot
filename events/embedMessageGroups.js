// Deletes remaining parts of tracked multi-message embeds and image batches when one primary part is removed.
'use strict';

module.exports = {
    register(client, config = {}) {
        const getStore = () => config?.embedMessageGroups || client?.embedMessageGroups || null;

        client.on('messageDelete', async message => {
            if (config?.shutdownSignal?.aborted || !message?.id) return;
            const store = getStore();
            if (!store) return;
            try {
                await store.deleteGroupPeers(client, message.id, {
                    channel: message.channel,
                    shutdownSignal: config?.shutdownSignal
                });
            } catch (error) {
                console.error('[CC LOG] Failed to clean up linked embed messages:', error);
            }
        });

        client.on('messageDeleteBulk', async (messages, channel) => {
            if (config?.shutdownSignal?.aborted || !messages) return;
            const store = getStore();
            if (!store) return;
            const ids = typeof messages.keys === 'function'
                ? [...messages.keys()]
                : [...messages].map(message => message?.id || message);
            if (!ids.length) return;
            try {
                await store.deleteGroupPeers(client, ids, {
                    channel,
                    shutdownSignal: config?.shutdownSignal
                });
            } catch (error) {
                console.error('[CC LOG] Failed to clean up bulk-deleted embed messages:', error);
            }
        });

        client.on('channelDelete', channel => {
            if (config?.shutdownSignal?.aborted || !channel?.id) return;
            try {
                getStore()?.removeChannel(channel.id);
            } catch (error) {
                console.error('[CC LOG] Failed to remove deleted channel from embed message groups:', error);
            }
        });

        client.on('threadDelete', thread => {
            if (config?.shutdownSignal?.aborted || !thread?.id) return;
            try {
                getStore()?.removeChannel(thread.id);
            } catch (error) {
                console.error('[CC LOG] Failed to remove deleted thread from embed message groups:', error);
            }
        });
    }
};
