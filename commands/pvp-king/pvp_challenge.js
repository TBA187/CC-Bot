// Confirms a member's challenge and lets the current King accept or decline it.
const { wrapPvpServerCommand } = require('./utils/pvpServers.js');
const { SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, RESTJSONErrorCodes } = require('discord.js');
const { getServerLogo, getServerBanner, pvpThumnbnail, pvpBannerImage, createPvpFooter, createPvpLogFooter } = require('./utils/pvpAssets.js');
const { formatNowMinute, requirePvpChannel, resolveSinglePvpKing, stopIfOnCooldown } = require('./utils/pvpHelper.js');
const { availableGuild, temporaryFailure } = require('../../utils/networkErrors.js');
const { savedJobsOf } = require('../../utils/savedJobs.js');

// The router reports an unexpected error, but it leaves the controls of a message as they are.
async function removeLoadingButton(interaction) {
    await interaction.editReply({ components: [] }).catch(() => { });
}

// A refused log message must not hide the answer to a challenge. After a temporary failure, the open steps are repeated.
async function sendLog(send) {
    try { await send(); }
    catch (error) {
        if (temporaryFailure(error)) throw error;
        console.warn('[CC LOG] PvP challenge log message failed:', error.code || error.name);
    }
}

class PvpChallengeKing {
    constructor(config) {
        this.pvpServerName = config.pvpServerName;
        this.pvpServerEmoji = config.pvpServerEmoji;
        this.pvpServerColor = config.pvpServerColor;
        this.name = "pvp_challenge";
        this.db = config.pvpKingStorage || config.db;
        this.pvpKingRoleID = config.pvpKingRoleID;
        this.logChannelID = config.logChannelID;
        this.pvpKingChannelID = config.pvpKingChannelID;
        this.ownerID = config.ownerID;
        //this.activeChallenge = null;
        this.challengeTimeouts = config.challengeTimeouts;
        this.challengeText = config.pvpChallengeText;
        this.pvpServer = config.pvpServer;
        this.onCooldown = config.onCooldown;
        this.pendingResponses = new Set();
        this.client = config.client;
        this.guildId = config.guildId;
        this.jobs = savedJobsOf(config);
        this.jobKind = `challenge_${config.pvpServer}`;
        this.jobs.register(this.jobKind, async job => {
            try { return await this.runResponse(job); }
            catch (error) {
                // No other attempt follows, so nothing else would remove the loading button.
                if (!temporaryFailure(error)) await this.editRequest(job, { components: [] }).catch(() => { });
                throw error;
            }
        });

        this.data = new SlashCommandBuilder()
            .setName('pvp_challenge')
            .setDescription('Challenge the current PvP King');
    }

    async execute(interaction) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if (await stopIfOnCooldown(interaction, this.onCooldown, 'currentking', 2)) return;

        if (!await requirePvpChannel(interaction, this.pvpKingChannelID, 'pvp_challenge')) return;
        
        // Auto-clear stale lock (15 minutes - Discord Limitation)
        //if (activeChallenge && Date.now() - activeChallenge.startedAt > 900000) {
        //   activeChallenge = null;
        //}

        //if (activeChallenge) {
        //    return interaction.editReply({ content: '⚔️ A PvP challenge is already active. Please wait until it finishes.' });
        //}

