// The /invites config panel: risk detection, settings forms, leaderboard exclusions, trusted inviters and live boards.
'use strict';

const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, LabelBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits,
    RoleSelectMenuBuilder, StringSelectMenuBuilder, TextDisplayBuilder, TextInputBuilder, TextInputStyle,
    UserSelectMenuBuilder
} = require('discord.js');
const { InviteError } = require('./errors.js');
const { formatDt, parseUtcDatetime, utcText } = require('./dates.js');
const { clip, stamp, text } = require('./text.js');
const { own } = require('./helpers.js');
const { LIMITS, REVIEW_THRESHOLD, TRUSTED_INVITER_LIMIT, trackerSettings } = require('./risk.js');
const { sortedBoards } = require('./render.js');
const { MAX_LIVE_LEADERBOARDS } = require('./tracking.js');
const { parseExclusionIds } = require('./parsing.js');
const {
    NO_MENTIONS, SETTINGS_PREFIX, allowed, formId, makeEmbed, panelId, privateReply, setFooter, updateNotice
} = require('./panels.js');

const UNRESOLVED_ATTRIBUTIONS = new Set(['pending', 'unknown', 'ambiguous', 'unavailable', 'inferred', 'owner_unknown']);
const EXCLUSIONS_PAGE_SIZE = 20;
// Each settings form: title, optional introduction, then [setting, label, explanation] for every number it edits.
const CONFIG_GROUPS = Object.freeze({
    detection: ['Invite detection thresholds', null, [
        ['young_days', 'Young account age in days', 'Accounts younger than this when joining count as young'],
        ['burst_count', 'Burst join count', 'Joins within the burst window that start a burst check'],
        ['burst_seconds', 'Burst window in seconds', 'Length of the window used to detect a join burst'],
        ['young_ratio', 'Young account percentage', 'Young share needed to flag a burst or an inviter pattern']
    ]],
    pattern: ['Inviter pattern check', 'Flags one inviter for staff when many of their recent referrals used young '
        + 'accounts, or when several accounts they referred were created close together. Referral credit is not held, '
        + 'and joins that staff already approved or excluded are not counted again. Young accounts must also reach the '
        + "young account percentage of that inviter's referrals in the same period. Trusted inviters are not checked.", [
        ['inviter_day_count', 'Young referrals within 24 hours', 'Flag an inviter at this many young-account referrals'],
        ['inviter_week_count', 'Young referrals within 7 days', 'Flag an inviter at this many young-account referrals'],
        ['inviter_month_count', 'Young referrals within 30 days', 'Flag an inviter at this many young-account referrals'],
        ['inviter_cluster_count', 'Accounts created within 24 hours', 'Flag at this many referred accounts created that close together']
    ]]
});
const UNREGISTER_RESULTS = Object.freeze({
    'snapshot:false': 'Live leaderboard unregistered. Its message now shows the final standings and no longer updates.',
    'missing:false': 'Live leaderboard unregistered. Its message had already been deleted.',
    'failed:false': 'Live leaderboard unregistered, but its message could not be changed to the final standings. '
        + "It no longer updates; check the bot's access to that channel.",
    'deleted:true': 'Live leaderboard unregistered and its message deleted.',
    'missing:true': 'Live leaderboard unregistered. Its message had already been deleted.',
    'failed:true': 'Live leaderboard unregistered, but its message could not be deleted. It no longer updates; '
        + 'delete it yourself if it is not needed.'
});

function bullets(...lines) {
    return lines.map(line => `- ${line}`).join('\n');
}

// Adds a section's button help right below its lines, within Discord's 1024-character field limit.
function withButtons(body, topic, entries) {
    const buttons = `**${entries.length === 1 ? 'Button' : 'Buttons'} to manage \`${topic}:\`**`
        + entries.map(([label, purpose]) => `\n-# - **${label}:** ${purpose}`).join('');
    return `${clip(body, 1024 - buttons.length - 1)}\n${buttons}`;
}

// Describes the period of a board that ends automatically, in each viewer's own time zone.
function boardPeriod(board) {
    const until = parseUtcDatetime(board.until);
    if (!until) return null;
    const since = parseUtcDatetime(board.since);
    const end = `${formatDt(until, 'f')} (ends ${formatDt(until, 'R')})`;
    return since ? `${formatDt(since, 'f')} to ${end}` : `All invites until ${end}`;
}

