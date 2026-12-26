// Route commands and persistent controls, preserving their acknowledgement and error handling.
'use strict';

const { MessageFlags, TextDisplayBuilder } = require('discord.js');
const { redactDiagnostic } = require('../utils/discordDiagnostics.js');
const { failureLabel, isTransientDiscordError, temporaryFailure } = require('../utils/networkErrors.js');
const { privateFeedback } = require('../utils/interactionFeedback.js');
const { handleGiveawayButton } = require('../events/giveaways.js');
const { handleGuildForumFeedbackButton } = require('../features/guild-applications/index.js');
const { handleAuctionButton, temporaryAuctionFailure } = require('../features/auctions/AuctionDiscord.js');
const { handleScoutDeletionInteraction } = require('../features/pvp-scouting/ScoutDeletionReview.js');

const SOMETHING_WENT_WRONG = '⚠️ Something went wrong!';
const CONTROL_EXPIRED = '### ⌛ This control has expired or belongs to another member.\n- Run the command again to get your own.';
// Collectors receive the same interaction and answer it themselves, so they go first.
const COLLECTOR_HEAD_START_MS = 1000;

function createInteractionHandler({ lifecycle, interactionDiagnostics, commandMap, commandConfig, auctionMonitor,
    botDiagnostics, appConfig, consoleObject = console,
    giveawayButton = handleGiveawayButton, forumFeedbackButton = handleGuildForumFeedbackButton }) {
    const console = consoleObject;
    return async interaction => {
        if (lifecycle.stopping) return;
        interactionDiagnostics.track(interaction);
        try {
            // Autocomplete Handling
            if (interaction.isAutocomplete()) {
                const command = commandMap.get(interaction.commandName);
                if (command && typeof command.handleAutocomplete === 'function') {
                    return await command.handleAutocomplete(interaction);
                }
                return;
            }

            // Button Handling
            if (interaction.customId?.startsWith('scout-sources:')) {
                const manager = commandMap.get('scout-review')?.sourceManager || commandMap.get('scout-settings')?.sourceManager;
                if (manager && await manager.handleInteraction(interaction)) return true;
            }
            // Deleted-report alerts in the officer channel: buttons and their edit forms.
            if (interaction.customId?.startsWith('scout-deleted:')
                && (interaction.isButton() || interaction.isModalSubmit())) {
                if (await handleScoutDeletionInteraction(interaction, commandConfig)) return true;
            }
            if (interaction.isButton()) {
                if (interaction.customId?.startsWith('auction:') && auctionMonitor) {
                    if (await handleAuctionButton(interaction, {
                        getAuctionRecord: id => auctionMonitor.store.getAuctionRecord(id),
                        channelId: appConfig.auctionChannelID,
                        guildId: appConfig.guildId,
                        followService: auctionMonitor.followService
                    })) return true;
                }
                if (interaction.customId?.startsWith('send_message:')) {
                    const builder = commandMap.get('send_message');
                    if (builder && await builder.handleButton(interaction)) return true;
                }
                if (interaction.customId?.startsWith('scout-stats:page:')) {
                    const stats = commandMap.get('scout-stats');
                    if (stats && await stats.handleButton(interaction)) return true;
                }
                if (interaction.customId?.startsWith('cc-settings:')) {
                    const settings = commandMap.get('cc-settings');
                    if (settings && await settings.handleButton(interaction)) return true;
                }
                // Invite alert Review buttons and live leaderboard buttons are public and stay on messages after restarts.
                if (interaction.customId?.startsWith('invites:')) {
                    const invites = commandMap.get('invites');
                    if (invites && await invites.handleButton(interaction)) return true;
                }
                if (interaction.customId?.startsWith('pvp-scout:')) {
                    const scout = commandMap.get('scout');
                    if (scout && await scout.handleButton(interaction)) return true;
                }
                if (interaction.customId?.startsWith('scout-settings:')) {
                    const settings = commandMap.get('scout-settings');
                    if (settings && await settings.handleButton(interaction)) return true;
                }
                // Review buttons need their acknowledgement before unrelated handlers do any work.
                if (interaction.customId?.startsWith('pvp-scout-review:')) {
                    const review = commandMap.get('scout-review');
                    if (review && await review.handleButton(interaction)) return true;
                }
                // Acknowledge giveaway buttons before walking unrelated command handlers.
                if (interaction.customId?.startsWith('cc_giveaway:') || interaction.customId?.startsWith('ww_giveaway:')) {
                    if (await giveawayButton(interaction, commandConfig)) return true;
                }
                if (await forumFeedbackButton(interaction, { ownerID: appConfig.ownerID })) return true;

                for (const command of new Set(commandMap.values())) {
                    if (typeof command.handleButton === 'function') {
                        const handled = await command.handleButton(interaction);
                        if (handled) return true;
                    }
                }
            }

            // Select Menu Handling
            if (interaction.isStringSelectMenu() || interaction.isUserSelectMenu() || interaction.isChannelSelectMenu()
                || interaction.isRoleSelectMenu()) {
                if (interaction.customId?.startsWith('send_message:')) {
                    const builder = commandMap.get('send_message');
                    if (builder && await builder.handleSelect(interaction)) return true;
                }
                if (interaction.customId?.startsWith('invites:')) {
                    const invites = commandMap.get('invites');
                    if (invites && await invites.handleSelect(interaction)) return true;
                }
                if (interaction.customId?.startsWith('scout-settings:')) {
                    const settings = commandMap.get('scout-settings');
                    if (settings && await settings.handleSelect(interaction)) return true;
                }
                for (const command of new Set(commandMap.values())) {
                    if (typeof command.handleSelect === 'function') {
                        const handled = await command.handleSelect(interaction);
                        if (handled) return true;
                    }
                }
            }

            // Modal Handling
            if (interaction.isModalSubmit()) {
                if (interaction.customId?.startsWith('send_message:')) {
                    const builder = commandMap.get('send_message');
                    if (builder && await builder.handleModal(interaction)) return true;
                }
                if (interaction.customId?.startsWith('pvp-scout:')) {
                    const scout = commandMap.get('scout');
                    if (scout && await scout.handleModal(interaction)) return true;
                }
                if (interaction.customId?.startsWith('scout-settings:')) {
                    const settings = commandMap.get('scout-settings');
                    if (settings && await settings.handleModal(interaction)) return true;
                }
                if (interaction.customId?.startsWith('pvp-scout-review:modal:')) {
                    const review = commandMap.get('scout-review');
                    if (review && await review.handleModal(interaction)) return true;
                }
                if (interaction.customId?.startsWith('invites:')) {
                    const invites = commandMap.get('invites');
                    if (invites && await invites.handleModal(interaction)) return true;
                }
                for (const command of new Set(commandMap.values())) {
                    if (typeof command.handleModal === 'function') {
                        const handled = await command.handleModal(interaction);
                        if (handled) return true;
                    }
                }
            }

            // Context Menu Handling (Right-click message)
            if (interaction.isMessageContextMenuCommand()) {
                // A context menu is either an entry of a command's data array or a command of its own.
                let command = [...commandMap.values()].find(cmd => cmd.data?.some?.(d => d.name === interaction.commandName));
                if (!command) command = commandMap.get(interaction.commandName);

                if (command) return await command.execute(interaction);
                return;
            }

            // Slash Command Handling
            if (interaction.isChatInputCommand()) {
                const command = commandMap.get(interaction.commandName);
                if (command) {
                    return await command.execute(interaction);
                }
                return;
            }

            // Nothing in this process handles the control, for example because a restart ended its session.
            await new Promise(resolve => setTimeout(resolve, COLLECTOR_HEAD_START_MS));
            if (interactionDiagnostics.isUnanswered(interaction)) {
                await interaction.reply({ content: CONTROL_EXPIRED, flags: MessageFlags.Ephemeral });
            }
        } catch (err) {
            const interactionErrorCode = Number(err?.code || err?.rawError?.code);
            if (interactionErrorCode === 10062 || interactionErrorCode === 40060) {
                const reason = interactionDiagnostics.errorReason(interaction, interactionErrorCode);
                console.warn(interactionDiagnostics.describe(interaction, reason));
                return;
            }
            if (temporaryFailure(err)) {
                // console.log raises no staff alert; a lasting outage raises its own Discord or MySQL connection alert.
                console.log(interactionDiagnostics.describe(interaction,
                    `failed because of a temporary connection problem (${failureLabel(err)})`));
            } else {
                // Discord REST error objects contain the full interaction URL and token.
                // Keep diagnostics without printing that token into console logs.
                console.error(interactionDiagnostics.describe(interaction, 'failed'), {
                    command: interaction.customId || interaction.commandName || 'unknown',
                    interactionId: interaction.id,
                    code: err?.code || err?.rawError?.code || null,
                    message: redactDiagnostic(err?.message || String(err), botDiagnostics.secrets),
                    stack: err?.stack ? redactDiagnostic(err.stack, botDiagnostics.secrets) : null
                });
            }
            // Autocomplete interactions don't have reply/editReply methods
            if (interaction.isAutocomplete()) {
                return;
            }
            // Auction controls suggest another attempt only when the cause is temporary.
            const feedback = SOMETHING_WENT_WRONG + (interaction.customId?.startsWith('auction:')
                && temporaryAuctionFailure?.(err) ? ' Please try again in a moment.' : '');
            if (interaction.deferred && !interaction.replied && interaction.ephemeral === false && interaction.isCommand?.()) {
                // A public "thinking" placeholder that nothing has filled yet; only the member who ran the command sees why.
                privateFeedback(interaction, feedback).catch(() => { });
            } else if (interaction.deferred || interaction.replied) {
                const errorPayload = interaction.message?.flags?.has?.(MessageFlags.IsComponentsV2)
                    ? { components: [new TextDisplayBuilder().setContent(feedback)], allowedMentions: { parse: [] } }
                    : { content: feedback };
                interaction.editReply(errorPayload).catch(() => { });
            } else {
                // A command's first response can be visible although its request failed: Discord may have accepted
                // it before the connection broke. Only a command's own response is replaced, never a component's message.
                const uncertain = interaction.isCommand?.() && (isTransientDiscordError(err) || err?.name === 'AbortError');
                const replaceFirstResponse = () => interaction.webhook.editMessage('@original', { content: feedback,
                    embeds: [], components: [], attachments: [], allowedMentions: { parse: [] } }).catch(() => { });
                if (interactionDiagnostics.canAcknowledge(interaction)) {
                    interaction.reply({ content: feedback, flags: MessageFlags.Ephemeral }).catch(error => {
                        if (uncertain && Number(error?.code ?? error?.rawError?.code) === 40060) return replaceFirstResponse();
                    });
                } else if (uncertain) {
                    replaceFirstResponse();
                }
            }
        }
    };
}

module.exports = { createInteractionHandler };
