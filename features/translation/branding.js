// Share the Crow Control footer branding and colours used by translation embeds.
'use strict';

const { EmbedBuilder } = require('discord.js');

const FOOTER_TEXT = 'Crow Control';
const TRANSLATION_EMBED_COLOR = 0x5865F2;
const SENSITIVE_NOTICE_COLOR = 0xFAA61A;
const WARNING_EMOJI = '\u26a0\ufe0f';
const SUCCESS_COLOR = 0x57F287;
const WARNING_COLOR = 0xFAA61A;
const DANGER_COLOR = 0xED4245;

function brandEmbed(embed) {
    if (!embed.data?.timestamp) embed.setTimestamp();
    embed.setFooter({ text: embed.data?.footer?.text || FOOTER_TEXT });
    return embed;
}

function feedbackEmbed(title, description = null, color = SUCCESS_COLOR) {
    const embed = new EmbedBuilder().setTitle(title).setColor(color);
    if (description !== null && description !== undefined) embed.setDescription(description);
    return brandEmbed(embed);
}

module.exports = {
    FOOTER_TEXT,
    TRANSLATION_EMBED_COLOR,
    SENSITIVE_NOTICE_COLOR,
    WARNING_EMOJI,
    SUCCESS_COLOR,
    WARNING_COLOR,
    DANGER_COLOR,
    brandEmbed,
    feedbackEmbed
};
