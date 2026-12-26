// Builds auction announcements and bid DMs, and handles persistent Discord controls.
'use strict';

const { createHash } = require('node:crypto');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ContainerBuilder, EmbedBuilder,
    MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags, PermissionFlagsBits, TextDisplayBuilder, escapeMarkdown } = require('discord.js');
const { DiscordEditPacer } = require('../../utils/discordEditPacer.js');
const { messageSearchText } = require('../../utils/discordMessageHistory.js');
const { isTransientDiscordError } = require('../../utils/networkErrors.js');
const { SERVERS } = require('../pvp-scouting/ScoutServerSettings.js');
const { bidTimestamp, notificationBids } = require('./AuctionBids.js');
const { scamAuction } = require('./AuctionScam.js');

const BUTTON_PREFIX = 'auction:';
const NONE = '*None*';
const AUCTION_GONE = 'This auction is no longer available.';
// Every control of a stored scam post answers with this notice, never with its details or forum page.
const SCAM_AUCTION_NOTICE = 'This auction was flagged as a scam and is no longer available.';
const ENDED_TIMING = '**Auction ended:**';
const CANCELED_TIMING = '### This auction has been canceled!';
const SOURCE_UNAVAILABLE_TEXT = 'The forum page is unavailable. Details below are the last known values.';
const SOURCE_UNAVAILABLE_NOTE = `⚠️ **${SOURCE_UNAVAILABLE_TEXT}**`;
const DAY_MS = 24 * 60 * 60 * 1000;
const DISCORD_MESSAGE_LINK = /https:\/\/discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)/g;
const TEMPORARY_FAILURE_CODES = /^(?:AUCTION_STORAGE_UNAVAILABLE|DATABASE_UNAVAILABLE|PROTOCOL_CONNECTION_LOST|ER_CON_COUNT_ERROR|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_[A-Z_]+)$/;

// Suggest another attempt only when the same control can succeed shortly; a retry cannot
// fix conflicting or corrupt storage, a missing permission, or a bug.
function temporaryAuctionFailure(error) {
    const seen = new Set();
    for (let current = error; current && typeof current === 'object' && !seen.has(current) && seen.size < 8; current = current.cause) {
        seen.add(current);
        if (current.code === 'AUCTION_STORE_CONFLICT' || current.code === 'JSON_STORE_CORRUPT' || current.auctionStorage) return false;
        const status = Number(current.status);
        if (status === 429 || status >= 500 && status <= 599) return true;
        if (status >= 400 && status <= 499) return false;
        if (TEMPORARY_FAILURE_CODES.test(String(current.code || '')) || ['AbortError', 'TimeoutError'].includes(current.name)) return true;
        if (isTransientDiscordError(current)) return true;
    }
    return false;
}
const IMAGE_PAGE_SIZE = 10;
const BID_PAGE_SIZE = 25;
const BID_DESCRIPTION_LIMIT = 4096;
// Discord accepts about one announcement edit every 6 seconds in the auction channel: its 429
// retries for back-to-back card edits arrived exactly 6 seconds apart. 6.5 seconds adds a margin.
const AUCTION_EDIT_DELAY_MS = 6500;
const AUCTION_SAME_MESSAGE_EDIT_DELAY_MS = 6500;
function footer(page = null, title = 'PRO Auctions', botUser = null) {
    const iconURL = botUser?.displayAvatarURL?.({ size: 64 });
    return { text: `${title} • Last updated:${page ? ` • Page ${page}` : ''}`,
        ...(iconURL ? { iconURL } : {}) };
}

function server(value) {
    const normalized = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, ' ');
    const key = normalized === 'cross server' ? 'cross' : normalized;
    const entry = SERVERS[key];
    return entry ? `${entry.markup} ${entry.label}` : text(value, 100);
}

function discordTime(value) {
    const ms = Date.parse(value || '');
    if (!Number.isFinite(ms)) return null;
    const seconds = Math.floor(ms / 1000);
    return `<t:${seconds}:R> (<t:${seconds}:F>)`;
}

function text(value, limit = 1000) {
    const raw = String(value ?? '').trim();
    if (!raw || raw === '-') return NONE;
    const escaped = escapeMarkdown(raw).replace(/@/g, '@\u200b');
    return escaped.length > limit ? `${escaped.slice(0, limit - 1)}…` : escaped;
}

function needsOverflow(value, limit) {
    return escapeMarkdown(String(value || '').trim()).replace(/@/g, '@\u200b').length > limit;
}

function url(value) {
    try {
        const parsed = new URL(String(value || ''));
        if (!['https:', 'http:'].includes(parsed.protocol)) return null;
        if (parsed.href.length > 1800) return null;
        return parsed.href.replace(/[<>]/g, '');
    } catch { return null; }
}

function person(value, nameLimit = 120, linkLimit = 300) {
    if (!value?.name) return NONE;
    const name = text(value.name, nameLimit);
    let candidate = url(value.url);
    if (candidate?.length > linkLimit) {
        const profile = /^https?:\/\/pokemonrevolution\.net\/forum\/profile\/(\d+)(?:[-/]|$)/i.exec(candidate);
        if (profile) candidate = `https://pokemonrevolution.net/forum/profile/${profile[1]}/`;
    }
    const link = candidate?.length <= linkLimit ? candidate : null;
    return link ? `[${name}](<${link}>)` : name;
}

function jumpToMessage(messageUrl, label = '**Jump to message** ↗️') {
    return /^https:\/\/discord\.com\/channels\/(?:\d+|@me)\/\d+\/\d+$/.test(String(messageUrl || ''))
        ? `[${label}](<${messageUrl}>)` : '*Message unavailable*';
}

