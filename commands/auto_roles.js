// Publish and refresh role panels and route their interactive controls.
const {
    ChannelType,
    MessageFlags,
    SlashCommandBuilder
} = require('discord.js');

const {
    autoRolePanelAutocomplete,
    findAutoRolePanel,
    handleAutoRoleButton,
    handleAutoRoleModal,
    handleAutoRoleSelect,
    sendAutoRolePanel,
    updateAutoRolePanel
} = require('../events/auto_roles');
const { failureLabel, isDiscordApiError, temporaryFailure } = require('../utils/networkErrors.js');

const AUTO_ROLE_CUSTOM_ID = /^cc:auto_roles:/u;

function logPanelFailure(action, error) {
    if (temporaryFailure(error)) {
        // console.log raises no staff alert; a lasting outage raises its own connection alert.
        console.log(`[CC LOG] Auto-role panel ${action} failed because of a temporary connection problem:`, failureLabel(error));
    } else {
        console.error(`[CC LOG] Auto-role panel ${action} error:`, error);
    }
}

// Unknown Message, or an ID that Discord rejects as invalid.
function missingMessage(error) {
    const code = Number(error?.code ?? error?.rawError?.code);
    return code === 10008 || code === 50035;
}

function customIds(components = []) {
    return components.flatMap(component => [
        ...(component.customId ? [component.customId] : []),
        ...customIds(component.components),
        ...(component.accessory?.customId ? [component.accessory.customId] : [])
    ]);
}

// Every panel mode posts at least one auto-role control, so any other bot message (logs, announcements,
// giveaways, auctions) is never replaced by a mistyped message ID.
function isAutoRolePanel(message) {
    return customIds(message.components).some(id => AUTO_ROLE_CUSTOM_ID.test(id));
}

class AutoRoles {
    constructor(config) {
        this.name = 'auto_roles_send';
        this.config = config;
        this.adminRoleID = config.adminRoleID;
        this.serverSettings = config.scoutServerSettings || null;

        this.data = [
            // =========================================================
            // SEND NEW AUTO ROLE PANEL
            // =========================================================
            new SlashCommandBuilder()
                .setName('auto_roles_send')
                .setDescription('Send one of the configured auto-role panels.')
                .addStringOption(o =>
                    o.setName('panel')
                        .setDescription('Auto-role panel to send.')
                        .setRequired(true)
                        .setAutocomplete(true)
                )
                .addChannelOption(o =>
                    o.setName('channel')
                        .setDescription('Channel to post the selected auto-role panel in. If omitted, the panel default channel is used.')
                        .setRequired(false)
                        .addChannelTypes(ChannelType.GuildText)
                ),

            // =========================================================
            // UPDATE EXISTING AUTO ROLE PANEL
            // =========================================================
            new SlashCommandBuilder()
                .setName('auto_roles_update')
                .setDescription('Update an existing auto-role panel from the current config file.')
                .addStringOption(o =>
                    o.setName('panel')
                        .setDescription('Select the auto-role panel to update.')
                        .setRequired(true)
                        .setAutocomplete(true)
                )
                .addChannelOption(o =>
                    o.setName('channel')
                        .setDescription('Channel containing the existing auto-role panel.')
                        .setRequired(true)
                        .addChannelTypes(ChannelType.GuildText)
                )
                .addStringOption(o =>
                    o.setName('message_id')
                        .setDescription('Message ID of the existing auto-role panel.')
                        .setRequired(true)
                )
        ];
    }

    isAdminMember(member) {
        if (!member?.roles?.cache) {
            return false;
        }

        return member.roles.cache.some(role => role.id === this.adminRoleID);
    }

