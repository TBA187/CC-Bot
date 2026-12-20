// Private leaderboard pages, Show More copies of live boards and the buttons on live boards.
'use strict';

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const { parseUtcDatetime } = require('./dates.js');
const { trackerSettings } = require('./risk.js');
const {
    finalLeaderboardEmbed, finalLeaderboardStandings, leaderboardEmbed, leaderboardPageCount, rankingPageCount
} = require('./render.js');
const { NO_MENTIONS, allowed, panelId, privateReply } = require('./panels.js');

function pageButtons(session, pageCount) {
    if (pageCount <= 1) return [];
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(panelId(session, 'previous')).setLabel('Previous').setEmoji('◀️')
            .setStyle(ButtonStyle.Secondary).setDisabled(session.page === 0),
        new ButtonBuilder().setCustomId(panelId(session, 'next')).setLabel('Next').setEmoji('▶️')
            .setStyle(ButtonStyle.Secondary).setDisabled(session.page === pageCount - 1))];
}

function clampPage(session, pageCount) {
    session.page = Math.max(0, Math.min(session.page, pageCount - 1));
}

function renderLeaderboard(context, session, state) {
    const guild = context.guild();
    const cutoff = session.until ?? (session.since !== null ? session.now : null);
    const pageCount = leaderboardPageCount(state, session.since, { guild, until: cutoff });
    clampPage(session, pageCount);
    const embed = leaderboardEmbed(state, { since: session.since, until: session.until, page: session.page, guild, now: session.now });
    return { embeds: [embed], components: pageButtons(session, pageCount) };
}

// A private copy of a live or finished `/invites perm` board with its own page buttons.
function renderPreview(context, session, state) {
    const guild = context.guild();
    let pageCount;
    if (session.live) {
        pageCount = leaderboardPageCount(state, session.since, { guild, until: session.until, requiredRoles: session.requiredRoles });
    } else {
        session.standings ??= finalLeaderboardStandings(state, { since: session.since, endedAt: session.until, guild,
            requiredRoles: session.requiredRoles });
        pageCount = rankingPageCount(session.standings.rows);
    }
    clampPage(session, pageCount);
    const embed = session.live
        ? leaderboardEmbed(state, { since: session.since, until: session.until, page: session.page, live: true, guild,
            paged: true, requiredRoles: session.requiredRoles, description: session.description })
        : finalLeaderboardEmbed(session.standings, { page: session.page, paged: true, description: session.description });
    return { embeds: [embed], components: pageButtons(session, pageCount) };
}

function leaderboardSession(context, ownerId, since, until, now) {
    return context.sessions.create('leaderboard', { ownerId, since, until, now, page: 0 });
}

// Checks a page button of a private leaderboard and returns the invite data, or null after explaining a refusal.
async function checkLeaderboardAccess(context, interaction, session) {
    if (interaction.user.id !== session.ownerId || !allowed(context.access, interaction)) {
        await privateReply(interaction, 'This leaderboard belongs to its requester.');
        return null;
    }
    await interaction.deferUpdate();
    const state = await context.tracker.read();
    if (!trackerSettings(state.settings).leaderboard_public && !allowed(context.access, interaction, { staff: true })) {
        await privateReply(interaction, 'Leaderboard access is currently limited to staff.');
        return null;
    }
    return state;
}

async function handleLeaderboardPanel(context, interaction, session, action) {
    if (!['previous', 'next'].includes(action)) return false;
    const state = await checkLeaderboardAccess(context, interaction, session);
    if (!state) return true;
    session.page += action === 'next' ? 1 : -1;
    context.sessions.touch(session);
    const render = session.kind === 'leaderboard' ? renderLeaderboard : renderPreview;
    await interaction.editReply({ ...render(context, session, state), allowedMentions: NO_MENTIONS });
    return true;
}

async function checkLiveAccess(context, interaction) {
    if (!allowed(context.access, interaction)) {
        await privateReply(interaction, 'This leaderboard is available to server members.');
        return false;
    }
    await interaction.deferUpdate();
    const state = await context.tracker.read();
    if (!trackerSettings(state.settings).leaderboard_public && !allowed(context.access, interaction, { staff: true })) {
        await privateReply(interaction, 'Leaderboard access is currently limited to staff.');
        return false;
    }
    return true;
}

async function showMore(context, interaction) {
    if (!await checkLiveAccess(context, interaction)) return;
    const channelId = interaction.channelId ?? interaction.channel?.id;
    const [board, isLive] = await context.tracker.readBoardForMessage(channelId, interaction.message.id);
    if (!board) {
        await privateReply(interaction, 'This leaderboard is no longer available. Use `/invites leaderboard`.');
        return;
    }
    if (!board.standings && board.required_roles?.length && !await context.tracker.ensureMembersLoaded()) {
        await privateReply(interaction, 'The server member list is still loading. Try again shortly.');
        return;
    }
    const state = await context.tracker.read();
    const session = context.sessions.create('preview', {
        ownerId: interaction.user.id, since: parseUtcDatetime(board.since),
        until: parseUtcDatetime(isLive ? board.until : board.ended_at), description: board.description ?? null,
        requiredRoles: board.required_roles ?? [], live: isLive, standings: board.standings ?? null, page: 0
    });
    await interaction.followUp({ ...renderPreview(context, session, state), allowedMentions: NO_MENTIONS,
        flags: MessageFlags.Ephemeral });
}

async function refreshLive(context, interaction) {
    if (!await checkLiveAccess(context, interaction)) return;
    const channel = interaction.channel ?? await context.client.channels.fetch(interaction.channelId);
    await context.tracker.refreshLiveBoard(channel, interaction.message.id);
}

module.exports = {
    renderLeaderboard,
    renderPreview,
    leaderboardSession,
    handleLeaderboardPanel,
    showMore,
    refreshLive
};
