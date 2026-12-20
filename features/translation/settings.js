// Read the auto-translation settings and provider credentials from the environment.
'use strict';

const path = require('node:path');

const DEFAULT_PROVIDER_ORDER = ['azure', 'apps_script', 'mymemory', 'deepl'];
const DEFAULT_QUOTA_THRESHOLDS = [80, 90, 100];

function optional(value) {
    const text = String(value ?? '').trim();
    return text || null;
}

const INTEGER_PATTERN = /^[+-]?\d+(?:_\d+)*$/u;

// Whole numbers only, so values such as "12abc" or "3.5" fall back instead of being truncated.
function parseInteger(value) {
    const text = String(value ?? '').trim();
    return INTEGER_PATTERN.test(text) ? Number(text.replaceAll('_', '')) : Number.NaN;
}

function positiveInt(value, fallback) {
    const number = parseInteger(value);
    return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

// Negative limits count as 0, which leaves the provider without a local limit.
function nonNegativeInt(value, fallback) {
    const number = parseInteger(value);
    return Number.isSafeInteger(number) ? Math.max(0, number) : fallback;
}

function positiveFloat(value, fallback) {
    const text = String(value ?? '').trim().replaceAll('_', '');
    const number = text ? Number(text) : Number.NaN;
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

function optionalInt(value) {
    const number = parseInteger(value);
    return Number.isSafeInteger(number) ? number : null;
}

function optionalBool(value, fallback) {
    const text = String(value ?? '').trim().toLowerCase();
    if (!text) return fallback;
    if (['1', 'true', 'yes', 'on'].includes(text)) return true;
    if (['0', 'false', 'no', 'off'].includes(text)) return false;
    return fallback;
}

function parseProviderOrder(raw) {
    const names = String(raw ?? '').split(',').map(name => name.trim().toLowerCase()).filter(Boolean);
    return names.length ? names : [...DEFAULT_PROVIDER_ORDER];
}

// An unset value uses the defaults; an empty value or 0 turns quota alerts off.
function parseQuotaThresholds(raw) {
    if (raw === undefined || raw === null) return [...DEFAULT_QUOTA_THRESHOLDS];
    const text = String(raw).trim();
    if (text === '' || text === '0') return [];
    const values = text
        .split(',')
        .map(part => parseInteger(part))
        .filter(value => Number.isSafeInteger(value) && value >= 1 && value <= 100);
    return values.length ? [...new Set(values)].sort((a, b) => a - b) : [...DEFAULT_QUOTA_THRESHOLDS];
}

function parseGlossaryTerms(raw) {
    return [...new Set(String(raw ?? '').split(',').map(term => term.trim()).filter(Boolean))];
}

function resolveStorePath(configured, rootPath) {
    const value = optional(configured) || path.join('data', 'translation.json');
    return path.isAbsolute(value) ? value : path.resolve(rootPath, value);
}

function loadTranslationSettings(env = process.env, rootPath = process.cwd()) {
    return {
        storePath: resolveStorePath(env.TRANSLATION_STORE_PATH, rootPath),
        defaultLanguage: optional(env.TRANSLATE_DEFAULT_LANGUAGE) || 'en',
        providerOrder: parseProviderOrder(env.TRANSLATE_PROVIDER_ORDER),
        minAlphaChars: positiveInt(env.TRANSLATE_MIN_ALPHA_CHARS, 3),
        editSyncSeconds: nonNegativeInt(env.TRANSLATE_EDIT_SYNC_SECONDS, 300),
        channelRateLimitCount: positiveInt(env.TRANSLATE_CHANNEL_RATE_LIMIT_COUNT, 30),
        channelRateLimitSeconds: positiveInt(env.TRANSLATE_CHANNEL_RATE_LIMIT_SECONDS, 60),
        timeoutSeconds: positiveFloat(env.TRANSLATE_TIMEOUT_SECONDS, 8),
        glossaryTerms: parseGlossaryTerms(env.TRANSLATE_GLOSSARY_TERMS),
        skipMarker: optional(env.TRANSLATE_SKIP_MARKER) || '',
        quotaAlertThresholds: parseQuotaThresholds(env.TRANSLATE_QUOTA_ALERT_THRESHOLDS),
        azureTranslatorKey: optional(env.AZURE_TRANSLATOR_KEY),
        azureTranslatorRegion: optional(env.AZURE_TRANSLATOR_REGION),
        azureTranslatorEndpoint: optional(env.AZURE_TRANSLATOR_ENDPOINT) || 'https://api.cognitive.microsofttranslator.com',
        azureTranslatorMonthlyCharLimit: nonNegativeInt(env.AZURE_TRANSLATOR_MONTHLY_CHAR_LIMIT, 1950000),
        appsScriptUrl: optional(env.TRANSLATE_APPS_SCRIPT_URL),
        appsScriptToken: optional(env.TRANSLATE_APPS_SCRIPT_TOKEN),
        appsScriptDailyCallLimit: nonNegativeInt(env.TRANSLATE_APPS_SCRIPT_DAILY_CALL_LIMIT, 0),
        deeplApiKey: optional(env.DEEPL_API_KEY),
        deeplMonthlyCharLimit: nonNegativeInt(env.DEEPL_MONTHLY_CHAR_LIMIT, 0),
        deeplContextMessages: nonNegativeInt(env.TRANSLATE_DEEPL_CONTEXT_MESSAGES, 3),
        deeplFormality: (optional(env.TRANSLATE_DEEPL_FORMALITY) || '').toLowerCase(),
        myMemoryEnabled: optionalBool(env.TRANSLATE_MYMEMORY_ENABLED, true),
        azureDetectFirst: optionalBool(env.TRANSLATE_AZURE_DETECT_FIRST, true),
        myMemoryEmail: optional(env.TRANSLATE_MYMEMORY_EMAIL),
        myMemoryDailyCharLimit: optionalInt(env.TRANSLATE_MYMEMORY_DAILY_CHAR_LIMIT)
    };
}

module.exports = {
    DEFAULT_PROVIDER_ORDER,
    DEFAULT_QUOTA_THRESHOLDS,
    loadTranslationSettings,
    parseProviderOrder,
    parseQuotaThresholds,
    parseGlossaryTerms
};
