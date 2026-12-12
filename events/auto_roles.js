// Build role panels. Handles self-service role selections and color previews.
const {
    ActionRowBuilder,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    Events,
    MessageFlags,
    ModalBuilder,
    PermissionsBitField,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    TextInputBuilder,
    TextInputStyle
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const botConfig = require('../config.json');
const { SERVERS, selectionFeedback, logServerSelectionFailure, serverSelectionFailureMessage } = require('../features/pvp-scouting/ScoutServerSettings.js');
const { rolePanelReason } = require('../utils/roleAuditSource.js');
const { ColorRoleStore } = require('../utils/colorRoleStore.js');
const { ColorRoleLifecycle } = require('../utils/colorRoleLifecycle.js');


// AUTO ROLES - INTERNAL CONFIG TYPES
const SUPPORTED_AUTO_ROLE_MODES = new Set(['buttons', 'dropdown', 'color_roles']);
const CUSTOM_ID_PREFIX = 'cc:auto_roles';
const COLOR_ROLE_PRESET_PAGE_SIZE = 25;
const COLOR_ROLE_ANCHOR_ID = botConfig.colorRoleAnchorID;
const CUSTOM_COLOR_ROLE_ANCHOR_ID = botConfig.customColorRoleAnchorID;
const COLOR_ROLE_PANEL_PAGE = 0;
const COLOR_ROLE_PREVIEW_FILENAME = 'role-color-preview.png';
const COLOR_PREVIEW_MAX_AGE_MS = 14 * 60 * 1000;
const ACTIVE_COLOR_PREVIEWS = new Map();
const FALLBACK_MEMBER_LOCKS = new Map();
let fallbackPresetLock = Promise.resolve();
let fallbackColorStore = null;
const activeColorContext = {
    store: null,
    lifecycle: null,
    guildId: null,
    presetAnchorId: COLOR_ROLE_ANCHOR_ID,
    customAnchorId: CUSTOM_COLOR_ROLE_ANCHOR_ID
};

const COLOR_ROLE_PRESETS = [
    { id: 'sunset', name: 'Sunset Gradient', emoji: '🌇', primary: '#FF512F', secondary: '#DD2476' },
    { id: 'aurora', name: 'Aurora Gradient', emoji: '🌌', primary: '#00C9FF', secondary: '#92FE9D' },
    { id: 'cyber', name: 'Cyber Gradient', emoji: '🧬', primary: '#00F5A0', secondary: '#00D9F5' },
    { id: 'royal', name: 'Royal Gradient', emoji: '👑', primary: '#7F00FF', secondary: '#E100FF' },
    { id: 'ember', name: 'Ember Gradient', emoji: '🔥', primary: '#F97316', secondary: '#EF4444' },
    { id: 'ocean', name: 'Ocean Gradient', emoji: '🌊', primary: '#2563EB', secondary: '#06B6D4' },
    { id: 'midnight', name: 'Midnight Gradient', emoji: '🌙', primary: '#312E81', secondary: '#111827' },
    { id: 'atlantic_ocean', name: 'Atlantic Ocean Gradient', emoji: '🌊', primary: '#0EA5E9', secondary: '#1E3A8A' },
    { id: 'forest', name: 'Forest Gradient', emoji: '🌲', primary: '#166534', secondary: '#22C55E' },
    { id: 'blood_moon', name: 'Blood Moon Gradient', emoji: '🌕', primary: '#7F1D1D', secondary: '#DC2626' },
    { id: 'safari', name: 'Safari Gradient', emoji: '🦁', primary: '#C2B280', secondary: '#6B8E23' },
    { id: 'sunburst', name: 'Sunburst Gradient', emoji: '☀️', primary: '#FDE047', secondary: '#F97316' },
    { id: 'seafoam_green', name: 'Seafoam Green Gradient', emoji: '🐚', primary: '#2DD4BF', secondary: '#A7F3D0' },
    { id: 'imperial_blue', name: 'Imperial Blue Gradient', emoji: '🔵', primary: '#1D4ED8', secondary: '#312E81' },
    { id: 'ice', name: 'Ice', emoji: '🧊', primary: '#7DD3FC' },
    { id: 'amethyst', name: 'Amethyst', emoji: '💜', primary: '#9B59B6' },
    { id: 'violet', name: 'Violet', emoji: '🟣', primary: '#8B5CF6' },
    { id: 'pink', name: 'Pink', emoji: '🌸', primary: '#FF69B4' },
    { id: 'sakura', name: 'Sakura', emoji: '🌸', primary: '#FF7AB6' },
    { id: 'rose', name: 'Rose', emoji: '🌹', primary: '#ED4245' },
    { id: 'ember_orange', name: 'Ember Orange', emoji: '🔥', primary: '#F97316' },
    { id: 'golden_blaze', name: 'Golden Blaze', emoji: '🏆', primary: '#f1c40f' },
    { id: 'blurple', name: 'Blurple', emoji: '🟦', primary: '#5865F2' },
    { id: 'mint', name: 'Mint', emoji: '🟩', primary: '#57F287' },
    { id: 'olive_green', name: 'Olive Green', emoji: '🫒', primary: '#90be6d' }
];

const COLOR_NAME_HEX = {
    aqua: '#1ABC9C',
    cyan: '#1ABC9C',
    green: '#57F287',
    blue: '#3498DB',
    yellow: '#FEE75C',
    purple: '#9B59B6',
    pink: '#EB459E',
    fuchsia: '#EB459E',
    gold: '#F1C40F',
    orange: '#E67E22',
    red: '#ED4245',
    grey: '#95A5A6',
    gray: '#95A5A6',
    navy: '#34495E',
    white: '#FFFFFF',
    black: '#000000',
    blurple: '#5865F2',
    mint: '#57F287',
    rose: '#ED4245',
    amber: '#FEE75C',
    amethyst: '#9B59B6',
    ice: '#7DD3FC',
    darkaqua: '#11806A',
    darkcyan: '#11806A',
    darkgreen: '#1F8B4C',
    darkblue: '#206694',
    darkpurple: '#71368A',
    darkpink: '#AD1457',
    darkgold: '#C27C0E',
    darkorange: '#A84300',
    darkred: '#992D22',
    darkgrey: '#979C9F',
    darkgray: '#979C9F',
    lightgrey: '#BCC0C0',
    lightgray: '#BCC0C0',
    darknavy: '#2C3E50',
    greyple: '#99AAB5',
    grayple: '#99AAB5',
    notquiteblack: '#23272A',
    atlantic: '#0EA5E9',
    atlanticocean: '#0EA5E9',
    forest: '#166534',
    violet: '#8B5CF6',
    bloodmoon: '#7F1D1D',
    safari: '#C2B280',
    emberorange: '#F97316',
    sunburst: '#FDE047',
    goldenblaze: '#F59E0B',
    olive: '#808000',
    olivegreen: '#808000',
    seafoam: '#2DD4BF',
    seafoamgreen: '#2DD4BF',
    imperial: '#1D4ED8',
    imperialblue: '#1D4ED8'
};


function autoRoleChoiceConfig({
    key,
    label,
    roleId,
    emojiName = null,
    emojiId = null,
    unicodeEmoji = null,
    buttonStyle = ButtonStyle.Success,
    row = 0
}) {
    return {
        key,
        label,
        roleId,
        emojiName,
        emojiId,
        unicodeEmoji,
        buttonStyle,
        row,
        get emoji() {
            if (emojiId !== null && emojiName !== null) {
                return `<:${emojiName}:${emojiId}>`;
            }
            return unicodeEmoji;
        }
    };
}


function autoRolePanelConfig({
    key,
    name,
    active,
    mode,
    allowMultiple,
    defaultChannelId,
    title,
    titleUrl,
    description,
    colorHex,
    imagePath,
    imageFilename,
    imageFooterPath,
    imageFooterFilename,
    footerText,
    messageText,
    dropdownPlaceholder,
    roles,
    // Optional Author (Only add "author" fields to a panel when the author field should be shown)
    authorName = null,
    authorIconUrl = null,
    authorUrl = null
}) {
    return {
        key,
        name,
        active,
        mode,
        allowMultiple,
        defaultChannelId,
        title,
        titleUrl,
        description,
        colorHex,
        imagePath,
        imageFilename,
        imageFooterPath,
        imageFooterFilename,
        footerText,
        messageText,
        dropdownPlaceholder,
        roles,
        authorName,
        authorIconUrl,
        authorUrl,
        get safeMode() {
            const safeMode = mode.trim().toLowerCase();
            if (!SUPPORTED_AUTO_ROLE_MODES.has(safeMode)) {
                return 'buttons';
            }
            return safeMode;
        },
        get colorValue() {
            return Number.parseInt(colorHex.trim().replace(/^#/, ''), 16);
        },
        customIdForRole(roleKey) {
            return `${CUSTOM_ID_PREFIX}:${key}:button:${roleKey}`;
        },
        get selectCustomId() {
            return `${CUSTOM_ID_PREFIX}:${key}:select`;
        }
    };
}


// =============================================================================
// AUTO ROLE PANELS
//
// To make a new panel:
// 1. Copy only the block between "AUTO ROLE PANEL: Region Roles" and "AUTO ROLE PANEL END!".
// 2. Paste it below the existing panel.
// 3. Change the variable name, key, name, embed text, roles, etc.
// 4. Add the new variable name to "AUTO_ROLE_PANELS" below.
// 5. Use the '/auto_roles_send' command to select the panel you created and post it in a channel.
//
// =============================================================================
// AUTO ROLE PANEL: Region Roles
// =============================================================================
const REGION_ROLES_PANEL = autoRolePanelConfig({
    key: 'region_roles',
    name: 'Region Roles',
    active: true,
    mode: 'dropdown',
    allowMultiple: false,
    defaultChannelId: null,
    title: 'Region Roles',
    titleUrl: botConfig.brandingImageURL,
    description:
        '### Please select your region from the dropdown menu\n' +
        'This way we can see where CC Members are playing from <:man_of_culture:1186287184106496112>',
    colorHex: '#452366',
    imagePath: 'images/world_globe.png',
    imageFilename: 'world_globe.png',
    imageFooterPath: 'images/cc_logo.webp',
    imageFooterFilename: 'cc_logo.webp',
    footerText: 'Crow Control Discord Roles',
    messageText: null,
    dropdownPlaceholder: 'Select your Region here!',
    roles: [
        autoRoleChoiceConfig({
            key: 'europe',
            label: 'Europe',
            roleId: '1520931401577533603',
            unicodeEmoji: '🏰'
        }),
        autoRoleChoiceConfig({
            key: 'north_america',
            label: 'North America',
            roleId: '1520931563444113629',
            unicodeEmoji: '🗽'
        }),
        autoRoleChoiceConfig({
            key: 'south_america',
            label: 'South America',
            roleId: '1520931622348914848',
            unicodeEmoji: '🦜'
        }),
        autoRoleChoiceConfig({
            key: 'middle_east',
            label: 'Middle East',
            roleId: '1520931645987750073',
            unicodeEmoji: '🕌'
        }),
        autoRoleChoiceConfig({
            key: 'africa',
            label: 'Africa',
            roleId: '1520931702107541577',
            unicodeEmoji: '🦁'
        }),
        autoRoleChoiceConfig({
            key: 'central_asia',
            label: 'Central Asia',
            roleId: '1520931875332423870',
            unicodeEmoji: '🏔️'
        }),
        autoRoleChoiceConfig({
            key: 'south_asia',
            label: 'South Asia',
            roleId: '1520931963874312407',
            unicodeEmoji: '🪷'
        }),
        autoRoleChoiceConfig({
            key: 'southeast_asia',
            label: 'South-east Asia',
            roleId: '1520932030618140936',
            unicodeEmoji: '🌴'
        }),
        autoRoleChoiceConfig({
            key: 'east_asia',
            label: 'East Asia',
            roleId: '1520932076390449192',
            unicodeEmoji: '🏯'
        }),
        autoRoleChoiceConfig({
            key: 'central_america_caribbean',
            label: 'Central America & Caribbean',
            roleId: '1520932133613604937',
            unicodeEmoji: '🏝️'
        }),
        autoRoleChoiceConfig({
            key: 'australia_oceania',
            label: 'Australia & Oceania',
            roleId: '1520932452682436748',
            unicodeEmoji: '🦘'
        })
    ]
});
// =============================================================================
// AUTO ROLE PANEL: Region Server Roles - END!
// =============================================================================


// =============================================================================
// AUTO ROLE PANEL: Guild Roles
// =============================================================================
const GUILD_ROLES_PANEL = autoRolePanelConfig({
    key: 'guild_roles',
    name: 'Guild Roles',
    active: true,
    mode: 'buttons',
    allowMultiple: true,
    defaultChannelId: null,
    title: 'Crow Control Guild Roles',
    titleUrl: botConfig.brandingImageURL,
    description:
        '**Choose your Guild Roles by clicking the buttons below.**\nYou can select multiple roles. ' +
        'To remove a role, simply click the button corresponding to the role you want to remove.\n' +
        '-# - Select **PvP ⚔️** if you are interested in PvP-related content.\n' +
        '-# - Select **Dungeon 🧙‍♂️** to receive pings for Dungeon runs.\n' +
        '-# - Select **Level / EV ✨** to receive pings for service requests.\n' +
        '-# - Select **Dex Service 🤝** to receive pings for service requests.\n' +
        '-# - Select **PRO Auctions 🔔** to receive pings for new **[Auctions](https://discord.com/channels/1148499020038295582/1566940660274303016)**.\n' +
        // '-# - Select **PRO Notifications 🔔** to receive notifications about useful game information, updates, and upcoming events.\n' +
        '-# - Select **Stream 🔔** to receive pings when someone from the Guild streams. You can also ping this role when you go live.\n' +
        '-# - Select your **Server Roles**. <@1470242342383521943> will remember your **Server** choice and use it for future commands.',
    colorHex: '#452366',
    imagePath: 'images/cc_logo.webp',
    imageFilename: 'cc_logo.webp',
    imageFooterPath: 'images/cc_logo.webp',
    imageFooterFilename: 'cc_logo.webp',
    footerText: 'Crow Control Discord Roles',
    messageText: null,
    dropdownPlaceholder: null,
    roles: [
        autoRoleChoiceConfig({
            key: 'pvp',
            label: 'PvP',
            roleId: '1180559388256239677',
            unicodeEmoji: '⚔',
            buttonStyle: ButtonStyle.Success,
            row: 0
        }),
        autoRoleChoiceConfig({
            key: 'dungeon',
            label: 'Dungeon',
            roleId: '1184113333482299522',
            unicodeEmoji: '🧙‍♂️',
            buttonStyle: ButtonStyle.Success,
            row: 0
        }),
        autoRoleChoiceConfig({
            key: 'hunter',
            label: 'Hunter',
            roleId: '1180559383432810517',
            unicodeEmoji: '💎',
            buttonStyle: ButtonStyle.Success,
            row: 0
        }),
        autoRoleChoiceConfig({
            key: 'level_ev_trainer',
            label: 'Level / EV Trainer',
            roleId: '1180763923297882212',
            unicodeEmoji: '✨',
            buttonStyle: ButtonStyle.Success,
            row: 0
        }),
        autoRoleChoiceConfig({
            key: 'dex_service',
            label: 'Dex Service',
            roleId: '1390042564174024815',
            unicodeEmoji: '🤝',
            buttonStyle: ButtonStyle.Success,
            row: 0
        }),
        autoRoleChoiceConfig({
            key: 'gold',
            label: 'Gold',
            roleId: botConfig.goldRoleID,
            emojiName: SERVERS.gold.emoji.name,
            emojiId: SERVERS.gold.emoji.id,
            buttonStyle: ButtonStyle.Primary,
            row: 1
        }),
        autoRoleChoiceConfig({
            key: 'silver',
            label: 'Silver',
            roleId: botConfig.silverRoleID,
            emojiName: SERVERS.silver.emoji.name,
            emojiId: SERVERS.silver.emoji.id,
            buttonStyle: ButtonStyle.Primary,
            row: 1
        }),
        autoRoleChoiceConfig({
            key: 'cross',
            label: 'Cross Server',
            roleId: null,
            unicodeEmoji: SERVERS.cross.emoji,
            buttonStyle: ButtonStyle.Primary,
            row: 1
        }),
        autoRoleChoiceConfig({
            key: 'pro_auctions',
            label: 'PRO Auctions',
            roleId: '1537991574162640906',
            unicodeEmoji: '🔔',
            buttonStyle: ButtonStyle.Secondary,
            row: 1
        }),
        autoRoleChoiceConfig({
            key: 'stream',
            label: 'Stream',
            roleId: '1368716918420148314',
            unicodeEmoji: '🔔',
            buttonStyle: ButtonStyle.Secondary,
            row: 1
        })
    ]
});
// =============================================================================
// AUTO ROLE PANEL END!
// =============================================================================


// =============================================================================
// AUTO ROLE PANEL: Color Roles
// =============================================================================
const COLOR_ROLES_PANEL = autoRolePanelConfig({
    key: 'color_roles',
    name: 'Color Roles',
    active: true,
    mode: 'color_roles',
    allowMultiple: false,
    defaultChannelId: null,
    title: 'Choose your personal display color',
    titleUrl: botConfig.brandingImageURL,
    description:
        '**You can change your name color in 3 different ways:**\n' +
        '- Pick a **preset color** (solid or gradient) from the dropdown\n' +
        '- Generate a **random** solid or gradient color\n' +
        '- Enter your own **custom** solid or gradient color:\n' +
        '  - **Custom Color** accepts one color like `blue` or `#5865F2`.\n' +
        '  - **Custom Gradient** accepts two colors like `dark red` and `purple`, or `#FF512F` and `#DD2476`.\n' +
        '  - -# Your personal color role will be named after your username.\n' +
        'When you have selected a color, you will see a preview of the color.\n' +
        'Press **Confirm** after previewing to update your personal color.\n' +
        'To remove your personal role colors, press the red **Clear** button.',
    colorHex: '#5865F2',
    imagePath: 'images/cc_logo.webp',
    imageFilename: 'cc_logo.webp',
    imageFooterPath: 'images/cc_logo.webp',
    imageFooterFilename: 'cc_logo.webp',
    footerText: 'Crow Control Discord Roles',
    messageText: null,
    dropdownPlaceholder: 'Select preset colors here!',
    roles: []
});
// =============================================================================
// AUTO ROLE PANEL END!
// =============================================================================


const AUTO_ROLE_PANELS = [
    REGION_ROLES_PANEL,
    GUILD_ROLES_PANEL,
    COLOR_ROLES_PANEL
];


// ===============
// INTERNAL LOGIC
// ===============


function getActiveAutoRolePanels() {
    return AUTO_ROLE_PANELS.filter(panel => panel.active);
}


function findAutoRolePanel(value) {
    const normalized = value.trim().toLowerCase();
    return AUTO_ROLE_PANELS.find(panel =>
        panel.key.toLowerCase() === normalized || panel.name.toLowerCase() === normalized
    ) ?? null;
}


async function autoRolePanelAutocomplete(interaction) {
    const current = interaction.options.getFocused();
    const currentLower = current.trim().toLowerCase();
    let panels = getActiveAutoRolePanels();

    if (currentLower) {
        panels = panels.filter(panel =>
            panel.name.toLowerCase().includes(currentLower) ||
            panel.key.toLowerCase().includes(currentLower)
        );
    }

    return interaction.respond(
        panels.slice(0, 25).map(panel => ({
            name: panel.name.slice(0, 100),
            value: panel.key.slice(0, 100)
        }))
    );
}


function buildAutoRoleEmbed(panel) {
    const embed = new EmbedBuilder()
        .setTitle(panel.title)
        .setDescription(panel.description)
        .setColor(panel.colorValue);

    if (panel.titleUrl) {
        embed.setURL(panel.titleUrl);
    }

    if (panel.authorName) {
        embed.setAuthor({
            name: panel.authorName,
            iconURL: panel.authorIconUrl,
            url: panel.authorUrl
        });
    }

    embed.setThumbnail(`attachment://${panel.imageFilename}`);
    embed.setFooter({ text: panel.footerText, iconURL: `attachment://${panel.imageFooterFilename}` });
    return embed;
}


function buildAutoRoleFiles(panel) {
    const fileConfigs = [
        { filePath: panel.imagePath, filename: panel.imageFilename },
        { filePath: panel.imageFooterPath, filename: panel.imageFooterFilename }
    ];
    const seenFilenames = new Set();
    const files = [];

    for (const fileConfig of fileConfigs) {
        if (seenFilenames.has(fileConfig.filename)) continue;
        seenFilenames.add(fileConfig.filename);

        const fullPath = path.join(__dirname, '..', fileConfig.filePath);
        if (!fs.existsSync(fullPath)) {
            const err = new Error(`Could not find ${fileConfig.filePath}`);
            err.code = 'ENOENT';
            err.filePath = fileConfig.filePath;
            throw err;
        }

        files.push(new AttachmentBuilder(fullPath, { name: fileConfig.filename }));
    }

    return files;
}


async function sendHiddenFeedback(interaction, content) {
    const payload = {
        content,
        allowedMentions: { parse: [] }
    };

    if (interaction.deferred) {
        await interaction.editReply(payload);
        return;
    }

    if (interaction.replied) {
        await interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
        return;
    }

    await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}


async function deferHidden(interaction) {
    if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
}


async function deferPreviewUpdate(interaction) {
    if (!interaction.deferred && !interaction.replied) {
        await interaction.deferUpdate();
    }
}


function colorPreviewKey(interaction) {
    return `${interaction.guildId ?? 'dm'}:${interaction.user.id}`;
}


function pruneExpiredColorPreviews(now = Date.now()) {
    for (const [key, entry] of ACTIVE_COLOR_PREVIEWS) {
        if (now - entry.createdAt > COLOR_PREVIEW_MAX_AGE_MS) {
            ACTIVE_COLOR_PREVIEWS.delete(key);
        }
    }
}


async function deletePreviousColorPreview(interaction) {
    const now = Date.now();
    pruneExpiredColorPreviews(now);
    const key = colorPreviewKey(interaction);
    const previous = ACTIVE_COLOR_PREVIEWS.get(key);
    if (!previous) return;

    ACTIVE_COLOR_PREVIEWS.delete(key);
    if (now - previous.createdAt > COLOR_PREVIEW_MAX_AGE_MS) return;

    await previous.cleanup().catch(() => { });
}


function rememberColorPreview(interaction, cleanup) {
    const now = Date.now();
    pruneExpiredColorPreviews(now);
    ACTIVE_COLOR_PREVIEWS.set(colorPreviewKey(interaction), {
        cleanup,
        createdAt: now
    });
}


function forgetColorPreview(interaction) {
    ACTIVE_COLOR_PREVIEWS.delete(colorPreviewKey(interaction));
}


async function editPreviewFeedback(interaction, content) {
    const payload = {
        content,
        embeds: [],
        components: [],
        files: [],
        attachments: [],
        allowedMentions: { parse: [] }
    };

    if (interaction.deferred || interaction.replied) {
        await interaction.editReply(payload);
    } else {
        await interaction.update(payload);
    }

    forgetColorPreview(interaction);
}


async function memberFromInteraction(interaction) {
    if (interaction.member?.roles?.cache) {
        return interaction.member;
    }

    if (!interaction.guild) {
        return null;
    }

    try {
        return await interaction.guild.members.fetch(interaction.user.id);
    } catch {
        return null;
    }
}


function getConfiguredRole(guild, choice) {
    return guild.roles.cache.get(choice.roleId) ?? null;
}


async function manageableRoleError(guild, role) {
    if (role.id === botConfig.ccRoleID) return 'The Crow Control role is managed automatically by your CC Server Tag. Equip or remove the tag to change this role.';
    const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
    if (me === null) {
        return 'Bot role setup is incomplete.';
    }

    if (!me.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
        return 'The bot needs **Manage Roles** to update roles.';
    }

    if (role.comparePositionTo(me.roles.highest) >= 0) {
        return `The bot role must be higher than ${role} before this role can be managed.`;
    }

    return null;
}


function hasEnhancedRoleColors(guild) {
    return guild.features?.includes?.('ENHANCED_ROLE_COLORS') ?? false;
}


function normalizeHex(input) {
    const raw = input?.trim().replace(/^#/, '').toUpperCase();
    if (!raw || !/^[0-9A-F]{6}$/.test(raw)) {
        return null;
    }

    return `#${raw}`;
}


function colorNameKey(input) {
    return input?.trim().toLowerCase().replace(/[\s_-]+/g, '') ?? '';
}


function normalizeColorInput(input) {
    const hex = normalizeHex(input);
    if (hex) {
        return hex;
    }

    return COLOR_NAME_HEX[colorNameKey(input)] ?? null;
}


function colorIdPart(hex) {
    return hex.replace(/^#/, '').toUpperCase();
}


function colorFromIdPart(value) {
    return normalizeHex(value);
}


function getPresetById(presetId) {
    return COLOR_ROLE_PRESETS.find(preset => preset.id === presetId) ?? null;
}


function presetToStyle(preset) {
    return {
        kind: 'preset',
        presetId: preset.id,
        name: preset.name,
        emoji: preset.emoji,
        primary: preset.primary,
        secondary: preset.secondary ?? null
    };
}


function customStyle(type, primary, secondary = null) {
    return {
        kind: 'custom',
        presetId: null,
        name: type === 'gradient' ? 'Custom Gradient' : 'Custom Color',
        emoji: type === 'gradient' ? '🌈' : '🎨',
        primary,
        secondary
    };
}


function randomStyle(type, primary, secondary = null) {
    return {
        ...customStyle(type, primary, secondary),
        randomGenerated: true,
        name: type === 'gradient' ? 'Random Gradient' : 'Random Color'
    };
}


function isGradientStyle(style) {
    return Boolean(style.secondary);
}


function styleType(style) {
    return isGradientStyle(style) ? 'gradient' : 'solid';
}


function styleText(style) {
    return isGradientStyle(style)
        ? `${style.primary} → ${style.secondary}`
        : style.primary;
}


function parseApplyStyle(args) {
    const [type, primaryRaw, secondaryRaw] = args;
    if (type === 'preset') {
        const preset = getPresetById(primaryRaw);
        return preset ? presetToStyle(preset) : null;
    }

    const primary = colorFromIdPart(primaryRaw);
    if (!primary) return null;

    if (type === 'solid') {
        return customStyle('solid', primary);
    }

    if (type === 'gradient') {
        const secondary = colorFromIdPart(secondaryRaw);
        if (!secondary) return null;
        return customStyle('gradient', primary, secondary);
    }

    return null;
}


function randomHexColor() {
    const value = Math.floor(Math.random() * 0xFFFFFF) + 1;
    return `#${value.toString(16).padStart(6, '0').toUpperCase()}`;
}


function getRandomSolidStyle() {
    return randomStyle('solid', randomHexColor());
}


function getRandomGradientStyle() {
    let primary = randomHexColor();
    let secondary = randomHexColor();
    while (secondary === primary) {
        secondary = randomHexColor();
    }

    return randomStyle('gradient', primary, secondary);
}


function escapeSvgText(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}


async function makeColorPreviewPng(style) {
    const width = 900;
    const height = 360;
    const fill = isGradientStyle(style)
        ? 'url(#roleGradient)'
        : style.primary;
    const gradient = isGradientStyle(style)
        ? `<defs><linearGradient id="roleGradient" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="${style.primary}"/><stop offset="100%" stop-color="${style.secondary}"/></linearGradient></defs>`
        : '';
    const svg = `
<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
  ${gradient}
  <rect width="${width}" height="${height}" fill="#111827"/>
  <rect x="60" y="60" width="780" height="185" rx="36" fill="${fill}"/>
  <text x="450" y="292" fill="#F9FAFB" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="700">${escapeSvgText(styleText(style))}</text>
</svg>`;

    return sharp(Buffer.from(svg)).png().toBuffer();
}


function buildApplyCustomId(style) {
    if (style.kind === 'preset' && style.presetId) {
        return `${CUSTOM_ID_PREFIX}:color_roles:apply:preset:${style.presetId}:none`;
    }

    return `${CUSTOM_ID_PREFIX}:color_roles:apply:${styleType(style)}:${colorIdPart(style.primary)}:${style.secondary ? colorIdPart(style.secondary) : 'none'}`;
}


function getColorPanelPageFromMessage(message) {
    for (const row of message?.components ?? []) {
        for (const component of row.components ?? []) {
            const match = component.customId?.match(/^cc:auto_roles:color_roles:select:(\d+)$/);
            if (match) {
                return Number(match[1]) || COLOR_ROLE_PANEL_PAGE;
            }
        }
    }

    return COLOR_ROLE_PANEL_PAGE;
}


function getColorPanelSourceFromInteraction(interaction, page = getColorPanelPageFromMessage(interaction.message)) {
    if (!interaction.message?.id || !interaction.channelId) {
        return null;
    }

    return {
        page,
        channelId: interaction.channelId,
        messageId: interaction.message.id
    };
}


function encodeColorPanelSource(source) {
    if (!source?.channelId || !source?.messageId) {
        return '';
    }

    return `:${source.page ?? COLOR_ROLE_PANEL_PAGE}:${source.channelId}:${source.messageId}`;
}


function parseColorPanelSource(parts) {
    const [pageRaw, channelId, messageId] = parts;
    if (!/^\d{17,20}$/.test(channelId ?? '') || !/^\d{17,20}$/.test(messageId ?? '')) {
        return null;
    }

    return {
        page: Number(pageRaw) || COLOR_ROLE_PANEL_PAGE,
        channelId,
        messageId
    };
}


function colorPanelUrl(source, interaction) {
    if (!source?.channelId || !source?.messageId || !interaction.guildId) {
        return null;
    }

    return `https://discord.com/channels/${interaction.guildId}/${source.channelId}/${source.messageId}`;
}


async function refreshColorRolePanelMessage(message, page = COLOR_ROLE_PANEL_PAGE) {
    if (!message?.edit) {
        return;
    }

    await message.edit({ components: buildColorRoleComponents(page) }).catch(err => {
        console.warn('[CC LOG] Could not refresh Color Roles panel components:', err);
    });
}


function buildPreviewComponents(style, source, interaction) {
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(buildApplyCustomId(style))
            .setLabel('Confirm')
            .setStyle(ButtonStyle.Success)
    );

    const url = colorPanelUrl(source, interaction);
    if (url) {
        row.addComponents(
            new ButtonBuilder()
                .setLabel('Back to Color Roles')
                .setStyle(ButtonStyle.Link)
                .setURL(url)
        );
    }

    row.addComponents(
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:dismiss`)
            .setLabel('Close Preview')
            .setStyle(ButtonStyle.Danger)
    );

    return [row];
}


async function dismissHiddenPreview(interaction) {
    if (!interaction.deferred && !interaction.replied) {
        await interaction.deferUpdate();
    }

    forgetColorPreview(interaction);

    try {
        await interaction.deleteReply();
    } catch (err) {
        await interaction.editReply({
            content: 'Preview closed.',
            embeds: [],
            components: [],
            attachments: []
        }).catch(fallbackErr => {
            console.warn('[CC LOG] Could not dismiss color preview:', fallbackErr);
        });
    }
}


async function sendColorPreview(interaction, style, source = null, colorOptions = null) {
    const ctx = resolveColorContext(colorOptions);
    if (!isColorRoleGuild(interaction.guild, ctx)) {
        await sendHiddenFeedback(interaction, 'This panel only works inside the server.');
        return false;
    }

    if (isGradientStyle(style) && !hasEnhancedRoleColors(interaction.guild)) {
        await sendHiddenFeedback(interaction, '### ❌ Gradient colors are not available on this server.');
        return false;
    }

    // Removing the previous preview and rendering the PNG can both take time.
    // Reserve the private response before either operation starts.
    await deferHidden(interaction);
    await deletePreviousColorPreview(interaction);

    const previewPng = await makeColorPreviewPng(style);
    const attachment = new AttachmentBuilder(previewPng, { name: COLOR_ROLE_PREVIEW_FILENAME });
    const content = style.randomGenerated
        ? `### <@${interaction.user.id}>, please confirm that you want to use this randomly generated color:\n**💻  ${style.name}** (${styleText(style)})`
        : `### <@${interaction.user.id}>, please confirm that you want to use this color:\n**${style.emoji ?? '🎨'}  ${style.name}** (${styleText(style)})`;
    const payload = {
        content,
        files: [attachment],
        components: buildPreviewComponents(style, source, interaction),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { users: [interaction.user.id] }
    };

    if (interaction.deferred) {
        await interaction.editReply(payload);
        rememberColorPreview(interaction, () => interaction.deleteReply());
        return true;
    }

    if (interaction.replied) {
        const message = await interaction.followUp(payload);
        rememberColorPreview(interaction, () => interaction.webhook.deleteMessage(message.id));
        return true;
    }

    await interaction.reply(payload);
    rememberColorPreview(interaction, () => interaction.deleteReply());
    return true;
}


function buildSolidColorModal(source = null) {
    const modal = new ModalBuilder()
        .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:modal_submit:solid${encodeColorPanelSource(source)}`)
        .setTitle('Custom Solid Color');

    const hexInput = new TextInputBuilder()
        .setCustomId('hex_color')
        .setLabel('Color name or hex code')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('blue or #5865F2')
        .setRequired(true)
        .setMaxLength(32);

    modal.addComponents(new ActionRowBuilder().addComponents(hexInput));
    return modal;
}


function buildGradientColorModal(source = null) {
    const modal = new ModalBuilder()
        .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:modal_submit:gradient${encodeColorPanelSource(source)}`)
        .setTitle('Custom Gradient Color');

    const startInput = new TextInputBuilder()
        .setCustomId('start_color')
        .setLabel('Start-color name or hex code')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('red or #FF512F')
        .setRequired(true)
        .setMaxLength(32);

    const endInput = new TextInputBuilder()
        .setCustomId('end_color')
        .setLabel('End-color name or hex code')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('purple or #DD2476')
        .setRequired(true)
        .setMaxLength(32);

    modal.addComponents(
        new ActionRowBuilder().addComponents(startInput),
        new ActionRowBuilder().addComponents(endInput)
    );
    return modal;
}


function discordErrorCode(error) {
    return Number(error?.code ?? error?.rawError?.code);
}


function isColorRoleGuild(guild, ctx) {
    return Boolean(guild) && (!ctx.guildId || String(guild.id) === String(ctx.guildId));
}


function isGuildAvailable(guild) {
    return Boolean(guild) && guild.available !== false;
}


async function fetchRoleById(guild, roleId) {
    if (!roleId) return null;
    const cached = guild.roles.cache.get(roleId);
    if (cached !== undefined) return cached;
    try {
        return (await guild.roles.fetch(roleId)) ?? null;
    } catch (error) {
        if (discordErrorCode(error) === 10011) return null;
        throw error;
    }
}


async function getBotMember(guild) {
    return guild.members.me ?? await guild.members.fetchMe().catch(() => null);
}


async function maybePositionRoleUnderAnchor(guild, role, anchorRoleId, anchorLabel) {
    const me = await getBotMember(guild);
    if (me === null) {
        console.warn(`[CC LOG] Could not fetch bot member while positioning ${role.name}.`);
        return false;
    }

    if (!me.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
        console.warn(`[CC LOG] Bot is missing Manage Roles; cannot position ${role.name}.`);
        return false;
    }

    let anchorRole = null;
    try {
        anchorRole = await fetchRoleById(guild, anchorRoleId);
    } catch (err) {
        console.warn(`[CC LOG] Could not look up ${anchorLabel} role ${anchorRoleId}:`, err);
        return false;
    }
    if (anchorRole === null) {
        console.warn(`[CC LOG] ${anchorLabel} role not found: ${anchorRoleId}`);
        return false;
    }

    if (anchorRole.comparePositionTo(me.roles.highest) >= 0) {
        console.warn(`[CC LOG] Bot role must be above the ${anchorLabel} role.`);
        return false;
    }

    if (role.comparePositionTo(me.roles.highest) >= 0) {
        console.warn(`[CC LOG] Bot role must be above ${role.name} before it can move it.`);
        return false;
    }

    if (role.position === anchorRole.position - 1) {
        return true;
    }

    const targetPosition = role.position > anchorRole.position
        ? anchorRole.position
        : Math.max(anchorRole.position - 1, 1);
    try {
        await guild.roles.setPosition(role.id, targetPosition, { reason: `Move ${role.name} under ${anchorLabel}` });
        return true;
    } catch (err) {
        console.warn(`[CC LOG] Could not position ${role.name} under ${anchorLabel}:`, err);
        return false;
    }
}


function resolveColorContext(options = null) {
    const opts = options || {};
    const hasExplicitStore = Boolean(opts.colorRoleStore);
    let store = opts.colorRoleStore || activeColorContext.store;
    if (!store) {
        if (!fallbackColorStore) {
            fallbackColorStore = new ColorRoleStore({ filePath: path.join(__dirname, '..', 'data', 'color_roles.json') });
        }
        store = fallbackColorStore;
    }
    const lifecycle = opts.colorRoleLifecycle ?? (hasExplicitStore ? null : activeColorContext.lifecycle) ?? null;
    const guildId = opts.guildId ?? lifecycle?.guildId ?? (hasExplicitStore ? null : activeColorContext.guildId) ?? null;
    return {
        store,
        lifecycle,
        guildId: guildId ? String(guildId) : null,
        presetAnchorId: opts.colorRoleAnchorID ?? activeColorContext.presetAnchorId ?? COLOR_ROLE_ANCHOR_ID,
        customAnchorId: opts.customColorRoleAnchorID ?? activeColorContext.customAnchorId ?? CUSTOM_COLOR_ROLE_ANCHOR_ID
    };
}


function runWithMemberLock(ctx, memberId, work) {
    if (ctx.lifecycle?.withMemberLock) {
        return ctx.lifecycle.withMemberLock(memberId, work);
    }
    const key = String(memberId);
    const previous = FALLBACK_MEMBER_LOCKS.get(key) || Promise.resolve();
    const run = previous.catch(() => {}).then(work);
    const tracked = run.catch(() => {}).finally(() => {
        if (FALLBACK_MEMBER_LOCKS.get(key) === tracked) {
            FALLBACK_MEMBER_LOCKS.delete(key);
        }
    });
    FALLBACK_MEMBER_LOCKS.set(key, tracked);
    return run;
}


function runWithPresetLock(ctx, work) {
    if (ctx.lifecycle?.withPresetLock) {
        return ctx.lifecycle.withPresetLock(work);
    }
    const run = fallbackPresetLock.catch(() => {}).then(work);
    fallbackPresetLock = run.catch(() => {});
    return run;
}


function discordRoleColorHex(hex) {
    const normalized = normalizeHex(hex);
    if (!normalized) return null;
    // Discord interprets #000000 as "no color", so pure black is stored as #000001.
    return normalized === '#000000' ? '#000001' : normalized;
}


function roleColorInt(hex) {
    const applied = discordRoleColorHex(hex);
    return applied ? Number.parseInt(applied.slice(1), 16) : null;
}


function roleColorsPayload(style) {
    return {
        primaryColor: discordRoleColorHex(style.primary),
        secondaryColor: style.secondary ? discordRoleColorHex(style.secondary) : null,
        tertiaryColor: null
    };
}


function normalizeRoleColorInt(value) {
    if (value == null) return null;
    if (typeof value === 'string') {
        const parsed = Number.parseInt(value.trim().replace(/^#/, ''), 16);
        return Number.isFinite(parsed) ? parsed : null;
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
}


function roleMatchesStyleColors(role, style) {
    const primary = normalizeRoleColorInt(role.colors?.primaryColor ?? role.color ?? 0);
    const secondary = normalizeRoleColorInt(role.colors?.secondaryColor ?? null);
    const tertiary = normalizeRoleColorInt(role.colors?.tertiaryColor ?? null);
    return primary === roleColorInt(style.primary)
        && (secondary ?? null) === (style.secondary ? roleColorInt(style.secondary) : null)
        && (tertiary ?? null) === null;
}


function getMemberColorRoleName(member, user) {
    return member.nickname || user.globalName || user.username;
}


function getAllPresetRoleIds(store = null) {
    return new Set((store?.getAllPresetRoleIds?.() ?? []).map(String));
}


function getPresetColorRoles(guild, store = null) {
    const roles = [];
    for (const roleId of getAllPresetRoleIds(store)) {
        const role = guild.roles?.cache?.get(roleId) ?? null;
        if (role !== null) roles.push(role);
    }
    return roles;
}


function isPresetColorRole(roleOrId, store = null) {
    const id = typeof roleOrId === 'string' ? roleOrId : roleOrId?.id;
    if (!id) return false;
    return getAllPresetRoleIds(store).has(String(id));
}


function roleHasProtectedPermissions(role) {
    return Boolean(role?.managed) || (role?.permissions?.bitfield ?? 0n) !== 0n;
}


function hasOtherRoleHolder(guild, roleId, memberId, extraMembers = null) {
    const targetMemberId = String(memberId);
    for (const holder of extraMembers?.values?.() ?? []) {
        if (String(holder.id) !== targetMemberId && holder.roles?.cache?.has(roleId)) {
            return true;
        }
    }
    for (const holder of guild.members?.cache?.values?.() ?? []) {
        if (String(holder.id) !== targetMemberId && holder.roles?.cache?.has(roleId)) {
            return true;
        }
    }
    return false;
}


async function getSavedPersonalColorRole(guild, memberId, store) {
    if (!isGuildAvailable(guild)) return null;
    const roleId = store.getCustomRoleId(memberId);
    if (!roleId) return null;
    if (isPresetColorRole(roleId, store)) return null;

    const role = await fetchRoleById(guild, roleId);
    if (role === null) {
        if (isGuildAvailable(guild)) {
            store.setCustomRoleId(memberId, null);
        }
        return null;
    }

    if (roleHasProtectedPermissions(role)) {
        console.warn(
            `[CC LOG] Personal color role ${role.id} was given permissions or became managed; ` +
            'keeping it and removing it from managed color roles.'
        );
        store.setCustomRoleId(memberId, null);
        return null;
    }

    return role;
}


async function findMatchingPresetRole(guild, preset, presetStyle, store) {
    const reserved = new Set([
        ...getAllPresetRoleIds(store),
        ...(store?.getAllCustomRoleIds?.() ?? []).map(String)
    ]);
    const matchInCache = () => {
        for (const role of guild.roles?.cache?.values?.() ?? []) {
            if (
                role.name === preset.name
                && !reserved.has(String(role.id))
                && !role.managed
                && !role.hoist
                && !role.mentionable
                && (role.permissions?.bitfield ?? 0n) === 0n
                && roleMatchesStyleColors(role, presetStyle)
            ) {
                return role;
            }
        }
        return null;
    };

    const cached = matchInCache();
    if (cached !== null) return cached;
    if (typeof guild.roles?.fetch === 'function') {
        await guild.roles.fetch();
        return matchInCache();
    }
    return null;
}


async function resolveOrCreatePresetRole(guild, preset, ctx) {
    const presetStyle = presetToStyle(preset);
    return runWithPresetLock(ctx, async () => {
        if (!isGuildAvailable(guild)) {
            return { error: 'Role update failed. Try again shortly.' };
        }
        const savedId = ctx.store.getPresetRoleId(preset.id);
        if (savedId) {
            const saved = await fetchRoleById(guild, savedId);
            if (saved !== null) return { role: saved };
            ctx.store.setPresetRoleId(preset.id, null);
        }

        const existing = await findMatchingPresetRole(guild, preset, presetStyle, ctx.store);
        if (existing !== null) {
            ctx.store.setPresetRoleId(preset.id, existing.id);
            return { role: existing };
        }

        const me = await getBotMember(guild);
        if (me === null) return { error: 'Bot role setup is incomplete.' };
        if (!me.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
            return { error: 'The bot needs **Manage Roles** to update roles.' };
        }

        const created = await guild.roles.create({
            name: preset.name,
            colors: roleColorsPayload(presetStyle),
            permissions: [],
            hoist: false,
            mentionable: false,
            reason: `Preset color role created: ${preset.name}`
        });
        try {
            ctx.store.setPresetRoleId(preset.id, created.id);
        } catch (saveErr) {
            await created.delete('Cleanup preset color role after failed state save').catch(() => {});
            throw saveErr;
        }
        await maybePositionRoleUnderAnchor(guild, created, ctx.presetAnchorId, 'Color Roles anchor');
        return { role: created };
    });
}


async function deleteCustomColorRole(guild, role, user, ctxOrStore = resolveColorContext()) {
    const ctx = ctxOrStore?.store ? ctxOrStore : { store: ctxOrStore, lifecycle: null };
    const { store, lifecycle } = ctx;
    if (!isGuildAvailable(guild) || role === null || isPresetColorRole(role, store)) {
        return false;
    }

    if (roleHasProtectedPermissions(role)) {
        console.warn(
            `[CC LOG] Personal color role ${role.id} was given permissions or became managed; ` +
            'keeping it and removing it from managed color roles.'
        );
        store.setCustomRoleId(user.id, null);
        return false;
    }

    let rosterMembers = null;
    if (lifecycle && !lifecycle.rosterLoaded) {
        if (typeof lifecycle.ensureRosterLoaded !== 'function') {
            return false;
        }
        try {
            rosterMembers = await lifecycle.ensureRosterLoaded(guild);
        } catch (err) {
            console.warn('[CC LOG] Could not load member roster before deleting custom color role:', err);
            return false;
        }
        if (!lifecycle.rosterLoaded || !rosterMembers) {
            return false;
        }
    }

    if (hasOtherRoleHolder(guild, role.id, user.id, rosterMembers)) {
        return false;
    }

    const roleError = await manageableRoleError(guild, role);
    if (roleError !== null) {
        const err = new Error(roleError);
        err.code = 'CUSTOM_COLOR_ROLE_DELETE_BLOCKED';
        throw err;
    }

    try {
        await role.delete(`Delete removed custom color role for ${user.tag ?? user.username} (${user.id})`);
    } catch (error) {
        if (discordErrorCode(error) === 50013) {
            const err = new Error('Role update blocked. Check bot permissions and role order.');
            err.code = 'CUSTOM_COLOR_ROLE_DELETE_BLOCKED';
            err.cause = error;
            throw err;
        }
        if (discordErrorCode(error) !== 10011) throw error;
    }
    store.setCustomRoleId(user.id, null);
    return true;
}


async function syncMemberColorRoleName(member, user = member.user, colorOptions = null) {
    const ctx = resolveColorContext(colorOptions);
    if (!isColorRoleGuild(member?.guild, ctx) || !isGuildAvailable(member.guild)) {
        return false;
    }
    return runWithMemberLock(ctx, member.id, async () => {
        const role = await getSavedPersonalColorRole(member.guild, member.id, ctx.store);
        if (role === null || isPresetColorRole(role, ctx.store)) {
            return false;
        }

        const roleName = getMemberColorRoleName(member, user);
        if (!roleName || role.name === roleName) {
            return false;
        }

        const roleError = await manageableRoleError(member.guild, role);
        if (roleError !== null) {
            console.warn(`[CC LOG] Could not rename custom color role for ${user.tag ?? user.username} (${user.id}): ${roleError}`);
            return false;
        }

        await member.guild.roles.edit(role.id, {
            name: roleName,
            reason: `Color role renamed after server nickname update for ${user.tag ?? user.username} (${user.id})`
        });
        return true;
    });
}


async function removeActiveColorRoles(member, user, exceptRoleId = null, auditReason = null, ctx = resolveColorContext()) {
    const presetRoles = getPresetColorRoles(member.guild, ctx.store);
    const rolesToRemove = presetRoles.filter(role =>
        role.id !== exceptRoleId && member.roles.cache.has(role.id)
    );

    const customRole = await getSavedPersonalColorRole(member.guild, member.id, ctx.store);
    const shouldDeleteCustomRole = customRole !== null && customRole.id !== exceptRoleId && !isPresetColorRole(customRole, ctx.store);
    if (customRole !== null && customRole.id !== exceptRoleId && member.roles.cache.has(customRole.id)) {
        rolesToRemove.push(customRole);
    }

    const uniqueRolesToRemove = [...new Map(rolesToRemove.map(role => [role.id, role])).values()];
    for (const roleToRemove of uniqueRolesToRemove) {
        const roleError = await manageableRoleError(member.guild, roleToRemove);
        if (roleError !== null) {
            throw Object.assign(new Error(roleError), { code: 'COLOR_ROLE_MANAGE_BLOCKED' });
        }
    }

    if (uniqueRolesToRemove.length > 0) {
        try {
            for (const roleToRemove of uniqueRolesToRemove) {
                await member.roles.remove(
                    roleToRemove.id,
                    auditReason || `Remove previous color roles for ${user.tag ?? user.username} (${user.id})`
                );
            }
        } catch (err) {
            if (discordErrorCode(err) === 50013) {
                const blocked = new Error('Role update blocked. Check bot permissions and role order.');
                blocked.code = 'COLOR_ROLE_MANAGE_BLOCKED';
                blocked.cause = err;
                throw blocked;
            }
            throw err;
        }
    }

    if (shouldDeleteCustomRole) {
        await deleteCustomColorRole(member.guild, customRole, user, ctx);
    }
}


async function applyPresetColorRole(interaction, presetId, colorOptions = null) {
    await deferPreviewUpdate(interaction);

    const ctx = resolveColorContext(colorOptions);
    if (!interaction.guild || !isColorRoleGuild(interaction.guild, ctx)) {
        await editPreviewFeedback(interaction, 'This panel only works inside the server.');
        return;
    }

    if (!isGuildAvailable(interaction.guild)) {
        await editPreviewFeedback(interaction, 'Role update failed. Try again shortly.');
        return;
    }

    const member = await memberFromInteraction(interaction);
    if (member === null) {
        await editPreviewFeedback(interaction, 'Server profile not found.');
        return;
    }

    const preset = getPresetById(presetId);
    if (preset === null) {
        await editPreviewFeedback(interaction, '### ❌ This preset color role is not configured. Ask an admin to check the Color Roles panel setup.');
        return;
    }

    const presetStyle = presetToStyle(preset);
    if (isGradientStyle(presetStyle) && !hasEnhancedRoleColors(interaction.guild)) {
        await editPreviewFeedback(interaction, '### ❌ Gradient colors are not available on this server.');
        return;
    }

    try {
        await runWithMemberLock(ctx, member.id, async () => {
            const resolved = await resolveOrCreatePresetRole(interaction.guild, preset, ctx);
            if (resolved.error) {
                await editPreviewFeedback(interaction, resolved.error);
                return;
            }

            const role = resolved.role;
            const roleError = await manageableRoleError(interaction.guild, role);
            if (roleError !== null) {
                await editPreviewFeedback(interaction, roleError);
                return;
            }

            if (!member.roles.cache.has(role.id)) {
                await member.roles.add(role, rolePanelReason(interaction, 'Select preset color role'));
            }
            const assignedMessage =
                `**✅  You have been assigned the ${role} color role!**\n` +
                `- Selected preset: **${preset.emoji ?? '🎨'} ${preset.name}**\n` +
                `- Color: **${styleText(presetStyle)}**`;

            try {
                await removeActiveColorRoles(member, interaction.user, role.id, rolePanelReason(interaction, 'Replace active color role'), ctx);
            } catch (removeErr) {
                if (removeErr?.code === 'CUSTOM_COLOR_ROLE_DELETE_BLOCKED') {
                    await editPreviewFeedback(
                        interaction,
                        `${assignedMessage}\n- ${removeErr.message} Your previous custom color role could not be deleted.`
                    );
                    return;
                }
                if (removeErr?.code === 'COLOR_ROLE_MANAGE_BLOCKED') {
                    await editPreviewFeedback(
                        interaction,
                        `${assignedMessage}\n- ${removeErr.message} Your previous color role could not be removed.`
                    );
                    return;
                }
                throw removeErr;
            }

            await editPreviewFeedback(interaction, assignedMessage);
        });
    } catch (err) {
        if (discordErrorCode(err) === 50013) {
            await editPreviewFeedback(interaction, 'Role update blocked. Check bot permissions and role order.');
            return;
        }

        console.error('[CC LOG] Preset color role apply error:', err);
        await editPreviewFeedback(interaction, 'Role update failed. Try again shortly.');
    }
}


async function applyCustomColorRole(interaction, style, colorOptions = null) {
    await deferPreviewUpdate(interaction);

    const ctx = resolveColorContext(colorOptions);
    if (!interaction.guild || !isColorRoleGuild(interaction.guild, ctx)) {
        await editPreviewFeedback(interaction, 'This panel only works inside the server.');
        return;
    }

    if (!isGuildAvailable(interaction.guild)) {
        await editPreviewFeedback(interaction, 'Role update failed. Try again shortly.');
        return;
    }

    if (isGradientStyle(style) && !hasEnhancedRoleColors(interaction.guild)) {
        await editPreviewFeedback(interaction, '### ❌ Gradient colors are not available on this server.');
        return;
    }

    const member = await memberFromInteraction(interaction);
    if (member === null) {
        await editPreviewFeedback(interaction, 'Server profile not found.');
        return;
    }

    const me = await getBotMember(interaction.guild);
    if (me === null) {
        await editPreviewFeedback(interaction, 'Bot role setup is incomplete.');
        return;
    }

    if (!me.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
        await editPreviewFeedback(interaction, 'The bot needs **Manage Roles** to update roles.');
        return;
    }

    const roleName = getMemberColorRoleName(member, interaction.user);
    const reason = `Color role updated for ${interaction.user.tag ?? interaction.user.username} (${interaction.user.id})`;

    try {
        await runWithMemberLock(ctx, member.id, async () => {
            let role = await getSavedPersonalColorRole(interaction.guild, member.id, ctx.store);

            if (role === null) {
                role = await interaction.guild.roles.create({
                    name: roleName,
                    colors: roleColorsPayload(style),
                    permissions: [],
                    hoist: false,
                    mentionable: false,
                    reason: `Color role created for ${interaction.user.tag ?? interaction.user.username} (${interaction.user.id})`
                });
                try {
                    ctx.store.setCustomRoleId(member.id, role.id);
                } catch (saveErr) {
                    await role.delete('Cleanup personal color role after failed state save').catch(() => {});
                    throw saveErr;
                }
            } else {
                const roleError = await manageableRoleError(interaction.guild, role);
                if (roleError !== null) {
                    await editPreviewFeedback(interaction, roleError);
                    return;
                }

                role = await role.edit({
                    ...(role.name !== roleName ? { name: roleName } : {}),
                    colors: roleColorsPayload(style),
                    reason
                }) || role;
            }

            const roleError = await manageableRoleError(interaction.guild, role);
            if (roleError !== null) {
                await editPreviewFeedback(interaction, roleError);
                return;
            }

            const positioned = await maybePositionRoleUnderAnchor(interaction.guild, role, ctx.customAnchorId, 'Custom Color Roles anchor');
            if (!member.roles.cache.has(role.id)) {
                await member.roles.add(role, rolePanelReason(interaction, 'Select custom color role'));
            }
            const updatedMessage =
                `**✅  Your personal color role has been updated!**\n` +
                `- Personal Role Name: ${role}\n` +
                `- Role Color: **${styleText(style)}**` +
                (positioned ? '' : '\n-# Role color was applied, but staff may need to adjust the role position.');

            try {
                await removeActiveColorRoles(member, interaction.user, role.id, rolePanelReason(interaction, 'Replace active color role'), ctx);
            } catch (removeErr) {
                if (removeErr?.code === 'COLOR_ROLE_MANAGE_BLOCKED') {
                    await editPreviewFeedback(
                        interaction,
                        `${updatedMessage}\n- ${removeErr.message} Your previous color role could not be removed.`
                    );
                    return;
                }
                throw removeErr;
            }

            await editPreviewFeedback(interaction, updatedMessage);
        });
    } catch (err) {
        if (discordErrorCode(err) === 50013) {
            await editPreviewFeedback(interaction, 'Role update blocked. Check bot permissions and role order.');
            return;
        }

        console.error('[CC LOG] Custom color role apply error:', err);
        await editPreviewFeedback(interaction, 'Role update failed. Try again shortly.');
    }
}


async function clearMemberColorRole(interaction, colorOptions = null) {
    await deferHidden(interaction);

    const ctx = resolveColorContext(colorOptions);
    if (!interaction.guild || !isColorRoleGuild(interaction.guild, ctx)) {
        await sendHiddenFeedback(interaction, 'This panel only works inside the server.');
        return;
    }

    if (!isGuildAvailable(interaction.guild)) {
        await sendHiddenFeedback(interaction, 'Role update failed. Try again shortly.');
        return;
    }

    const member = await memberFromInteraction(interaction);
    if (member === null) {
        await sendHiddenFeedback(interaction, 'Server profile not found.');
        return;
    }

    try {
        await runWithMemberLock(ctx, member.id, async () => {
            const presetRoles = getPresetColorRoles(interaction.guild, ctx.store);
            const customRole = await getSavedPersonalColorRole(interaction.guild, member.id, ctx.store);
            const rolesToRemove = presetRoles.filter(role => member.roles.cache.has(role.id));
            const customRoleToDelete = customRole !== null && !isPresetColorRole(customRole, ctx.store) ? customRole : null;

            if (customRoleToDelete !== null && member.roles.cache.has(customRoleToDelete.id)) {
                rolesToRemove.push(customRoleToDelete);
            }

            const uniqueRolesToRemove = [...new Map(rolesToRemove.map(role => [role.id, role])).values()];
            for (const roleToRemove of uniqueRolesToRemove) {
                const roleError = await manageableRoleError(interaction.guild, roleToRemove);
                if (roleError !== null) {
                    await sendHiddenFeedback(interaction, roleError);
                    return;
                }
            }

            if (uniqueRolesToRemove.length > 0) {
                for (const roleToRemove of uniqueRolesToRemove) {
                    await member.roles.remove(roleToRemove.id, rolePanelReason(interaction, 'Clear active color roles'));
                }
            }

            if (customRoleToDelete !== null) {
                try {
                    await deleteCustomColorRole(interaction.guild, customRoleToDelete, interaction.user, ctx);
                } catch (deleteErr) {
                    if (deleteErr?.code === 'CUSTOM_COLOR_ROLE_DELETE_BLOCKED') {
                        await sendHiddenFeedback(interaction, `${deleteErr.message}\n- Your active color role was removed, but the custom role could not be deleted.`);
                        return;
                    }

                    throw deleteErr;
                }
            }

            await sendHiddenFeedback(interaction, '**❌  Your active color role has been removed.**');
        });
    } catch (err) {
        if (discordErrorCode(err) === 50013) {
            await sendHiddenFeedback(interaction, 'Role update blocked. Check bot permissions and role order.');
            return;
        }

        console.error('[CC LOG] Color role clear error:', err);
        await sendHiddenFeedback(interaction, 'Role update failed. Try again shortly.');
    }
}


async function toggleRoleFromButton(interaction, panel, choice) {
    await deferHidden(interaction);

    if (!interaction.guild) {
        await sendHiddenFeedback(interaction, 'This panel only works inside the server.');
        return;
    }

    const member = await memberFromInteraction(interaction);
    if (member === null) {
        await sendHiddenFeedback(interaction, 'Server profile not found.');
        return;
    }

    const role = getConfiguredRole(interaction.guild, choice);
    if (role === null) {
        await sendHiddenFeedback(
            interaction,
            `Role setup is missing for **${choice.label}**. Staff needs to check the role ID.`
        );
        return;
    }

    const roleError = await manageableRoleError(interaction.guild, role);
    if (roleError !== null) {
        await sendHiddenFeedback(interaction, roleError);
        return;
    }

    const reason = rolePanelReason(interaction, 'Role selection button');

    try {
        if (member.roles.cache.has(role.id)) {
            await member.roles.remove(role, reason);
            await sendHiddenFeedback(
                interaction,
                `**❌  You no longer have the ${role} role!**\n` +
                '- You can assign the role again by pressing on the same button.'
            );
            return;
        }

        const rolesToRemove = [];
        if (!panel.allowMultiple) {
            for (const otherChoice of panel.roles) {
                if (otherChoice.roleId === role.id) continue;

                const otherRole = getConfiguredRole(interaction.guild, otherChoice);
                if (otherRole === null || !member.roles.cache.has(otherRole.id)) continue;

                if (await manageableRoleError(interaction.guild, otherRole) === null) {
                    rolesToRemove.push(otherRole);
                }
            }
        }

        if (rolesToRemove.length > 0) {
            for (const removed of rolesToRemove) await member.roles.remove(removed.id, reason);
        }

        await member.roles.add(role, reason);
        await sendHiddenFeedback(
            interaction,
            `**✅  You have been assigned the ${role} role!**\n` +
            '- You can remove the role by pressing on the same button.'
        );
    } catch (err) {
        if (err?.code === 50013) {
            await sendHiddenFeedback(
                interaction,
                'Role update blocked. Check bot permissions and role order.'
            );
            return;
        }

        await sendHiddenFeedback(
            interaction,
            'Role update failed. Try again shortly.'
        );
    }
}


async function applyRolesFromDropdown(interaction, panel, selectedKeys) {
    await deferHidden(interaction);

    if (!interaction.guild) {
        await sendHiddenFeedback(interaction, 'This panel only works inside the server.');
        return;
    }

    const member = await memberFromInteraction(interaction);
    if (member === null) {
        await sendHiddenFeedback(interaction, 'Server profile not found.');
        return;
    }

    if (!panel.allowMultiple && selectedKeys.size > 1) {
        selectedKeys = new Set([selectedKeys.values().next().value]);
    }

    const selectedRoleIds = new Set(
        panel.roles
            .filter(choice => selectedKeys.has(choice.key))
            .map(choice => choice.roleId)
    );

    const rolesToAdd = [];
    const rolesToRemove = [];
    const errors = [];

    for (const choice of panel.roles) {
        const role = getConfiguredRole(interaction.guild, choice);
        if (role === null) {
            errors.push(`Role setup is missing for **${choice.label}**.`);
            continue;
        }

        const roleError = await manageableRoleError(interaction.guild, role);
        if (roleError !== null) {
            errors.push(roleError);
            continue;
        }

        const wantsRole = selectedRoleIds.has(role.id);
        const hasRole = member.roles.cache.has(role.id);

        if (wantsRole && !hasRole) {
            rolesToAdd.push(role);
        } else if (!wantsRole && hasRole) {
            rolesToRemove.push(role);
        }
    }

    if (errors.length > 0) {
        await sendHiddenFeedback(interaction, [...new Set(errors)].join('\n'));
        return;
    }

    const reason = rolePanelReason(interaction, 'Role selection dropdown');

    try {
        if (rolesToRemove.length > 0) {
            for (const removed of rolesToRemove) await member.roles.remove(removed.id, reason);
        }
        if (rolesToAdd.length > 0) {
            for (const added of rolesToAdd) await member.roles.add(added.id, reason);
        }
    } catch (err) {
        if (err?.code === 50013) {
            await sendHiddenFeedback(
                interaction,
                'Role update blocked. Check bot permissions and role order.'
            );
            return;
        }

        await sendHiddenFeedback(
            interaction,
            'Role update failed. Try again shortly.'
        );
        return;
    }

    if (rolesToAdd.length === 1 && rolesToRemove.length === 0) {
        await sendHiddenFeedback(
            interaction,
            `**✅  You have been assigned the ${rolesToAdd[0]} role!**\n` +
            '- You can remove the role by deselecting it from dropdown menu.'
        );
        return;
    }

    if (rolesToRemove.length === 1 && rolesToAdd.length === 0) {
        await sendHiddenFeedback(
            interaction,
            `**❌  You no longer have the ${rolesToRemove[0]} role!**\n` +
            '- You can assign the role again from the dropdown menu.'
        );
        return;
    }

    if (rolesToAdd.length > 0 || rolesToRemove.length > 0) {
        const lines = ['Your **region roles** have been updated:'];
        if (rolesToRemove.length > 0) {
            lines.push('- **❌ Removed:** ' + rolesToRemove.map(role => `${role}`).join(', '));
        }
        if (rolesToAdd.length > 0) {
            lines.push('- **✅ Assigned:** ' + rolesToAdd.map(role => `${role}`).join(', '));
        }
        await sendHiddenFeedback(interaction, lines.join('\n'));
        return;
    }

    await sendHiddenFeedback(interaction, alreadyHasRoleMessage(interaction.guild, panel, selectedKeys));
}


function alreadyHasRoleMessage(guild, panel, selectedKeys) {
    for (const choice of panel.roles) {
        if (!selectedKeys.has(choice.key)) {
            continue;
        }

        const role = getConfiguredRole(guild, choice);
        const roleName = role?.name ?? choice.label;
        const emoji = choice.emoji ? `${choice.emoji} ` : '';
        return `You already have the **${emoji}${roleName}** role.`;
    }
    return 'You already have the selected role.';
}


function buildAutoRoleButtons(panel) {
    const rows = new Map();
    for (const choice of panel.roles) {
        if (!rows.has(choice.row)) rows.set(choice.row, []);
        rows.get(choice.row).push(choice);
    }

    return [...rows.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, choices]) => {
            const row = new ActionRowBuilder();
            for (const choice of choices) {
                row.addComponents(
                    new ButtonBuilder()
                        .setCustomId(panel.customIdForRole(choice.key))
                        .setLabel(choice.label)
                        .setEmoji(choice.emoji)
                        .setStyle(choice.buttonStyle)
                );
            }
            return row;
        });
}


function buildAutoRoleSelect(panel) {
    const options = panel.roles.map(choice => {
        const option = new StringSelectMenuOptionBuilder()
            .setLabel(choice.label)
            .setValue(choice.key)
            .setDescription(`Select ${choice.label}!`);

        if (choice.emoji) {
            option.setEmoji(choice.emoji);
        }

        return option;
    });

    const select = new StringSelectMenuBuilder()
        .setCustomId(panel.selectCustomId)
        .setPlaceholder(panel.dropdownPlaceholder || `Choose ${panel.name} here!`)
        .setMinValues(0)
        .setMaxValues(panel.allowMultiple ? options.length : 1)
        .addOptions(options);

    return [new ActionRowBuilder().addComponents(select)];
}


function getColorPresetPage(page = COLOR_ROLE_PANEL_PAGE) {
    const totalPages = Math.max(Math.ceil(COLOR_ROLE_PRESETS.length / COLOR_ROLE_PRESET_PAGE_SIZE), 1);
    const safePage = Math.min(Math.max(Number(page) || 0, 0), totalPages - 1);
    const start = safePage * COLOR_ROLE_PRESET_PAGE_SIZE;

    return {
        page: safePage,
        totalPages,
        presets: COLOR_ROLE_PRESETS.slice(start, start + COLOR_ROLE_PRESET_PAGE_SIZE)
    };
}


function buildColorRolePresetSelect(page = COLOR_ROLE_PANEL_PAGE) {
    const pageData = getColorPresetPage(page);
    const options = pageData.presets.map(preset => {
        const option = new StringSelectMenuOptionBuilder()
            .setLabel(preset.name)
            .setValue(preset.id)
            .setDescription(preset.secondary ? `${preset.primary} → ${preset.secondary}` : preset.primary);

        if (preset.emoji) {
            option.setEmoji(preset.emoji);
        }

        return option;
    });

    const select = new StringSelectMenuBuilder()
        .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:select:${pageData.page}`)
        .setPlaceholder('Select a preset color here!')
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(options);

    return new ActionRowBuilder().addComponents(select);
}


function buildColorRoleComponents(page = COLOR_ROLE_PANEL_PAGE) {
    const pageData = getColorPresetPage(page);
    const rows = [];

    if (pageData.presets.length > 0) {
        rows.push(buildColorRolePresetSelect(pageData.page));
    }

    if (pageData.totalPages > 1) {
        rows.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:page:${Math.max(pageData.page - 1, 0)}`)
                .setLabel('Previous')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(pageData.page === 0),
            new ButtonBuilder()
                .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:page:${Math.min(pageData.page + 1, pageData.totalPages - 1)}`)
                .setLabel('Next')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(pageData.page >= pageData.totalPages - 1)
        ));
    }

    rows.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:modal:solid`)
            .setLabel('Custom Color')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:modal:gradient`)
            .setLabel('Custom Gradient')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:random:solid`)
            .setLabel('Random Color')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:random:gradient`)
            .setLabel('Random Gradient')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`${CUSTOM_ID_PREFIX}:color_roles:clear`)
            .setLabel('Clear')
            .setStyle(ButtonStyle.Danger)
    ));

    return rows;
}


function buildComponentsForPanel(panel) {
    if (panel.safeMode === 'dropdown') {
        return buildAutoRoleSelect(panel);
    }

    if (panel.safeMode === 'color_roles') {
        return buildColorRoleComponents();
    }

    return buildAutoRoleButtons(panel);
}


async function sendAutoRolePanel(channel, panel) {
    return channel.send({
        content: panel.messageText || null,
        embeds: [buildAutoRoleEmbed(panel)],
        files: buildAutoRoleFiles(panel),
        components: buildComponentsForPanel(panel)
    });
}


// =============================================================================
// AUTO ROLE PANEL - UPDATE EXISTING MESSAGE
// =============================================================================
async function updateAutoRolePanel(message, panel) {
    const embed = buildAutoRoleEmbed(panel);
    const files = buildAutoRoleFiles(panel);
    const components = buildComponentsForPanel(panel);
    const messageText = panel.messageText || null;

    return message.edit({
        content: messageText,
        embeds: [embed],
        components,

        // Replace old panel attachments with the files from the current config.
        attachments: [],
        files
    });
}


async function handleServerRoleButton(interaction, server, serverSettings) {
    await deferHidden(interaction);

    if (!serverSettings) {
        await sendHiddenFeedback(interaction, 'Server settings are temporarily unavailable. Please try again later.');
        return;
    }

    try {
        const result = await serverSettings.select(interaction, server, { toggle: true });
        await sendHiddenFeedback(interaction, selectionFeedback(result));
    } catch (error) {
        logServerSelectionFailure(interaction, server, error);
        await sendHiddenFeedback(interaction, serverSelectionFailureMessage(error)
            || 'Could not save your server selection and role. Please try again.');
    }
}


async function handleAutoRoleButton(interaction, serverSettings = null, colorOptions = null) {
    if (!interaction.customId.startsWith(`${CUSTOM_ID_PREFIX}:`)) return false;

    const [, , panelKey, componentType, ...args] = interaction.customId.split(':');
    if (panelKey === 'color_roles') {
        return handleColorRoleButton(interaction, componentType, args, colorOptions);
    }

    const [roleKey] = args;
    if (componentType !== 'button') return false;

    const panel = findAutoRolePanel(panelKey);
    if (panel === null) {
        await interaction.reply({
            content: 'Auto-role panel not found! Please ask staff to repost this panel.',
            flags: MessageFlags.Ephemeral
        });
        return true;
    }

    const choice = panel.roles.find(roleChoice => roleChoice.key === roleKey);
    if (!choice) {
        await interaction.reply({
            content: 'Auto-role choice not found! Please ask staff to repost this panel.',
            flags: MessageFlags.Ephemeral
        });
        return true;
    }

    if (panel.key === 'guild_roles' && ['gold', 'silver', 'cross'].includes(choice.key)) {
        await handleServerRoleButton(interaction, choice.key, serverSettings);
        return true;
    }

    await toggleRoleFromButton(interaction, panel, choice);
    return true;
}


async function handleAutoRoleSelect(interaction, colorOptions = null) {
    if (!interaction.customId.startsWith(`${CUSTOM_ID_PREFIX}:`)) return false;

    const [, , panelKey, componentType, ...args] = interaction.customId.split(':');
    if (panelKey === 'color_roles') {
        return handleColorRoleSelect(interaction, componentType, args, colorOptions);
    }

    if (componentType !== 'select') return false;

    const panel = findAutoRolePanel(panelKey);
    if (panel === null) {
        await interaction.reply({
            content: 'Auto-role panel not found! Please ask staff to repost this panel.',
            flags: MessageFlags.Ephemeral
        });
        return true;
    }

    await applyRolesFromDropdown(interaction, panel, new Set(interaction.values));
    return true;
}


async function handleColorRoleButton(interaction, action, args, colorOptions = null) {
    const ctx = resolveColorContext(colorOptions);
    if (['page', 'modal', 'random', 'dismiss'].includes(action) && !isColorRoleGuild(interaction.guild, ctx)) {
        await sendHiddenFeedback(interaction, 'This panel only works inside the server.');
        return true;
    }

    if (action === 'page') {
        const page = Number(args[0]) || 0;
        await interaction.update({
            components: buildColorRoleComponents(page)
        });
        return true;
    }

    if (action === 'modal') {
        const [modalType] = args;
        const source = getColorPanelSourceFromInteraction(interaction);
        if (modalType === 'solid') {
            await interaction.showModal(buildSolidColorModal(source));
            await refreshColorRolePanelMessage(interaction.message, source?.page);
            return true;
        }

        if (modalType === 'gradient') {
            if (!hasEnhancedRoleColors(interaction.guild)) {
                await interaction.reply({
                    content: '### ❌ Gradient colors are not available on this server.',
                    flags: MessageFlags.Ephemeral
                });
                return true;
            }

            await interaction.showModal(buildGradientColorModal(source));
            await refreshColorRolePanelMessage(interaction.message, source?.page);
            return true;
        }
    }

    if (action === 'random') {
        const [randomType] = args;
        const source = getColorPanelSourceFromInteraction(interaction);
        if (randomType === 'solid') {
            if (await sendColorPreview(interaction, getRandomSolidStyle(), source, colorOptions)) {
                await refreshColorRolePanelMessage(interaction.message, source?.page);
            }
            return true;
        }

        if (randomType === 'gradient') {
            if (await sendColorPreview(interaction, getRandomGradientStyle(), source, colorOptions)) {
                await refreshColorRolePanelMessage(interaction.message, source?.page);
            }
            return true;
        }
    }

    if (action === 'apply') {
        if (!isColorRoleGuild(interaction.guild, ctx)) {
            await deferPreviewUpdate(interaction);
            await editPreviewFeedback(interaction, 'This panel only works inside the server.');
            return true;
        }
        const style = parseApplyStyle(args);
        if (style === null) {
            await deferPreviewUpdate(interaction);
            await editPreviewFeedback(interaction, '### ❌ This color preview is invalid or expired. Please choose the color again.');
            return true;
        }

        if (style.kind === 'preset') {
            await applyPresetColorRole(interaction, style.presetId, colorOptions);
        } else {
            await applyCustomColorRole(interaction, style, colorOptions);
        }
        return true;
    }

    if (action === 'dismiss') {
        await dismissHiddenPreview(interaction);
        return true;
    }

    if (action === 'clear') {
        await clearMemberColorRole(interaction, colorOptions);
        return true;
    }

    return false;
}


async function handleColorRoleSelect(interaction, componentType, args, colorOptions = null) {
    if (componentType !== 'select') return false;

    const ctx = resolveColorContext(colorOptions);
    if (!isColorRoleGuild(interaction.guild, ctx)) {
        await sendHiddenFeedback(interaction, 'This panel only works inside the server.');
        return true;
    }

    const [pageRaw] = args;
    const preset = getPresetById(interaction.values[0]);
    if (preset === null) {
        await interaction.reply({
            content: '### ❌ Color preset not found. Please ask staff to repost this panel.',
            flags: MessageFlags.Ephemeral
        });
        return true;
    }

    const page = Number(pageRaw) || COLOR_ROLE_PANEL_PAGE;
    const source = getColorPanelSourceFromInteraction(interaction, page);
    if (await sendColorPreview(interaction, presetToStyle(preset), source, colorOptions)) {
        await refreshColorRolePanelMessage(interaction.message, page);
    }
    return true;
}


async function handleAutoRoleModal(interaction, colorOptions = null) {
    if (!interaction.customId.startsWith(`${CUSTOM_ID_PREFIX}:color_roles:modal_submit:`)) return false;

    const ctx = resolveColorContext(colorOptions);
    if (!isColorRoleGuild(interaction.guild, ctx)) {
        await sendHiddenFeedback(interaction, 'This panel only works inside the server.');
        return true;
    }

    const [, , , , modalType, ...sourceParts] = interaction.customId.split(':');
    const source = parseColorPanelSource(sourceParts);

    if (modalType === 'solid') {
        const color = normalizeColorInput(interaction.fields.getTextInputValue('hex_color'));
        if (!color) {
            await interaction.reply({
                content: '### ❌ Invalid color\n- Enter a color name like `blue`, or a hex code like `#5865F2`.',
                flags: MessageFlags.Ephemeral
            });
            return true;
        }

        await sendColorPreview(interaction, customStyle('solid', color), source, colorOptions);
        return true;
    }

    if (modalType === 'gradient') {
        if (!hasEnhancedRoleColors(interaction.guild)) {
            await interaction.reply({
                content: '### ❌ Gradient colors are not available on this server.',
                flags: MessageFlags.Ephemeral
            });
            return true;
        }

        const startColor = normalizeColorInput(interaction.fields.getTextInputValue('start_color'));
        const endColor = normalizeColorInput(interaction.fields.getTextInputValue('end_color'));
        if (!startColor || !endColor) {
            await interaction.reply({
                content: '### ❌ Invalid gradient colors\n- Enter color names like `red` and `purple`, or hex codes like `#FF512F` and `#DD2476`.',
                flags: MessageFlags.Ephemeral
            });
            return true;
        }

        await sendColorPreview(interaction, customStyle('gradient', startColor, endColor), source, colorOptions);
        return true;
    }

    return false;
}


