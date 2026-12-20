// /invites: referral totals and rankings, staff review, configuration and live leaderboards.
'use strict';

const { ChannelType, MessageFlags, SlashCommandBuilder } = require('discord.js');
const { InviteError } = require('../features/invites/errors.js');
const { formatDt, parseUtcDatetime } = require('../features/invites/dates.js');
const { text } = require('../features/invites/text.js');
const { own } = require('../features/invites/helpers.js');
const { trackerSettings } = require('../features/invites/risk.js');
const { memberInvitesEmbed } = require('../features/invites/render.js');
const { UNCHANGED } = require('../features/invites/tracking.js');
const { CASE_REVIEW_PREFIX, LIVE_REFRESH_ID, LIVE_SHOW_MORE_ID } = require('../features/invites/components.js');
const {
    parseBoardDescription, parseBoardEnd, parseBoardStart, parseInviteRange, parseRequiredRoles, roleMentions
} = require('../features/invites/parsing.js');
const {
    ENDED_TEXT, FORM_PREFIX, NO_MENTIONS, PANEL_KINDS, PANEL_PREFIX, PanelSessions, SETTINGS_PREFIX, allowed,
    checkOwnedPanel, inviteAccess, parseFormId, parsePanelId, privateReply
} = require('../features/invites/panels.js');
const { handleReviewComponent, openCaseReview, renderReview, reviewSession, submitReviewForm } = require('../features/invites/review.js');
const {
    boardChoiceName, boardLink, configSession, handleConfigComponent, leaderboardLabel, renderFront, submitExclusionForm,
    submitSettingsModal
} = require('../features/invites/configPanel.js');
const {
    handleLeaderboardPanel, leaderboardSession, refreshLive, renderLeaderboard, showMore
} = require('../features/invites/leaderboards.js');

const START_DESCRIPTION = "Count from 'all' (default), a past time (1m, 1h, 7d, 1mo, 1y), or UTC datetime (2026-11-20 18:00).";
const END_DESCRIPTION = "Count up to 'now' (default), a time ago (1m, 1d, 1w, 1mo, 1y), or UTC datetime (2026-12-01 18:00).";
const UNAVAILABLE = 'Invite tracking is initializing or unavailable. Check the runtime log and try again.';
const MEMBER_NOT_FOUND = "That server member could not be found. Select a member from Discord's member picker and try "
    + 'again. The selected user must still be in this server.';

