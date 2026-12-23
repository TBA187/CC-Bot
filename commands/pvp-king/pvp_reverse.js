// Reverses the latest confirmed crown event after an Officer reviews the affected King.
const { wrapPvpServerCommand } = require('./utils/pvpServers.js');
const { SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, RESTJSONErrorCodes } = require('discord.js');
const { getLogChannel, requireAnyRole, resultPending, RESULT_PENDING, stopIfOnCooldown } = require('./utils/pvpHelper.js');
const { utcEventDate } = require('./utils/pvpEvent.js');
const { findCrownHistoryMessage } = require('./utils/pvpHistoryMessages.js');
const { availableGuild, temporaryFailure } = require('../../utils/networkErrors.js');
const { savedJobsOf } = require('../../utils/savedJobs.js');

class PvpReverse {

    constructor(config) {
        this.pvpServerName = config.pvpServerName;
        this.pvpServerEmoji = config.pvpServerEmoji;
        this.pvpServerColor = config.pvpServerColor;
        this.name = "pvp_reverse";
        this.db = config.pvpKingStorage || config.db;
        this.leaderRoleID = config.leaderRoleID;
        this.adminRoleID = config.adminRoleID;
        this.officerRoleID = config.officerRoleID;
        this.pvpKingRoleID = config.pvpKingRoleID;
        this.logChannelID = config.logChannelID;
        this.historyThreadID = config.historyThreadID;
        this.pvpKingChannelID = config.pvpKingChannelID;
        this.ownerID = config.ownerID;
        this.client = config.client;
        this.onCooldown = config.onCooldown;
        this.runningWork = config.runningWork;
        this.guildId = config.guildId;
        this.jobs = savedJobsOf(config);
        this.pvpServer = config.pvpServer;
        this.jobKind = `reversal_${config.pvpServer}`;
        this.jobs.register(this.jobKind, job => this.runReversal(job));

        this.data = new SlashCommandBuilder()
            .setName('pvp_reverse')
            .setDescription('Reverse the last PvP Crown and restore the previous king with correct data (Officers only)');
    }

