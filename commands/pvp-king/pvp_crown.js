// Records crowns and defenses before updating Discord roles, history and announcements.
const { randomUUID } = require('node:crypto');
const { wrapPvpServerCommand } = require('./utils/pvpServers.js');
const { announceEventWinner, utcEventDate } = require('./utils/pvpEvent.js');
const { splitMessageParts } = require('./utils/pvpMessages.js');
const { crownHeadline } = require('./utils/pvpHistoryMessages.js');
const { setInteractionContext, interactionErrorCode } = require('../../utils/interactionDiagnostics.js');
const { SlashCommandBuilder, MessageFlags, ThreadChannel, EmbedBuilder, AttachmentBuilder } = require('discord.js');
const { privateFeedback } = require('../../utils/interactionFeedback.js');
const { availableGuild, temporaryFailure } = require('../../utils/networkErrors.js');
const { savedJobsOf } = require('../../utils/savedJobs.js');
const {
    formatNowMinute,
    getLogChannel,
    refreshGuildMembers,
    memberHasAnyRole,
    requirePvpChannel,
    resultPending,
    RESULT_PENDING
} = require('./utils/pvpHelper.js');

class PvpCrownKing {

    constructor(config) {
        this.pvpServerName = config.pvpServerName;
        this.pvpServerEmoji = config.pvpServerEmoji;
        this.pvpServerColor = config.pvpServerColor;
        this.name = "pvp_crown";
        this.db = config.pvpKingStorage || config.db;
        this.eventConfig = config;
        this.pvpKingRoleID = config.pvpKingRoleID;
        this.pvpWarriorRoleID = config.pvpWarriorRoleID;
        this.leaderRoleID = config.leaderRoleID;
        this.adminRoleID = config.adminRoleID;
        this.officerRoleID = config.officerRoleID;
        this.ownerID = config.ownerID;
        this.logChannelID = config.logChannelID;
        this.pvpKingChannelID = config.pvpKingChannelID;
        this.historyThreadID = config.historyThreadID;
        this.onCooldown = config.onCooldown;
        this.client = config.client;
        this.guildId = config.guildId;
        this.jobs = savedJobsOf(config);
        this.pvpServer = config.pvpServer;
        this.jobKind = `crown_${config.pvpServer}`;
        this.jobs.register(this.jobKind, job => this.runCrown(job));

        this.data = new SlashCommandBuilder()
            .setName('pvp_crown')
            .setDescription('Crown a new PvP King (Officers only)')
            .addUserOption(o =>
                o.setName('user').setDescription('Select the new PvP King').setRequired(true)
            );
    }

    async execute(interaction) {
        setInteractionContext(interaction, { server: this.pvpServerName, phase: 'validation', crownSaved: false });

        if (interaction.channelId !== this.pvpKingChannelID) {
            return requirePvpChannel(interaction, this.pvpKingChannelID, 'pvp_crown');
        }
        const { guild } = interaction;
        // Check if user has an Officer role or the PvP Warrior role
        const allowedRoles = [this.leaderRoleID, this.adminRoleID, this.officerRoleID, this.pvpWarriorRoleID];
        if (!memberHasAnyRole(interaction.member, allowedRoles)) {
            return interaction.reply({ content: '### ❌  No permission!', flags: MessageFlags.Ephemeral });
        }

        // Crown has slightly different rules than the normal "find one king" helper:
        // no current king is allowed, but multiple current kings must be fixed manually.
        const kingRole = interaction.guild.roles.cache.get(this.pvpKingRoleID);
        if (!kingRole) {
            return interaction.reply({ content: '### ❌  PvP King role not found! Needs to be fixed manually!', flags: MessageFlags.Ephemeral });
        }

        const newKing = interaction.options.getMember('user');
        if (!newKing) {
            return interaction.reply({ content: '### ❌  User not found.', flags: MessageFlags.Ephemeral });
        }
        setInteractionContext(interaction, { targetId: newKing.id });
        if (this.onCooldown?.(interaction.user.id, 'crown', 2)) {
            return interaction.reply({ content: '### ⏳ Slow down!', flags: MessageFlags.Ephemeral });
        }

        setInteractionContext(interaction, { phase: 'acknowledging crown' });
        const placeholder = await interaction.deferReply({ withResponse: true });
        const logChannel = getLogChannel(guild, this.logChannelID);
        setInteractionContext(interaction, { phase: 'checking King roles' });
        await refreshGuildMembers(interaction.guild, '/pvp_crown');

        if (resultPending(this.jobs, this.pvpServer)) return privateFeedback(interaction, RESULT_PENDING);
        const kings = kingRole.members;
        if (kings.size > 1) {
            if (logChannel) {
                const now = formatNowMinute();
                await logChannel.send(
                    `**🚨 <@${this.ownerID}> — Multiple PvP Kings Detected in ${this.pvpServerName}!**\n` +
                    `**${kingRole.members.size} members** currently have the PvP King role.\n` +
                    `This needs to be fixed manually before crowning a new king! (${now})`
                );
            }

            return privateFeedback(interaction,
                `❌ **Error:** There are currently **${kingRole.members.size} members** with the PvP King role.\n` +
                `Please fix this manually before crowning a new king!`);
        }

        const oldKing = kings.first();
        try {
            await this.jobs.start(this.jobKind, 'latest', {
                eventId: `pvp_crown_${randomUUID()}`, newKingId: newKing.id, oldKingId: oldKing?.id ?? null,
                officerId: interaction.user.id, officerName: interaction.user.username, placeholderId: placeholder?.resource?.message?.id
            }, { interaction, newKing, oldKing });
        } catch (error) {
            // The bot repeats what a lost connection prevented, and the officer already knows about it.
            if (!temporaryFailure(error)) throw error;
        }
    }