        try {
            const now = formatNowMinute();
            const kingCheck = await resolveSinglePvpKing(interaction, {
                pvpKingRoleID: this.pvpKingRoleID,
                logChannelID: this.logChannelID,
                ownerID: this.ownerID,
                now,
                contextLabel: '/pvp_challenge',
                missingRoleLog: `**🚨 <@${this.ownerID}> — No PvP King Role found!**\n- This needs to be fixed asap! (${now})`,
                missingRoleReply: '### ❌ PvP King Role not found! Officers have been notified and will resolve the issue as soon as possible.',
                noKingReply: '### ⚠️ No PvP King found. Officers have been notified and will resolve the issue as soon as possible.',
                multipleKingsLog: kings => `### 🚨 <@${this.ownerID}> — A user tried to challenge the PvP King but failed.\n- **Error:** Multiple PvP Kings detected **(${kings.size})** — (${now})`,
                multipleKingsReply: kings => `### ⚠️ There are currently: "${kings.size}" PvP Kings. This must be fixed before challenges can proceed.\n- **Officers have been notified and will resolve the issue as soon as possible.**`
            });
            if (!kingCheck.ok) return;

            const currentKing = kingCheck.currentKing;

            if (interaction.user.id === currentKing.id) {
                return interaction.editReply({
                    content: '### ❌ You cannot challenge yourself!'
                });
            }

            try {
                // Check if challenger has a cooldown (48 hours)
                const cooldown = await this.db.getCooldown(interaction.user.id);
                const lastChallengeKing_id = cooldown?.king_id;
                const lastChallenge = cooldown?.last_challenge;
                if (lastChallenge && lastChallengeKing_id === currentKing.id) {
                    const lastChallengeDate = new Date(lastChallenge + 'Z'); // Z = UTC
                    const now = new Date();
                    const diffMs = now - lastChallengeDate;
                    const cooldownMs = 48 * 60 * 60 * 1000; // (48 hours)
                    const nextChallenge = lastChallengeDate.getTime() + cooldownMs;

                    if (diffMs < cooldownMs) {
                        // Still on cooldown
                        const remainingMs = cooldownMs - diffMs;
                        const hours = Math.floor(remainingMs / (1000 * 60 * 60));
                        const minutes = Math.floor((remainingMs % (1000 * 60 * 60)) / (1000 * 60));
                        const unixTime = Math.floor(nextChallenge / 1000);
                        const cooldownEmbed = new EmbedBuilder()
                            .setColor(this.pvpServerColor)
                            .setTitle(`⏳ PvP King Challenge Cooldown Active! — ${this.pvpServerName}`)
                            .setThumbnail(currentKing.displayAvatarURL({ size: 256 }))
                            .setDescription(
                                `### You are still on cooldown against <@${currentKing.id}>\n` +
                                `- Please wait **${hours}h ${minutes}m (<t:${unixTime}:F>)**\n` +
                                `- You can challenge again <t:${unixTime}:R>\n` +
                                `### 🔔 Notification Tip\n` +
                                `- Enable notifications with the \`/pvp_cooldown\` command to get pinged when your cooldown expires!`
                            )
                            .setFooter(createPvpFooter(this.pvpServerName))
                            .setTimestamp();

                        return interaction.editReply({
                            embeds: [cooldownEmbed],
                            files: [getServerLogo()]
                        });
                    }
                }
            } catch (err) {
                console.error(err);
                return interaction.editReply({
                    content: err.code === 'PVP_DATABASE_UNAVAILABLE'
                        ? '### ⚠️ Database is currently unavailable. Please try again later.'
                        : '### ⚠️  Something went wrong. Please try again.'
                });
            }

            //activeChallenge = {
            //    challengerId: interaction.user.id,
            //    kingId: currentKing.id,
            //    startedAt: Date.now()
            //};

            // Confirmation buttons (only visible to challenger)
            const confirmRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`pvp_confirm_yes_${currentKing.id}_${interaction.user.id}`)
                    .setLabel('Yes!')
                    .setStyle(ButtonStyle.Success),