function bidLine(bid) {
    const timestamp = bidTimestamp(bid);
    const date = Number.isFinite(timestamp) ? `<t:${Math.floor(timestamp / 1000)}:f>` : text(bid.time, 80);
    const labels = [...(bid.labels || []), ...(bid.invalid ? ['Invalid'] : [])];
    const amount = text(bid.amount, 80);
    const line = `${person(bid.bidder)} · ${amount} · ${date}${labels.length ? ` · *${labels.map(label => text(label, 80)).join(', ').slice(0, 100)}*` : ''}`;
    return line.replace(/[\r\n]+/g, ' ');
}

function buyerDetails(auction, status) {
    const buyer = auction.buyer || (/^(?:ended|sold|completed)$/.test(status) && auction.endPrice ? auction.highestBidder : null);
    const price = text(auction.endPrice, 100);
    if (!buyer?.name) return auction.endPrice ? `**${price}** · Buyer unavailable` : NONE;
    let result = `**${person(buyer)}${auction.endPrice ? ` for ${price}` : ''}**`;
    const match = (auction.bids || []).find(bid => !bid.invalid
        && String(bid.bidder?.name || '').toLowerCase() === String(buyer.name).toLowerCase()
        && String(bid.amount || '') === String(auction.endPrice || '')
        && (bid.labels || []).some(label => /^price offer$/i.test(label))
        && (bid.labels || []).some(label => /^accepted$/i.test(label)));
    if (match) result += ' *(Price offer accepted)*';
    return result;
}

function button(kind, id, page, label, emoji, disabled = false, style = ButtonStyle.Secondary) {
    const result = new ButtonBuilder().setCustomId(`${BUTTON_PREFIX}${kind}:${id}:${page}`)
        .setLabel(label).setStyle(style).setDisabled(disabled);
    if (emoji) result.setEmoji(emoji);
    return result;
}

function chunks(value, size = 3500) {
    const source = String(value || '').trim();
    if (!source) return [];
    const result = [];
    for (let i = 0; i < source.length; i += size) result.push(source.slice(i, i + size));
    return result;
}

function pageControls(kind, id, page, pageCount) {
    return pageCount > 1 ? [new ActionRowBuilder().addComponents(
        button(kind, id, Math.max(0, page - 1), 'Previous', '⬅️', page === 0),
        button(kind, id, Math.min(pageCount - 1, page + 1), 'Next', '➡️', page === pageCount - 1)
    )] : [];
}

function componentPayload(components) {
    // Converting a private image response to Components V2 requires clearing its content, embeds and files.
    return { content: null, embeds: [], attachments: [], flags: MessageFlags.IsComponentsV2,
        components, allowedMentions: { parse: [] } };
}

// deletedImageUrls lists the images of a deleted post that the forum no longer serves.
function auctionImages(auction) {
    const all = auction.imageUrls || [];
    const deleted = new Set(auction.deletedImageUrls || []);
    const kept = all.filter(image => !deleted.has(image));
    return { shown: kept.map(url).filter(Boolean), deleted: all.length - kept.length, total: all.length };
}

function deletedImagesNote(deleted, total) {
    if (deleted < total) return `*${deleted} of the ${total} auction images ${deleted === 1 ? 'has' : 'have'} been deleted from the PRO forum.*`;
    return total === 1 ? '*The auction image has been deleted from the PRO forum.*' : '*The auction images have been deleted from the PRO forum.*';
}

function imagePage(auction, requestedPage, auctionMessageUrl) {
    const images = auctionImages(auction).shown;
    const pageCount = Math.max(1, Math.ceil(images.length / IMAGE_PAGE_SIZE));
    const page = Math.max(0, Math.min(Math.trunc(Number(requestedPage)) || 0, pageCount - 1));
    const start = page * IMAGE_PAGE_SIZE;
    const title = text(auction.title || 'Auction', 256);
    const link = url(auction.url);
    const container = new ContainerBuilder().setAccentColor(0x452366)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(
            `## Auction Images (${images.length})${pageCount > 1 ? ` — Page ${page + 1}/${pageCount}` : ''}\n${link ? `[**${title}**](<${link}>)` : `**${title}**`}`
            + (images.length && pageCount > 1 ? `\nImages ${start + 1}–${Math.min(start + IMAGE_PAGE_SIZE, images.length)} of ${images.length}` : '')));
    if (images.length) {
        container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
            images.slice(start, start + IMAGE_PAGE_SIZE).map((image, index) => new MediaGalleryItemBuilder()
                .setURL(image).setDescription(`${String(auction.title || 'Auction').slice(0, 256)} — Image ${start + index + 1}`))));
    } else container.addTextDisplayComponents(new TextDisplayBuilder().setContent('*No images available.*'));
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `**Auction Message: ${jumpToMessage(auctionMessageUrl, 'Jump to message ↗️')}**`));
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `-# ${footer(null, 'PRO Auction Images').text} <t:${Math.floor(Date.now() / 1000)}:f>${pageCount > 1 ? ` • Page ${page + 1}/${pageCount}` : ''}`));
    return componentPayload([container, ...pageControls('images', String(auction.id), page, pageCount)]);
}

// The line above a card that is no longer live. Only the forum's end notice gives a time: canceled and closed
// auctions show none, and unavailableSince is when the bot noticed the deletion, not when it happened.
function auctionOutcome(auction, status) {
    if (auction.sourceUnavailable) return 'Auction unavailable: the forum page has been removed';
    if (/^(?:canceled|cancelled)$/.test(status)) return 'Auction canceled';
    if (!status) return 'Auction status unavailable';
    if (!/^(?:ended|closed|sold|completed|expired|inactive)$/.test(status)) return `Auction status: ${text(auction.status, 100)}`;
    const outcome = `Auction ${status === 'closed' || status === 'expired' ? status : 'ended'}`;
    const time = discordTime(auction.endedAt);
    return time ? `${outcome}: ${time}` : outcome;
}

