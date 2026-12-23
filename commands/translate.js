// Auto-translation commands: rule management, provider usage, and the Translate Message context menu.
'use strict';

const { randomBytes } = require('node:crypto');
const {
    ActionRowBuilder,
    ApplicationCommandType,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    Colors,
    ContextMenuCommandBuilder,
    EmbedBuilder,
    GuildMember,
    LabelBuilder,
    MessageFlags,
    ModalBuilder,
    Role,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
    TextDisplayBuilder,
    TextInputBuilder,
    TextInputStyle,
    escapeMarkdown
} = require('discord.js');
const {
    AllProvidersUnavailableError,
    DEFAULT_PROVIDER_MODE,
    DEFAULT_PROVIDER_ORDER,
    INDIVIDUAL_PROVIDER_MODES,
    PROVIDER_DISPLAY_NAMES,
    SECURE_PROVIDER_MODE,
    normalizeProviderMode,
    providerModeChoices,
    providerModeLabel,
    ruleProviderMode
} = require('../features/translation/providers.js');
const {
    AUTO_LANGUAGE_CODE,
    EXTRA_LANGUAGE_NAMES,
    LANGUAGES,
    POPULAR_LANGUAGE_CODES,
    languageChoices,
    languageLabel,
    normalizeLanguageCode,
    normalizeRuleLanguage,
    parseLanguageList,
    providerLanguageCode,
    sameLanguageFamily,
    _caseFold
} = require('../features/translation/languages.js');
const {
    DEFAULT_SENSITIVITY,
    MAX_FILTER_LETTERS,
    MAX_IGNORED_LANGUAGES,
    MAX_SKIP_WORD_LENGTH,
    MAX_SKIP_WORDS,
    SENSITIVITY_LABELS,
    ruleChannelId,
    ruleIgnoredLanguages,
    ruleMinLetters,
    ruleSensitivity,
    ruleShortCheckLetters,
    ruleSkipWords,
    ruleProfanityFilter,
    ruleTypoTolerance
} = require('../features/translation/store.js');
const {
    detectCredentialTypes,
    detectMaskedSensitiveTypes,
    detectSensitiveTypes,
    fitEmbedText,
    stripNonTranslatableSegments
} = require('../features/translation/filters.js');
const { buildSensitiveNoticeEmbed, buildTranslationEmbed } = require('../features/translation/service.js');

// The Filter Options form holds Discord's maximum of five fields, so typo tolerance shares the
// sensitivity menu: each sensitivity is offered with and without it.
const TYPO_SUFFIX = '+typos';
const SENSITIVITY_CHOICES = Object.fromEntries(Object.entries(SENSITIVITY_LABELS)
    .flatMap(([value, name]) => [[value, name], [`${value}${TYPO_SUFFIX}`, `${name} + typo tolerance`]]));
const {
    FOOTER_TEXT,
    WARNING_COLOR,
    brandEmbed,
    feedbackEmbed
} = require('../features/translation/branding.js');

const PREFIX = 'translate';
const CONTEXT_COOLDOWN_MS = 5_000;
const CONTEXT_PANEL_TIMEOUT_MS = 300 * 1000;
const CONTEXT_LANGUAGE_PAGE_SIZE = 25;
const RULES_PANEL_TIMEOUT_MS = 14 * 60 * 1000;
const RULES_PAGE_SIZE = 6;
const RULE_LANGUAGE_PAGE_SIZE = 22;
const SKIP_WORDS_SHOWN = 10;
const SKIP_WORDS_INPUT_LENGTH = 1000;
const LIST_SPLIT_RE = /[,;\n]+/u;
const MAX_SESSION_COUNT = 200;
const SENSITIVE_KINDS = ['password', 'pin', '2fa_code', 'email', 'spoiler'];
const RULE_TYPE_ORDER = { user: 0, role: 1, channel: 2 };
const RULE_TYPE_HEADINGS = { user: 'Member Rules', role: 'Role Rules', channel: 'Channel Rules' };
const PROVIDER_RESET_LABELS = {
    azure: 'Resets monthly',
    apps_script: 'Resets daily',
    mymemory: 'Resets daily',
    deepl: 'One-time pool, no reset'
};
const CONTEXT_BUTTON_ACTIONS = new Set(['prev', 'next', 'search', 'all']);
const RULE_BUTTON_ACTIONS = new Set(['edit', 'pause', 'resume', 'remove', 'previous', 'next', 'edit_options',
    'edit_filters', 'toggle_draft_pause', 'save_edit', 'cancel_edit']);
const EVERY_CHANNEL_NEEDS_BIDIRECTIONAL = 'A member or role rule without a channel translates only that member\'s own messages, '
    + 'so it needs bidirectional translation. Turn bidirectional translation on or choose a channel.';
const CHANNEL_OPTION_TYPES = [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildAnnouncement,
    ChannelType.PublicThread, ChannelType.PrivateThread];

const slashData = new SlashCommandBuilder()
    .setName('translate')
    .setDescription('Manage auto-translation rules and check translation service usage.')
    .setDMPermission(false)
    .addSubcommand(subcommand => subcommand
        .setName('enable')
        .setDescription('Turn on auto-translation for a member, role or channel.')
        .addStringOption(option => option
            .setName('language')
            .setDescription('Language to translate for, such as Spanish, or Auto-Detect to detect any language.')
            .setRequired(true)
            .setAutocomplete(true))
        .addMentionableOption(option => option
            .setName('target')
            .setDescription('Member or role to translate for. Leave empty to translate everyone in the channel.'))
        .addChannelOption(option => option
            .setName('channel')
            .setDescription('Limit the rule to one channel. Leave empty to cover every channel the member or role writes in.')
            .addChannelTypes(...CHANNEL_OPTION_TYPES))
        .addBooleanOption(option => option
            .setName('bidirectional')
            .setDescription('Also translate the member\'s messages into the counterpart language (default: on).'))
        .addStringOption(option => option
            .setName('counterpart_language')
            .setDescription('Language the member\'s messages are translated into (default: usually English).')
            .setAutocomplete(true))
        .addBooleanOption(option => option
            .setName('translate_other_languages')
            .setDescription('Also translate other languages the member writes into the counterpart language (default: off).'))
        .addStringOption(option => option
            .setName('provider')
            .setDescription('Select the translation API provider preset for this rule (default: Auto).')
            .setAutocomplete(true))
        .addStringOption(option => option
            .setName('sensitivity')
            .setDescription('Less Chatter skips chat replies such as thanks, ok and lol (default: Standard).')
            .addChoices(...Object.entries(SENSITIVITY_LABELS).map(([value, name]) => ({ name, value }))))
        .addIntegerOption(option => option
            .setName('min_letters')
            .setDescription('Messages with fewer letters than this are not translated (default: off).')
            .setMinValue(0)
            .setMaxValue(MAX_FILTER_LETTERS))
        .addIntegerOption(option => option
            .setName('short_check')
            .setDescription('Below this many letters, skip messages whose language is only a guess. Try 15 (default: off).')
            .setMinValue(0)
            .setMaxValue(MAX_FILTER_LETTERS))
        .addStringOption(option => option
            .setName('ignore_languages')
            .setDescription('Languages never translated from, separated by commas, such as Javanese (default: none).'))
        .addStringOption(option => option
            .setName('skip_words')
            .setDescription('Your own words or phrases to skip, separated by commas, such as pog, sheesh (default: none).'))
        .addBooleanOption(option => option
            .setName('profanity_filter')
            .setDescription('Hide swear words in this rule\'s translations, such as s**t (default: off).'))
        .addBooleanOption(option => option
            .setName('typo_tolerance')
            .setDescription('Accept small typos in chat words, skip words and game terms, such as thnaks (default: off).')))
    .addSubcommand(subcommand => subcommand
        .setName('disable')
        .setDescription('Turn off auto-translation for a member, role or channel.')
        .addMentionableOption(option => option
            .setName('target')
            .setDescription('Member or role whose rule to remove. Leave empty for the rule covering everyone in the channel.'))
        .addChannelOption(option => option
            .setName('channel')
            .setDescription('Channel the rule is limited to. Leave empty for the every-channel rule, or for this channel.')
            .addChannelTypes(...CHANNEL_OPTION_TYPES)))
    .addSubcommand(subcommand => subcommand
        .setName('rules')
        .setDescription('View, edit, pause, resume or remove translation rules.'))
    .addSubcommand(subcommand => subcommand
        .setName('usage')
        .setDescription('View translation API usage, limits, cache hits, and fallback status.')
        .addStringOption(option => option
            .setName('reset_cooldown')
            .setDescription('Optional: clear an active cooldown for a provider after updating credentials or limits.')
            .addChoices(
                { name: 'None', value: 'none' },
                { name: 'Azure AI Translator', value: 'azure' },
                { name: 'Google Apps Script', value: 'apps_script' },
                { name: 'MyMemory', value: 'mymemory' },
                { name: 'DeepL', value: 'deepl' }
            )));

const contextMenuData = new ContextMenuCommandBuilder()
    .setName('Translate Message')
    .setType(ApplicationCommandType.Message);

function sendEphemeral(interaction, payload) {
    const body = typeof payload === 'string' ? { content: payload } : { ...payload };
    body.allowedMentions = { parse: [] };
    if (interaction.deferred || interaction.replied) {
        return interaction.followUp({ ...body, flags: MessageFlags.Ephemeral });
    }
    return interaction.reply({ ...body, flags: MessageFlags.Ephemeral });
}

function preferredUserName(interaction) {
    return interaction.member?.displayName || interaction.user.globalName || interaction.user.username;
}

function randomSessionId() {
    return randomBytes(6).toString('base64url');
}

// Read a value that a concurrently shipped feature module may expose in camelCase or snake_case.
function readField(source, camelKey, snakeKey) {
    if (!source || typeof source !== 'object') return null;
    return source[camelKey] !== undefined ? source[camelKey] : source[snakeKey];
}

function resultLanguage(result, kind) {
    return kind === 'source'
        ? readField(result, 'sourceLanguage', 'source_language')
        : readField(result, 'targetLanguage', 'target_language');
}

function orderedLanguageCodes() {
    const popular = new Set(POPULAR_LANGUAGE_CODES);
    return [...POPULAR_LANGUAGE_CODES, ...Object.keys(LANGUAGES).filter(code => !popular.has(code))];
}

function formatCount(value) {
    return String(Math.trunc(Number(value) || 0)).replace(/\B(?=(\d{3})+(?!\d))/gu, ',');
}

function formatUsageRatio(used, cap, unit) {
    const usedCount = Math.trunc(Number(used) || 0);
    const capCount = Math.trunc(Number(cap) || 0);
    if (capCount > 0) {
        const percent = Math.min(100, (usedCount / capCount) * 100);
        return `${formatCount(usedCount)} / ${formatCount(capCount)} ${unit} (${percent.toFixed(1)}%)`;
    }
    return `${formatCount(usedCount)} ${unit}`;
}

function usageFieldName(index, row) {
    const reset = PROVIDER_RESET_LABELS[row.provider];
    return `${index}. ${row.displayName}${reset ? ` (${reset})` : ''}`;
}

