// Persistent buttons on staff alerts and live leaderboards. Their custom IDs stay stable for messages already posted.
'use strict';

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const CASE_REVIEW_PREFIX = 'invites:review:';
const LIVE_SHOW_MORE_ID = 'invites:live:show_more';
const LIVE_REFRESH_ID = 'invites:live:refresh';

// The Review button on a staff alert; it keeps working after restarts because the case ID is in its custom ID.
function caseReviewComponents(caseId, { disabled = false } = {}) {
    return [new ActionRowBuilder().addComponents(new ButtonBuilder()
        .setCustomId(`${CASE_REVIEW_PREFIX}${caseId}`)
        .setLabel('Review')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(disabled))];
}

// Buttons on a live `/invites perm` board; a finished board keeps only Show More, and only when it has more pages.
function liveLeaderboardComponents({ pageCount = null, ended = false } = {}) {
    const buttons = [];
    if (pageCount === null || pageCount > 1) {
        buttons.push(new ButtonBuilder().setCustomId(LIVE_SHOW_MORE_ID).setLabel('Show More').setStyle(ButtonStyle.Success));
    }
    if (!ended) {
        buttons.push(new ButtonBuilder().setCustomId(LIVE_REFRESH_ID).setLabel('Refresh').setEmoji('🔄')
            .setStyle(ButtonStyle.Primary));
    }
    return buttons.length ? [new ActionRowBuilder().addComponents(buttons)] : [];
}

function componentCustomIds(components) {
    return (components ?? []).flatMap(row => (row.components ?? []).map(item => item.data?.custom_id ?? item.customId ?? ''));
}

module.exports = {
    CASE_REVIEW_PREFIX,
    LIVE_SHOW_MORE_ID,
    LIVE_REFRESH_ID,
    caseReviewComponents,
    liveLeaderboardComponents,
    componentCustomIds
};