function buildAuctionPayload(auction, config = {}, botUser = null) {
    const id = String(auction.id);
    const auctionUrl = url(auction.url);
    const status = String(auction.status || '').trim().toLowerCase();
    const isEnded = /^(ended|closed|sold|completed|expired|cancelled|canceled|inactive)$/.test(status);
    const isActive = /^(active|instant price)$/.test(status);
    const color = isActive ? 0x57F287 : isEnded ? 0xED4245 : 0x747F8D;
    const endTime = discordTime(auction.endedAt);
    const endsAt = discordTime(auction.endsAt);
    const hasBid = (auction.bids || []).some(bid => !bid.invalid && !(bid.labels || []).some(label => /^price offer$/i.test(label))) || Boolean(auction.currentOffer);
    let timing;
    if (/^(?:canceled|cancelled)$/.test(status)) timing = CANCELED_TIMING;
    else if (isEnded) timing = `${ENDED_TIMING} ${endTime || '*Time unavailable*'}`;
    else if (endsAt || hasBid) timing = `**Auction ends:** ${endsAt || '*Time unavailable*'}`;
    else {
        const duration = text(auction.auctionDuration || 'Not available', 300);
        timing = `**Duration:** ${duration}${auction.auctionDuration && !/[.!?]$/.test(duration) ? '.' : ''}`;
        if (auction.timeLeft) timing += `\n- ${text(auction.timeLeft, 300)}`;
    }
    const tags = [...new Set((auction.tags || []).filter(value => value && !/^(?:gold|silver|cross[\s-]*server)$/i.test(String(value).trim())))];
    const embed = new EmbedBuilder().setColor(color)
        .setTitle(text(auction.title || 'Auction', 256))
        .setDescription(`${timing}\n**Tags:** ${tags.length ? tags.map(tag => text(tag, 100)).join(' · ').slice(0, 400) : NONE}${auction.sourceUnavailable ? `\n\n${SOURCE_UNAVAILABLE_NOTE}` : ''}`)
        .addFields(
            { name: 'Server', value: server(auction.server), inline: true },
            { name: 'Seller', value: person(auction.seller), inline: true },
            { name: 'Status', value: status === 'instant price' ? 'Active · Instant Price' : text(auction.status, 100), inline: true },
            { name: 'Instant price', value: text(auction.instantPrice, 100), inline: true },
            { name: 'Start price', value: text(auction.startPrice, 100), inline: true },
            { name: 'Minimum bid', value: text(auction.minimumBid, 100), inline: true },
            { name: isEnded ? 'Buyer' : 'Current offer', value: isEnded ? buyerDetails(auction, status)
                : auction.currentOffer ? `**${text(auction.currentOffer, 100)} by ${person(auction.highestBidder)}**` : NONE, inline: false }
        ).setFooter(footer(null, 'PRO Auctions', botUser)).setTimestamp();
    if (auctionUrl) embed.setURL(auctionUrl);
    if (auction.description) embed.addFields({ name: 'Description', value: text(auction.description, 700) });
    if (auction.paymentMethods) embed.addFields({ name: 'Accepted payment methods', value: text(auction.paymentMethods, 700) });
    const bids = Array.isArray(auction.bids) ? auction.bids : [];
    const lines = bids.slice(0, 5).map((bid, index) => {
        const line = bidLine(bid);
        return `- ${index === 0 ? `**${line}**` : line}`;
    });
    let history = '';
    for (const line of lines) {
        if ((history ? history.length + 1 : 0) + line.length > 600) break;
        history += `${history ? '\n' : ''}${line}`;
    }
    const shown = history ? history.split('\n').length : 0;
    if (shown < bids.length) history += '\n-# - Click 📋 **Bid History** to view all auction bids.';
    embed.addFields({ name: `Bid history (${bids.length})`, value: history || `- ${isActive ? '*No bids yet..*' : NONE}` });
    const { shown: images, deleted: deletedImages, total: totalImages } = auctionImages(auction);
    if (images.length) embed.setImage(images[0]);
    const imageLines = [];
    if (images.length > 1) imageLines.push(`-# **${images.length}** attached images. Click 🖼️ **More Images** to view all.`);
    if (deletedImages) imageLines.push(deletedImagesNote(deletedImages, totalImages));
    if (imageLines.length) embed.addFields({ name: '\u2002', value: imageLines.join('\n'), inline: false });
    const live = isActive && !auction.sourceUnavailable;
    const controls = [];
    if (auctionUrl) controls.push(new ButtonBuilder().setLabel('View Auction').setEmoji('🔨').setStyle(ButtonStyle.Link).setURL(auctionUrl));
    if (live) controls.push(button('follow', id, 0, 'Follow', '🔔', false, ButtonStyle.Success));
    if (images.length > 1) controls.push(button('images', id, 0, 'More Images', '🖼️', false, ButtonStyle.Primary));
    if (shown < bids.length) controls.push(button('bids', id, 0, 'Bid History', '📋', false, ButtonStyle.Primary));
    if (needsOverflow(auction.description, 700)) controls.push(button('description', id, 0, 'Full Description', '📄'));
    if (needsOverflow(auction.paymentMethods, 700)) controls.push(button('payment', id, 0, 'Payment Details', '💰'));
    const rows = [];
    for (let i = 0; i < controls.length; i += 5) rows.push(new ActionRowBuilder().addComponents(controls.slice(i, i + 5)));
    if (!live) return { content: `**${auctionOutcome(auction, status)}**`, embeds: [embed], components: rows, allowedMentions: { parse: [] } };
    const roleId = String(config.proAuctionsRoleID || '');
    const roleChannelId = String(config.selfRoleChannelID || '');
    const validRole = /^\d+$/.test(roleId);
    const instructions = validRole && /^\d+$/.test(roleChannelId)
        ? `\n-# **•**  Get notified about new auctions by selecting the \`@PRO Auctions 🔔\` role in <#${roleChannelId}>` : '';
    const prefix = validRole ? `<@&${roleId}> There's` : "There's";
    return { content: `${prefix} a new auction in the [**PRO Trade Zone**](<https://pokemonrevolution.net/forum/trade/>)${instructions}\n-# **•**  Click the 🔔 **Follow** button on an auction to receive notifications for new bids.`,
        embeds: [embed], components: rows, allowedMentions: { parse: [], roles: validRole ? [roleId] : [] } };
}