// Names a live board by its channel, start and end, as shown in the `board` picker and the configuration panel.
// Autocomplete and select menus cannot show Discord timestamps, so the times are fixed UTC text. With `markdown`,
// the channel name is escaped and the times are shown as code for use inside an embed.
function leaderboardLabel(context, board, { markdown = false } = {}) {
    const channel = context.client?.channels?.cache?.get?.(board.channel_id);
    const place = channel?.name ? `#${channel.name}` : `Channel ${board.channel_id}`;
    const moment = value => (markdown ? `\`${utcText(value)}\`` : utcText(value));
    const start = parseUtcDatetime(board.since), end = parseUtcDatetime(board.until);
    const period = start === null ? 'All Time' : `Since ${moment(start)}`;
    return `${markdown ? text(place) : place} — ${period}${end ? ` until ${moment(end)}` : ''}`;
}

// Names a board in the `board` autocomplete and the unregister picker, which show plain text only.
function boardChoiceName(context, board) {
    const suffix = board.until ? '' : ' · updates continuously';
    const guild = context.guild();
    const roles = (board.required_roles ?? []).map(identifier => guild?.roles?.cache?.get?.(identifier)).filter(Boolean)
        .map(role => ` · @${role.name}`).join('');
    return clip(`${leaderboardLabel(context, board)}${roles}${suffix}`, 100);
}

function boardLink(guildId, board) {
    const link = `https://discord.com/channels/${guildId}/${board.channel_id}`;
    return board.message_id ? `${link}/${board.message_id}` : link;
}

function roleMentionList(roles) {
    return roles.map(role => `<@&${role}>`).join(', ');
}

// Lists the optional settings of a live board; boards without any add nothing.
function boardOptions(guild, board) {
    const roles = board.required_roles ?? [];
    if (!roles.length) return '';
    let lines = `\n  - **Required roles:** ${roleMentionList(roles)}`;
    if (guild && roles.every(role => !guild.roles?.cache?.get?.(role))) {
        lines += '\n  - ⚠️ None of the required roles exist any more, so nobody is shown.';
    }
    return lines;
}

// Adds the live board list and its button help, continuing in another field when one cannot hold it.
function addBoardFields(embed, name, entries, topic, buttonHelp) {
    const room = 1024 - withButtons('', topic, [buttonHelp]).length - 1;
    const pages = [entries[0]];
    for (const entry of entries.slice(1)) {
        if (pages.at(-1).length + entry.length + 2 > room) pages.push(entry);
        else pages[pages.length - 1] += `\n\n${entry}`;
    }
    pages.forEach((page, index) => {
        const value = index === pages.length - 1 ? withButtons(page, topic, [buttonHelp]) : clip(page, 1024);
        embed.addFields({ name: index === 0 ? name : '\u200b', value, inline: false });
    });
}

function detectionField(settings) {
    const lines = settings.detection_enabled
        ? ['**Status:** **Enabled** ✅',
            'Checks joins for join bursts, risky joins (Discord spam flags, young accounts, names blocked by AutoMod), '
                + 'inviter patterns and rapid departures, and alerts staff about cases that need a decision.',
            'Invite counting keeps running whether risk detection is on or off.']
        : ['**Status:** **Disabled** ❌',
            'Join bursts, risky joins, inviter patterns and rapid departures are not checked, risk scores do not hold '
                + 'referral credit, and no new risk cases or alerts are created.',
            'Invite counting and inviter confirmations keep running, and cases opened earlier stay in `/invites review`.',
            'Turning risk detection back on checks every recorded join again.'];
    return withButtons(bullets(...lines), 'Risk detection', [['Risk detection', 'turn these checks and their alerts on or off']]);
}