    async execute(interaction) {
        if (await stopIfOnCooldown(interaction, this.onCooldown, 'currentking', 2)) return;

        // Check if user has Officer Role
        const allowedRoles = [this.leaderRoleID, this.adminRoleID, this.officerRoleID];
        if (!await requireAnyRole(interaction, allowedRoles)) return;

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        try {
            console.log("------------------------------------------");
            console.log('"/pvp_reverse" command used!');

            const { guild } = interaction;
            const logChannel = getLogChannel(guild, this.logChannelID);

            // 1) Get the last Crowned PvP King
            let wrongKing = await this.db.latestHistory();

            if (!wrongKing) {
                return interaction.editReply('### ⚠️ No PvP crown history found to reverse.');
            }

            console.log('Wrong King: ', wrongKing);

            // 2) Get the previous King BEFORE wrong crown
            let prevKing = await this.db.latestHistory(1);
            console.log('Previous King: ', prevKing);

            // 3) Send confirmation message with buttons
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('confirm_reverse')
                    .setLabel('✅ Confirm')
                    .setStyle(ButtonStyle.Success),
                new ButtonBuilder()
                    .setCustomId('cancel_reverse')
                    .setLabel('❌ Cancel')
                    .setStyle(ButtonStyle.Danger)
            );

            let prevKingTag = prevKing?.king_id ? `(<@${prevKing.king_id}>)` : '';
            let type = 'Crown 👑';
            let typeTxt = 'Crowned:';
            let reverseWarningTxt = 'This will restore the Crown back to the previous PvP King';
            if (prevKing?.king_id == wrongKing.king_id) {
                type = 'Defense 🛡️';
                typeTxt = 'Defended Crown:';
                reverseWarningTxt = 'This will undo the PvP stats for the Throne defender';
            }

            const last_crowned_time = wrongKing.created_at
                ? `<t:${Math.floor(new Date(wrongKing.created_at).getTime() / 1000)}:F>`
                : '*Error loading time!*';

            // Live countdown timer
            const now = Math.floor(Date.now() / 1000);
            const countdownSeconds = 60; // 1 min
            const endTime = now + countdownSeconds;

            const message = await interaction.editReply({
                content: `# ⚠️  Warning — ${this.pvpServerName} ${this.pvpServerEmoji}\n## Are you sure you want to reverse the last PvP Crown event of <@${wrongKing.king_id}> in ${this.pvpServerName}?\n` +
                    `- **Event Type:** ${type}\n` +
                    `- **${typeTxt}** ${last_crowned_time}\n` +
                    `### ℹ️  ${reverseWarningTxt} ${prevKingTag} and update the database accordingly!\n` +
                    `_ _\n⏳ Bot will auto decline the request in **<t:${endTime}:R>** for security purposes!`,
                components: [row]
            });

            // 4) Create a collector to handle button interaction
            const filter = i => i.user.id === interaction.user.id;
            const collector = message.createMessageComponentCollector({ filter, time: 60000, max: 1 }); // 1 min
            this.runningWork?.follow(collector);

            collector.on('collect', async i => {
                try {
                    if (i.customId === 'confirm_reverse') {
                        // Permissions can change while the confirmation is open.
                        if (!await requireAnyRole(i, allowedRoles)) return;
                        if (resultPending(this.jobs, this.pvpServer)) {
                            await i.update({ content: RESULT_PENDING, components: [] });
                            return;
                        }
                        await i.update({ content: `🔄 Reversing PvP Crown of wrong King: **${wrongKing.king_name}...**`, components: [] });

                        const plain = history => (history ? { ...history, created_at: utcEventDate(history.created_at).toISOString() } : null);
                        await this.jobs.start(this.jobKind, 'latest', { wrongKing: plain(wrongKing), prevKing: plain(prevKing),
                            officerName: interaction.user.displayName, officerUsername: interaction.user.username }, { interaction });
                    } else if (i.customId === 'cancel_reverse') {
                        await i.update({ content: '### ❌  PvP Crown reversal canceled!', components: [] });

                        console.log("User canceled PvP Crown reversal!");
                        console.log("------------------------------------------");
                    }
                } catch (error) {
                    // runReversal reports its own failures, and a lost connection only delays its open steps.
                    if (!temporaryFailure(error)) console.warn('[CC LOG] PvP reversal control failed:', error.code || error.name);
                }
            });

            collector.on('end', collected => {
                if (!collected.size) {
                    interaction.editReply({ content: '### ⌛  PvP Crown reversal timed out *(1 minute)* and has been automatically canceled!\n- You can try again.', components: [] }).catch(() => {});

                    console.log("PvP Crown reversal timed out!");
                    console.log("------------------------------------------");
                }
            });
        } catch (err) {
            console.error(err);
            return interaction.editReply('### ⚠️ Failed to reverse the last PvP crown! Try again.');
        }

    }

    // The ID under which a crown can still be reversed, or null if it is already gone.
    async reversibleId(crown) {
        // A crown that was saved during a MySQL outage can get another ID, but it keeps its event ID.
        const key = crown.sync_event_id ? 'sync_event_id' : 'id';
        for (let offset = 0; ; offset++) {
            const row = await this.db.latestHistory(offset);
            if (!row || utcEventDate(row.created_at) < new Date(crown.created_at)) return null;
            if (row[key] !== crown[key]) continue;
            if (offset) {
                throw Object.assign(new Error(`A newer PvP result was recorded after the interrupted reversal for ${crown.king_id}. Nothing was reversed.`),
                    { code: 'PVP_STALE_REVERSE' });
            }
            return row.id;
        }
    }

    // Reverses a crown and updates Discord. A resumed job continues after the last step that its first run finished.
    async runReversal(job) {
        const { wrongKing, prevKing, officerName, officerUsername } = job.data;
        const guild = job.live?.interaction.guild ?? availableGuild(this.client, this.guildId);
        // Only the officer who confirmed the reversal sees these answers, so a failed one does not stop it.
        const respond = payload => job.live?.interaction.editReply(payload)
            .catch(error => console.warn('[CC LOG] PvP reversal answer failed:', error.code || error.name));
        let reversalSaved = false;
        try {
            const findEntry = async () => {
                const thread = await this.client.channels.fetch(this.historyThreadID);
                if (!thread || !thread.isThread()) throw new Error('PvP history thread is unavailable.');
                const { status, message } = await findCrownHistoryMessage(thread, {
                    history: wrongKing,
                    serverName: this.pvpServerName,
                    botUserId: this.client.user?.id
                });
                return { status, messageId: message?.id };
            };
            // Resolve the entry before reversal can allow another crown with the same stats.
            // Discord lookup failures must not prevent the database reversal, so the lookup is repeated after it.
            let historyEntry = await job.step('history entry lookup', findEntry).catch(() => null);

            try {
                await job.step('reversal', async () => {
                    const expectedHistoryId = job.live ? wrongKing.id : await this.reversibleId(wrongKing);
                    // A kill right after the reversal leaves this step open although the crown is already gone.
                    if (!expectedHistoryId) return;
                    const result = await this.db.reverseLatestCrownEvent({ expectedHistoryId });
                    console.log("1) DELETE wrong King FROM pvp_king_history: ", result.delHistoryRes?.affectedRows ?? 0);
                    console.log("2) UPDATE wrong King in pvp_king_stats: ", result.statsResult?.affectedRows ?? 0);
                    if (result.statsConsoleMsg) console.log(`2) Conditions: ${result.statsConsoleMsg}`);
                    console.log("5) UPDATE pvp_king_cooldowns to remove cooldowns against the wrong King: ", result.resetCooldownResult?.affectedRows ?? 0);
                    console.log("7) UPDATE pvp_king_stats for previous King: ", result.prevKingResult?.affectedRows ?? 0);
                });
            } catch (err) {
                // A resumed reversal looks for the crown first, so it can be repeated after any temporary failure.
                if (!job.live) throw err;
                if (err.code === 'PVP_STALE_REVERSE') {
                    return await respond({
                        content: '### ⚠️ The latest PvP crown changed before this reverse could finish.\n- Nothing was changed. Run `/pvp_reverse` again to review the newest crown event.',
                        components: []
                    });
                }

                console.warn('[CC LOG] PvP reversal save could not be confirmed:', err.code || err.name);
                return await respond({
                    content: '### ⚠️ Could not confirm that the PvP reversal was saved. Check `/pvp_history` before retrying.',
                    components: []
                });
            }
            reversalSaved = true;

            // 7) Update Discord roles
            await job.step('King roles', async () => {
                const kingRole = guild.roles.cache.get(this.pvpKingRoleID);
                if (!kingRole) throw new Error('PvP King role is unavailable.');
                // Keep the current role assigned if restoring the previous King fails.
                if (prevKing) {
                    const newMember = await guild.members.fetch(prevKing.king_id);
                    if (!newMember) throw new Error('Previous PvP King member is unavailable.');
                    await newMember.roles.add(kingRole, `Command /pvp_reverse: restore crown by ${officerUsername}`);
                }
                if (prevKing?.king_id !== wrongKing.king_id) {
                    const wrongMember = await guild.members.fetch(wrongKing.king_id).catch(error => {
                        if (error.code === 10007) return null;
                        throw error;
                    });
                    if (wrongMember) await wrongMember.roles.remove(kingRole, `Command /pvp_reverse: reverse crown by ${officerUsername}`);
                }
            });

            // Delete only the entry identified before the confirmed storage change.
            await job.step('history entry', async () => {
                historyEntry ??= await findEntry();
                if (!historyEntry.messageId) {
                    throw Object.assign(new Error('The crown history entry could not be identified safely.'), {
                        code: 'PVP_HISTORY_UNCONFIRMED', historyStatus: historyEntry.status
                    });
                }
                const thread = await this.client.channels.fetch(this.historyThreadID);
                await thread.messages.delete(historyEntry.messageId).catch(error => { if (error.code !== RESTJSONErrorCodes.UnknownMessage) throw error; });
                console.log('6) Deleted the matching crown message in Discord History Thread!');
            });

            const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
            const heading = `## 🚨  PvP Crown reversed in ${this.pvpServerName} ${this.pvpServerEmoji} (${now})\n`;
            const logChannel = getLogChannel(guild, this.logChannelID);

            // Error handling: If no Previous King found!
            if (!prevKing) {
                console.log("No Previous King found!");

                // Log to Discord Log Channel
                if (logChannel) await job.send('log', logChannel, () => ({
                    content: heading +
                        `- **${officerName}** successfully reversed the last PvP Crown of **<@${wrongKing.king_id}>**\n` +
                        `### ❌ No previous King found to assign the PvP King role!\n` +
                        `### <@${this.ownerID}> - No Members currently have the PvP King role. Assign it manually!\n` +
                        `### ✅  Wrong King Log deleted in <#${this.historyThreadID}>\n` +
                        `### ✅  All stats for the wrong King are restored correctly in the database!`
                }));

                // User feedback message
                return await respond(
                    heading +
                    `- The last PvP Crown of **<@${wrongKing.king_id}>** has been successfully reversed!\n` +
                    `### ❌ However, no previous King found to assign the PvP King role! Assign it manually to a new King with the */pvp_crown* command!\n` +
                    `### ✅ All stats for the wrong King are restored correctly in the database!`
                );
            }

            const last_crowned_time = wrongKing.created_at
                ? `<t:${Math.floor(new Date(wrongKing.created_at).getTime() / 1000)}:F>`
                : '*Error loading time!*';
            const isDefense = prevKing.king_id === wrongKing.king_id;
            const report = heading +
                `- **${officerName} reversed the last PvP Crown event of <@${wrongKing.king_id}>**\n` +
                `- **Event Type:** ${isDefense ? 'Defense 🛡️' : 'Crown 👑'}\n` +
                `- **${isDefense ? 'Defended Crown:' : 'Crowned:'}** ${last_crowned_time}\n` +
                `### ✅  ${isDefense ? `The PvP stats for <@${prevKing.king_id}> has been successfully reverted.`
                    : `The PvP King role has been successfully restored back to <@${prevKing.king_id}>`}\n` +
                `### ✅  Wrong King Log deleted in <#${this.historyThreadID}>\n` +
                `### ✅  All stats are updated correctly in the database!`;

            // Log to Discord Log Channel
            if (logChannel) await job.send('log', logChannel, () => ({ content: report }));

            console.log("✅ PvP Reversal Success!");
            console.log("------------------------------------------");

            // Private executor message
            await respond({
                content: `### ✅  Reversal complete!\n- Check log for more information: <#${this.logChannelID}>`,
                components: []
            });

            // Send new public message to the channel
            const channel = job.live?.interaction.channel ?? guild.channels.cache.get(this.pvpKingChannelID);
            await job.send('public message', channel, () => ({ content: report }));
        } catch (error) {
            const repeated = temporaryFailure(error);
            console.warn('[CC LOG] PvP reversal failed:', error.code || error.name);
            if (!job.live) throw error;
            await respond({
                content: reversalSaved
                    ? '### ⚠️ The reversal is saved, but Discord updates were incomplete. Do not run `/pvp_reverse` again for this event. '
                        + (repeated ? 'The bot repeats them automatically.' : 'Officers should check the King roles and `/pvp_history`.')
                        + (error.code === 'PVP_HISTORY_UNCONFIRMED'
                            ? `\nThe matching crown entry could not be identified safely in <#${this.historyThreadID}>. No history message was deleted; an Officer should check that thread manually.` : '')
                    : '### ⚠️ The reversal could not be completed. Check `/pvp_history` before trying again.',
                components: []
            });
            if (repeated) throw error;
        }
    }
}

module.exports = wrapPvpServerCommand(PvpReverse);