// A removed auction has no record, so its announcement card is the only place that still shows how it left: the
// unavailable note once its forum page disappeared (kept 7 days), or its end time or cancellation (kept 30 days).
function removedAuctionNotice(auctionId, card, now, cardUrl) {
    const embed = card?.embeds?.[0];
    const description = String((embed?.data || embed)?.description || '');
    const deleted = description.includes(SOURCE_UNAVAILABLE_TEXT);
    const endedAt = description.startsWith(ENDED_TIMING) ? /^ <t:(\d+):R>/.exec(description.slice(ENDED_TIMING.length)) : null;
    let lead = AUCTION_GONE;
    if (deleted) lead = 'This auction was removed from the PRO forum over 7 days ago and is no longer available.';
    else if (endedAt) {
        const days = Math.max(0, Math.floor((now - Number(endedAt[1]) * 1000) / DAY_MS));
        lead = `This auction ended **${days} day${days === 1 ? '' : 's'}** ago and is no longer available.`;
    } else if (description.startsWith(ENDED_TIMING)) lead = 'This auction ended over 30 days ago and is no longer available.';
    else if (description.startsWith(CANCELED_TIMING)) lead = 'This auction was canceled over 30 days ago and is no longer available.';
    const lines = [lead];
    // A deleted post's forum page shows only an error.
    if (!deleted) lines.push(`Open its forum page for details: [**Open PRO forum page**](<https://pokemonrevolution.net/forum/trade/${auctionId}/>)`);
    if (card && cardUrl) lines.push(`- ${jumpToMessage(cardUrl)}`);
    return lines.join('\n');
}

function auctionCardLink(message, { guildId, channelId }) {
    if (!/^\d+$/.test(String(channelId || ''))) return null;
    const json = value => typeof value?.toJSON === 'function' ? value.toJSON() : value?.data || value;
    const searchable = `${message?.content || ''}\n${JSON.stringify((message?.embeds || []).map(json))}\n${JSON.stringify((message?.components || []).map(json))}`;
    for (const match of searchable.matchAll(DISCORD_MESSAGE_LINK)) {
        if (match[2] === String(channelId) && (!guildId || match[1] === String(guildId))) return { url: match[0], messageId: match[3] };
    }
    return null;
}

// The public card is the clicked message itself. Bid DMs and private pages link to it, and that link is read with
// one request, made only for an auction that is no longer stored. A deleted card or a failed request shows no card.
async function removedAuctionCard(interaction, { guildId, channelId }) {
    const message = interaction.message;
    if (!message) return null;
    if (interaction.guildId && !message.flags?.has?.(MessageFlags.Ephemeral)) {
        const ids = [interaction.guildId, interaction.channelId, message.id];
        return { card: message, url: ids.every(id => /^\d+$/.test(String(id || ''))) ? `https://discord.com/channels/${ids.join('/')}` : null };
    }
    const link = auctionCardLink(message, { guildId, channelId });
    if (!link || typeof interaction.client?.channels?.fetch !== 'function') return null;
    try {
        const channel = await interaction.client.channels.fetch(String(channelId));
        const card = await channel.messages.fetch(link.messageId);
        return String(card?.author?.id || '') === String(interaction.client.user?.id || '') ? { card, url: link.url } : null;
    } catch {
        return null;
    }
}

async function removedAuctionReply(interaction, auctionId, options) {
    const found = await removedAuctionCard(interaction, options);
    return removedAuctionNotice(auctionId, found?.card, interaction.createdTimestamp ?? Date.now(), found?.url);
}

const FOLLOW_PENDING_NOTICE = 'Your subscription is saved. The forum page is temporarily unavailable. The bot will check it again automatically, then notify you about new bids.';

function followConfirmation(auction, alreadyFollowing = false, waitingForSource = false) {
    const title = text(auction.title || 'this auction', 250);
    const link = url(auction.url);
    const name = link ? `[**${title}**](<${link}>)` : `**${title}**`;
    return `### 🔔 You're ${alreadyFollowing ? 'already' : 'now'} following ${name} ✅\n`
        + (waitingForSource ? `${FOLLOW_PENDING_NOTICE} DM notifications stop automatically when the auction ends.\n`
            : 'You\'ll receive a DM for every new bid on this auction. DM notifications stop automatically when the auction ends.\n')
        + 'To stop receiving notifications, click the 🔕 **Unfollow** button here or in the auction notification DM.\n'
        + '-# If your privacy settings restrict DMs, you might not receive DM notifications. Make sure DMs from this server are enabled.';
}