const slashData = new SlashCommandBuilder()
    .setName('invites')
    .setDescription('Track referrals and review suspicious invite activity.')
    .setDMPermission(false)
    .addSubcommand(subcommand => subcommand
        .setName('rank')
        .setDescription("View a member's Crow Control referral invites, optionally between a start and end time.")
        .addUserOption(option => option.setName('member')
            .setDescription('Member whose invite totals to view; defaults to yourself if none selected.'))
        .addStringOption(option => option.setName('start_time').setDescription(START_DESCRIPTION))
        .addStringOption(option => option.setName('end_time').setDescription(END_DESCRIPTION)))
    .addSubcommand(subcommand => subcommand
        .setName('leaderboard')
        .setDescription('Show the Crow Control referral leaderboard, optionally between a start and end time.')
        .addStringOption(option => option.setName('start_time').setDescription(START_DESCRIPTION))
        .addStringOption(option => option.setName('end_time').setDescription(END_DESCRIPTION)))
    .addSubcommand(subcommand => subcommand
        .setName('review')
        .setDescription('Review invite cases, join history and referrals, and save decisions. (Officer)')
        .addUserOption(option => option.setName('member')
            .setDescription('Member or user ID to review, including people who left. Leave empty for cases needing review.')))
    .addSubcommand(subcommand => subcommand
        .setName('config')
        .setDescription('Configure detection, exclusions, leaderboard access and tracker health. (Admin)'))
    .addSubcommand(subcommand => subcommand
        .setName('perm')
        .setDescription('Post a live Invite Leaderboard. Leave all options empty for infinite duration. (Admin)')
        .addChannelOption(option => option.setName('channel')
            .setDescription('Channel to send the new live board; defaults to this channel.')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
        .addStringOption(option => option.setName('description')
            .setDescription('Description for the Live Invites Leaderboard (optional).').setMinLength(1).setMaxLength(1000))
        .addStringOption(option => option.setName('start_time')
            .setDescription("Enter 'now', 'all' for all-time, UTC datetime (2026-11-20 18:00), or past time (30m, 12h, 7d, 2w)."))
        .addStringOption(option => option.setName('end_time')
            .setDescription('Stop counting after a time from now (12h, 7d, 2w, 1mo), a UTC datetime (2027-01-22 18:00), or never.'))
        .addStringOption(option => option.setName('required_roles')
            .setDescription('Only show members with any of these roles: type @ to pick them. Default: all.'))
        .addStringOption(option => option.setName('board')
            .setDescription('Live board to update. Leave empty to post a new board.').setAutocomplete(true)));

class InvitesCommand {
    constructor(config = {}) {
        this.name = 'invites';
        this.data = slashData;
        this.client = config.client;
        this.tracker = config.invites?.tracker ?? null;
        this.access = inviteAccess(config);
        this.sessions = new PanelSessions();
        this.context = {
            tracker: this.tracker,
            access: this.access,
            sessions: this.sessions,
            client: this.client,
            guildId: this.access.guildId,
            alertChannelId: String(config.logChannelID ?? ''),
            guild: () => this.client?.guilds?.cache?.get?.(this.access.guildId) ?? null
        };
    }

    async execute(interaction) {
        if (!interaction.isChatInputCommand?.()) return;
        const subcommand = interaction.options.getSubcommand(false);
        const handler = own({ rank: this.rank, leaderboard: this.leaderboard, review: this.review, config: this.config,
            perm: this.perm }, subcommand);
        if (!handler) return;
        try {
            await handler.call(this, interaction);
        } catch (error) {
            if (!(error instanceof InviteError)) throw error;
            await this.commandFeedback(interaction, error.message);
        }
    }

    async commandFeedback(interaction, content) {
        const payload = { content, allowedMentions: NO_MENTIONS };
        try {
            if (interaction.deferred && !interaction.replied) {
                await interaction.editReply({ ...payload, embeds: [], components: [] });
            } else if (interaction.deferred || interaction.replied) {
                await interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
            } else {
                await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
            }
        } catch (error) {
            console.log('[CC LOG] Invite command feedback could not be delivered; the interaction may have expired:',
                error?.code ?? error?.name ?? 'unknown');
        }
    }

    async start(interaction, options = {}) {
        if (!allowed(this.access, interaction, options)) {
            await interaction.reply({ content: 'This command is unavailable here or requires the configured staff/admin role.',
                flags: MessageFlags.Ephemeral });
            return false;
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!this.tracker) throw new InviteError(UNAVAILABLE);
        return true;
    }

    async rank(interaction) {
        const user = interaction.options.getUser('member');
        if (user && !interaction.options.getMember('member')) {
            await interaction.reply({ content: MEMBER_NOT_FOUND, flags: MessageFlags.Ephemeral });
            return;
        }
        if (!await this.start(interaction)) return;
        const now = new Date();
        const [since, until] = parseInviteRange(interaction.options.getString('start_time'),
            interaction.options.getString('end_time'), { now });
        const state = await this.tracker.read();
        const targetId = user?.id ?? interaction.user.id;
        const embed = memberInvitesEmbed(state, targetId, { since, until, now,
            details: targetId === interaction.user.id || allowed(this.access, interaction, { staff: true }) });
        await interaction.editReply({ embeds: [embed], allowedMentions: NO_MENTIONS });
    }

    async leaderboard(interaction) {
        if (!await this.start(interaction)) return;
        const now = new Date();
        const state = await this.tracker.read();
        if (!trackerSettings(state.settings).leaderboard_public && !allowed(this.access, interaction, { staff: true })) {
            await interaction.editReply({ content: 'Invite leaderboard access is currently limited to staff.' });
            return;
        }
        const [since, until] = parseInviteRange(interaction.options.getString('start_time'),
            interaction.options.getString('end_time'), { now });
        const session = leaderboardSession(this.context, interaction.user.id, since, until, now);
        await interaction.editReply({ ...renderLeaderboard(this.context, session, state), allowedMentions: NO_MENTIONS });
    }

    async review(interaction) {
        if (!await this.start(interaction, { staff: true })) return;
        const state = await this.tracker.read();
        const member = interaction.options.getUser('member');
        const session = reviewSession(this.context, interaction.user.id, member?.id ?? null, member ? 'history' : 'suspicious');
        await interaction.editReply({ ...renderReview(session, state), allowedMentions: NO_MENTIONS });
    }

    async config(interaction) {
        if (!await this.start(interaction, { admin: true })) return;
        await this.tracker.checkLeaderboard();
        const state = await this.tracker.read();
        const session = configSession(this.context, interaction.user.id);
        await interaction.editReply({ ...renderFront(this.context, session, state), allowedMentions: NO_MENTIONS });
    }

    async resolveChannel(option) {
        if (!option || typeof option.send === 'function') return option ?? null;
        return this.client.channels.cache.get(option.id) ?? await this.client.channels.fetch(option.id);
    }

    async perm(interaction) {
        if (!await this.start(interaction, { admin: true })) return;
        if (!this.tracker.ready) throw new InviteError(UNAVAILABLE);
        const now = new Date();
        const { options } = interaction;
        const startTime = options.getString('start_time');
        const endTime = options.getString('end_time');
        const description = options.getString('description');
        const requiredRoles = options.getString('required_roles');
        const board = options.getString('board');
        const channel = await this.resolveChannel(options.getChannel('channel'));
        const since = startTime === null ? UNCHANGED : parseBoardStart(startTime, { now });
        const until = endTime === null ? UNCHANGED : parseBoardEnd(endTime, { now });
        const summary = description === null ? UNCHANGED : parseBoardDescription(description);
        const roles = requiredRoles === null ? UNCHANGED : parseRequiredRoles(requiredRoles, this.context.guild());
        let result, action;
        if (board) {
            const current = this.tracker.liveLeaderboards().find(item => item.publication_id === board);
            if (current && channel && String(channel.id) !== current.channel_id) {
                throw new InviteError(`That live leaderboard is in <#${current.channel_id}> and cannot move. Leave `
                    + '`channel` empty to update it, or post a new board in the other channel.');
            }
            result = await this.tracker.updateLeaderboard(board, { since, until, description: summary, requiredRoles: roles });
            action = 'updated';
        } else {
            result = await this.tracker.publishLeaderboard(channel ?? interaction.channel, interaction.user.id, {
                since: since === UNCHANGED ? null : since,
                until: until === UNCHANGED ? null : until,
                description: summary === UNCHANGED ? null : summary,
                requiredRoles: roles === UNCHANGED ? [] : roles
            });
            action = 'ready';
        }
        const end = parseUtcDatetime(result.until);
        let ending = end ? `\n- It ends automatically ${formatDt(end, 'f')} (${formatDt(end, 'R')}) and then shows its final standings` : '';
        if (result.required_roles?.length) ending += `\n- It shows only members with any of these roles: ${roleMentions(result.required_roles)}`;
        await interaction.editReply({
            content: `Live leaderboard ${action} (${text(leaderboardLabel(this.context, result))}): ${boardLink(this.access.guildId, result)}${ending}`,
            allowedMentions: NO_MENTIONS
        });
    }

    // Autocomplete answers from memory, within Discord's three-second limit.
    async handleAutocomplete(interaction) {
        const focused = interaction.options.getFocused(true);
        if (interaction.options.getSubcommand(false) !== 'perm' || focused.name !== 'board' || !this.tracker?.ready
            || !allowed(this.access, interaction, { admin: true })) {
            return interaction.respond([]);
        }
        const query = String(focused.value ?? '').toLowerCase();
        const choices = this.tracker.liveLeaderboards().map(item => ({ name: boardChoiceName(this.context, item), value: item.publication_id }));
        return interaction.respond(choices.filter(choice => choice.name.toLowerCase().includes(query)).slice(0, 25));
    }

    async handleButton(interaction) {
        return this.handleComponent(interaction);
    }

    async handleSelect(interaction) {
        return this.handleComponent(interaction);
    }

    async handleComponent(interaction) {
        const customId = String(interaction.customId ?? '');
        if (!customId.startsWith('invites:')) return false;
        try {
            if (!this.tracker) throw new InviteError(UNAVAILABLE);
            if (customId.startsWith(CASE_REVIEW_PREFIX)) await openCaseReview(this.context, interaction, customId.slice(CASE_REVIEW_PREFIX.length));
            else if (customId === LIVE_SHOW_MORE_ID) await showMore(this.context, interaction);
            else if (customId === LIVE_REFRESH_ID) await refreshLive(this.context, interaction);
            else if (customId.startsWith(PANEL_PREFIX)) await this.handlePanel(interaction, customId);
            else await privateReply(interaction, 'This control is no longer available.');
        } catch (error) {
            if (!(error instanceof InviteError)) throw error;
            await privateReply(interaction, error.message);
        }
        return true;
    }

    async handlePanel(interaction, customId) {
        const { kind, token, seq, action } = parsePanelId(customId);
        const found = this.sessions.get(token);
        const session = found && PANEL_KINDS[found.kind] === kind ? found : null;
        if (kind === PANEL_KINDS.leaderboard || kind === PANEL_KINDS.preview) {
            if (!session || session.seq !== seq || !await handleLeaderboardPanel(this.context, interaction, session, action)) {
                await privateReply(interaction, ENDED_TEXT[kind]);
            }
            return;
        }
        if (!await checkOwnedPanel(this.access, interaction, session, seq)) return;
        const handled = session.kind === 'review'
            ? await handleReviewComponent(this.context, interaction, session, action)
            : await handleConfigComponent(this.context, interaction, session, action);
        if (!handled) await privateReply(interaction, own(ENDED_TEXT, kind) ?? ENDED_TEXT.r);
    }

    async handleModal(interaction) {
        const customId = String(interaction.customId ?? '');
        if (!customId.startsWith('invites:')) return false;
        try {
            if (!this.tracker) throw new InviteError(UNAVAILABLE);
            if (customId.startsWith(SETTINGS_PREFIX)) {
                const [group, ownerId] = customId.slice(SETTINGS_PREFIX.length).split(':');
                await submitSettingsModal(this.context, interaction, group, ownerId);
            } else if (customId.startsWith(FORM_PREFIX)) {
                const { kind, token, id } = parseFormId(customId);
                const found = this.sessions.get(token);
                const session = found && PANEL_KINDS[found.kind] === kind ? found : null;
                const form = session?.forms.get(id) ?? null;
                if (kind === PANEL_KINDS.review) await submitReviewForm(this.context, interaction, session, form?.type === 'review' ? form : null);
                else await submitExclusionForm(this.context, interaction, session, form?.type === 'exclusions' ? form : null);
            } else {
                await privateReply(interaction, 'This form is no longer available.');
            }
        } catch (error) {
            if (!(error instanceof InviteError)) throw error;
            await privateReply(interaction, error.message);
        }
        return true;
    }

    stop() {
        this.sessions.clear();
    }
}

module.exports = InvitesCommand;