                new ButtonBuilder()
                    .setCustomId(`pvp_confirm_no_${currentKing.id}_${interaction.user.id}`)
                    .setLabel('No!')
                    .setStyle(ButtonStyle.Danger)
            );

            await interaction.editReply({
                content: `## ⚔️  Do you want to challenge the PvP King in ${this.pvpServerName} for the throne?  ${this.pvpServerEmoji}\n- Current PvP King: **👑 <@${currentKing.id}> 👑**\n` +
                    `-# When the PvP King accepts your challenge, you will receive a **48-hour cooldown** before you can challenge **${currentKing.displayName}** again.\n` +
                    `-# If a new PvP King is crowned, the cooldown will reset and you may challenge the new King immediately.\n` +
                    'Read the **PvP King Rules** by using the `/pvp_rules` command.',
                components: [confirmRow]
            });

            // Auto-expire the confirmation buttons after 60 seconds
            if (this.challengeTimeouts.has(interaction.user.id)) {
                clearTimeout(this.challengeTimeouts.get(interaction.user.id));
            }

            const timeout = setTimeout(async () => {
                try {
                    console.log(`Challenge timeout for: ${interaction.user.displayName}`);

                    await interaction.editReply({
                        content: "### ⌛ Challenge request auto expired after 1 minute!\n- You can use the **/pvp_challenge** command again to challenge the PvP King.",
                        components: []
                    });

                } catch { }

                this.challengeTimeouts.delete(interaction.user.id);

            }, 60000);

            this.challengeTimeouts.set(interaction.user.id, timeout);

        } catch (err) {
            console.error(err);
            return interaction.editReply({ content: '### ⚠️ Error executing command.' });
        }
    }

    isCurrentKing(guild, member) {
        const kings = guild.roles.cache.get(this.pvpKingRoleID)?.members;
        return Boolean(member && kings?.size === 1 && kings.first().id === member.id);
    }

    async handleButton(interaction) {
        const parts = String(interaction.customId || '').split('_');
        const [, action, kingId, challengerId] = parts;
        if (parts.length !== 4 || !['accept', 'decline'].includes(action)
            || interaction.user.id !== kingId) return this.handleChallengeButton(interaction);

        const key = `${kingId}:${challengerId}`;
        if (this.pendingResponses.has(key)) {
            await interaction.reply({ content: '### ⏳ This challenge response is already being processed.', flags: MessageFlags.Ephemeral });
            return true;
        }
        // Disabling a button does not stop a second interaction already in flight.
        this.pendingResponses.add(key);
        try {
            return await this.handleChallengeButton(interaction);
        } finally {
            this.pendingResponses.delete(key);
        }
    }

    async handleChallengeButton(interaction) {
        if (!interaction.customId.startsWith("pvp_")) return false;

        const { guild } = interaction;
        const logChannel = guild.channels.cache.get(this.logChannelID);
        if (!logChannel) {
            console.log(' - WARNING: Log channel not found! Channel ID: ' + this.logChannelID);
        }

        // Challenger confirmation buttons: pvp_confirm_yes / pvp_confirm_no
        if (interaction.customId.startsWith('pvp_confirm_')) {
            const parts = interaction.customId.split('_');
            if (parts.length !== 5) return false;

            const [, , action, kingId, challengerId] = parts;

            // Only the challenger can press
            if (interaction.user.id !== challengerId) {
                return interaction.reply({ content: "### ❌  This confirmation isn't for you!", flags: MessageFlags.Ephemeral });
            }

            // Acknowledge before fetching members or publishing the challenge.
            const challengerLoadingRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('pvp_challenger_loading')
                    .setLabel('Summoning the King...')
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(true)
            );

            await interaction.update({ components: [challengerLoadingRow] });

            const timeout = this.challengeTimeouts.get(challengerId);
            if (timeout) {
                // Cancel the PvP challenge timeout!
                clearTimeout(timeout);
                this.challengeTimeouts.delete(challengerId);
            }

            if (action === 'no') {
                console.log(`Challenger canceled PvP King challenge: ${interaction.user.displayName} against ${kingId}`);
                return interaction.editReply({
                    content: "### ❌  Challenge canceled.",
                    components: []
                });
            }

            if (action === 'yes') {
                const currentKing = await interaction.guild.members.fetch(kingId).catch(() => null);
                if (!this.isCurrentKing(guild, currentKing)) {
                    return interaction.editReply({
                        content: "### ❌  The PvP King has changed. Use `/pvp_challenge` again.",
                        components: []
                    });
                }

                // Create Accept/Decline Buttons for the PvP King
                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`pvp_accept_${kingId}_${challengerId}`)
                        .setLabel('Accept')
                        .setStyle(ButtonStyle.Success),

                    new ButtonBuilder()
                        .setCustomId(`pvp_decline_${kingId}_${challengerId}`)
                        .setLabel('Decline')
                        .setStyle(ButtonStyle.Danger)
                );

                try {
                    // Send public challenge message
                    await interaction.channel.send({
                        content:
                            `## <@&${this.pvpKingRoleID}> has been challenged in ${this.pvpServerName} ${this.pvpServerEmoji}\n\n` +
                            `**🏆 <@${kingId}>**, do you accept the challenge from <@${challengerId}>?\n` +
                            `-# When the PvP King accepts the challenge, a **48 hours cooldown** will be applied to the challenger.\n-# When a new King is Crowned, all active cooldowns will reset and the New King may be challenged immediately!`,
                        components: [row]
                    });
                } catch (error) {
                    await removeLoadingButton(interaction);
                    throw error;
                }

                return interaction.editReply({
                    content: "### ⚔️  Challenge sent!  ⚔️",
                    components: []
                });
            }

            return;
        }

        const parts = interaction.customId.split('_');
        if (parts.length !== 4) return;

        const [type, action, kingId, challengerId] = parts;
        const actionType = `${type}_${action}`;
        if (!['pvp_accept', 'pvp_decline'].includes(actionType)) return;

        // Only the King can press buttons
        if (interaction.user.id !== kingId) {
            return interaction.reply({
                content: "### ❌ Not for you! Only the PvP King can press the buttons.",
                flags: MessageFlags.Ephemeral
            });
        }

        // Acknowledge before fetching members or saving the response.
        const kingLoadingRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('pvp_king_loading')
                .setLabel('Processing response...')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(true)
        );

        await interaction.update({ components: [kingLoadingRow] });
        try {
            await this.jobs.start(this.jobKind, interaction.message.id, { actionType, kingId, challengerId,
                content: interaction.message.content }, { interaction });
        } catch (error) {
            // The bot repeats what a lost connection prevented.
            if (!temporaryFailure(error)) throw error;
        }
        return true;
    }

    // Changes the message with the King's buttons, through their click or, for a resumed job, through the channel.
    async editRequest(job, payload) {
        if (job.live) return job.live.interaction.editReply(payload);
        return availableGuild(this.client, this.guildId).channels.cache.get(this.pvpKingChannelID).messages.edit(job.name, payload)
            .catch(error => { if (error.code !== RESTJSONErrorCodes.UnknownMessage) throw error; });
    }

    // Carries out the King's answer to a challenge. A resumed job continues after the last step that its first run finished.
    async runResponse(job) {
        const { actionType, kingId, challengerId, content: challengeContent, startedAt } = job.data;
        const guild = job.live?.interaction.guild ?? availableGuild(this.client, this.guildId);
        const channel = job.live?.interaction.channel ?? guild.channels.cache.get(this.pvpKingChannelID);
        const logChannel = guild.channels.cache.get(this.logChannelID);
        const editRequest = payload => this.editRequest(job, payload);
        // Without the King's connection to Discord, their answer stays saved.
        const member = id => guild.members.fetch(id).catch(error => { if (temporaryFailure(error)) throw error; return null; });
        const currentKing = await member(kingId);
        const challenger = await member(challengerId);
        const unixNow = Math.floor(startedAt / 1000);

        if (!currentKing || !challenger) {
            const errorMsg = !currentKing && !challenger
                ? 'Both PvP King and Challenger not found!'
                : !currentKing
                    ? 'PvP King not found!'
                    : !challenger
                        ? 'Challenger not found!'
                        : '';

            // Log to Discord Log Channel
            if (logChannel) {
                await sendLog(() => logChannel.send(`** ❌ Error:** ${errorMsg}\n- Current King ID: ${kingId}\n- Challenger ID: ${challengerId}`));
            }

            return editRequest({ content: `** ❌ Error:** ${errorMsg}`, components: [] });
        }

        if (!this.isCurrentKing(guild, currentKing)) {
            return editRequest({
                content: '### ❌  The PvP King has changed. Use `/pvp_challenge` again.',
                components: []
            });
        }

        if (actionType === 'pvp_accept') {
            //activeChallenge = null;
            let cooldownSaved = false;
            try {
                const accepted = await job.step('cooldown', async () => {
                    const cooldown = await this.db.getCooldown(challengerId);
                    const lastChallenge = cooldown?.last_challenge
                        ? new Date(`${cooldown.last_challenge}Z`).getTime() : NaN;
                    if (String(cooldown?.king_id) === kingId && Date.now() - lastChallenge < 48 * 60 * 60 * 1000) {
                        // A kill can come right after this answer saved the cooldown. Stored times have no milliseconds.
                        return !job.live && lastChallenge >= startedAt - 1000;
                    }
                    await this.db.upsertChallengeCooldown(challengerId, challenger.displayName, kingId, currentKing.displayName);
                    return true;
                });
                if (!accepted) {
                    await editRequest({
                        content: '### ⏳ This challenger already has an active cooldown against the current PvP King. This request cannot be accepted again.',
                        components: []
                    });
                    return true;
                }
                cooldownSaved = true;

                const createAcceptEmbed = () => new EmbedBuilder()
                    .setTitle('<:dark_murkrow:1565243892255694908>\u2002The Crows Are Watching\u2002<:dark_murkrow:1565243892255694908>')
                    .setDescription(`${this.challengeText.next(this.pvpServer)}\n\u200B`)
                    .setColor(this.pvpServerColor)
                    .addFields(
                        { name: '👑 PvP King', value: `<@${kingId}>`, inline: true },
                        { name: '🗡️ Challenger', value: `<@${challengerId}>`, inline: true }
                        // { name: '📅 🌑 Time of Reckoning', value: `<t:${unixNow}:F>` }
                    )
                    .setThumbnail(currentKing.displayAvatarURL())
                    .setImage(pvpBannerImage)
                    .setFooter(createPvpFooter(this.pvpServerName))
                    .setTimestamp();

                // The answered challenge message links to this announcement, so the announcement is sent first.
                const newMessageUrl = await job.send('announcement', channel, () => ({
                    content: `### ⚔️  The PvP King in ${this.pvpServerName} (${currentKing.displayName}) accepted a challenge from <@${challengerId}>  ${this.pvpServerEmoji}`,
                    embeds: [createAcceptEmbed()],
                    files: [getServerBanner(), getServerLogo()],
                    // A nickname can contain the mention of everyone or of a role.
                    allowedMentions: { users: [challengerId] }
                }));

                // Edit the OLD message and include the link to the NEW one
                await editRequest({
                    content: `~~${challengeContent}~~\n### ✅ Challenge Accepted: <t:${unixNow}:F>\n🔗 **[Jump to Challenge Message](${newMessageUrl})**`,
                    components: []
                });

                // Log to Discord Log Channel
                if (logChannel) {
                    const logEmbed = new EmbedBuilder()
                        // .setTitle('🏆\u2002PvP King Challenge Accepted!\u2002🏆')
                        .setDescription(
                            `### 🏆\u2002The PvP King in ${this.pvpServerName} accepted a challenge!\u2002🏆\n` +
                            `**Post-Battle Instructions:**\n` +
                            `-# Once the PvP King battle ends, make sure to check the posted screenshot, or ask the PvP King / Challenger to post a screenshot in <#${this.pvpKingChannelID}>\n` +
                            `### ⚠️\u2002There can be 2 scenarios:\n` +
                            `- **👑\u2002If the challenger wins:**\n   - Use \`/pvp_crown\` targeting <@${challengerId}>\n` +
                            `- **🛡️\u2002If the King defends:**\n   - Use \`/pvp_crown\` targeting <@${kingId}> to log the winning streak 🔥\n` +
                            `### 🔗\u2002Message Link:\u2002[Jump to Acceptance Message](${newMessageUrl})\n`
                        )
                        .setColor(this.pvpServerColor)
                        .addFields(
                            { name: '👑 PvP King', value: `<@${kingId}>`, inline: true },
                            { name: '🗡️ Challenger', value: `<@${challengerId}>`, inline: true }
                            // { name: '📅 Time of Acceptance', value: `<t:${unixNow}:F>`, inline: true },
                        )
                        .setThumbnail(pvpThumnbnail)
                        .setFooter(createPvpLogFooter(this.pvpServerName))
                        .setTimestamp();

                    await sendLog(() => job.send('log', logChannel, () => ({ embeds: [logEmbed], files: [getServerLogo()] })));
                }
            } catch (error) {
                console.warn('[CC LOG] PvP challenge acceptance failed:', error.code || error.name);
                // The job stays open and continues with the failed steps.
                if (cooldownSaved && temporaryFailure(error)) throw error;
                await editRequest({
                    content: cooldownSaved
                        ? '### ⚠️ The challenge was accepted and its cooldown is saved, but some Discord updates failed. Officers should check the challenge messages; do not accept this request again.'
                        : '### ⚠️ Could not confirm that the challenge cooldown was saved. Check `/pvp_cooldown` before trying again.',
                    components: []
                });
            }
        } else if (actionType === 'pvp_decline') {
            //activeChallenge = null;
            const declineEmbed = new EmbedBuilder()
                .setTitle(`❌\u2002PvP King Challenge Declined! — ${this.pvpServerName}`)
                .setDescription(`### <@${kingId}>, please state your reason for declining`)
                .setColor(this.pvpServerColor)
                .addFields(
                    { name: '👑 PvP King', value: `<@${kingId}>`, inline: true },
                    { name: '🗡️ Challenger', value: `<@${challengerId}>`, inline: true }
                )
                .setThumbnail(currentKing.displayAvatarURL())
                .setFooter(createPvpFooter(this.pvpServerName))
                .setTimestamp();

            const newMessageUrl = await job.send('announcement', channel, () => ({
                content: `### The PvP King in ${this.pvpServerName} declined the challenge from <@${challengerId}>`,
                embeds: [declineEmbed],
                files: [getServerLogo()]
            }));

            await editRequest({
                content: `~~${challengeContent}~~\n### ❌ Challenge Declined: <t:${unixNow}:F>\n**🔗 [Jump to Decline Message](${newMessageUrl})**`,
                components: []
            });

            if (logChannel) {
                const declineLogEmbed = new EmbedBuilder()
                    .setTitle(`❌\u2002PvP King Challenge Declined! — ${this.pvpServerName}`)
                    .setDescription(`### The PvP King in ${this.pvpServerName} declined a challenge!\n**🔗 [Jump to Decline Message](${newMessageUrl})**`)
                    .setColor(this.pvpServerColor)
                    .addFields(
                        { name: '👑 PvP King', value: `<@${kingId}>`, inline: true },
                        { name: '🗡️ Challenger', value: `<@${challengerId}>`, inline: true }
                    )
                    .setThumbnail(pvpThumnbnail)
                    .setFooter(createPvpLogFooter(this.pvpServerName))
                    .setTimestamp();

                await sendLog(() => job.send('log', logChannel, () => ({ embeds: [declineLogEmbed], files: [getServerLogo()] })));
            }
        }
        return true;
    }
}

module.exports = wrapPvpServerCommand(PvpChallengeKing);