function dmSubscriptionButton(following, id, userId, deliveryId) {
    const control = button(following ? 'dm-unfollow' : 'dm-follow', id, userId,
        following ? 'Unfollow' : 'Follow', following ? '🔕' : '🔔', false, following ? ButtonStyle.Danger : ButtonStyle.Success);
    if (deliveryId) control.setCustomId(`${control.data.custom_id}:${deliveryId}`);
    return control;
}

function buildBidNotificationPayload(job, userId, botUser = null, auctionMessageUrl = null, deliveryId = null) {
    const auction = job.auction;
    const bids = notificationBids(job), bid = bids[0], grouped = bids.length > 1;
    const isOffer = (bid.labels || []).some(label => /^price offer$/i.test(label));
    const label = `${isOffer ? 'New price offer' : 'New bid'}${grouped ? 's' : ''}`;
    const link = url(auction.url);
    const recipient = /^\d{1,20}$/.test(String(userId || '')) ? String(userId) : null;
    const lead = `${recipient ? `<@${recipient}> ` : ''}${grouped ? `There are ${bids.length} new ${isOffer ? 'price offers' : 'bids'}` : `There's a new ${isOffer ? 'price offer' : 'bid'}`} for `;
    const title = text(auction.title || 'Auction', Math.min(250, 2000 - lead.length - (link ? link.length + 10 : 4)));
    const content = `**${lead}${link ? `[${title}](<${link}>)` : title}**`;
    const timestamp = bidTimestamp(bid);
    const bidTime = (Number.isFinite(timestamp) && discordTime(new Date(timestamp).toISOString())) || text(bid.time, 100);
    let newBids = grouped ? bids.slice(0, 5).map((item, index) => {
        const line = `${text(item.amount, 45)} by ${person(item.bidder, 40, 80)}`;
        return `- ${index === 0 ? `**${line}**` : line}`;
    }).join('\n') : `**${text(bid.amount, 100)} by ${person(bid.bidder)}**`;
    if (bids.length > 5) newBids += '\n-# - Click 📋 **Bid History** to view all auction bids.';
    const embed = new EmbedBuilder().setColor(0x452366)
        .setTitle(text(`${label} — ${auction.title || 'Auction'}`, 256))
        .addFields(
            { name: grouped ? `${label} (${bids.length})` : label, value: newBids, inline: false },
            { name: grouped ? 'Latest bid time (forum)' : 'Bid time (forum)', value: bidTime, inline: false },
            { name: 'Auction ends', value: discordTime(auction.endsAt) || text(auction.timeLeft, 300), inline: false },
            { name: 'Server', value: server(auction.server), inline: true },
            { name: 'Minimum bid', value: text(auction.minimumBid, 100), inline: true },
            { name: 'Discord message', value: jumpToMessage(auctionMessageUrl), inline: false }
        ).setFooter({ text: 'PRO Auction Notification DM', ...(botUser?.displayAvatarURL ? { iconURL: botUser.displayAvatarURL({ size: 64 }) } : {}) }).setTimestamp();
    const sameOffer = auction.currentOffer && auction.highestBidder?.name && bid.bidder?.name
        && String(auction.currentOffer).replace(/[.,\s]/g, '') === String(bid.amount || '').replace(/[.,\s]/g, '')
        && String(auction.highestBidder.name).toLowerCase() === String(bid.bidder.name).toLowerCase();
    if (auction.currentOffer && !sameOffer) embed.spliceFields(2, 0, { name: 'Current offer',
        value: `**${text(auction.currentOffer, 100)} by ${person(auction.highestBidder)}**`, inline: false });
    if (link) embed.setURL(link);
    const mainImage = auctionImages(auction).shown[0];
    if (mainImage) embed.setThumbnail(mainImage);
    const components = [];
    const row = new ActionRowBuilder();
    if (link) row.addComponents(new ButtonBuilder().setLabel('View Auction').setEmoji('🔨').setStyle(ButtonStyle.Link).setURL(link));
    if (recipient) row.addComponents(dmSubscriptionButton(true, String(auction.id), recipient, deliveryId));
    if (bids.length > 5 && recipient) row.addComponents(button('dm-bids', `${auction.id}:${recipient}`, 0, 'Bid History', '📋', false, ButtonStyle.Primary));
    if (row.components.length) components.push(row);
    return { content, embeds: [embed], components, allowedMentions: { parse: [], ...(recipient ? { users: [recipient] } : {}) } };
}

function privatePage(kind, auction, requestedPage, auctionMessageUrl = null, botUser = null, historyUserId = null) {
    if (kind === 'images') return imagePage(auction, requestedPage, auctionMessageUrl);
    const id = String(auction.id);
    let pages;
    if (kind === 'bids') {
        const lines = (auction.bids || []).map((bid, index) => index === 0 ? `**${bidLine(bid)}**` : bidLine(bid));
        pages = [];
        let page = [];
        let length = 0;
        for (const line of lines) {
            if (page.length && (page.length === BID_PAGE_SIZE || length + 1 + line.length > BID_DESCRIPTION_LIMIT)) {
                pages.push(page);
                page = [];
                length = 0;
            }
            page.push(line);
            length += line.length + (page.length > 1 ? 1 : 0);
        }
        if (page.length) pages.push(page);
    } else {
        pages = chunks(kind === 'payment' ? auction.paymentMethods : auction.description, 1800);
    }
    if (!pages.length) pages = [[]];
    const page = Math.max(0, Math.min(requestedPage, pages.length - 1));
    const bidCount = auction.bids?.length || 0;
    const title = kind === 'bids' ? `Bid history (${bidCount}) — Page: ${page + 1}/${pages.length}` : kind === 'payment' ? 'Accepted payment methods' : 'Full description';
    const content = kind === 'bids' ? pages[page].join('\n') || NONE : text(pages[page], 3900);
    const embeds = [new EmbedBuilder().setColor(0x452366).setTitle(title).setDescription(content)];
    if (kind === 'bids') {
        embeds[0].addFields(historyUserId ? { name: `Showing the latest ${pages[page].length} bids.`,
            value: url(auction.url) ? `[**View all bids (${bidCount}) ↗️**](<${url(auction.url)}>)` : NONE, inline: false }
            : { name: 'Auction message', value: jumpToMessage(auctionMessageUrl), inline: false });
    }
    embeds.forEach(embed => embed.setFooter(footer(kind === 'bids' && pages.length > 1 ? `${page + 1}/${pages.length}` : null, 'PRO Auctions', botUser)).setTimestamp());
    const components = kind === 'bids' && historyUserId ? pageControls('dm-bids', `${id}:${historyUserId}`, page, pages.length)
        : pageControls(kind, id, page, pages.length);
    return { content: kind !== 'bids' && pages.length > 1 ? `Page ${page + 1} of ${pages.length}` : null, embeds, attachments: [], components, allowedMentions: { parse: [] } };
}

