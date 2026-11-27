// Shares modal inputs, branded embeds, and loading feedback across scout commands.
'use strict';

const { ActionRowBuilder, ComponentType, EmbedBuilder, LabelBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { withButtonLoading } = require('../../utils/interactionLoading.js');
const { goToTopButton, messageUrl } = require('../../utils/goToTop.js');
const { canonicalIgn, normalizeIgn, similarKnownNames } = require('./PvpScoutParser.js');

const LOGO_NAME = 'cc_logo.webp';
const isBrandLogo = attachment => attachment.name === LOGO_NAME;

function scoutTextInput(id, label, value = '', paragraph = false, required = false, maxLength = 4000, placeholder = '') {
    const input = new TextInputBuilder().setCustomId(id).setRequired(required).setMaxLength(maxLength)
        .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short);
    if (value != null && String(value)) input.setValue(String(value).slice(0, maxLength));
    if (placeholder) input.setPlaceholder(placeholder);
    return new LabelBuilder().setLabel(label).setTextInputComponent(input);
}

function scoutPayload(payload, message = null) {
    // Screenshot messages remain plain text with up to ten image attachments.
    if (!payload?.embeds?.length) return payload;
    const iconURL = message?.author?.displayAvatarURL?.();
    const embeds = payload.embeds.map((value, index) => {
        const json = value.toJSON?.() || value;
        // Team pages put their footer below the last description. Leave earlier
        // embeds footerless so the logo and page count appear only once.
        if (!json.footer && index < payload.embeds.length - 1) return new EmbedBuilder(json);
        const savedIcon = json.footer?.icon_url;
        return new EmbedBuilder(json).setFooter({ text: json.footer?.text || 'Crow Control',
            ...(iconURL || savedIcon && !savedIcon.startsWith('attachment://')
                ? { iconURL: iconURL || savedIcon } : {}) });
    });
    const result = { ...payload, embeds };
    if (payload.files) result.files = payload.files.filter(file => !isBrandLogo(file));
    if (payload.attachments) result.attachments = payload.attachments.filter(attachment => !isBrandLogo(attachment));
    else if (message?.attachments?.some?.(isBrandLogo)) {
        result.attachments = [...message.attachments.values()].filter(attachment => !isBrandLogo(attachment))
            .map(attachment => ({ id: attachment.id }));
    }
    return result;
}

// A long team list sets payload.goToTop. Its button links to the message that shows the list, so it needs that
// message's ID; without one the button is left out. It ends the second button row, after the page buttons, and
// a one-page list gets that row for the button alone.
function withGoToTop(payload, interaction, messageId) {
    if (!payload || !('goToTop' in payload)) return payload;
    const { goToTop, ...rest } = payload;
    if (!goToTop || !messageId) return rest;
    const button = goToTopButton(messageUrl(interaction.guildId, interaction.channelId, messageId));
    const rows = [...rest.components || []];
    const [first, second] = rows.flatMap((row, index) => (row.toJSON?.() || row).components
        .every(component => component.type === ComponentType.Button) ? [index] : []);
    if (second !== undefined && (rows[second].toJSON?.() || rows[second]).components.length < 5) {
        rows[second] = ActionRowBuilder.from(rows[second]).addComponents(button);
    } else if (second === undefined && first !== undefined && rows.length < 5) {
        rows.splice(first + 1, 0, new ActionRowBuilder().addComponents(button));
    }
    return { ...rest, components: rows };
}

function withScoutLoading(interaction, work, options = {}) {
    const message = options.newMessage ? null : interaction.message;
    return withButtonLoading(interaction, async () => withGoToTop(scoutPayload(await work(), message), interaction, message?.id),
        options);
}

function similarNameList(names) {
    return names.map(item => `**${canonicalIgn(item.ign).replace(/([\\`*_~|])/gu, '\\$1')}** `
        + `(${item.scouts} ${item.scouts === 1 ? 'scout' : 'scouts'})`).join(', ');
}

// Warns an officer who saved an opponent name that this archive does not know yet but that resembles known names,
// as a typo such as "Osquiir93" for Osqiir93 would. Returns an empty string otherwise.
function similarNameWarning(ign, evidence, reportId) {
    if (!Array.isArray(evidence) || evidence.some(item => normalizeIgn(item.ign) === normalizeIgn(ign))) return '';
    const names = similarKnownNames(ign, evidence);
    if (!names.length) return '';
    return `\n⚠️ This archive has no other report for this opponent, but it has ${similarNameList(names)}. `
        + `If it is the same player, edit report \`${reportId}\` in \`/scout-settings\` → **Scout Reports** and use that spelling.`;
}

module.exports = { scoutPayload, scoutTextInput, similarNameList, similarNameWarning, withGoToTop, withScoutLoading };
