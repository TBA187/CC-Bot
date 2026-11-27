// The Go to Top link button for long bot replies, shared by /randompvp and the /scout team list.
'use strict';

const { ButtonBuilder, ButtonStyle } = require('discord.js');

// Text taller than about one screen gets a Go to Top button.
const LONG_TEXT_LINES = 30;

function goToTopButton(url) {
    return new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel('Go to Top').setEmoji('⬆️');
}

function messageUrl(guildId, channelId, messageId) {
    return `https://discord.com/channels/${guildId ?? '@me'}/${channelId}/${messageId}`;
}

function isLongText(texts) {
    const lines = texts.reduce((total, text) => total + (text ? String(text).split('\n').length : 0), 0);
    return lines >= LONG_TEXT_LINES;
}

module.exports = { goToTopButton, isLongText, messageUrl };