async function handleAuctionButton(interaction, options = {}) {
    const history = /^auction:dm-bids:(\d+):(\d+):(\d+)$/.exec(String(interaction.customId || ''));
    if (history) {
        if (interaction.guildId || interaction.channel && interaction.channel.type !== ChannelType.DM
            || String(interaction.user?.id) !== history[2]
            || !interaction.client?.user?.id || String(interaction.message?.author?.id) !== String(interaction.client.user.id)) {
            await interaction.reply({ content: 'This auction control is unavailable here.', flags: MessageFlags.Ephemeral });
            return true;
        }
        const historyPage = (interaction.message.embeds || []).some(embed => /^Bid history(?: \(\d+\))? — Page:/u.test((embed.data || embed).title || ''));
        const privateHistory = interaction.message?.flags?.has?.(MessageFlags.Ephemeral);
        await interaction.deferUpdate();
        const historyFeedback = content => interaction.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        if (!/^\d+$/.test(String(options.guildId || '')) || !/^\d+$/.test(String(options.channelId || ''))) {
            await historyFeedback('Auction history is temporarily unavailable. Please try again later.');
            return true;
        }
        const guild = await interaction.client.guilds.fetch(String(options.guildId));
        let member;
        try { member = await guild.members.fetch(history[2]); }
        catch (error) {
            if (Number(error.code || error.rawError?.code) !== 10007) throw error;
            await historyFeedback('Join the server and regain access to the auction channel before viewing bid history.');
            return true;
        }
        const channel = await guild.channels.fetch(String(options.channelId));
        if (!channel?.permissionsFor?.(member)?.has(PermissionFlagsBits.ViewChannel)) {
            await historyFeedback('You need access to the auction channel to view bid history.');
            return true;
        }
        const record = await options.getAuctionRecord(history[1]);
        if (!record?.auction) {
            await historyFeedback(await removedAuctionReply(interaction, history[1], options));
            return true;
        }
        if (scamAuction(record.auction)) {
            await historyFeedback(SCAM_AUCTION_NOTICE);
            return true;
        }
        const ids = [options.guildId, options.channelId, record.messageMissing ? null : record.messageId];
        const messageUrl = ids.every(id => /^\d+$/.test(String(id || ''))) ? `https://discord.com/channels/${ids.join('/')}` : null;
        const payload = privatePage('bids', record.auction, Number(history[3]), messageUrl, interaction.client.user, history[2]);
        if (historyPage || privateHistory) await interaction.editReply(payload);
        else {
            const dmChannel = interaction.channel || await interaction.client.channels.fetch(interaction.channelId);
            if (dmChannel?.type !== ChannelType.DM || typeof dmChannel.send !== 'function') throw new Error('Auction history DM channel is unavailable.');
            await dmChannel.send({ ...payload, reply: { messageReference: interaction.message.id, failIfNotExists: false },
                allowedMentions: { parse: [], repliedUser: false } });
        }
        return true;
    }
    const dm = /^auction:dm-(follow|unfollow):(\d+):(\d+)(?::([a-f0-9]{22}))?$/.exec(String(interaction.customId || ''));
    if (dm) {
        // Discord can deliver a valid DM interaction without a cached channel after restart.
        const channel = interaction.channel;
        if (interaction.guildId || (channel && channel.type !== ChannelType.DM) || String(interaction.user?.id) !== dm[3]
            || String(interaction.message?.author?.id || '') !== String(interaction.client?.user?.id || '')
            || !interaction.client?.user?.id) {
            await interaction.reply({ content: 'This subscription control is unavailable here.', flags: MessageFlags.Ephemeral });
            return true;
        }
        await interaction.deferUpdate();
        if (!options.followService) {
            await interaction.followUp({ content: 'Auction subscriptions are temporarily unavailable. Please try again later.', flags: MessageFlags.Ephemeral });
            return true;
        }
        let following = false, waitingForSource = false;
        if (dm[1] === 'unfollow') await options.followService.unfollow(dm[2], dm[3]);
        else {
            if (!/^\d+$/.test(String(options.guildId || '')) || !/^\d+$/.test(String(options.channelId || ''))) {
                await interaction.followUp({ content: 'Auction subscriptions are temporarily unavailable. Please try again later.', flags: MessageFlags.Ephemeral });
                return true;
            }
            const guild = await interaction.client.guilds.fetch(String(options.guildId));
            let member;
            try { member = await guild.members.fetch(dm[3]); }
            catch (error) {
                if (Number(error.code || error.rawError?.code) !== 10007) throw error;
                await interaction.followUp({ content: 'Join the server and regain access to the auction channel before following this auction.', flags: MessageFlags.Ephemeral });
                return true;
            }
            const channel = await guild.channels.fetch(String(options.channelId));
            if (!channel?.permissionsFor?.(member)?.has(PermissionFlagsBits.ViewChannel)) {
                await interaction.followUp({ content: 'You need access to the auction channel to follow this auction.', flags: MessageFlags.Ephemeral });
                return true;
            }
            const record = await options.getAuctionRecord(dm[2]);
            const result = await options.followService.follow(dm[2], dm[3], record?.messageId);
            if (result.ended || result.unavailable) {
                const content = result.scam ? SCAM_AUCTION_NOTICE : result.removed ? await removedAuctionReply(interaction, dm[2], options)
                    : result.ended ? 'This auction has ended and can no longer be followed.' : 'This auction is unavailable right now. Please try again later.';
                await interaction.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
                return true;
            }
            waitingForSource = Boolean(result.waitingForSource);
            following = true;
        }
        const rows = interaction.message.components.map(row => ActionRowBuilder.from(row));
        for (const row of rows) row.components = row.components.map(component => component.data.custom_id === interaction.customId
            ? dmSubscriptionButton(following, dm[2], dm[3], dm[4]) : component);
        await interaction.editReply({ components: rows });
        const confirmation = following ? '**🔔 You\'re following this auction again and will receive new bid notifications ✅**'
            + (waitingForSource ? `\n${FOLLOW_PENDING_NOTICE}` : '') : '**🔕 You\'re no longer following this auction and won\'t receive new bid notifications.**';
        await interaction.followUp({ content: confirmation, flags: MessageFlags.Ephemeral });
        return true;
    }
    const match = /^auction:(follow|refollow|unfollow|images|bids|description|payment):(\d+):(\d+)$/.exec(String(interaction.customId || ''));
    if (!match) return false;
    if (options.channelId && String(interaction.channelId) !== String(options.channelId)) {
        await interaction.reply({ content: 'This auction control is unavailable here.', flags: MessageFlags.Ephemeral });
        return true;
    }
    if (['follow', 'refollow', 'unfollow'].includes(match[1])) {
        if ((options.guildId && String(interaction.guildId) !== String(options.guildId))
            || !interaction.user?.id || (match[1] !== 'follow' && match[3] !== String(interaction.user.id))) {
            await interaction.reply({ content: 'This subscription control is unavailable here.', flags: MessageFlags.Ephemeral });
            return true;
        }
        if (match[1] === 'follow') await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        else if (interaction.message?.flags?.has?.(MessageFlags.Ephemeral)) await interaction.deferUpdate();
        else {
            await interaction.reply({ content: 'This private subscription control is unavailable here.', flags: MessageFlags.Ephemeral });
            return true;
        }
        if (!options.followService) {
            await interaction.editReply({ content: 'Auction subscriptions are temporarily unavailable. Please try again later.', allowedMentions: { parse: [] } });
            return true;
        }
        if (match[1] === 'unfollow') {
            await options.followService.unfollow(match[2], String(interaction.user.id));
            await interaction.editReply({ content: '**🔕 You\'re no longer following this auction and won\'t receive further bid updates.**',
                components: [new ActionRowBuilder().addComponents(button('refollow', match[2], String(interaction.user.id), 'Follow', '🔔', false, ButtonStyle.Success))], allowedMentions: { parse: [] } });
            return true;
        }
        const sourceId = match[1] === 'refollow' ? (await options.getAuctionRecord(match[2]))?.messageId : interaction.message?.id;
        const result = await options.followService.follow(match[2], String(interaction.user.id), sourceId);
        const content = result.scam ? SCAM_AUCTION_NOTICE : result.removed ? await removedAuctionReply(interaction, match[2], options)
            : result.unavailable ? 'This auction is unavailable and cannot be followed right now. Please try again later.'
            : result.ended ? 'This auction has ended, so it can no longer be followed.' : followConfirmation(result.auction, result.alreadyFollowing, result.waitingForSource);
        const components = result.unavailable || result.ended ? [] : [new ActionRowBuilder().addComponents(
            button('unfollow', match[2], String(interaction.user.id), 'Unfollow', '🔕', false, ButtonStyle.Danger))];
        await interaction.editReply({ content, components, allowedMentions: { parse: [] } });
        return true;
    }
    const isPrivatePage = interaction.message?.flags?.has?.(MessageFlags.Ephemeral);
    if (isPrivatePage) await interaction.deferUpdate();
    else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const record = await options.getAuctionRecord(match[2]);
    const auction = record?.auction;
    if (!auction || scamAuction(auction)) {
        const content = auction ? SCAM_AUCTION_NOTICE : await removedAuctionReply(interaction, match[2], options);
        await interaction.editReply(interaction.message?.flags?.has?.(MessageFlags.IsComponentsV2)
            ? componentPayload([new TextDisplayBuilder().setContent(content)])
            : { content, allowedMentions: { parse: [] } });
        return true;
    }
    const ids = [interaction.guildId, interaction.channelId, record?.messageMissing ? null : record?.messageId];
    const messageUrl = ids.every(id => /^\d+$/.test(String(id || '')))
        ? `https://discord.com/channels/${ids.join('/')}` : null;
    await interaction.editReply(privatePage(match[1], auction, Number(match[3]), messageUrl, interaction.client?.user));
    return true;
}