function configEmbed(context, state) {
    const settings = trackerSettings(state.settings);
    const guild = context.guild();
    const permissions = guild?.members?.me?.permissions;
    const manage = Boolean(permissions?.has?.(PermissionFlagsBits.ManageGuild));
    const auditLog = Boolean(permissions?.has?.(PermissionFlagsBits.ViewAuditLog));
    const unresolved = Object.values(state.sessions).filter(record => UNRESOLVED_ATTRIBUTIONS.has(record.attribution)).length;
    const embed = makeEmbed('Invite tracker configuration',
        'Risk checks only create private staff alerts. Members are never kicked or banned automatically.');
    embed.addFields({ name: 'Storage and attribution', value: bullets(
        context.tracker.health(),
        `**Manage Server:** ${manage ? 'available' : 'missing'}`,
        `**View Audit Log:** ${auditLog ? 'available' : 'missing (needed to confirm links that disappear)'}`,
        `**Snapshot:** ${stamp(state.snapshot_at)}`,
        context.tracker.cacheError || 'No snapshot error recorded.'), inline: false });
    embed.addFields({ name: 'Risk detection', value: detectionField(settings), inline: false });
    embed.addFields({ name: 'Thresholds', value: withButtons(bullets(
        `**Young accounts:** under ${settings.young_days} days`,
        `**Risk review:** concern score ${REVIEW_THRESHOLD}/100 or higher`,
        `**Burst:** ${settings.burst_count} joins / ${settings.burst_seconds} seconds`,
        `**Young-account share:** ${settings.young_ratio}%`,
        `**Inviter pattern:** ${settings.inviter_day_count} young referrals in 24 hours, `
            + `${settings.inviter_week_count} in 7 days or ${settings.inviter_month_count} in 30 days`,
        `**Inviter pattern:** ${settings.inviter_cluster_count} referred accounts created within 24 hours of each other`,
        `**Trusted inviters:** ${settings.trusted_inviters.length} (not checked for inviter patterns)`,
        'Young age or repeated joins alone do not require review. **Inviter patterns** are only flagged for staff to review.'),
    'Thresholds', [
        ['Edit thresholds', 'young-account age, join bursts and young-account share'],
        ['Edit inviter pattern', "when one inviter's referrals are flagged for staff"],
        ['Trusted inviters', 'skip inviter-pattern checks for chosen members']
    ]), inline: false });
    const access = settings.leaderboard_public ? '**Enabled** ✅' : '**Disabled** ❌';
    embed.addFields({ name: 'Access and exclusions', value: withButtons(bullets(
        `**Member leaderboard access:** ${access}`,
        `**Leaderboard exclusions:** ${settings.excluded_members.length} members, ${settings.excluded_roles.length} roles`),
    'Access and exclusions', [
        ['Edit exclusions', 'hide members or roles from leaderboards; their totals stay'],
        ['Leaderboard access', 'let members use `/invites leaderboard`, or limit it to staff']
    ]), inline: false });
    embed.addFields({ name: 'Tracking coverage', value: bullets(
        `**Join records:** ${Object.keys(state.sessions).length}`,
        `**Unresolved inviter attribution:** ${unresolved}`,
        `**Alert destination:** <#${context.alertChannelId}>`), inline: false });
    const boards = sortedBoards(state);
    const entries = boards.map(board => {
        const problem = context.tracker.boardErrors.get(board.publication_id)
            ?? (board.message_id ? null : 'Publication pending. Run `/invites perm` in its channel to retry.');
        const period = boardPeriod(board);
        return `- **${leaderboardLabel(context, board, { markdown: true })}**\n`
            + `  - **Live Leaderboard:** ${boardLink(context.guildId, board)}\n`
            + (period ? `  - **Date range:** ${period}` : '  - Invite counts for this leaderboard update continuously!')
            + boardOptions(guild, board)
            + (problem ? `\n  - ⚠️ ${problem}` : '');
    });
    addBoardFields(embed, `Live leaderboards registered for automatic updates (${boards.length}/${MAX_LIVE_LEADERBOARDS})`,
        entries.length ? entries : ['- None. Use `/invites perm` to post a live leaderboard.'], 'Live leaderboards',
        ['Unregister live board', 'stop a live leaderboard from updating, or delete it']);
    embed.addFields({ name: 'Refresh Button', value: 'Reload this panel and check whether each live leaderboard message still exists.',
        inline: false });
    return embed;
}

function button(session, action, label, { style = ButtonStyle.Secondary, emoji = null, disabled = false } = {}) {
    const item = new ButtonBuilder().setCustomId(panelId(session, action)).setLabel(label).setStyle(style).setDisabled(disabled);
    if (emoji) item.setEmoji(emoji);
    return item;
}