    // Records a crown and publishes it. A resumed job continues after the last step that its first run finished.
    async runCrown(job) {
        const { eventId, newKingId, oldKingId, officerId, officerName, placeholderId, startedAt } = job.data;
        const guild = job.live?.interaction.guild ?? availableGuild(this.client, this.guildId);
        const interaction = job.live?.interaction ?? { id: eventId, guild, client: this.client };
        const newKing = job.live?.newKing ?? await guild.members.fetch(newKingId);
        const oldKing = job.live?.oldKing ?? (oldKingId && await guild.members.fetch(oldKingId).catch(error => {
            if (temporaryFailure(error)) throw error;
            return null;
        }));
        const logChannel = getLogChannel(guild, this.logChannelID);
        const isDefense = oldKingId === newKingId;

        let crownSaved = false;
        const failedUpdates = [];
        const attempt = async (label, work) => {
            setInteractionContext(interaction, { phase: label });
            try {
                return await work();
            } catch (error) {
                // REST errors contain credentials and request bodies; log only safe identifiers.
                console.warn(`[CC LOG] PvP ${label} failed; the crown is saved:`, {
                    interactionId: interaction.id, code: interactionErrorCode(error)
                });
                if (temporaryFailure(error)) throw error;
                failedUpdates.push(label);
                return null;
            }
        };
        const discordStep = (label, work) => attempt(label, () => job.step(label, work));
        const sendStep = (label, channel, createPayload) => attempt(label, () => job.send(label, channel, createPayload));
        try {
            // The crown resets the cooldowns against the old King, so the challengers to notify are read before it.
            const challengerIds = isDefense || !oldKingId ? [] : await job.step('challengers', async () =>
                (await this.db.getNotifiableCooldownsForKing(oldKingId)).map(row => String(row.challenger_id)));

            // A rejected storage call can have an uncertain commit outcome.
            setInteractionContext(interaction, { phase: 'saving crown', crownSaved: undefined });
            const crown = await job.step('saving crown', async () => {
                const latest = job.live ? null : await this.db.latestHistory();
                if (latest && latest.sync_event_id !== eventId && utcEventDate(latest.created_at) > new Date(startedAt)) {
                    throw new Error(`A newer PvP result was recorded after this interrupted one for ${newKingId}. It was not added.`);
                }
                // The same event ID is never recorded twice.
                const { stats, history } = await this.db.recordCrownEvent({
                    syncEventId: eventId,
                    newKingId,
                    newKingName: newKing.displayName,
                    oldKingId: oldKingId ?? undefined,
                    oldKingName: oldKing?.displayName,
                    isDefense
                });
                const createdAt = (history ?? await this.db.latestHistory())?.created_at;
                return { totalWins: stats?.total_wins || 0, streak: stats?.current_streak || 0, longest: stats?.longest_streak || 0,
                    createdAt: (createdAt ? utcEventDate(createdAt) : new Date()).toISOString() };
            });
            crownSaved = true;
            setInteractionContext(interaction, { crownSaved: true });

            // Discord changes happen only after storage succeeds.
            if (!isDefense) {
                await discordStep('King role updates', async () => {
                    // Preserve the old King if assigning the new King's role fails.
                    await newKing.roles.add(this.pvpKingRoleID, `Command /pvp_crown: crown assigned by ${officerName}`);
                    if (oldKing) await oldKing.roles.remove(this.pvpKingRoleID, `Command /pvp_crown: previous crown replaced by ${officerName}`);
                });

                // Kings keep the Warrior role, so only a first-time King receives it.
                if (!newKing.roles.cache.has(this.pvpWarriorRoleID)) {
                    await discordStep('Warrior role update', async () => {
                        await newKing.roles.add(this.pvpWarriorRoleID, `Command /pvp_crown: warrior reward assigned by ${officerName}`);
                    });
                }

                const usersToNotify = challengerIds.map(challengerId => `<@${challengerId}>`);
                // The new crown clears every cooldown against the old King, so challengers who asked for a notification are told.
                if (oldKing && usersToNotify.length > 0 && this.pvpKingChannelID) {
                    const pvpKingChannel = guild.channels.cache.get(this.pvpKingChannelID);
                    if (pvpKingChannel) {
                        const logoFile = new AttachmentBuilder('./images/cc_logo.webp', { name: 'cc_logo.webp' });
                        const pvpKingCdEmbed = new EmbedBuilder()
                            .setColor(this.pvpServerColor)
                            .setTitle(`🔔 PvP Cooldowns Cleared! — ${this.pvpServerName} ${this.pvpServerEmoji}`)
                            .setThumbnail(newKing.displayAvatarURL({ size: 256 }))
                            .setDescription(
                                `### ${this.pvpServerEmoji} The PvP Throne in ${this.pvpServerName} has been claimed by <@${newKing.id}>!\n` +
                                `The reign of **${oldKing.displayName}** has ended. **All cooldowns have been reset**, and you may now challenge the new PvP King! ⚔️`
                            )
                            .addFields(
                                { name: '👑 New PvP King', value: `<@${newKing.id}>`, inline: true },
                                { name: 'Old PvP King', value: `<@${oldKing.id}>`, inline: true }
                            )
                            .setFooter({ text: `PvP King System • ${this.pvpServerName}`, iconURL: 'attachment://cc_logo.webp' })
                            .setTimestamp();

                        for (const [index, content] of splitMessageParts(usersToNotify, ' ').entries()) {
                            await sendStep(`cooldown notification${index ? ` ${index + 1}` : ''}`, pvpKingChannel, () => ({
                                content,
                                embeds: [pvpKingCdEmbed],
                                files: [logoFile],
                                allowedMentions: { parse: ['users'] }
                            }));
                        }
                    }
                }
            }

            // Get the new King's total wins and win streaks
            const { totalWins, streak, longest } = crown;

            // Public Feedback Message
            const oldKingTag = oldKing ? `<@${oldKing.id}> ` : '*No previous PvP King!*';
            const attachment = new AttachmentBuilder('./images/cc_logo.webp', { name: 'cc_logo.webp' });
            const crownEmbed = new EmbedBuilder()
                .setDescription(crownHeadline(newKing.id, isDefense, this.pvpServerEmoji))
                .addFields(
                    { name: `🔥\u2002Current Win Streak: ${streak}`, value: '\u2002', inline: false },
                    { name: `⚔️\u2002Longest Streak: ${longest}`, value: `\u2002`, inline: false },
                    { name: `🏆\u2002Total Wins: ${totalWins}`, value: '\u2002', inline: false },
                )
                .setColor(isDefense ? 0x9b59b6 : this.pvpServerColor)
                .setThumbnail(newKing.displayAvatarURL())
                .setFooter({ text: `PvP King System • ${this.pvpServerName}`, iconURL: 'attachment://cc_logo.webp' })
                .setTimestamp();

            if (!isDefense) {
                crownEmbed.addFields(
                    { name: 'Former King', value: oldKingTag, inline: true },
                    { name: 'New King', value: `👑\u2002 <@${newKing.id}>\u2002👑`, inline: true });
            }

            const crownPayload = { embeds: [crownEmbed], files: [attachment] };
            let crownUrl;
            if (job.live) {
                crownUrl = await discordStep('public crown response', async () => (await interaction.editReply(crownPayload))?.url);
            } else {
                const kingChannel = guild.channels.cache.get(this.pvpKingChannelID);
                crownUrl = await sendStep('public crown response', kingChannel, () => crownPayload);
                // The command can no longer be answered, so its loading message would only show an error.
                if (placeholderId && !crownUrl?.endsWith(placeholderId)) await kingChannel?.messages.delete(placeholderId).catch(() => {});
            }

            // Event announcements cannot roll back an already saved crown.
            await discordStep('event announcement', async () => { await announceEventWinner(this.eventConfig, interaction, newKing); });

            // Log Event to Log Channel
            if (logChannel) {
                const crownEmbedLog = new EmbedBuilder()
                    .setDescription(
                        `### 🏆\u2002 <@${officerId}> used the \`/pvp_crown\` command!\u2002🤖\n` +
                        `- Server: **${this.pvpServerName}** ${this.pvpServerEmoji}\n` +
                        `- Event Type: **${isDefense ? 'Defense 🛡️' : 'Crown 👑'}**\n` +
                        `- Target Member: <@${newKing.id}>\n` +
                        (crownUrl ? `### [🔗 Jump to ${isDefense ? 'Defense Message 🛡️' : 'Crown Message 👑'}](${crownUrl})`
                            : '- Public response could not be published; the result is saved.')
                    )
                    .setColor(isDefense ? 0x9b59b6 : this.pvpServerColor)
                    .setThumbnail(newKing.displayAvatarURL())
                    .setFooter({ text: `PvP King Logs • ${this.pvpServerName}`, iconURL: 'attachment://cc_logo.webp' })
                    .setTimestamp();

                if (!isDefense) {
                    crownEmbedLog.addFields(
                        { name: 'Former King', value: oldKingTag, inline: true },
                        { name: 'New King', value: `👑\u2002<@${newKing.id}>\u2002👑`, inline: true }
                    );
                }

                await sendStep('crown audit log', logChannel, () => ({ embeds: [crownEmbedLog], files: [attachment] }));
            }

            // Log to History Thread
            await attempt('history thread entry', async () => {
                const historyThread = await guild.channels.fetch(this.historyThreadID);
                if (!(historyThread instanceof ThreadChannel)) {
                    throw Object.assign(new Error('PvP history thread is unavailable.'), { code: 'PVP_HISTORY_UNAVAILABLE' });
                }

                const crownEmbedEntry = new EmbedBuilder()
                    .setDescription(crownHeadline(newKing.id, isDefense, this.pvpServerEmoji))
                    .addFields(
                        { name: `🔥\u2002Current Win Streak: ${streak}`, value: '\u2002', inline: true },
                        { name: `🏆\u2002Total Wins: ${totalWins}`, value: `\u2002`, inline: true },
                    )
                    .setColor(isDefense ? 0x9b59b6 : this.pvpServerColor)
                    .setThumbnail(newKing.displayAvatarURL())
                    .setFooter({ text: `PvP King System • ${this.pvpServerName}`, iconURL: 'attachment://cc_logo.webp' })
                    // Match history to the saved event even if Discord updates took time.
                    .setTimestamp(new Date(crown.createdAt));

                await job.send('history thread entry', historyThread, () => ({
                    embeds: [crownEmbedEntry],
                    files: [attachment]
                }));
            });
            if (failedUpdates.length && job.live) {
                await interaction.editReply({
                    content: `### ⚠️ The PvP result is saved, but some Discord updates failed (${failedUpdates.join(', ')}).\n`
                        + 'Do not run `/pvp_crown` again for this battle. Officers should check the King roles and `/pvp_history`.'
                }).catch(() => {});
            }
            setInteractionContext(interaction, { phase: failedUpdates.length ? 'saved with Discord update failures' : 'complete' });
        } catch (err) {
            if (!job.live) throw err;
            if (crownSaved && temporaryFailure(err)) {
                const notice = { content: '### ⚠️ The PvP result is saved, but Discord did not accept all of its updates.\n'
                    + 'The bot repeats them automatically, so do not run `/pvp_crown` again for this battle.' };
                // The repetition replaces the loading message, but it would not remove the notice from a published crown.
                await ('public crown response' in job.data.done ? interaction.followUp({ ...notice, flags: MessageFlags.Ephemeral })
                    : interaction.editReply(notice)).catch(() => {});
                throw err;
            }
            console.error(`[CC LOG] PvP crown failed; ${crownSaved ? 'the crown is saved' : 'save status is uncertain'}:`, {
                interactionId: interaction.id, code: interactionErrorCode(err)
            });
            const message = crownSaved
                ? '### ⚠️ The PvP result is saved, but Discord updates were incomplete. Do not run `/pvp_crown` again for this battle. Officers should check the King roles and `/pvp_history`.'
                : '### ⚠️ Could not confirm that the PvP result was saved. Check `/pvp_history` before retrying.';
            if (interaction.replied || interaction.deferred) {
                return interaction.editReply({ content: message });
            }
            return interaction.reply({ content: message, flags: MessageFlags.Ephemeral });
        }
    }
}

module.exports = wrapPvpServerCommand(PvpCrownKing);