class AuctionDiscordNotifier {
    constructor(options = {}) {
        this.client = options.client;
        this.channelId = String(options.channelId || '');
        this.config = options.config || {};
        this.editPacer = new DiscordEditPacer({ routeDelayMs: AUCTION_EDIT_DELAY_MS,
            sameMessageDelayMs: AUCTION_SAME_MESSAGE_EDIT_DELAY_MS });
    }

    async channel() {
        if (!this.channelId) throw new Error('Auction channel ID is not configured.');
        const channel = this.client.channels.cache.get(this.channelId) || await this.client.channels.fetch(this.channelId);
        if (!channel?.isTextBased?.() || !channel.messages?.fetch || typeof channel.send !== 'function') {
            throw new Error('Auction channel is unavailable or does not support messages.');
        }
        return channel;
    }

    async findExisting(channel, auction, options = {}) {
        const queuedAt = Date.parse(options.queuedAt || '');
        let before;
        for (let page = 0; page < 100; page++) {
            const messages = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
            const batch = [...messages.values()];
            const existing = batch.find(message => String(message.author?.id || '') === String(this.client.user?.id || '')
                && (options.matches ? options.matches(message) : messageSearchText(message).includes(auction.url)));
            if (existing) return existing;
            const oldest = batch.at(-1);
            if (batch.length < 100 || Number.isFinite(queuedAt) && Number.isFinite(oldest?.createdTimestamp)
                && oldest.createdTimestamp < queuedAt - 60_000) return null;
            if (!oldest?.id || oldest.id === before) throw new Error('Auction duplicate check could not advance through channel history.');
            before = oldest.id;
        }
        throw new Error('Auction duplicate check exceeded its channel-history limit; delivery retained for retry.');
    }