function renderFront(context, session, state) {
    const settings = trackerSettings(state.settings);
    const hasBoards = Boolean(Object.keys(state.leaderboards ?? {}).length);
    session.view = { type: 'front', settings, registered: hasBoards };
    return {
        embeds: [configEmbed(context, state)],
        components: [
            new ActionRowBuilder().addComponents(
                button(session, 'thresholds', 'Edit thresholds'),
                button(session, 'pattern', 'Edit inviter pattern'),
                button(session, 'exclusions', 'Edit exclusions'),
                button(session, 'access', 'Leaderboard access', { emoji: settings.leaderboard_public ? '✅' : '❌' })),
            new ActionRowBuilder().addComponents(
                button(session, 'detection', 'Risk detection', { emoji: settings.detection_enabled ? '✅' : '❌' }),
                button(session, 'trusted', 'Trusted inviters'),
                button(session, 'unregister', 'Unregister live board', { disabled: !hasBoards }),
                button(session, 'refresh', 'Refresh', { emoji: '🔄', style: ButtonStyle.Success }))
        ]
    };
}

function configSession(context, ownerId) {
    return context.sessions.create('config', { ownerId, admin: true, view: { type: 'front' } });
}

function settingsModal(group, ownerId, settings) {
    const [title, introduction, fields] = CONFIG_GROUPS[group];
    const modal = new ModalBuilder().setCustomId(`${SETTINGS_PREFIX}${group}:${ownerId}`).setTitle(title);
    if (introduction) modal.addTextDisplayComponents(new TextDisplayBuilder().setContent(introduction));
    for (const [key, label, explanation] of fields) {
        const [minimum, maximum] = LIMITS[key];
        modal.addLabelComponents(new LabelBuilder().setLabel(label).setDescription(`${explanation} (${minimum}–${maximum}).`)
            .setTextInputComponent(new TextInputBuilder().setCustomId(key).setStyle(TextInputStyle.Short)
                .setValue(String(settings[key])).setMaxLength(5)));
    }
    return modal;
}