function formatRuleTarget(guild, rule) {
    const targetId = String(rule?.target_id ?? '');
    if (rule?.target_type === 'user') {
        const member = guild?.members?.cache?.get(targetId);
        return member ? `<@${targetId}> (${escapeMarkdown(member.displayName)})` : `<@${targetId}>`;
    }
    if (rule?.target_type === 'role') {
        const role = guild?.roles?.cache?.get(targetId);
        return role ? `<@&${targetId}> (${escapeMarkdown(role.name)})` : `<@&${targetId}>`;
    }
    return `<#${targetId}>`;
}

function formatRuleDirection(targetLanguage, counterpartLanguage, bidirectional) {
    const destination = languageLabel(targetLanguage);
    const source = languageLabel(counterpartLanguage);
    if (targetLanguage === AUTO_LANGUAGE_CODE) {
        return bidirectional ? `${source} \u2194 ${destination}` : `${destination} \u2192 ${source}`;
    }
    return bidirectional ? `${source} \u2194 ${destination}` : `Auto \u2192 ${destination}`;
}

function supportsOtherLanguages(rule) {
    return (rule?.target_type === 'user' || rule?.target_type === 'role')
        && rule?.target_language !== AUTO_LANGUAGE_CODE;
}

function ruleScopeLabel(rule) {
    const scope = ruleChannelId(rule);
    if (rule?.target_type === 'channel') return 'Everyone in this channel';
    if (scope !== null) return `Only in <#${scope}>`;
    if (rule?.target_type === 'role') return 'Messages from members with this role';
    return 'Every channel this member writes in';
}

function formatRuleSummary(guild, rule, { selected = false } = {}) {
    const target = formatRuleTarget(guild, rule);
    const direction = formatRuleDirection(rule.target_language, rule.counterpart_language || 'en',
        Boolean(rule.bidirectional ?? true));
    return `- ${selected ? '\u27a4 ' : ''}**${target}: ${direction}**\n  - **Applies to:** ${ruleScopeLabel(rule)}`;
}

function formatRuleDetails(guild, rule, { defaultOrder, activeHere = false } = {}) {
    const isChannelRule = rule?.target_type === 'channel';
    const target = formatRuleTarget(guild, rule);
    const scope = ruleChannelId(rule);
    const bidirectional = Boolean(rule?.bidirectional ?? true);
    let otherLanguages = rule?.translate_other_languages ? 'On' : 'Off';
    if (!supportsOtherLanguages(rule)) otherLanguages = 'Not applicable';
    else if (!bidirectional) otherLanguages += ' (requires bidirectional translation)';
    const status = rule?.paused ? '\u274c Paused' : (activeHere ? '\u2705 Active here' : '\u2705 Active');
    const settings = [
        ['Target', isChannelRule ? 'Not set (everyone in the channel)' : target],
        ['Channel', isChannelRule ? target : (scope ? `<#${scope}>` : 'Not set')],
        ['Applies to', ruleScopeLabel(rule)],
        ['Language', languageLabel(rule?.target_language)],
        ['Bidirectional translation', bidirectional ? 'On' : 'Off'],
        ['Counterpart language', languageLabel(rule?.counterpart_language || 'en')],
        ['Translate other languages', otherLanguages],
        ['Translation provider', providerModeLabel(ruleProviderMode(rule), { defaultOrder })],
        ['Profanity filter', ruleProfanityFilter(rule) ? 'On' : 'Off'],
        ['Translation sensitivity', SENSITIVITY_LABELS[ruleSensitivity(rule)]],
        ['Typo tolerance', ruleTypoTolerance(rule) ? 'On' : 'Off'],
        ['Minimum letters', lettersLabel(ruleMinLetters(rule))],
        ['Short message check', shortCheckLabel(ruleShortCheckLetters(rule))],
        ['Ignored languages', ignoredLanguagesLabel(ruleIgnoredLanguages(rule))],
        ['Skip words', skipWordsLabel(ruleSkipWords(rule))],
        ['Status', status]
    ];
    return settings.map(([label, value]) => `- **${label}:** ${value}`).join('\n');
}

function lettersLabel(value) {
    return value ? String(value) : 'Off';
}

function shortCheckLabel(value) {
    return value ? `Below ${value} letters` : 'Off';
}

function skipWordsLabel(words) {
    if (!words.length) return 'None';
    const shown = escapeMarkdown(words.slice(0, SKIP_WORDS_SHOWN).join(', '));
    const hidden = words.length - SKIP_WORDS_SHOWN;
    return hidden > 0 ? `${shown} and ${hidden} more` : shown;
}

function ignoredLanguagesLabel(codes) {
    return codes.map(code => languageLabel(code)).join(', ') || 'None';
}

function languageName(code) {
    if (Object.hasOwn(LANGUAGES, code)) return LANGUAGES[code].name;
    return EXTRA_LANGUAGE_NAMES[code] ?? code;
}

// Returns an error when the rule ignores one of the languages it translates between.
function ignoredLanguageConflict(rule) {
    const languages = [rule?.target_language, rule?.counterpart_language || 'en'];
    for (const code of ruleIgnoredLanguages(rule)) {
        if (languages.some(language => language !== AUTO_LANGUAGE_CODE && sameLanguageFamily(code, language))) {
            return `Remove ${languageLabel(code)} from the ignored languages, because the rule translates it.`;
        }
    }
    return null;
}

// Parses ignored languages from member input into { codes, error }.
function parseIgnoredLanguages(text) {
    const { codes, unknown } = parseLanguageList(text);
    if (unknown.length) {
        const listed = unknown.slice(0, 5).map(entry => `\`${codeSpanText([...entry].slice(0, 40).join(''))}\``).join(', ');
        return {
            codes: [],
            error: `Unknown ignored language: ${listed}. Enter language names or codes separated by commas, `
                + 'such as `Javanese, Sundanese`.'
        };
    }
    if (codes.length > MAX_IGNORED_LANGUAGES) {
        return { codes: [], error: `Choose up to ${MAX_IGNORED_LANGUAGES} ignored languages.` };
    }
    return { codes, error: null };
}

// Text that can sit inside a Discord code span: backticks would end the span early.
function codeSpanText(text) {
    return text.replaceAll('`', "'");
}

// Parses a rule's skip words from member input into { words, error }.
function parseSkipWords(text) {
    const words = [];
    for (const part of String(text ?? '').split(LIST_SPLIT_RE)) {
        const word = part.split(/\s+/u).filter(Boolean).join(' ');
        if (!word) continue;
        if ([...word].length > MAX_SKIP_WORD_LENGTH) {
            return { words: [], error: `Each skip word or phrase can have up to ${MAX_SKIP_WORD_LENGTH} characters.` };
        }
        if (!/[\p{L}\p{N}]/u.test(word)) {
            return { words: [], error: `Skip words need letters or numbers: \`${codeSpanText(word)}\`.` };
        }
        if (!words.some(existing => _caseFold(existing) === _caseFold(word))) words.push(word);
    }
    if (words.length > MAX_SKIP_WORDS) return { words: [], error: `Choose up to ${MAX_SKIP_WORDS} skip words or phrases.` };
    return { words, error: null };
}

function memberRoleIds(member) {
    const cached = member?.roles?.cache;
    if (cached?.keys) return new Set([...cached.keys()].map(String));
    if (Array.isArray(member?.roles)) return new Set(member.roles.map(String));
    return new Set();
}

// Whether an unpaused Secure rule covers the message's channel or its author, so its text stays with Azure.
function secureRuleCovers(rules, message) {
    const channelId = message?.channelId ?? message?.channel?.id ?? null;
    const channelScope = channelId === null ? null : String(channelId);
    const authorId = message?.author?.id === undefined || message?.author?.id === null ? null : String(message.author.id);
    const roleIds = memberRoleIds(message?.member);
    for (const rule of rules || []) {
        if (rule?.paused || ruleProviderMode(rule) !== SECURE_PROVIDER_MODE) continue;
        const targetType = rule?.target_type;
        const targetId = String(rule?.target_id ?? '');
        const scope = ruleChannelId(rule);
        if (targetType === 'channel' && targetId === channelScope) return true;
        if (scope !== null && scope === channelScope) return true;
        if (scope === null && ((targetType === 'user' && targetId === authorId) || (targetType === 'role' && roleIds.has(targetId)))) {
            return true;
        }
    }
    return false;
}

// Prefer the reader's member rule, then role rule, each limited to the channel before every channel.
function readerPreference(rules, interaction, channelId, service) {
    const userId = String(interaction.user.id);
    const roleIds = memberRoleIds(interaction.member);
    const channelScope = channelId === null || channelId === undefined ? null : String(channelId);
    let best = null;
    for (const rule of rules || []) {
        if (rule?.paused) continue;
        const targetType = rule?.target_type;
        const targetId = String(rule?.target_id ?? '');
        let base;
        if (targetType === 'user' && targetId === userId) base = 0;
        else if (targetType === 'role' && roleIds.has(targetId)) base = 2;
        else continue;
        const scope = ruleChannelId(rule);
        let rank;
        if (scope === null) rank = base + 1;
        else if (scope === channelScope) rank = base;
        else continue;
        let candidate = rule.target_language;
        if (candidate === AUTO_LANGUAGE_CODE) {
            if (!service) continue;
            candidate = targetType === 'user'
                ? service.learnedUserLanguage(userId, channelScope)
                : service.learnedRoleLanguage(targetId, channelScope);
            if (!candidate) continue;
        }
        const mode = ruleProviderMode(rule);
        if (best === null || rank < best.rank) best = { rank, candidate, mode };
    }
    return best === null ? [null, DEFAULT_PROVIDER_MODE] : [best.candidate, best.mode];
}

function extractEmbedsText(embeds) {
    for (const embed of embeds || []) {
        const parts = [embed?.title, embed?.description]
            .map(part => String(part ?? '').trim())
            .filter(Boolean);
        for (const field of embed?.fields || []) {
            const name = String(field?.name ?? '').trim();
            const value = String(field?.value ?? '').trim();
            if (name && value) parts.push(`${name}: ${value}`);
            else if (value || name) parts.push(value || name);
        }
        if (parts.length) return parts.join('\n\n').slice(0, 2000);
    }
    return '';
}

function extractContextMessageText(message) {
    const content = String(message?.content ?? '').trim();
    if (content) return content;
    const embedText = extractEmbedsText(message?.embeds);
    if (embedText) return embedText;
    for (const snapshot of message?.messageSnapshots?.values?.() ?? []) {
        const snapshotContent = String(snapshot?.content ?? '').trim();
        if (snapshotContent) return snapshotContent;
        const snapshotEmbedText = extractEmbedsText(snapshot?.embeds);
        if (snapshotEmbedText) return snapshotEmbedText;
    }
    return '';
}

function rulePageCount(session) {
    return Math.max(1, Math.ceil(session.rules.length / RULES_PAGE_SIZE));
}

function pageRules(session) {
    const start = session.page * RULES_PAGE_SIZE;
    return session.rules.slice(start, start + RULES_PAGE_SIZE);
}

function selectedRule(session) {
    return session.rules.find(rule => rule.rule_key === session.selectedKey) ?? null;
}

function bigIntValue(value) {
    try {
        return BigInt(String(value ?? 0));
    } catch {
        return 0n;
    }
}