    async execute(interaction) {
        if (!this.isAdminMember(interaction.member)) {
            await interaction.reply({
                content: 'Only admins can use this command.',
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        // =========================================================
        // UPDATE EXISTING AUTO ROLE PANEL
        // =========================================================
        if (interaction.commandName === 'auto_roles_update') {
            return this.executeUpdate(interaction);
        }

        const panel = interaction.options.getString('panel', true);
        const selectedPanel = findAutoRolePanel(panel);
        if (selectedPanel === null) {
            await interaction.reply({
                content: 'Auto-role panel not found! Please pick one from the autocomplete list.',
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        if (!selectedPanel.active) {
            await interaction.reply({
                content: `**${selectedPanel.name}** is currently inactive and cannot be sent.`,
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        // Default channels may need a REST fetch. Accept the command before
        // that request so it cannot consume Discord's initial response window.
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        let targetChannel = interaction.options.getChannel('channel');
        if (targetChannel === null && selectedPanel.defaultChannelId !== null) {
            const fetchedChannel = interaction.client.channels.cache.get(selectedPanel.defaultChannelId)
                ?? await interaction.client.channels.fetch(selectedPanel.defaultChannelId).catch(() => null);

            if (fetchedChannel?.type === ChannelType.GuildText) {
                targetChannel = fetchedChannel;
            }
        }

        if (targetChannel === null) {
            await interaction.editReply({
                content: 'Please choose a channel, or set `AUTO_ROLES_CHANNEL_ID` inside `events/auto_roles.js` for this panel.'
            });
            return;
        }

        try {
            const message = await sendAutoRolePanel(targetChannel, selectedPanel);
            await interaction.editReply(
                `Sent **${selectedPanel.name}** in ${targetChannel}.\n` +
                `Message ID: \`${message.id}\``
            );
        } catch (err) {
            if (err?.code === 'ENOENT') {
                await interaction.editReply(`Could not find \`${selectedPanel.imagePath}\``);
                return;
            }

            if (err?.code === 50013 || Number(err?.status) === 403) {
                await interaction.editReply('No permissions to send the auto-role panel in this channel.');
                return;
            }

            logPanelFailure('send', err);
            await interaction.editReply(isDiscordApiError(err)
                ? 'Discord returned an error while sending the auto-role panel. Please try again.'
                : 'The auto-role panel could not be sent. Please try again.');
        }
    }

    async executeUpdate(interaction) {
        const panel = interaction.options.getString('panel', true);
        const selectedPanel = findAutoRolePanel(panel);

        if (selectedPanel === null) {
            await interaction.reply({
                content: 'Auto-role panel not found! Please pick one from the autocomplete list.',
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        if (!selectedPanel.active) {
            await interaction.reply({
                content: `**${selectedPanel.name}** is currently inactive and cannot be updated.`,
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        const targetChannel = interaction.options.getChannel('channel', true);
        const messageId = interaction.options.getString('message_id', true).trim();

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        try {
            // Only a missing message or an invalid ID means "not found"; access, Discord and network
            // failures reach the catch below.
            const message = /^\d{17,20}$/u.test(messageId)
                ? await targetChannel.messages.fetch(messageId).catch(error => {
                    if (missingMessage(error)) return null;
                    throw error;
                })
                : null;

            if (message === null) {
                await interaction.editReply(
                    'Could not find that message in the selected channel. Check the channel and message ID.'
                );
                return;
            }

            if (message.author.id !== interaction.client.user.id) {
                await interaction.editReply(
                    'That message was not sent by this bot, so this command cannot update it.'
                );
                return;
            }

            if (!isAutoRolePanel(message)) {
                await interaction.editReply(
                    'That message is not an auto-role panel, so this command cannot update it. Check the message ID.'
                );
                return;
            }

            // Rebuild the existing message using the CURRENT panel config.
            await updateAutoRolePanel(message, selectedPanel);

            await interaction.editReply(
                `Updated **${selectedPanel.name}** in ${targetChannel}.\n` +
                `Message ID: \`${message.id}\``
            );
        } catch (err) {
            if (err?.code === 'ENOENT') {
                await interaction.editReply(
                    'Could not find one of the configured panel image files.'
                );
                return;
            }

            if (err?.code === 50013 || Number(err?.status) === 403) {
                await interaction.editReply(
                    'No permission to update the auto-role panel in this channel.'
                );
                return;
            }

            logPanelFailure('update', err);
            await interaction.editReply(isDiscordApiError(err)
                ? 'Discord returned an error while updating the auto-role panel. Please try again.'
                : 'The auto-role panel could not be updated. Please try again.');
        }
    }

    async handleAutocomplete(interaction) {
        if (
            interaction.commandName !== 'auto_roles_send' &&
            interaction.commandName !== 'auto_roles_update'
        ) {
            return;
        }

        if (!this.isAdminMember(interaction.member)) {
            return interaction.respond([]);
        }

        return autoRolePanelAutocomplete(interaction);
    }

    colorOptions() {
        if (!this.config?.colorRoleStore && !this.config?.guildId) return null;
        return {
            guildId: this.config.guildId,
            colorRoleStore: this.config.colorRoleStore,
            colorRoleLifecycle: this.config.colorRoleLifecycle,
            colorRoleAnchorID: this.config.colorRoleAnchorID,
            customColorRoleAnchorID: this.config.customColorRoleAnchorID
        };
    }

    async handleButton(interaction) {
        return handleAutoRoleButton(interaction, this.serverSettings, this.colorOptions());
    }

    async handleSelect(interaction) {
        return handleAutoRoleSelect(interaction, this.colorOptions());
    }

    async handleModal(interaction) {
        return handleAutoRoleModal(interaction, this.colorOptions());
    }
}

module.exports = AutoRoles;