async function submitSettingsModal(context, interaction, group, ownerId) {
    if (!Object.hasOwn(CONFIG_GROUPS, group) || interaction.user.id !== ownerId
        || !allowed(context.access, interaction, { admin: true })) {
        await interaction.reply({ content: "This configuration requires the requesting admin's current access.",
            flags: MessageFlags.Ephemeral });
        return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const changes = {};
    for (const [key, label] of CONFIG_GROUPS[group][2]) {
        const [minimum, maximum] = LIMITS[key];
        const value = String(interaction.fields.getTextInputValue(key) ?? '').trim();
        if (!/^\d+$/.test(value) || Number(value) < minimum || Number(value) > maximum) {
            await interaction.editReply({ content: `${label} must be a whole number from ${minimum} to ${maximum}. No settings were changed.` });
            return;
        }
        changes[key] = Number(value);
    }
    try {
        await context.tracker.configure(changes, interaction.user.id);
        await interaction.editReply({ content: 'Invite settings saved. Run `/invites config` to view the current configuration.' });
    } catch (error) {
        if (!(error instanceof InviteError)) throw error;
        await interaction.editReply({ content: error.message });
    }
}

// Replaces any configuration screen with the current front page.
async function showConfig(context, interaction, session, content = null) {
    const state = await context.tracker.read();
    context.sessions.advance(session);
    await interaction.editReply({ content: updateNotice(content), ...renderFront(context, session, state), allowedMentions: NO_MENTIONS });
}

function renderExclusions(context, session, state) {
    const settings = trackerSettings(state.settings);
    const pageCount = Math.max(1, Math.ceil(Math.max(settings.excluded_members.length, settings.excluded_roles.length)
        / EXCLUSIONS_PAGE_SIZE));
    const page = Math.max(0, Math.min(session.view.page ?? 0, pageCount - 1));
    const guild = context.guild();
    const lookup = { excluded_members: id => guild?.members?.cache?.get?.(id), excluded_roles: id => guild?.roles?.cache?.get?.(id) };
    const pageIds = key => settings[key].slice(page * EXCLUSIONS_PAGE_SIZE, (page + 1) * EXCLUSIONS_PAGE_SIZE);
    const memberDefaults = pageIds('excluded_members').filter(id => lookup.excluded_members(id));
    const roleDefaults = pageIds('excluded_roles').filter(id => lookup.excluded_roles(id));
    session.view = { type: 'exclusions', page, pageCount, memberDefaults, roleDefaults };
    const embed = makeEmbed('Leaderboard exclusions',
        '**Excluded members** and anyone holding an **excluded role** are hidden from the **Invites Leaderboard**. '
        + 'Invite tracking, totals and `/invites rank` remains available.\n\n'
        + 'Use the dropdown selectors to hide members & roles; deselect to remove it.\n'
        + 'Use the **ID buttons** to manually enter exclusion IDs (comma-separated).');
    for (const [key, label, mention] of [['excluded_members', 'members', id => `<@${id}>`], ['excluded_roles', 'roles', id => `<@&${id}>`]]) {
        const identifiers = settings[key];
        const lines = pageIds(key).map(id => `${lookup[key](id) ? mention(id) : `Unavailable ${label.slice(0, -1)}`} · \`${id}\``);
        const value = lines.join('\n') || (identifiers.length ? `No ${label} entries on this page.` : `No ${label} excluded.`);
        embed.addFields({ name: `Excluded ${label} (${identifiers.length})`, value, inline: false });
    }
    setFooter(embed, `Crow Control Invites · Exclusions · Page ${page + 1}/${pageCount}`);
    const rows = [
        new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId(panelId(session, 'members'))
            .setPlaceholder('Search or select members to exclude').setMinValues(0).setMaxValues(25)
            .setDefaultUsers(...memberDefaults)),
        new ActionRowBuilder().addComponents(new RoleSelectMenuBuilder().setCustomId(panelId(session, 'roles'))
            .setPlaceholder('Search or select roles to exclude').setMinValues(0).setMaxValues(25)
            .setDefaultRoles(...roleDefaults)),
        new ActionRowBuilder().addComponents(button(session, 'member_ids', 'Member IDs'), button(session, 'role_ids', 'Role IDs'))
    ];
    if (pageCount > 1) {
        rows.push(new ActionRowBuilder().addComponents(
            button(session, 'previous', 'Previous', { emoji: '◀️', disabled: page === 0 }),
            button(session, 'next', 'Next', { emoji: '▶️', disabled: page === pageCount - 1 })));
    }
    rows.push(new ActionRowBuilder().addComponents(button(session, 'front', 'Back to frontpage', { emoji: '⬅️' })));
    return { embeds: [embed], components: rows };
}

async function showExclusions(context, interaction, session, { state = null, content = null, page = null } = {}) {
    const current = state ?? await context.tracker.read();
    const nextPage = page ?? (session.view.type === 'exclusions' ? session.view.page : 0);
    context.sessions.advance(session);
    session.view = { type: 'exclusions', page: nextPage };
    await interaction.editReply({ content: updateNotice(content), ...renderExclusions(context, session, current), allowedMentions: NO_MENTIONS });
}

function exclusionModal(session, key) {
    const members = key === 'excluded_members';
    const placeholder = '123456789012345678, 987654321098765432';
    const input = customId => new TextInputBuilder().setCustomId(customId).setStyle(TextInputStyle.Paragraph)
        .setRequired(false).setPlaceholder(placeholder).setMaxLength(4000);
    return new ModalBuilder().setCustomId(formId(session, { type: 'exclusions', key }))
        .setTitle(members ? 'Leaderboard member IDs' : 'Leaderboard role IDs')
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('Enter numeric Discord IDs separated by commas or newlines. '
            + 'Leave a box empty to skip that action; enter each ID in only one box.'))
        .addLabelComponents(
            new LabelBuilder().setLabel('Discord IDs to exclude').setDescription(members
                ? 'Enter member IDs to exclude from the Invites Leaderboard.'
                : 'Enter role IDs to exclude from the Invites Leaderboard.').setTextInputComponent(input('add')),
            new LabelBuilder().setLabel('Discord IDs to stop excluding').setDescription(members
                ? 'Removes entered member IDs from exclusions. (Excluded roles can still hide them)'
                : 'Removes entered role IDs from exclusions. (Other member or role exclusions can still hide members)')
                .setTextInputComponent(input('remove')));
}