function sortedPanelRules(rules) {
    return [...(rules || [])].sort((first, second) => {
        const firstType = RULE_TYPE_ORDER[String(first?.target_type)] ?? 3;
        const secondType = RULE_TYPE_ORDER[String(second?.target_type)] ?? 3;
        if (firstType !== secondType) return firstType - secondType;
        const firstId = bigIntValue(first?.target_id);
        const secondId = bigIntValue(second?.target_id);
        if (firstId !== secondId) return firstId < secondId ? -1 : 1;
        const firstScope = bigIntValue(ruleChannelId(first) ?? 0);
        const secondScope = bigIntValue(ruleChannelId(second) ?? 0);
        return firstScope < secondScope ? -1 : firstScope > secondScope ? 1 : 0;
    });
}

function disabledRows(components) {
    return (components || []).map(row => {
        const json = typeof row?.toJSON === 'function' ? row.toJSON() : row;
        return {
            type: 1,
            components: (json?.components || []).map(component => ({ ...component, disabled: true }))
        };
    });
}

function sameRuleValues(first, second) {
    const keys = new Set([...Object.keys(first || {}), ...Object.keys(second || {})]);
    for (const key of keys) {
        if (first?.[key] !== second?.[key]) return false;
    }
    return true;
}

function ruleOptionFields(rule, defaultOrder) {
    const fields = [{
        key: 'bidirectional',
        label: 'Bidirectional translation',
        description: 'Translate messages in both directions between the two languages.',
        toggle: true,
        choices: [['On', 'on'], ['Off', 'off']],
        selected: (rule.bidirectional ?? true) ? 'on' : 'off'
    }];
    if (supportsOtherLanguages(rule)) {
        fields.push({
            key: 'translate_other_languages',
            label: 'Translate other languages',
            description: 'Translate other source languages into the counterpart language in bidirectional mode.',
            toggle: true,
            choices: [['On', 'on'], ['Off', 'off']],
            selected: rule.translate_other_languages ? 'on' : 'off'
        });
    }
    fields.push({
        key: 'provider_mode',
        label: 'Translation provider',
        description: 'Choose a provider preference or a fallback preset.',
        toggle: false,
        choices: providerModeChoices('', { defaultOrder }),
        selected: ruleProviderMode(rule)
    });
    fields.push({
        key: 'profanity_filter',
        label: 'Profanity filter',
        description: 'Hide swear words in this rule\'s translations, such as s**t.',
        toggle: true,
        choices: [['On', 'on'], ['Off', 'off']],
        selected: ruleProfanityFilter(rule) ? 'on' : 'off'
    });
    return fields;
}

function ruleLanguageOptions(draft, counterpart) {
    const key = counterpart ? 'counterpart_language' : 'target_language';
    const [query = '', pageFilter = null] = draft.languageFilters?.[key] ?? [];
    const choices = languageChoices(query, { limit: Object.keys(LANGUAGES).length + 1, includeAuto: !counterpart });
    const current = String(draft.values[key] || 'en').toLowerCase();
    let page = pageFilter;
    if (page === null || page === undefined) {
        const index = choices.findIndex(([, code]) => code === current);
        page = Math.max(0, Math.floor((index < 0 ? 0 : index) / RULE_LANGUAGE_PAGE_SIZE));
    }
    const pageCount = Math.max(1, Math.ceil(choices.length / RULE_LANGUAGE_PAGE_SIZE));
    page = Math.min(Math.max(0, page), pageCount - 1);
    const start = page * RULE_LANGUAGE_PAGE_SIZE;
    const fieldName = counterpart ? 'counterpart language' : 'language';
    const options = [{
        label: `Search ${fieldName}s\u2026`,
        value: '__search',
        description: 'Enter a language name or code. Clear the search to browse all languages.'
    }];
    if (page > 0) options.push({ label: `Previous page (${page}/${pageCount})`, value: '__previous' });
    for (const [label, code] of choices.slice(start, start + RULE_LANGUAGE_PAGE_SIZE)) {
        options.push({ label, value: code, default: code === current });
    }
    if (page + 1 < pageCount) options.push({ label: `Next page (${page + 2}/${pageCount})`, value: '__next' });
    return { key, query, page, pageCount, options, placeholder: `Choose or search for a ${fieldName}` };
}

class TranslateCommand {
    constructor(config) {
        this.name = 'translate';
        this.guildId = String(config?.guildId || '');
        this.translation = config?.translation || {};
        this.staffRoleIds = [config?.leaderRoleID, config?.adminRoleID, config?.officerRoleID]
            .filter(Boolean).map(String);
        this.contextCooldowns = new Map();
        this.contextSessions = new Map();
        this.ruleSessions = new Map();
        this.data = [slashData, contextMenuData];
    }

    serviceAndStore() {
        return {
            service: this.translation?.service ?? null,
            store: this.translation?.store ?? null
        };
    }

    providerOrder() {
        const order = this.serviceAndStore().service?.router?.providerOrder;
        return Array.isArray(order) && order.length ? order : DEFAULT_PROVIDER_ORDER;
    }

    isAdminOrStaff(interaction) {
        const member = interaction?.member;
        if (!member) return false;
        const cached = member.roles?.cache;
        return this.staffRoleIds.some(roleId => (cached?.has?.(roleId) ?? false)
            || (Array.isArray(member.roles) && member.roles.some(id => String(id) === roleId)));
    }

    async execute(interaction) {
        if (interaction.isMessageContextMenuCommand()) return this.translateMessageContext(interaction);
        if (!interaction.isChatInputCommand()) return;
        switch (interaction.options.getSubcommand(true)) {
            case 'enable': return this.enableRule(interaction);
            case 'disable': return this.disableRule(interaction);
            case 'rules': return this.showRulesPanel(interaction);
            case 'usage': return this.showUsage(interaction);
            default: return;
        }
    }

    // Autocomplete must answer without awaiting store or service work.
    async handleAutocomplete(interaction) {
        if (!interaction.isAutocomplete()) return;
        const focused = interaction.options.getFocused(true);
        const subcommand = interaction.options.getSubcommand(true);
        let choices = [];
        if (subcommand === 'enable' && focused.name === 'language') {
            choices = languageChoices(focused.value, { limit: 25, includeAuto: true });
        } else if (subcommand === 'enable' && focused.name === 'counterpart_language') {
            choices = languageChoices(focused.value, { limit: 25 });
        } else if (subcommand === 'enable' && focused.name === 'provider') {
            choices = providerModeChoices(focused.value, { defaultOrder: this.providerOrder() });
        }
        return interaction.respond(choices.map(([name, value]) => ({ name, value })));
    }