function register(client, config) {
    if (config.colorRoleLifecycle) return;
    const store = config.colorRoleStore || resolveColorContext().store;
    const lifecycle = new ColorRoleLifecycle({
        client,
        guildId: config.guildId,
        store,
        manageableRoleError,
        signal: config.shutdownSignal
    });
    config.colorRoleLifecycle = lifecycle;
    activeColorContext.store = store;
    activeColorContext.lifecycle = lifecycle;
    activeColorContext.guildId = config.guildId ? String(config.guildId) : null;
    activeColorContext.presetAnchorId = config.colorRoleAnchorID || COLOR_ROLE_ANCHOR_ID;
    activeColorContext.customAnchorId = config.customColorRoleAnchorID || CUSTOM_COLOR_ROLE_ANCHOR_ID;

    client.on(Events.GuildMemberRemove, member => {
        lifecycle.handleMemberRemove(member).catch(error => {
            console.error('[CC LOG] Color role member remove handler error:', error);
        });
    });
    client.on(Events.GuildMemberUpdate, (oldMember, newMember) => {
        lifecycle.handleMemberUpdate(oldMember, newMember).catch(error => {
            console.error('[CC LOG] Color role member update handler error:', error);
        });
    });
    client.on(Events.GuildRoleDelete, role => {
        lifecycle.handleRoleDeleted(role).catch(error => {
            console.error('[CC LOG] Color role deleted handler error:', error);
        });
    });
    lifecycle.start();
}


module.exports = {
    register,
    autoRolePanelAutocomplete,
    autoRolePanelConfig,
    buildAutoRoleEmbed,
    buildAutoRoleFiles,
    buildComponentsForPanel,
    findAutoRolePanel,
    getActiveAutoRolePanels,
    getPresetColorRoles,
    handleAutoRoleButton,
    handleAutoRoleModal,
    handleAutoRoleSelect,
    isPresetColorRole,
    ACTIVE_COLOR_PREVIEWS,
    COLOR_ROLE_PRESETS,
    syncMemberColorRoleName,
    sendAutoRolePanel,
    updateAutoRolePanel
};