async function submitExclusionForm(context, interaction, session, form) {
    if (!session || !form || session.seq !== form.seq || interaction.user.id !== session.ownerId
        || !allowed(context.access, interaction, { admin: true })) {
        await privateReply(interaction, "This form requires its requesting admin's current panel. Run `/invites config` again.");
        return;
    }
    await interaction.deferUpdate();
    context.sessions.touch(session);
    try {
        const additions = parseExclusionIds(interaction.fields.getTextInputValue('add'));
        const removals = parseExclusionIds(interaction.fields.getTextInputValue('remove'));
        if (!additions.size && !removals.size) throw new InviteError('Enter at least one ID to exclude or stop excluding.');
        const state = await context.tracker.updateLeaderboardExclusions(form.key, additions, removals, interaction.user.id);
        await showExclusions(context, interaction, session, { state, content: 'Leaderboard exclusions saved.' });
    } catch (error) {
        if (!(error instanceof InviteError)) throw error;
        await privateReply(interaction, error.message);
    }
}

function renderTrusted(context, session, state) {
    const trusted = trackerSettings(state.settings).trusted_inviters;
    const guild = context.guild();
    const present = trusted.filter(identifier => guild?.members?.cache?.get?.(identifier));
    session.view = { type: 'trusted', trusted, present };
    const lines = trusted.map(identifier => (present.includes(identifier) ? `<@${identifier}>` : `Unavailable member · \`${identifier}\``));
    const embed = makeEmbed('Trusted inviters',
        'Trusted inviters are not checked for **inviter patterns**: many young accounts, or accounts created close '
        + 'together. Burst, risk and rapid-departure checks still apply to the people they invite, and flags that are '
        + 'already open stay until staff decide on them.\n\n'
        + 'Use the dropdown to trust inviters; deselect one to check that inviter again.\n\n'
        + `**Trusted inviters (${trusted.length}/${TRUSTED_INVITER_LIMIT})**\n${lines.join('\n') || 'No trusted inviters.'}`);
    setFooter(embed, 'Crow Control Invites · Trusted inviters');
    const rows = [new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId(panelId(session, 'trusted'))
        .setPlaceholder('Search or select inviters to trust').setMinValues(0).setMaxValues(TRUSTED_INVITER_LIMIT)
        .setDefaultUsers(...present))];
    if (present.length !== trusted.length) {
        rows.push(new ActionRowBuilder().addComponents(button(session, 'remove_unavailable', 'Remove unavailable members')));
    }
    rows.push(new ActionRowBuilder().addComponents(button(session, 'front', 'Back to frontpage', { emoji: '⬅️' })));
    return { embeds: [embed], components: rows };
}

async function saveTrusted(context, interaction, session, additions, removals) {
    await interaction.deferUpdate();
    let state, content;
    try {
        state = await context.tracker.updateTrustedInviters(additions, removals, interaction.user.id);
        content = 'Trusted inviters saved.';
    } catch (error) {
        if (!(error instanceof InviteError)) throw error;
        // Redraw from the saved list so the picker does not keep showing a selection that was refused.
        state = await context.tracker.read();
        content = error.message;
    }
    context.sessions.advance(session);
    await interaction.editReply({ content: updateNotice(content), ...renderTrusted(context, session, state), allowedMentions: NO_MENTIONS });
}

function renderPicker(context, session, boards) {
    session.view = { type: 'picker' };
    return {
        embeds: [makeEmbed('Unregister a live leaderboard',
            'Select the live leaderboard that should stop updating. A confirmation follows before anything changes.')],
        components: [
            new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(panelId(session, 'board'))
                .setPlaceholder('Select a live leaderboard')
                .addOptions(boards.map(board => ({ label: boardChoiceName(context, board), value: board.publication_id })))),
            new ActionRowBuilder().addComponents(button(session, 'front', 'Back to frontpage', { emoji: '⬅️' }))
        ]
    };
}

async function showPicker(context, interaction, session, boards) {
    context.sessions.advance(session);
    await interaction.editReply({ content: null, ...renderPicker(context, session, boards), allowedMentions: NO_MENTIONS });
}