    async send(auction, options = {}) {
        const channel = await this.channel();
        const existing = await this.findExisting(channel, auction, options);
        if (existing) return existing;
        return channel.send({ ...buildAuctionPayload(auction, this.config, this.client.user), nonce: `auction:${auction.id}`, enforceNonce: true });
    }

    // Card edits are paced and run in call order. The message is fetched first, so a deleted
    // announcement fails without waiting; the payload is built after the wait, so a stopped monitor
    // sends nothing and the card's timestamp shows when the edit was sent. New announcements are not paced.
    async edit(messageId, auction, { signal = null, isCurrent = null } = {}) {
        return this.editPacer.edit({
            key: `${this.channelId}:${messageId}`,
            load: async () => (await this.channel()).messages.fetch(String(messageId)),
            payload: message => {
                const payload = buildAuctionPayload(auction, this.config, this.client.user);
                payload.allowedMentions = { parse: [] };
                const attachments = [...(message.attachments?.values?.() || [])];
                payload.attachments = attachments.filter(attachment => attachment.name !== 'cc_logo.webp')
                    .map(attachment => ({ id: attachment.id }));
                return payload;
            },
            signal, isCurrent
        });
    }

    // Deletes an announcement. An announcement that is already gone rejects with Discord error 10008.
    async delete(messageId) {
        const message = await (await this.channel()).messages.fetch(String(messageId));
        await message.delete();
    }

    async sendBidUpdate(userId, key, job) {
        const user = this.client.users.cache.get(String(userId)) || await this.client.users.fetch(String(userId));
        const channel = user.dmChannel || await user.createDM();
        if (!channel?.messages?.fetch || typeof channel.send !== 'function') throw new Error('Bid notification DMs are unavailable.');
        const ids = [this.config.guildId, this.channelId, job.auctionMessageId];
        const messageUrl = ids.every(id => /^\d+$/.test(String(id || '')))
            ? `https://discord.com/channels/${ids.join('/')}` : null;
        const deliveryId = createHash('sha256').update(`${job.auction.id}:${key}:${userId}`).digest('hex').slice(0, 22);
        const payload = buildBidNotificationPayload(job, userId, this.client.user, messageUrl, deliveryId);
        const expected = payload.embeds[0].toJSON();
        const identityFields = expected.fields.slice(0, 2);
        const existing = await this.findExisting(channel, job.auction, { queuedAt: job.queuedAt,
            matches: message => (message.components || []).flatMap(row => row.components || []).some(control =>
                [`auction:dm-unfollow:${job.auction.id}:${userId}:${deliveryId}`, `auction:dm-follow:${job.auction.id}:${userId}:${deliveryId}`]
                    .includes(control.customId || control.custom_id || control.data?.custom_id)) || (message.embeds || []).some(raw => {
                const embed = raw.data || raw;
                const links = (message.components || []).flatMap(row => row.components || []).map(component => component.url || component.data?.url);
                const normalize = value => String(value || '').replace(/\*\*/g, '').replace(/ UTC$/, '');
                const instant = value => {
                    const text = String(value || '');
                    const discord = /<t:(\d+):/.exec(text);
                    if (discord) return Number(discord[1]) * 1000;
                    const utc = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(?: UTC)?$/.exec(text);
                    return utc ? Date.parse(`${utc[1]}T${utc[2]}Z`) : NaN;
                };
                return (embed.url === job.auction.url || links.includes(job.auction.url)) && identityFields.every(field =>
                    embed.fields?.some(other => other.name === field.name && (normalize(other.value) === normalize(field.value)
                        || ['Bid time (forum)', 'Latest bid time (forum)'].includes(field.name) && Number.isFinite(instant(field.value)) && instant(other.value) === instant(field.value))));
            }) });
        if (existing) return existing;
        const nonce = `af:${deliveryId}`;
        const message = await channel.send({ ...payload, nonce, enforceNonce: true });
        if (!message?.id) throw new Error('Bid notification delivery returned no Discord message ID.');
        return message;
    }
}

module.exports = { AuctionDiscordNotifier, buildAuctionPayload, handleAuctionButton, privatePage,
    followConfirmation, buildBidNotificationPayload, temporaryAuctionFailure, deletedImagesNote, SOURCE_UNAVAILABLE_NOTE };
