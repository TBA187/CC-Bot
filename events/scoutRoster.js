// Reconciles scout identity lists for each new gateway session and tracks member role/profile changes.
'use strict';

const { Events } = require('discord.js');
const { abortable } = require('../utils/abortable.js');
const { onEventsRestored } = require('../utils/discordGateway.js');
const { RetryingTask } = require('../utils/retryingTask.js');

module.exports = {
    register(client, config) {
        const store = config.scoutRosterStore;
        const guildId = String(config.guildId || '');
        const roleId = String(config.guildMemberRoleID || '');
        if (!store || !guildId || !roleId) return;
        const signal = config.shutdownSignal;
        const stopped = () => signal?.aborted;

        let occasion = 'startup';
        const roster = new RetryingTask({ name: 'Scout member list', signal, maxRetryMs: 5 * 60_000, work: async () => {
            const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId);
            if (stopped()) return;
            const result = await abortable(store.seedCurrentGuildMembers(guild, roleId, { signal }), { signal });
            // /scout autocomplete reads this list from memory and cannot wait for a database read.
            void store.currentMemberIgns?.(guildId).catch(error =>
                console.warn(`[CC LOG] Could not load the current member list for /scout: ${error.message}`));
            const changes = [
                result.added && `${result.added} added`,
                result.restored && `${result.restored} restored`,
                result.former && `${result.former} marked former`,
                result.updated && `${result.updated} saved profile(s) refreshed`
            ].filter(Boolean);
            if (changes.length) {
                console.log(`[CC LOG] Scout ${occasion}: ${result.alreadySeeded ? 'reconciled' : 'initialized'} MySQL member/friendly lists from Discord (guild ${guildId}); ${changes.join(', ')}. Local data files are not used for this check.`);
                for (const update of result.profileUpdates || []) {
                    const details = update.changes.map(change => {
                        const list = change.list === 'friendly list'
                            ? `friendly list (IGN ${JSON.stringify(change.ign)})` : change.list;
                        const fields = change.fields.map(({ field, before, after }) =>
                            `${field} ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
                        return `${list}: ${fields.join(', ')}`;
                    });
                    console.log(`[CC LOG] Scout profile saved to MySQL for ${JSON.stringify(update.username)} (Discord ID ${update.discordId}): ${details.join('; ')}.`);
                }
            }
        } });
        client.once(Events.ClientReady, () => {
            // Role and profile changes that were made while events were missing are only in the member list.
            onEventsRestored(client, () => {
                occasion = 'reconnect';
                void roster.start();
            });
            return roster.start();
        });

        client.on('guildMemberUpdate', async (oldMember, newMember) => {
            if (stopped()) return;
            if (String(newMember?.guild?.id || '') !== guildId) return;
            try {
                await store.handleMemberUpdate(oldMember, newMember, guildId, roleId);
            } catch (error) {
                if (stopped()) return;
                console.error(`[CC LOG] Could not update scout member ${newMember.id}:`, error);
            }
        });

        client.on('guildMemberAdd', async member => {
            if (stopped()) return;
            if (String(member?.guild?.id || '') !== guildId) return;
            try {
                await store.handleMemberAdd(member, guildId, roleId);
            } catch (error) {
                if (stopped()) return;
                console.error(`[CC LOG] Could not update scout member ${member.id}:`, error);
            }
        });

        client.on('guildMemberRemove', async member => {
            if (stopped()) return;
            if (String(member?.guild?.id || '') !== guildId) return;
            try {
                await store.handleMemberRemove(member, guildId);
            } catch (error) {
                if (stopped()) return;
                console.error(`[CC LOG] Could not mark scout member ${member.id} as former:`, error);
            }
        });
    }
};