async function showConfirmation(context, interaction, session, board, { fromPicker = false } = {}) {
    const message = board.message_id ? `: ${boardLink(context.guildId, board)}` : '.';
    const period = boardPeriod(board);
    const embed = makeEmbed('Unregister live leaderboard?', `**${leaderboardLabel(context, board, { markdown: true })}**\n`
        + (period ? `**Date range:** ${period}\n` : '') + '\n'
        + 'Choose what happens to this live leaderboard:\n'
        + '- **Unregister** stops automatic updates. The message stays as the final standings for the dates it covered, '
        + 'without the **Refresh** button.\n'
        + `- **Unregister & Delete** stops automatic updates and deletes the leaderboard message${message}\n`
        + '- **Keep** changes nothing; the leaderboard keeps updating.\n'
        + '- **Back** returns to the previous screen without changes.\n\n'
        + 'Invite counts, join history and settings are never affected. Deleting the leaderboard message yourself also '
        + 'unregisters it automatically. Use `/invites perm` to post a new live leaderboard.');
    context.sessions.advance(session);
    session.view = { type: 'confirm', publicationId: board.publication_id, fromPicker, finished: false };
    await interaction.editReply({ content: null, embeds: [embed], components: [new ActionRowBuilder().addComponents(
        button(session, 'unregister', 'Unregister', { style: ButtonStyle.Danger }),
        button(session, 'unregister_delete', 'Unregister & Delete', { style: ButtonStyle.Danger }),
        button(session, 'keep', 'Keep', { style: ButtonStyle.Success }),
        button(session, 'back', 'Back', { emoji: '⬅️' }))], allowedMentions: NO_MENTIONS });
}

async function beginConfirmation(interaction, view) {
    if (view.finished) {
        await privateReply(interaction, 'This confirmation has already ended. Run `/invites config` again.');
        return false;
    }
    view.finished = true;
    await interaction.deferUpdate();
    return true;
}

async function toggleSetting(context, interaction, session, key, notices) {
    await interaction.deferUpdate();
    const current = trackerSettings((await context.tracker.read()).settings)[key];
    await context.tracker.configure({ [key]: !current }, interaction.user.id);
    const state = await context.tracker.read();
    await interaction.editReply({ content: updateNotice(notices?.[String(!current)] ?? null), ...renderFront(context, session, state),
        allowedMentions: NO_MENTIONS });
}

const DETECTION_NOTICES = Object.freeze({
    false: 'Risk detection is off. Join bursts, risky joins, inviter patterns and rapid departures are no longer '
        + 'checked, and no new risk alerts are sent; invite counting continues.',
    true: 'Risk detection is on. Every recorded join is checked again.'
});

async function handleFront(context, interaction, session, action) {
    if (action === 'thresholds' || action === 'pattern') {
        await interaction.showModal(settingsModal(action === 'pattern' ? 'pattern' : 'detection', session.ownerId, session.view.settings));
    } else if (action === 'exclusions') {
        await interaction.deferUpdate();
        await showExclusions(context, interaction, session, { page: 0 });
    } else if (action === 'trusted') {
        await interaction.deferUpdate();
        const state = await context.tracker.read();
        context.sessions.advance(session);
        await interaction.editReply({ content: null, ...renderTrusted(context, session, state), allowedMentions: NO_MENTIONS });
    } else if (action === 'access') {
        await toggleSetting(context, interaction, session, 'leaderboard_public', null);
    } else if (action === 'detection') {
        await toggleSetting(context, interaction, session, 'detection_enabled', DETECTION_NOTICES);
    } else if (action === 'unregister') {
        await interaction.deferUpdate();
        const state = await context.tracker.read();
        const boards = sortedBoards(state);
        if (!boards.length) {
            await interaction.editReply({ content: updateNotice('No live leaderboard is registered. Invite counts and messages are unchanged.'),
                ...renderFront(context, session, state), allowedMentions: NO_MENTIONS });
        } else if (boards.length === 1) {
            await showConfirmation(context, interaction, session, boards[0]);
        } else {
            await showPicker(context, interaction, session, boards);
        }
    } else if (action === 'refresh') {
        await interaction.deferUpdate();
        await context.tracker.checkLeaderboard();
        const state = await context.tracker.read();
        await interaction.editReply({ content: null, ...renderFront(context, session, state), allowedMentions: NO_MENTIONS });
    } else {
        return false;
    }
    return true;
}