    async enableRule(interaction) {
        if (!this.isAdminOrStaff(interaction)) return sendEphemeral(interaction, 'You don\'t have permission.');
        const { service, store } = this.serviceAndStore();
        if (!service || !store) return sendEphemeral(interaction, 'Translation service is not initialized.');

        const language = interaction.options.getString('language', true);
        const target = interaction.options.getMentionable('target');
        const channel = interaction.options.getChannel('channel');
        const bidirectional = interaction.options.getBoolean('bidirectional') ?? true;
        const counterpartOption = interaction.options.getString('counterpart_language');
        const translateOtherLanguages = interaction.options.getBoolean('translate_other_languages') ?? false;
        const providerOption = interaction.options.getString('provider') ?? DEFAULT_PROVIDER_MODE;
        const sensitivity = interaction.options.getString('sensitivity') ?? DEFAULT_SENSITIVITY;
        const minLetters = interaction.options.getInteger('min_letters') ?? 0;
        const shortCheck = interaction.options.getInteger('short_check') ?? 0;
        const ignoreLanguages = interaction.options.getString('ignore_languages');
        const skipWordsOption = interaction.options.getString('skip_words');
        const profanityFilter = interaction.options.getBoolean('profanity_filter') ?? false;
        const typoTolerance = interaction.options.getBoolean('typo_tolerance') ?? false;

        const targetLanguage = normalizeRuleLanguage(language, { allowAuto: true });
        if (!targetLanguage) {
            return sendEphemeral(interaction,
                `Unsupported language \`${language}\`. Choose one from autocomplete (such as \`Auto-Detect\` or \`Spanish\`) or use an ISO code such as \`es\`, \`pt\`, \`fr\`, \`de\`.`);
        }
        const counterpartLanguage = counterpartOption
            ? normalizeLanguageCode(counterpartOption)
            : service.defaultLanguage;
        if (!counterpartLanguage) {
            return sendEphemeral(interaction, `Unsupported counterpart language \`${counterpartOption}\`.`);
        }
        if (bidirectional && targetLanguage === counterpartLanguage) {
            return sendEphemeral(interaction,
                'Target language and counterpart language cannot be identical when bidirectional mode is enabled.');
        }
        const providerMode = normalizeProviderMode(providerOption);
        if (!providerMode) {
            return sendEphemeral(interaction,
                `Unsupported provider option \`${providerOption}\`. Choose one from autocomplete (such as \`Auto\`, \`Smart\`, \`Secure\`, \`Fast\`, \`Cheap\`, \`Unlimited First\`, \`Azure First\`, \`Google First\`, \`MyMemory First\`, or \`DeepL First\`).`);
        }
        if (!Object.hasOwn(SENSITIVITY_LABELS, sensitivity)) {
            return sendEphemeral(interaction, 'Choose Standard or Less Chatter for sensitivity.');
        }
        const { codes: ignoredCodes, error: parseError } = parseIgnoredLanguages(ignoreLanguages);
        const ignoredError = parseError ?? ignoredLanguageConflict({
            target_language: targetLanguage,
            counterpart_language: counterpartLanguage,
            ignored_languages: ignoredCodes
        });
        const { words: skipWords, error: skipWordsError } = parseSkipWords(skipWordsOption);
        if (ignoredError || skipWordsError) return sendEphemeral(interaction, ignoredError ?? skipWordsError);
        const targetUser = target instanceof GuildMember ? target.user : target;
        if (targetUser?.bot) return sendEphemeral(interaction, 'Auto-translation rules cannot target bots.');
        if (target instanceof Role) {
            const guildId = interaction.guild?.id ?? this.guildId;
            if (String(target.id) === String(guildId)) {
                return sendEphemeral(interaction,
                    '`@everyone` cannot be used as a role target. Leave `target` empty to translate everyone in a channel.');
            }
            if (target.managed) {
                return sendEphemeral(interaction, 'Auto-translation rules cannot target bot-managed roles.');
            }
        }

        let targetType;
        let targetId;
        let scopeId;
        let targetDisplay;
        let where;
        if (!target) {
            const ruleChannel = channel || interaction.channel;
            if (!ruleChannel) return sendEphemeral(interaction, 'Choose a member, role or channel.');
            targetType = 'channel';
            targetId = ruleChannel.id;
            scopeId = null;
            targetDisplay = `Everyone in ${ruleChannel.toString()}`;
            where = `Only in ${ruleChannel.toString()}, until the rule is turned off or the channel is deleted.`;
        } else {
            targetType = target instanceof Role ? 'role' : 'user';
            targetId = target.id;
            scopeId = channel ? channel.id : null;
            targetDisplay = target.toString();
            if (channel) {
                where = `Only in ${channel.toString()}, until the rule is turned off or the channel is deleted.`;
            } else if (targetType === 'user') {
                where = 'Every channel this member writes in.';
            } else {
                where = 'Every channel, for messages from members with this role.';
            }
        }

        if (scopeId === null && targetType !== 'channel' && targetLanguage !== AUTO_LANGUAGE_CODE && !bidirectional) {
            return sendEphemeral(interaction, EVERY_CHANNEL_NEEDS_BIDIRECTIONAL);
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await store.upsertRule({
            targetType,
            targetId,
            targetLanguage,
            counterpartLanguage,
            bidirectional,
            translateOtherLanguages,
            providerMode,
            sensitivity,
            minLetters,
            shortCheckLetters: shortCheck,
            ignoredLanguages: ignoredCodes,
            skipWords,
            profanityFilter,
            typoTolerance,
            paused: false,
            channelId: scopeId,
            updatedById: interaction.user.id,
            updatedByName: preferredUserName(interaction)
        });

        const router = service.router;
        const defaultOrder = this.providerOrder();
        const resolvedOrder = typeof router?.resolveProviderOrder === 'function'
            ? router.resolveProviderOrder(providerMode)
            : defaultOrder;
        const details = [
            `**Target:** ${targetDisplay}`,
            `**Languages:** ${formatRuleDirection(targetLanguage, counterpartLanguage, bidirectional)}`,
            `**Where:** ${where}`,
            `**Provider:** ${providerModeLabel(providerMode, { defaultOrder })}`,
            `**Translation sensitivity:** ${SENSITIVITY_LABELS[sensitivity]}`
        ];
        if (typoTolerance) details.push('**Typo tolerance:** On');
        if (minLetters) details.push(`**Minimum letters:** ${minLetters}`);
        if (shortCheck) details.push(`**Short message check:** ${shortCheckLabel(shortCheck)}`);
        if (ignoredCodes.length) details.push(`**Ignored languages:** ${ignoredLanguagesLabel(ignoredCodes)}`);
        if (skipWords.length) details.push(`**Skip words:** ${skipWordsLabel(skipWords)}`);
        if (profanityFilter) details.push('**Profanity filter:** On');
        if (targetLanguage !== AUTO_LANGUAGE_CODE && (targetType === 'user' || targetType === 'role')
            && bidirectional && translateOtherLanguages) {
            details.push(`**Other Languages:** Enabled \u2014 non-${languageLabel(counterpartLanguage)} messages from this target also translate into ${languageLabel(counterpartLanguage)}.`);
        }
        if (scopeId === null && (targetType === 'user' || targetType === 'role') && bidirectional) {
            details.push('**Note:** Reverse translation of other members\' messages applies only when the rule is limited to one channel.');
        }
        const effectivePrimary = INDIVIDUAL_PROVIDER_MODES.has(providerMode)
            ? providerMode
            : (resolvedOrder[0] ?? null);
        if (effectivePrimary) {
            const primaryProvider = router?.providers?.get?.(effectivePrimary) ?? null;
            const primaryName = PROVIDER_DISPLAY_NAMES[effectivePrimary] ?? effectivePrimary;
            if (!primaryProvider?.configured) {
                details.push(`**Note:** ${primaryName} is not currently configured, so translations will automatically fall back to the next configured provider in the chain.`);
            } else {
                const unsupported = [];
                if (targetLanguage !== AUTO_LANGUAGE_CODE && (
                    !providerLanguageCode(effectivePrimary, targetLanguage)
                    || (bidirectional && !providerLanguageCode(effectivePrimary, targetLanguage, { isSource: true })))) {
                    unsupported.push(languageLabel(targetLanguage));
                }
                if ((bidirectional || targetLanguage === AUTO_LANGUAGE_CODE) && (
                    !providerLanguageCode(effectivePrimary, counterpartLanguage)
                    || (bidirectional && !providerLanguageCode(effectivePrimary, counterpartLanguage, { isSource: true })))) {
                    unsupported.push(languageLabel(counterpartLanguage));
                }
                if (unsupported.length) {
                    details.push(`**Note:** ${primaryName} does not support ${unsupported.join(', ')}, so matching messages will automatically use the next provider in the chain.`);
                }
            }
            if (effectivePrimary === 'mymemory') {
                details.push('**Note:** MyMemory is a public free service \u2014 avoid plain-text account passwords in channels using it (emails, code blocks, spoilers, and obvious credential lines are kept out).');
            }
        }
        const embed = feedbackEmbed('Auto-Translation Enabled', details.join('\n'));
        await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    }

    async disableRule(interaction) {
        if (!this.isAdminOrStaff(interaction)) return sendEphemeral(interaction, 'You don\'t have permission.');
        const { service, store } = this.serviceAndStore();
        if (!service || !store) return sendEphemeral(interaction, 'Translation service is not initialized.');

        const target = interaction.options.getMentionable('target');
        const channel = interaction.options.getChannel('channel');
        let targetType;
        let targetId;
        let scopeId;
        let targetDisplay;
        if (!target) {
            const ruleChannel = channel || interaction.channel;
            if (!ruleChannel) return sendEphemeral(interaction, 'Choose a member, role or channel.');
            targetType = 'channel';
            targetId = ruleChannel.id;
            scopeId = null;
            targetDisplay = `everyone in ${ruleChannel.toString()}`;
        } else {
            targetType = target instanceof Role ? 'role' : 'user';
            targetId = target.id;
            scopeId = channel ? channel.id : null;
            const scopeText = channel ? `in ${channel.toString()}` : 'in every channel';
            targetDisplay = `${target.toString()} ${scopeText}`;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const removed = await store.deleteRule(targetType, targetId, scopeId);
        if (!removed) {
            let hint;
            if (!target) {
                hint = ' To pause or remove a member or role rule, select it in `/translate rules`.';
            } else {
                const ownRules = (await store.listRules({ targetType }))
                    .filter(rule => String(rule.target_id) === String(targetId));
                const scopes = ownRules.map(rule => {
                    const scope = ruleChannelId(rule);
                    return scope ? `<#${scope}>` : 'every channel';
                });
                hint = scopes.length ? ` ${target.toString()} has rules for: ${scopes.join(', ')}.` : '';
            }
            await interaction.editReply({
                content: `No auto-translation rule is set for ${targetDisplay}.${hint}`,
                allowedMentions: { parse: [] }
            });
            return;
        }
        const embed = feedbackEmbed('Auto-Translation Disabled',
            `Removed the auto-translation rule for ${targetDisplay}.`, WARNING_COLOR);
        await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    }

    async showRulesPanel(interaction) {
        if (!this.isAdminOrStaff(interaction)) {
            return sendEphemeral(interaction, 'Only the guild leader, Admins, or Officers can view translation rules.');
        }
        const { service, store } = this.serviceAndStore();
        if (!service || !store) return sendEphemeral(interaction, 'Translation service is not initialized.');
        const channel = interaction.channel;
        if (!channel) return sendEphemeral(interaction, 'Run this command inside a server channel.');

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const session = {
            id: randomSessionId(),
            ownerId: String(interaction.user.id),
            channel,
            rules: [],
            page: 0,
            selectedKey: null,
            confirmRemove: false,
            draft: null,
            optionsSnapshot: null,
            lastInteraction: interaction,
            embeds: [],
            components: [],
            timer: null
        };
        this.trackSession(this.ruleSessions, session);
        this.armSession(this.ruleSessions, session, RULES_PANEL_TIMEOUT_MS);
        await this.loadPanelRules(session);
        this.showRule(session, await this.ruleKeyForChannel(session));
        const embed = await this.renderRulesPanel(session, { reload: false });
        await interaction.editReply({
            embeds: [embed],
            components: session.components,
            allowedMentions: { parse: [] }
        });
        session.embeds = [embed];
    }

    async showUsage(interaction) {
        if (!this.isAdminOrStaff(interaction)) return sendEphemeral(interaction, 'You don\'t have permission.');
        const { service, store } = this.serviceAndStore();
        if (!service || !store) return sendEphemeral(interaction, 'Translation service is not initialized.');
        const resetCooldown = interaction.options.getString('reset_cooldown') ?? 'none';

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (resetCooldown !== 'none') {
            await store.clearProviderCooldown(resetCooldown);
            service.router?.notifyCooldownCleared?.(resetCooldown);
        }

        const rows = await service.router.getAllUsageSnapshots();
        const embed = new EmbedBuilder()
            .setTitle('Translation API Usage & Quotas (UTC)')
            .setDescription('In **Auto mode**, translation services are tried in the order listed below. '
                + 'If one fails or hits its quota limit, the bot automatically switches to the next available service.')
            .setColor(Colors.Blurple);

        let primaryAssigned = false;
        for (const [index, row] of rows.entries()) {
            const cooldown = row.cooldown_until ? new Date(row.cooldown_until) : null;
            const cooldownTime = cooldown && !Number.isNaN(cooldown.getTime()) ? cooldown.getTime() : null;
            let state;
            if (!row.configured) {
                state = 'Not configured';
            } else if (cooldownTime !== null) {
                state = `Cooldown (resets <t:${Math.floor(cooldownTime / 1000)}:R>)`;
            } else if (!row.inAutoOrder) {
                state = 'Ready (Preset / Rule Only)';
            } else if (!primaryAssigned) {
                state = 'Active (Primary)';
                primaryAssigned = true;
            } else if (row.provider === 'deepl') {
                state = 'Ready (Last Fallback)\n-# **Note:** One-time 1M pool, only used if all others fail or run out of usage.';
            } else {
                state = 'Ready (Fallback)';
            }
            if (row.configured && cooldownTime === null && row.provider === 'mymemory') {
                if (state === 'Ready (Fallback)') {
                    state = 'Ready (Fallback)\n'
                        + '-# **Note:** Public free service, only used if earlier providers fail or run out. '
                        + 'Emails, code blocks, spoilers, and obvious password lines are kept out.';
                } else {
                    state = `${state}\n`
                        + '-# **Note:** Public free service; avoid plain-text passwords '
                        + '(emails, code blocks, spoilers, and obvious password lines are kept out).';
                }
            }

            const caps = row.caps || {};
            const day = row.day || {};
            const month = row.month || {};
            const lines = [
                `**Status:** ${state}`,
                `**Today (${row.day_key}):** ${formatUsageRatio(day.requests, caps.dailyCalls, 'reqs')} \u2022 `
                    + `${formatUsageRatio(day.chars, caps.dailyChars, 'chars')} \u2022 `
                    + `${formatCount(day.cache_hits)} cache hits`,
                `**Month (${row.month_key}):** ${formatCount(month.requests)} reqs \u2022 `
                    + `${formatUsageRatio(month.chars, caps.monthlyChars, 'chars')} \u2022 `
                    + `${formatCount(month.cache_hits)} cache hits`
            ];
            if (row.provider === 'deepl') {
                const account = row.configured ? await service.router.getAccountUsage('deepl') : null;
                if (account !== null && account !== undefined) {
                    lines.push(`**All-time:** ${formatUsageRatio(account.chars, account.limit, 'chars')}`);
                } else {
                    const tracked = store.getTrackedTotalChars('deepl');
                    const note = row.configured ? ' (DeepL usage check failed)' : '';
                    lines.push(`**All-time:** ${formatCount(tracked)} chars tracked by the bot${note}`);
                }
            }
            if (day.errors || day.rate_limits || row.last_error) {
                const detail = row.last_error ? ` \u2014 \`${row.last_error}\`` : '';
                lines.push(`**Today Issues:** ${day.errors} errors, ${day.rate_limits} rate limits${detail}`);
            }

            embed.addFields({ name: usageFieldName(index + 1, row), value: lines.join('\n'), inline: false });
        }

        embed.setFooter({ text: 'Crow Control \u2022 Translation API Usage' });
        brandEmbed(embed);
        await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    }

    async translateMessageContext(interaction) {
        if (!interaction.guildId || String(interaction.guildId) !== this.guildId) {
            return sendEphemeral(interaction, 'This command can only be used inside the Crow Control server.');
        }
        const { service, store } = this.serviceAndStore();
        if (!service || !store) return sendEphemeral(interaction, 'Translation service is not initialized.');

        const userId = String(interaction.user.id);
        const now = Date.now();
        const readyAt = this.contextCooldowns.get(userId) ?? 0;
        if (readyAt > now) {
            const remaining = Math.max(1, Math.round((readyAt - now) / 1000));
            return sendEphemeral(interaction, `Please wait ${remaining}s before translating another message.`);
        }

        const message = interaction.targetMessage;
        const rawContent = extractContextMessageText(message);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        let crossCredentialKinds = (await service.detectCrossMessageCredentialTypes(message, rawContent)) || [];
        if (!crossCredentialKinds.length && service.needsHistoryCredentialLookup(message, rawContent)) {
            crossCredentialKinds = (await service.resolveCrossMessageCredentialTypes(message, rawContent)) || [];
        }
        if (crossCredentialKinds.length) {
            const maskedKinds = detectMaskedSensitiveTypes(rawContent) || [];
            const sensitiveKinds = SENSITIVE_KINDS.filter(kind =>
                crossCredentialKinds.includes(kind) || maskedKinds.includes(kind));
            await this.replyContextSensitiveNotice(interaction, service, store, sensitiveKinds,
                'Messages containing account credentials cannot be sent to external translation services.');
            return;
        }

        const cleaned = stripNonTranslatableSegments(rawContent);
        if (!rawContent || !/\p{L}/u.test(cleaned)) {
            const sensitiveOnly = rawContent ? (detectSensitiveTypes(rawContent) || []) : [];
            if (sensitiveOnly.length) {
                const hasCredentials = (detectCredentialTypes(rawContent) || []).length > 0;
                await this.replyContextSensitiveNotice(interaction, service, store, sensitiveOnly,
                    hasCredentials
                        ? 'Messages containing account credentials cannot be sent to external translation services.'
                        : 'Sensitive content was detected, so this message was not translated.');
                return;
            }
            await interaction.editReply({
                content: 'That message has no text content to translate.',
                allowedMentions: { parse: [] }
            });
            return;
        }

        this.contextCooldowns.set(userId, now + CONTEXT_COOLDOWN_MS);
        if (this.contextCooldowns.size > 200) {
            for (const [key, ready] of this.contextCooldowns) {
                if (ready <= now) this.contextCooldowns.delete(key);
            }
        }

        const rules = await store.listRules();
        const [preferredLanguage, readerMode] = readerPreference(rules, interaction, interaction.channelId, service);
        const providerMode = secureRuleCovers(rules, message) ? SECURE_PROVIDER_MODE : readerMode;
        const targetLanguage = preferredLanguage || service.defaultLanguage;
        let result;
        const context = typeof service.deeplContext === 'function' ? service.deeplContext(message) : null;
        try {
            const options = { targetLanguage };
            if (providerMode !== DEFAULT_PROVIDER_MODE) options.providerMode = providerMode;
            if (context) options.context = context;
            result = await service.translateTextWithProtection(rawContent, options);
        } catch (error) {
            if (error instanceof AllProvidersUnavailableError) {
                await interaction.editReply({
                    content: 'All translation providers are currently unavailable or out of quota. Please try again later.',
                    embeds: [],
                    components: [],
                    allowedMentions: { parse: [] }
                });
                return;
            }
            throw error;
        }

        let embed;
        if (result === null || result === undefined) {
            if ((detectCredentialTypes(rawContent) || []).length) {
                const sensitiveKinds = detectSensitiveTypes(rawContent) || [];
                const notice = await service.formatSensitiveNotice(sensitiveKinds, {
                    languages: [targetLanguage],
                    wholeMessageSkipped: true
                });
                const noticeEmbed = buildSensitiveNoticeEmbed(notice
                    || 'Messages containing account credentials cannot be sent to external translation services.');
                await interaction.editReply({ embeds: [noticeEmbed], allowedMentions: { parse: [] } });
                return;
            }
            embed = feedbackEmbed('Already in Target Language',
                `This message already appears to be in **${languageLabel(targetLanguage)}**.\n`
                + 'Choose another language below if needed.',
                Colors.Blurple);
        } else {
            const sensitiveKinds = detectSensitiveTypes(rawContent) || [];
            const notice = sensitiveKinds.length
                ? await service.formatSensitiveNotice(sensitiveKinds, {
                    languages: [resultLanguage(result, 'source'), resultLanguage(result, 'target')],
                    wholeMessageSkipped: false
                })
                : null;
            embed = buildTranslationEmbed([result], { sensitiveNotice: notice });
        }

        const session = {
            id: randomSessionId(),
            ownerId: userId,
            service,
            rawContent,
            context,
            currentLang: targetLanguage,
            providerMode,
            searchQuery: null,
            codes: orderedLanguageCodes(),
            page: 0,
            results: new Map([[targetLanguage, result]]),
            lastInteraction: interaction,
            embeds: [],
            components: [],
            timer: null
        };
        session.page = this.contextPageOf(session, targetLanguage);
        this.trackSession(this.contextSessions, session);
        this.armSession(this.contextSessions, session, CONTEXT_PANEL_TIMEOUT_MS);
        session.components = this.contextComponents(session);
        await interaction.editReply({
            embeds: [embed],
            components: session.components,
            allowedMentions: { parse: [] }
        });
        session.embeds = [embed];
    }

    async replyContextSensitiveNotice(interaction, service, store, sensitiveKinds, fallbackMessage) {
        const rules = await store.listRules();
        const [preferredLanguage] = readerPreference(rules, interaction, interaction.channelId, service);
        const notice = await service.formatSensitiveNotice(sensitiveKinds, {
            languages: [preferredLanguage || service.defaultLanguage],
            wholeMessageSkipped: true
        });
        const embed = buildSensitiveNoticeEmbed(notice || fallbackMessage);
        await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
    }

    trackSession(map, session) {
        map.set(session.id, session);
        while (map.size > MAX_SESSION_COUNT) {
            const oldestId = map.keys().next().value;
            const oldest = map.get(oldestId);
            map.delete(oldestId);
            if (oldest?.timer) clearTimeout(oldest.timer);
        }
    }

    armSession(map, session, timeoutMs) {
        if (session.timer) clearTimeout(session.timer);
        session.timer = setTimeout(() => this.expireSession(map, session), timeoutMs);
        session.timer.unref?.();
    }

    expireSession(map, session) {
        if (!map || map.get(session.id) !== session) return;
        map.delete(session.id);
        if (session.timer) clearTimeout(session.timer);
        session.timer = null;
        session.draft = null;
        session.optionsSnapshot = null;
        // An ephemeral panel can only be edited through an interaction that answered it, within its 15-minute token.
        if (!session.lastInteraction || !session.components?.length) return;
        session.lastInteraction.editReply({ components: disabledRows(session.components) }).catch(() => { });
    }

    stop() {
        for (const map of [this.contextSessions, this.ruleSessions]) {
            for (const session of map.values()) {
                if (session.timer) clearTimeout(session.timer);
                session.timer = null;
            }
            map.clear();
        }
        this.contextCooldowns.clear();
    }

    contextPageCount(session) {
        return Math.max(1, Math.ceil(session.codes.length / CONTEXT_LANGUAGE_PAGE_SIZE));
    }

    contextPageOf(session, code) {
        const index = session.codes.indexOf(code);
        return index < 0 ? 0 : Math.floor(index / CONTEXT_LANGUAGE_PAGE_SIZE);
    }

    contextComponents(session) {
        const pageCount = this.contextPageCount(session);
        const page = Math.min(Math.max(0, session.page), pageCount - 1);
        const start = page * CONTEXT_LANGUAGE_PAGE_SIZE;
        const pageCodes = session.codes.slice(start, start + CONTEXT_LANGUAGE_PAGE_SIZE);
        const pageSuffix = pageCount > 1 ? ` (page ${page + 1}/${pageCount})` : '';
        const placeholder = (session.searchQuery
            ? `Results for "${session.searchQuery}"${pageSuffix}...`
            : `Translate into another language${pageSuffix}...`).slice(0, 150);
        const select = new StringSelectMenuBuilder()
            .setCustomId(`${PREFIX}:ctx:lang:${session.id}`)
            .setPlaceholder(placeholder)
            .setMinValues(1)
            .setMaxValues(1)
            .setOptions(pageCodes.map(code => {
                const name = LANGUAGES[code]?.name ?? code;
                return {
                    label: name,
                    value: code,
                    description: `Translate message to ${name} (${code})`.slice(0, 100),
                    default: code === session.currentLang
                };
            }));
        const rows = [new ActionRowBuilder().addComponents(select)];
        const buttons = [];
        if (pageCount > 1) {
            buttons.push(new ButtonBuilder().setCustomId(`${PREFIX}:ctx:prev:${session.id}`)
                .setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(page === 0));
            buttons.push(new ButtonBuilder().setCustomId(`${PREFIX}:ctx:next:${session.id}`)
                .setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(page >= pageCount - 1));
        }
        buttons.push(new ButtonBuilder().setCustomId(`${PREFIX}:ctx:search:${session.id}`)
            .setLabel('Search').setEmoji('\u{1f50d}').setStyle(ButtonStyle.Secondary));
        if (session.searchQuery) {
            buttons.push(new ButtonBuilder().setCustomId(`${PREFIX}:ctx:all:${session.id}`)
                .setLabel('Show All').setStyle(ButtonStyle.Secondary));
        }
        rows.push(new ActionRowBuilder().addComponents(...buttons));
        return rows;
    }

    contextSearchModal(session) {
        const input = new TextInputBuilder()
            .setCustomId('query')
            .setStyle(TextInputStyle.Short)
            .setLabel('Language name or code')
            .setPlaceholder('Type a language...')
            .setMaxLength(50)
            .setRequired(true);
        return new ModalBuilder()
            .setCustomId(`${PREFIX}:ctx:search:${session.id}`)
            .setTitle('Search Languages')
            .addLabelComponents(new LabelBuilder()
                .setLabel('Language name or code')
                .setDescription('Examples: Spanish, Danish, Japanese, Brazilian, Farsi')
                .setTextInputComponent(input));
    }

    contextSession(interaction, sessionId) {
        return this.contextSessions.get(sessionId) ?? null;
    }

    async requireContextSession(interaction, sessionId) {
        const session = this.contextSession(interaction, sessionId);
        if (!session) {
            await sendEphemeral(interaction, 'This panel has expired. Run the command again.');
            return null;
        }
        if (session.ownerId !== String(interaction.user.id)) {
            await sendEphemeral(interaction, 'Only the member who requested this translation can change its language.');
            return null;
        }
        this.armSession(this.contextSessions, session, CONTEXT_PANEL_TIMEOUT_MS);
        return session;
    }

    async contextResultEmbed(session, result, selected) {
        if (result === null || result === undefined) {
            return feedbackEmbed('No Translation Needed',
                `This message already appears to be in **${languageLabel(selected)}**.`, Colors.Blurple);
        }
        const sensitiveKinds = detectSensitiveTypes(session.rawContent) || [];
        const notice = sensitiveKinds.length
            ? await session.service.formatSensitiveNotice(sensitiveKinds, {
                languages: [resultLanguage(result, 'source'), resultLanguage(result, 'target')],
                wholeMessageSkipped: false
            })
            : null;
        return buildTranslationEmbed([result], { sensitiveNotice: notice });
    }

    async translateContext(interaction, session, selected) {
        await interaction.deferUpdate();
        let result = session.results.get(selected);
        if (!session.results.has(selected)) {
            try {
                const options = { targetLanguage: selected };
                if (session.providerMode !== DEFAULT_PROVIDER_MODE) options.providerMode = session.providerMode;
                if (session.context) options.context = session.context;
                result = await session.service.translateTextWithProtection(session.rawContent, options);
            } catch (error) {
                if (error instanceof AllProvidersUnavailableError) {
                    await sendEphemeral(interaction,
                        'All translation providers are currently unavailable or out of quota. Please try again later.');
                    return;
                }
                throw error;
            }
            session.results.set(selected, result);
        }

        session.currentLang = selected;
        if (!session.codes.includes(selected)) {
            session.searchQuery = null;
            session.codes = orderedLanguageCodes();
        }
        if (session.searchQuery === null) session.page = this.contextPageOf(session, selected);
        const embed = await this.contextResultEmbed(session, result, selected);
        session.components = this.contextComponents(session);
        await interaction.editReply({
            embeds: [embed],
            components: session.components,
            allowedMentions: { parse: [] }
        });
        session.embeds = [embed];
        session.lastInteraction = interaction;
    }

    async handleContextButton(interaction, action, sessionId) {
        const session = await this.requireContextSession(interaction, sessionId);
        if (!session) return true;
        if (action === 'search') {
            await interaction.showModal(this.contextSearchModal(session));
            return true;
        }
        const pageCount = this.contextPageCount(session);
        if (action === 'prev') session.page = Math.max(0, session.page - 1);
        else if (action === 'next') session.page = Math.min(pageCount - 1, session.page + 1);
        else if (action === 'all') {
            session.searchQuery = null;
            session.codes = orderedLanguageCodes();
            session.page = this.contextPageOf(session, session.currentLang);
        }
        await interaction.deferUpdate();
        session.components = this.contextComponents(session);
        await interaction.editReply({
            embeds: session.embeds,
            components: session.components,
            allowedMentions: { parse: [] }
        });
        session.lastInteraction = interaction;
        return true;
    }

    async handleContextSelect(interaction, sessionId) {
        const session = await this.requireContextSession(interaction, sessionId);
        if (!session) return true;
        const selected = interaction.values?.[0];
        if (!selected) return true;
        await this.translateContext(interaction, session, selected);
        return true;
    }

    async handleContextSearchModal(interaction, sessionId) {
        const session = await this.requireContextSession(interaction, sessionId);
        if (!session) return true;
        const text = String(interaction.fields.getTextInputValue('query') ?? '').trim();
        const matches = languageChoices(text, { limit: Object.keys(LANGUAGES).length }).map(([, code]) => code);
        if (!matches.length) {
            await sendEphemeral(interaction,
                `No supported language matched **${escapeMarkdown(text)}**. `
                + 'Try a language name such as `Spanish` or a code such as `es`.');
            return true;
        }
        if (matches.length === 1) {
            await this.translateContext(interaction, session, matches[0]);
            return true;
        }
        session.searchQuery = text;
        session.codes = matches;
        session.page = 0;
        await interaction.deferUpdate();
        session.components = this.contextComponents(session);
        await interaction.editReply({
            embeds: session.embeds,
            components: session.components,
            allowedMentions: { parse: [] }
        });
        session.lastInteraction = interaction;
        return true;
    }

    async loadPanelRules(session) {
        const { store } = this.serviceAndStore();
        if (!store) return;
        session.rules = sortedPanelRules(await store.listRules());
        if (selectedRule(session) === null) {
            session.selectedKey = null;
            session.confirmRemove = false;
        }
        session.page = Math.min(session.page, rulePageCount(session) - 1);
    }

    async ruleKeyForChannel(session) {
        const channelId = String(session.channel.id);
        for (const rule of session.rules) {
            if (rule.target_type === 'channel' && String(rule.target_id) === channelId) return rule.rule_key;
        }
        for (const rule of session.rules) {
            if (ruleChannelId(rule) === channelId) return rule.rule_key;
        }
        const { service } = this.serviceAndStore();
        if (!service) return null;
        const context = await service.resolveChannelContext(session.channel, { includePaused: true });
        for (const rule of [...(readField(context, 'userRules', 'user_rules') ?? []),
            ...(readField(context, 'roleRules', 'role_rules') ?? [])]) {
            return rule.rule_key;
        }
        return null;
    }

    showRule(session, ruleKey) {
        session.selectedKey = ruleKey;
        const index = session.rules.findIndex(rule => rule.rule_key === ruleKey);
        if (index >= 0) session.page = Math.floor(index / RULES_PAGE_SIZE);
    }

    async checkRulesAccess(interaction, session) {
        if (session.ownerId !== String(interaction.user.id)) {
            await sendEphemeral(interaction, 'Only the member who opened this panel can use it.');
            return false;
        }
        if (!this.isAdminOrStaff(interaction)) {
            await sendEphemeral(interaction, 'Only the guild leader, Admins, or Officers can manage translation rules.');
            return false;
        }
        return true;
    }

    async applyRulesAction(session, interaction, action, value = null) {
        const { service, store } = this.serviceAndStore();
        if (!service || !store) return 'Translation service is not initialized.';
        if (!this.isAdminOrStaff(interaction)) return 'Only the guild leader, Admins, or Officers can manage translation rules.';
        if (session.draft !== null || action === 'save_edit' || action === 'cancel_edit') {
            return this.applyRuleEdit(session, interaction, action, store);
        }
        await this.loadPanelRules(session);
        if (action !== 'remove') session.confirmRemove = false;

        if (action === 'select') {
            session.selectedKey = value;
            if (selectedRule(session) === null) {
                session.selectedKey = null;
                return 'That rule no longer exists. The list has been updated.';
            }
            return null;
        }
        if (action === 'previous' || action === 'next') {
            const step = action === 'previous' ? -1 : 1;
            session.page = Math.max(0, Math.min(rulePageCount(session) - 1, session.page + step));
            return null;
        }

        const rule = selectedRule(session);
        if (rule === null) {
            session.confirmRemove = false;
            return 'Select a rule from the menu first.';
        }
        if (action === 'edit') {
            session.draft = {
                original: rule,
                values: { ...rule },
                saving: false,
                languageFilters: {}
            };
            return null;
        }
        if (action === 'pause' || action === 'resume') {
            const updated = await store.setRulePaused(rule.rule_key, action === 'pause', {
                updatedById: interaction.user.id,
                updatedByName: preferredUserName(interaction)
            });
            if (updated === null) return 'That rule no longer exists. The list has been updated.';
            return null;
        }
        if (action === 'remove') {
            if (!session.confirmRemove) {
                session.confirmRemove = true;
                return null;
            }
            session.confirmRemove = false;
            await store.deleteRule(rule.target_type, rule.target_id, ruleChannelId(rule));
            session.selectedKey = null;
        }
        return null;
    }

    async applyRuleEdit(session, interaction, action, store) {
        const draft = session.draft;
        if (draft === null) return 'Open the rule editor to change its settings.';
        if (draft.saving) return 'The rule is being saved.';
        if (action === 'cancel_edit') {
            session.draft = null;
            return null;
        }
        if (action === 'toggle_draft_pause') {
            draft.values.paused = !draft.values.paused;
            return null;
        }
        if (action !== 'save_edit') return 'Save or cancel the draft to return to the rule list.';

        const rule = draft.values;
        if ((rule.bidirectional ?? true) && rule.target_language === (rule.counterpart_language || 'en')) {
            return 'Choose different languages or turn off bidirectional mode before saving.';
        }
        if (rule.target_type !== 'channel' && ruleChannelId(rule) === null && rule.target_language !== AUTO_LANGUAGE_CODE
            && !(rule.bidirectional ?? true)) {
            return EVERY_CHANNEL_NEEDS_BIDIRECTIONAL;
        }
        const conflict = ignoredLanguageConflict(rule);
        if (conflict) return conflict;
        draft.saving = true;
        let saved = null;
        try {
            saved = await store.editRule(draft.original, rule, {
                updatedById: interaction.user.id,
                updatedByName: preferredUserName(interaction)
            });
        } finally {
            draft.saving = false;
        }
        session.draft = null;
        if (saved === null) {
            return 'The rule changed or was removed while the editor was open. The list has been refreshed.';
        }
        return null;
    }

    rulesComponents(session) {
        if (session.draft !== null) {
            const targetPicker = ruleLanguageOptions(session.draft, false);
            const counterpartPicker = ruleLanguageOptions(session.draft, true);
            const rows = [
                new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
                    .setCustomId(`${PREFIX}:rules:lang:${session.id}:target`)
                    .setPlaceholder(targetPicker.placeholder)
                    .setMinValues(1)
                    .setMaxValues(1)
                    .setOptions(targetPicker.options)),
                new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
                    .setCustomId(`${PREFIX}:rules:lang:${session.id}:counterpart`)
                    .setPlaceholder(counterpartPicker.placeholder)
                    .setMinValues(1)
                    .setMaxValues(1)
                    .setOptions(counterpartPicker.options)),
                new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`${PREFIX}:rules:edit_options:${session.id}`)
                        .setLabel('Rule Options').setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId(`${PREFIX}:rules:edit_filters:${session.id}`)
                        .setLabel('Filter Options').setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId(`${PREFIX}:rules:toggle_draft_pause:${session.id}`)
                        .setLabel(session.draft.values.paused ? 'Resume Rule' : 'Pause Rule')
                        .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId(`${PREFIX}:rules:save_edit:${session.id}`)
                        .setLabel('Save').setStyle(ButtonStyle.Success),
                    new ButtonBuilder().setCustomId(`${PREFIX}:rules:cancel_edit:${session.id}`)
                        .setLabel('Cancel').setStyle(ButtonStyle.Danger)
                )
            ];
            return rows;
        }
        if (!session.rules.length) return [];

        const guild = session.channel?.guild ?? null;
        const rows = [];
        const rulesOnPage = pageRules(session);
        if (rulesOnPage.length) {
            rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
                .setCustomId(`${PREFIX}:rules:select:${session.id}`)
                .setPlaceholder('Select a translation rule')
                .setMinValues(1)
                .setMaxValues(1)
                .setOptions(rulesOnPage.map(rule => this.ruleOption(guild, rule, rule.rule_key === session.selectedKey)))));
        }
        const rule = selectedRule(session);
        const noSelection = rule === null;
        const actionRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`${PREFIX}:rules:edit:${session.id}`)
                .setLabel('Edit Rule').setStyle(ButtonStyle.Secondary).setDisabled(noSelection),
            rule !== null && rule.paused
                ? new ButtonBuilder().setCustomId(`${PREFIX}:rules:resume:${session.id}`)
                    .setLabel('Resume Rule').setStyle(ButtonStyle.Success)
                : new ButtonBuilder().setCustomId(`${PREFIX}:rules:pause:${session.id}`)
                    .setLabel('Pause Rule').setStyle(ButtonStyle.Secondary).setDisabled(noSelection),
            new ButtonBuilder().setCustomId(`${PREFIX}:rules:remove:${session.id}`)
                .setLabel(session.confirmRemove ? 'Confirm Removal' : 'Remove Rule')
                .setStyle(ButtonStyle.Danger).setDisabled(noSelection)
        );
        rows.push(actionRow);
        if (rulePageCount(session) > 1) {
            rows.push(new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`${PREFIX}:rules:previous:${session.id}`)
                    .setEmoji('\u2b05\ufe0f').setStyle(ButtonStyle.Secondary).setDisabled(session.page === 0),
                new ButtonBuilder().setCustomId(`${PREFIX}:rules:next:${session.id}`)
                    .setEmoji('\u27a1\ufe0f').setStyle(ButtonStyle.Secondary)
                    .setDisabled(session.page >= rulePageCount(session) - 1)
            ));
        }
        return rows;
    }

    ruleOption(guild, rule, selected = false) {
        const targetId = String(rule.target_id ?? '');
        const scope = ruleChannelId(rule);
        const describeChannel = channelId => {
            const channel = guild?.channels?.cache?.get(String(channelId));
            return channel?.name ? `#${channel.name}` : `#${channelId}`;
        };
        let name;
        if (rule.target_type === 'user') {
            const member = guild?.members?.cache?.get(targetId);
            name = `Member: ${member?.displayName ?? targetId}`;
        } else if (rule.target_type === 'role') {
            const role = guild?.roles?.cache?.get(targetId);
            name = `Role: @${role?.name ?? targetId}`;
        } else {
            name = `Channel: ${describeChannel(targetId)}`;
        }

        let where;
        if (rule.target_type === 'channel') where = 'Everyone in the channel';
        else if (scope !== null) where = `Only in ${describeChannel(scope)}`;
        else if (rule.target_type === 'role') where = 'Messages from members with this role';
        else where = 'Every channel this member writes in';
        const providerMode = ruleProviderMode(rule);
        if (providerMode !== DEFAULT_PROVIDER_MODE) {
            where += ` \u2022 ${providerModeLabel(providerMode, { includeChain: false })}`;
        }
        if (rule.paused) where += ' \u2022 Paused';

        const languages = formatRuleDirection(String(rule.target_language ?? ''),
            String(rule.counterpart_language ?? 'en'), Boolean(rule.bidirectional ?? true));
        return {
            label: `${name} \u2022 ${languages}`.slice(0, 100),
            description: where.slice(0, 100),
            value: rule.rule_key,
            default: selected
        };
    }

    async renderRuleEditor(session) {
        const guild = session.channel?.guild ?? null;
        const description = formatRuleDetails(guild, session.draft.values, {
            defaultOrder: this.providerOrder(),
            activeHere: false
        });
        return brandEmbed(new EmbedBuilder()
            .setTitle('Edit Translation Rule')
            .setDescription(`${description}\n\nChoose languages from the menus, or press **Rule Options** or **Filter Options** `
                + 'for more settings. Press **Save** to apply changes.')
            .setColor(Colors.Blurple));
    }

    async renderRulesPanel(session, { reload = true } = {}) {
        if (session.draft !== null) {
            session.components = this.rulesComponents(session);
            return this.renderRuleEditor(session);
        }
        if (reload) await this.loadPanelRules(session);
        session.components = this.rulesComponents(session);

        const { service } = this.serviceAndStore();
        const channel = session.channel;
        const guild = channel?.guild ?? null;
        const context = service ? await service.resolveChannelContext(channel, { includePaused: true }) : {};
        const channelRule = readField(context, 'channelRule', 'channel_rule');
        const hereKeys = [
            ...(channelRule ? [channelRule.rule_key] : []),
            ...(readField(context, 'userRules', 'user_rules') ?? []).map(rule => rule.rule_key),
            ...(readField(context, 'roleRules', 'role_rules') ?? []).map(rule => rule.rule_key)
        ];
        const hereRules = session.rules.filter(rule => hereKeys.includes(rule.rule_key));
        const activeHere = hereRules.filter(rule => !rule.paused).length;
        let channelStatus;
        if (!hereRules.length) channelStatus = 'No rule applies here.';
        else if (activeHere) {
            channelStatus = activeHere === 1 ? '1 active rule applies here.' : `${activeHere} active rules apply here.`;
        } else channelStatus = 'Every rule that applies here is paused.';

        const sections = [`**This Channel:** ${channelStatus}`];
        const everywhereRules = session.rules.filter(rule =>
            (rule.target_type === 'user' || rule.target_type === 'role') && ruleChannelId(rule) === null);
        if (everywhereRules.length) {
            const activeEverywhere = everywhereRules.filter(rule => !rule.paused).length;
            if (activeEverywhere) {
                sections.push(`**Every Channel:** ${activeEverywhere} active rule${activeEverywhere === 1 ? '' : 's'} `
                    + `appl${activeEverywhere === 1 ? 'ies' : 'y'} wherever their member or role writes.`);
            } else {
                sections.push('**Every Channel:** Every rule that follows a member or role everywhere is paused.');
            }
        }

        const selected = selectedRule(session);
        const defaultOrder = this.providerOrder();
        if (selected !== null) {
            const details = formatRuleDetails(guild, selected, {
                defaultOrder,
                activeHere: hereKeys.includes(selected.rule_key)
            });
            sections.push(`**Selected Rule:**\n${details}`);
        } else if (session.rules.length) {
            sections.push('Select a rule to view its settings and manage it.');
        }
        if (session.confirmRemove && selected !== null) {
            sections.push('**Remove the selected rule?** Press **Confirm Removal** to delete it.');
        }

        if (session.rules.length) {
            const lines = [];
            let heading = null;
            for (const rule of pageRules(session)) {
                const type = String(rule.target_type);
                if (type !== heading) {
                    heading = type;
                    if (lines.length) lines.push('');
                    lines.push(`**${RULE_TYPE_HEADINGS[type] ?? type.charAt(0).toUpperCase() + type.slice(1)}**`);
                }
                lines.push(formatRuleSummary(guild, rule, { selected: rule.rule_key === session.selectedKey }));
            }
            sections.push(lines.join('\n'));
        } else {
            sections.push('No auto-translation rules are set yet. Add one with `/translate enable`.');
        }

        const pageCount = rulePageCount(session);
        const embed = new EmbedBuilder()
            .setTitle('Auto-Translation Rules')
            .setDescription(fitEmbedText(sections.join('\n\n')))
            .setColor(Colors.Blurple);
        if (pageCount > 1) embed.setFooter({ text: `${FOOTER_TEXT} \u2022 Page ${session.page + 1}/${pageCount}` });
        return brandEmbed(embed);
    }

    async refreshRulesPanel(interaction, session) {
        const embed = await this.renderRulesPanel(session, { reload: true });
        await interaction.editReply({
            embeds: [embed],
            components: session.components,
            allowedMentions: { parse: [] }
        });
        session.embeds = [embed];
    }

    async updateRuleEditor(interaction, session) {
        await interaction.deferUpdate();
        const embed = await this.renderRuleEditor(session);
        session.components = this.rulesComponents(session);
        await interaction.editReply({
            embeds: [embed],
            components: session.components,
            allowedMentions: { parse: [] }
        });
        session.embeds = [embed];
        session.lastInteraction = interaction;
    }

    rulesOptionsModal(session) {
        const draft = session.draft;
        const defaultOrder = this.providerOrder();
        const fields = ruleOptionFields(draft.values, defaultOrder);
        const modal = new ModalBuilder()
            .setCustomId(`${PREFIX}:rules:options:${session.id}`)
            .setTitle('Rule Options');
        const addField = field => {
            const select = new StringSelectMenuBuilder()
                .setCustomId(field.key)
                .setRequired(true)
                .setOptions(field.choices.map(([label, value]) => ({
                    label: String(label).slice(0, 100),
                    value,
                    default: value === field.selected
                })));
            modal.addLabelComponents(new LabelBuilder()
                .setLabel(field.label)
                .setDescription(field.description)
                .setStringSelectMenuComponent(select));
        };
        addField(fields[0]);
        if (supportsOtherLanguages(draft.values)) {
            addField(fields[1]);
        } else {
            modal.addTextDisplayComponents(new TextDisplayBuilder()
                .setContent('**Translate other languages**\nAvailable for member or role rules with a specific language.'));
        }
        for (const field of fields.slice(supportsOtherLanguages(draft.values) ? 2 : 1)) addField(field);
        return modal;
    }

    // Form for the optional settings that decide which messages a rule leaves untranslated.
    rulesFiltersModal(session) {
        const values = session.draft.values;
        const selected = ruleSensitivity(values) + (ruleTypoTolerance(values) ? TYPO_SUFFIX : '');
        const sensitivity = new StringSelectMenuBuilder()
            .setCustomId('sensitivity')
            .setRequired(true)
            .setOptions(Object.entries(SENSITIVITY_CHOICES).map(([value, label]) => ({
                label,
                value,
                default: value === selected
            })));
        const numberInput = (customId, value) => new TextInputBuilder()
            .setCustomId(customId)
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('0')
            .setMaxLength(2)
            .setRequired(true)
            .setValue(String(value));
        const ignoredLanguages = new TextInputBuilder()
            .setCustomId('ignored_languages')
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('Javanese, Sundanese')
            .setMaxLength(300)
            .setRequired(false);
        const ignored = ruleIgnoredLanguages(values).map(languageName).join(', ');
        if (ignored) ignoredLanguages.setValue(ignored);
        const skipWords = new TextInputBuilder()
            .setCustomId('skip_words')
            .setStyle(TextInputStyle.Paragraph)
            .setPlaceholder('pog, sheesh, good game')
            .setMaxLength(SKIP_WORDS_INPUT_LENGTH)
            .setRequired(false);
        const words = ruleSkipWords(values).join(', ');
        if (words) skipWords.setValue(words);
        return new ModalBuilder()
            .setCustomId(`${PREFIX}:rules:filters:${session.id}`)
            .setTitle('Filter Options')
            .addLabelComponents(
                new LabelBuilder()
                    .setLabel('Translation sensitivity')
                    .setDescription('Less Chatter skips replies such as thanks and lol. Typo tolerance accepts small typos.')
                    .setStringSelectMenuComponent(sensitivity),
                new LabelBuilder()
                    .setLabel('Minimum letters')
                    .setDescription('Messages with fewer letters are not translated. 0 turns this off.')
                    .setTextInputComponent(numberInput('min_letters', ruleMinLetters(values))),
                new LabelBuilder()
                    .setLabel('Short message check')
                    .setDescription('Below this many letters, skip messages whose language is only a guess. Try 15. 0 turns this off.')
                    .setTextInputComponent(numberInput('short_check_letters', ruleShortCheckLetters(values))),
                new LabelBuilder()
                    .setLabel('Ignored languages')
                    .setDescription('Languages never translated from, separated by commas. Leave blank for none.')
                    .setTextInputComponent(ignoredLanguages),
                new LabelBuilder()
                    .setLabel('Skip words')
                    .setDescription('Your own words or phrases, separated by commas. Messages made only of them are skipped.')
                    .setTextInputComponent(skipWords)
            );
    }

    ruleLanguageSearchModal(session, counterpart) {
        const picker = ruleLanguageOptions(session.draft, counterpart);
        const input = new TextInputBuilder()
            .setCustomId('query')
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('Enter a language name or code')
            .setMaxLength(50)
            .setRequired(false);
        if (picker.query) input.setValue(String(picker.query).slice(0, 50));
        return new ModalBuilder()
            .setCustomId(`${PREFIX}:rules:lang:${session.id}:${counterpart ? 'counterpart' : 'target'}`)
            .setTitle(counterpart ? 'Search Counterpart Languages' : 'Search Languages')
            .addLabelComponents(new LabelBuilder()
                .setLabel('Language name or code')
                .setDescription('Leave blank to show all languages.')
                .setTextInputComponent(input));
    }

    async handleRulesButton(interaction, action, sessionId) {
        const session = this.ruleSessions.get(sessionId) ?? null;
        if (!session) {
            await sendEphemeral(interaction, 'This panel has expired. Run the command again.');
            return true;
        }
        if (!(await this.checkRulesAccess(interaction, session))) return true;
        this.armSession(this.ruleSessions, session, RULES_PANEL_TIMEOUT_MS);

        if (action === 'edit_options') {
            if (session.draft === null || session.draft.saving) {
                await sendEphemeral(interaction, 'Open the rule editor to change its settings.');
                return true;
            }
            session.optionsSnapshot = { draft: session.draft, values: { ...session.draft.values } };
            await interaction.showModal(this.rulesOptionsModal(session));
            return true;
        }
        if (action === 'edit_filters') {
            if (session.draft === null || session.draft.saving) {
                await sendEphemeral(interaction, 'Open the rule editor to change its settings.');
                return true;
            }
            session.optionsSnapshot = { draft: session.draft, values: { ...session.draft.values } };
            await interaction.showModal(this.rulesFiltersModal(session));
            return true;
        }

        await interaction.deferUpdate();
        const error = await this.applyRulesAction(session, interaction, action);
        await this.refreshRulesPanel(interaction, session);
        session.lastInteraction = interaction;
        if (error) await sendEphemeral(interaction, error);
        return true;
    }

    async handleRulesSelect(interaction, sessionId) {
        const session = this.ruleSessions.get(sessionId) ?? null;
        if (!session) {
            await sendEphemeral(interaction, 'This panel has expired. Run the command again.');
            return true;
        }
        if (!(await this.checkRulesAccess(interaction, session))) return true;
        this.armSession(this.ruleSessions, session, RULES_PANEL_TIMEOUT_MS);
        await interaction.deferUpdate();
        const error = await this.applyRulesAction(session, interaction, 'select', interaction.values?.[0]);
        await this.refreshRulesPanel(interaction, session);
        session.lastInteraction = interaction;
        if (error) await sendEphemeral(interaction, error);
        return true;
    }

    async handleRulesLanguageSelect(interaction, sessionId, which) {
        const session = this.ruleSessions.get(sessionId) ?? null;
        if (!session) {
            await sendEphemeral(interaction, 'This panel has expired. Run the command again.');
            return true;
        }
        if (!(await this.checkRulesAccess(interaction, session))) return true;
        this.armSession(this.ruleSessions, session, RULES_PANEL_TIMEOUT_MS);

        const counterpart = which === 'counterpart';
        const draft = session.draft;
        if (draft === null || draft.saving) {
            await sendEphemeral(interaction, 'Use the language menus in the current rule editor.');
            return true;
        }
        const value = interaction.values?.[0];
        const picker = ruleLanguageOptions(draft, counterpart);
        if (!picker.options.some(option => option.value === value)) {
            await sendEphemeral(interaction, 'Choose a language from the current menu.');
            return true;
        }
        if (value === '__search') {
            await interaction.showModal(this.ruleLanguageSearchModal(session, counterpart));
            return true;
        }
        await interaction.deferUpdate();
        if (value === '__previous' || value === '__next') {
            draft.languageFilters[picker.key] = [picker.query, picker.page + (value === '__next' ? 1 : -1)];
        } else {
            draft.values[picker.key] = value;
            delete draft.languageFilters[picker.key];
        }
        const embed = await this.renderRuleEditor(session);
        session.components = this.rulesComponents(session);
        await interaction.editReply({
            embeds: [embed],
            components: session.components,
            allowedMentions: { parse: [] }
        });
        session.embeds = [embed];
        session.lastInteraction = interaction;
        return true;
    }

    async handleRulesOptionsModal(interaction, sessionId) {
        const session = this.ruleSessions.get(sessionId) ?? null;
        if (!session) {
            await sendEphemeral(interaction, 'This panel has expired. Run the command again.');
            return true;
        }
        if (!(await this.checkRulesAccess(interaction, session))) return true;

        const draft = session.draft;
        const snapshot = session.optionsSnapshot;
        if (draft === null || draft.saving || snapshot === null || snapshot.draft !== draft
            || !sameRuleValues(snapshot.values, draft.values)) {
            await sendEphemeral(interaction, 'Reopen the form from the current rule editor.');
            return true;
        }

        const changes = {};
        for (const field of ruleOptionFields(snapshot.values, this.providerOrder())) {
            const values = interaction.fields.getStringSelectValues(field.key);
            if (!values || values.length !== 1 || !field.choices.some(([, value]) => value === values[0])) {
                await sendEphemeral(interaction, 'Choose one value for each rule option.');
                return true;
            }
            changes[field.key] = field.toggle ? values[0] === 'on' : values[0];
        }
        session.optionsSnapshot = null;
        Object.assign(draft.values, changes);
        await this.updateRuleEditor(interaction, session);
        return true;
    }

    async handleRulesFiltersModal(interaction, sessionId) {
        const session = this.ruleSessions.get(sessionId) ?? null;
        if (!session) {
            await sendEphemeral(interaction, 'This panel has expired. Run the command again.');
            return true;
        }
        if (!(await this.checkRulesAccess(interaction, session))) return true;

        const draft = session.draft;
        const snapshot = session.optionsSnapshot;
        if (draft === null || draft.saving || snapshot === null || snapshot.draft !== draft
            || !sameRuleValues(snapshot.values, draft.values)) {
            await sendEphemeral(interaction, 'Reopen the form from the current rule editor.');
            return true;
        }
        const sensitivity = interaction.fields.getStringSelectValues('sensitivity');
        if (!sensitivity || sensitivity.length !== 1 || !Object.hasOwn(SENSITIVITY_CHOICES, sensitivity[0])) {
            await sendEphemeral(interaction, 'Choose Standard or Less Chatter for sensitivity.');
            return true;
        }
        const numbers = {};
        for (const [key, name] of [['min_letters', 'minimum letters'], ['short_check_letters', 'the short message check']]) {
            const raw = String(interaction.fields.getTextInputValue(key) ?? '').trim();
            if (!/^\d+$/u.test(raw) || Number(raw) > MAX_FILTER_LETTERS) {
                await sendEphemeral(interaction, `Enter a whole number from 0 to ${MAX_FILTER_LETTERS} for ${name}.`);
                return true;
            }
            numbers[key] = Number(raw);
        }
        const { codes, error } = parseIgnoredLanguages(interaction.fields.getTextInputValue('ignored_languages'));
        const { words, error: wordsError } = parseSkipWords(interaction.fields.getTextInputValue('skip_words'));
        if (error || wordsError) {
            await sendEphemeral(interaction, error ?? wordsError);
            return true;
        }
        session.optionsSnapshot = null;
        Object.assign(draft.values, {
            sensitivity: sensitivity[0].replace(TYPO_SUFFIX, ''),
            typo_tolerance: sensitivity[0].endsWith(TYPO_SUFFIX),
            ...numbers,
            ignored_languages: codes,
            skip_words: words
        });
        await this.updateRuleEditor(interaction, session);
        return true;
    }

    async handleRulesLanguageModal(interaction, sessionId, which) {
        const session = this.ruleSessions.get(sessionId) ?? null;
        if (!session) {
            await sendEphemeral(interaction, 'This panel has expired. Run the command again.');
            return true;
        }
        if (!(await this.checkRulesAccess(interaction, session))) return true;

        const counterpart = which === 'counterpart';
        const draft = session.draft;
        if (draft === null || draft.saving) {
            await sendEphemeral(interaction, 'Open the current rule editor to search for a language.');
            return true;
        }
        const query = String(interaction.fields.getTextInputValue('query') ?? '').trim();
        if (query && !languageChoices(query, { limit: 1, includeAuto: !counterpart }).length) {
            await sendEphemeral(interaction, 'No languages matched. Try a language name or code.');
            return true;
        }
        const key = counterpart ? 'counterpart_language' : 'target_language';
        draft.languageFilters[key] = query ? [query, 0] : ['', null];
        await this.updateRuleEditor(interaction, session);
        return true;
    }

    async handleButton(interaction) {
        const parts = String(interaction.customId ?? '').split(':');
        if (parts[0] !== PREFIX) return false;
        if (parts[1] === 'ctx' && CONTEXT_BUTTON_ACTIONS.has(parts[2])) {
            return this.handleContextButton(interaction, parts[2], parts[3]);
        }
        if (parts[1] === 'rules' && RULE_BUTTON_ACTIONS.has(parts[2])) {
            return this.handleRulesButton(interaction, parts[2], parts[3]);
        }
        return false;
    }

    async handleSelect(interaction) {
        const parts = String(interaction.customId ?? '').split(':');
        if (parts[0] !== PREFIX) return false;
        if (parts[1] === 'ctx' && parts[2] === 'lang') {
            return this.handleContextSelect(interaction, parts[3]);
        }
        if (parts[1] === 'rules' && parts[2] === 'select') {
            return this.handleRulesSelect(interaction, parts[3]);
        }
        if (parts[1] === 'rules' && parts[2] === 'lang') {
            return this.handleRulesLanguageSelect(interaction, parts[3], parts[4]);
        }
        return false;
    }

    async handleModal(interaction) {
        const parts = String(interaction.customId ?? '').split(':');
        if (parts[0] !== PREFIX) return false;
        if (parts[1] === 'ctx' && parts[2] === 'search') {
            return this.handleContextSearchModal(interaction, parts[3]);
        }
        if (parts[1] === 'rules' && parts[2] === 'options') {
            return this.handleRulesOptionsModal(interaction, parts[3]);
        }
        if (parts[1] === 'rules' && parts[2] === 'filters') {
            return this.handleRulesFiltersModal(interaction, parts[3]);
        }
        if (parts[1] === 'rules' && parts[2] === 'lang') {
            return this.handleRulesLanguageModal(interaction, parts[3], parts[4]);
        }
        return false;
    }
}

module.exports = TranslateCommand;
module.exports.secureRuleCovers = secureRuleCovers;