async function handleExclusions(context, interaction, session, action) {
    const view = session.view;
    if (action === 'members' || action === 'roles') {
        await interaction.deferUpdate();
        const key = action === 'members' ? 'excluded_members' : 'excluded_roles';
        const selected = new Set((interaction.values ?? []).map(String));
        const previous = new Set(action === 'members' ? view.memberDefaults : view.roleDefaults);
        const state = await context.tracker.updateLeaderboardExclusions(key, [...selected].filter(id => !previous.has(id)),
            [...previous].filter(id => !selected.has(id)), interaction.user.id);
        await showExclusions(context, interaction, session, { state, content: 'Leaderboard exclusions saved.' });
    } else if (action === 'member_ids' || action === 'role_ids') {
        await interaction.showModal(exclusionModal(session, action === 'member_ids' ? 'excluded_members' : 'excluded_roles'));
    } else if (action === 'previous' || action === 'next') {
        await interaction.deferUpdate();
        await showExclusions(context, interaction, session, { page: view.page + (action === 'next' ? 1 : -1) });
    } else if (action === 'front') {
        await interaction.deferUpdate();
        await showConfig(context, interaction, session);
    } else {
        return false;
    }
    return true;
}

async function handleTrusted(context, interaction, session, action) {
    const { trusted, present } = session.view;
    if (action === 'trusted') {
        const selected = new Set((interaction.values ?? []).map(String));
        await saveTrusted(context, interaction, session, [...selected].filter(id => !present.includes(id)),
            present.filter(id => !selected.has(id)));
    } else if (action === 'remove_unavailable') {
        await saveTrusted(context, interaction, session, [], trusted.filter(id => !present.includes(id)));
    } else if (action === 'front') {
        await interaction.deferUpdate();
        await showConfig(context, interaction, session);
    } else {
        return false;
    }
    return true;
}

async function handlePicker(context, interaction, session, action) {
    if (action === 'board') {
        await interaction.deferUpdate();
        const state = await context.tracker.read();
        const board = own(state.leaderboards ?? {}, interaction.values?.[0]);
        if (!board) {
            await showConfig(context, interaction, session, 'That live leaderboard is no longer registered. '
                + 'The current configuration is shown below.');
        } else {
            await showConfirmation(context, interaction, session, board, { fromPicker: true });
        }
    } else if (action === 'front') {
        await interaction.deferUpdate();
        await showConfig(context, interaction, session);
    } else {
        return false;
    }
    return true;
}

async function handleConfirmation(context, interaction, session, action) {
    const view = session.view;
    if (action === 'unregister' || action === 'unregister_delete') {
        if (!await beginConfirmation(interaction, view)) return true;
        const deleteMessage = action === 'unregister_delete';
        let outcome;
        try {
            outcome = await context.tracker.unregisterLeaderboard(interaction.user.id, view.publicationId, { deleteMessage });
        } catch (error) {
            if (!(error instanceof InviteError)) throw error;
            await showConfig(context, interaction, session, error.message);
            return true;
        }
        await showConfig(context, interaction, session, own(UNREGISTER_RESULTS, `${outcome}:${deleteMessage}`)
            ?? 'The live leaderboard registration has changed since this confirmation opened. No registration was removed. '
            + 'The current configuration is shown below.');
    } else if (action === 'keep') {
        if (!await beginConfirmation(interaction, view)) return true;
        await showConfig(context, interaction, session, 'Kept. The live leaderboard is still registered and keeps updating.');
    } else if (action === 'back') {
        if (!await beginConfirmation(interaction, view)) return true;
        const boards = sortedBoards(await context.tracker.read());
        if (view.fromPicker && boards.length > 1) await showPicker(context, interaction, session, boards);
        else await showConfig(context, interaction, session);
    } else {
        return false;
    }
    return true;
}

async function handleConfigComponent(context, interaction, session, action) {
    context.sessions.touch(session);
    const handlers = { front: handleFront, exclusions: handleExclusions, trusted: handleTrusted, picker: handlePicker,
        confirm: handleConfirmation };
    const handler = own(handlers, session.view?.type);
    return handler ? handler(context, interaction, session, action) : false;
}

module.exports = {
    CONFIG_GROUPS,
    configEmbed,
    leaderboardLabel,
    boardChoiceName,
    boardPeriod,
    boardLink,
    renderFront,
    configSession,
    settingsModal,
    submitSettingsModal,
    exclusionModal,
    submitExclusionForm,
    handleConfigComponent
};
