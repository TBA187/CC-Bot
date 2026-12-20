// Checks the environment parsing that configures auto-translation.
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadTranslationSettings } = require('../features/translation/settings.js');

const ROOT = path.resolve(__dirname, '..');

test('defaults apply when no translation variables are set', () => {
    const settings = loadTranslationSettings({}, ROOT);
    assert.equal(settings.defaultLanguage, 'en');
    assert.deepEqual(settings.providerOrder, ['azure', 'apps_script', 'mymemory', 'deepl']);
    assert.equal(settings.minAlphaChars, 3);
    assert.equal(settings.editSyncSeconds, 300);
    assert.equal(settings.channelRateLimitCount, 30);
    assert.equal(settings.channelRateLimitSeconds, 60);
    assert.equal(settings.timeoutSeconds, 8);
    assert.deepEqual(settings.glossaryTerms, []);
    assert.equal(settings.skipMarker, '');
    assert.equal(settings.azureDetectFirst, true);
    assert.deepEqual([settings.deeplContextMessages, settings.deeplFormality], [3, '']);
    assert.deepEqual(settings.quotaAlertThresholds, [80, 90, 100]);
    assert.equal(settings.azureTranslatorEndpoint, 'https://api.cognitive.microsofttranslator.com');
    assert.equal(settings.azureTranslatorMonthlyCharLimit, 1950000);
    assert.equal(settings.appsScriptDailyCallLimit, 0);
    assert.equal(settings.deeplMonthlyCharLimit, 0);
    assert.equal(settings.myMemoryEnabled, true);
    assert.equal(settings.myMemoryDailyCharLimit, null);
    assert.equal(settings.storePath, path.join(ROOT, 'data', 'translation.json'));
});

test('provider order keeps the configured names and falls back on an empty value', () => {
    assert.deepEqual(loadTranslationSettings({ TRANSLATE_PROVIDER_ORDER: ' deepl , azure ' }, ROOT).providerOrder,
        ['deepl', 'azure']);
    assert.deepEqual(loadTranslationSettings({ TRANSLATE_PROVIDER_ORDER: ' , ' }, ROOT).providerOrder,
        ['azure', 'apps_script', 'mymemory', 'deepl']);
});

test('quota thresholds drop unusable values, deduplicate and sort', () => {
    assert.deepEqual(loadTranslationSettings({ TRANSLATE_QUOTA_ALERT_THRESHOLDS: '90,80,90,0,101,abc' }, ROOT)
        .quotaAlertThresholds, [80, 90]);
    assert.deepEqual(loadTranslationSettings({}, ROOT).quotaAlertThresholds, [80, 90, 100]);
});

test('an empty or zero quota threshold setting turns quota alerts off', () => {
    assert.deepEqual(loadTranslationSettings({ TRANSLATE_QUOTA_ALERT_THRESHOLDS: '0' }, ROOT).quotaAlertThresholds, []);
    assert.deepEqual(loadTranslationSettings({ TRANSLATE_QUOTA_ALERT_THRESHOLDS: ' ' }, ROOT).quotaAlertThresholds, []);
});

test('glossary terms are trimmed and deduplicated', () => {
    assert.deepEqual(loadTranslationSettings({ TRANSLATE_GLOSSARY_TERMS: 'Mewtwo, ,Mew, Mewtwo' }, ROOT)
        .glossaryTerms, ['Mewtwo', 'Mew']);
    assert.equal(loadTranslationSettings({ TRANSLATE_SKIP_MARKER: ' --i ' }, ROOT).skipMarker, '--i');
    assert.equal(loadTranslationSettings({ TRANSLATE_AZURE_DETECT_FIRST: 'false' }, ROOT).azureDetectFirst, false);
    const deepl = loadTranslationSettings({ TRANSLATE_DEEPL_CONTEXT_MESSAGES: '5', TRANSLATE_DEEPL_FORMALITY: ' Less ' }, ROOT);
    assert.deepEqual([deepl.deeplContextMessages, deepl.deeplFormality], [5, 'less']);
});

test('invalid numbers fall back but an explicit zero is kept where it is allowed', () => {
    const settings = loadTranslationSettings({
        TRANSLATE_MIN_ALPHA_CHARS: '0',
        TRANSLATE_CHANNEL_RATE_LIMIT_COUNT: '-5',
        TRANSLATE_CHANNEL_RATE_LIMIT_SECONDS: 'abc',
        TRANSLATE_TIMEOUT_SECONDS: '0',
        TRANSLATE_EDIT_SYNC_SECONDS: '0'
    }, ROOT);
    assert.equal(settings.minAlphaChars, 3);
    assert.equal(settings.channelRateLimitCount, 30);
    assert.equal(settings.channelRateLimitSeconds, 60);
    assert.equal(settings.timeoutSeconds, 8);
    assert.equal(settings.editSyncSeconds, 0);
});

test('the MyMemory daily limit distinguishes an unset value from zero', () => {
    assert.equal(loadTranslationSettings({ TRANSLATE_MYMEMORY_DAILY_CHAR_LIMIT: '' }, ROOT).myMemoryDailyCharLimit, null);
    assert.equal(loadTranslationSettings({ TRANSLATE_MYMEMORY_DAILY_CHAR_LIMIT: '0' }, ROOT).myMemoryDailyCharLimit, 0);
    assert.equal(loadTranslationSettings({ TRANSLATE_MYMEMORY_DAILY_CHAR_LIMIT: '50000' }, ROOT)
        .myMemoryDailyCharLimit, 50000);
});

test('boolean flags accept the documented spellings', () => {
    for (const value of ['1', 'true', 'YES', 'on']) {
        assert.equal(loadTranslationSettings({ TRANSLATE_MYMEMORY_ENABLED: value }, ROOT).myMemoryEnabled, true);
    }
    for (const value of ['0', 'false', 'No', 'off']) {
        assert.equal(loadTranslationSettings({ TRANSLATE_MYMEMORY_ENABLED: value }, ROOT).myMemoryEnabled, false);
    }
    assert.equal(loadTranslationSettings({ TRANSLATE_MYMEMORY_ENABLED: 'maybe' }, ROOT).myMemoryEnabled, true);
});

test('an absolute store path is preserved and a relative one resolves against the project', () => {
    const absolute = path.join(path.sep, 'var', 'lib', 'translation.json');
    assert.equal(loadTranslationSettings({ TRANSLATION_STORE_PATH: absolute }, ROOT).storePath, absolute);
    assert.equal(loadTranslationSettings({ TRANSLATION_STORE_PATH: path.join('data', 'custom.json') }, ROOT).storePath,
        path.join(ROOT, 'data', 'custom.json'));
});

test('provider credentials and blank values are read as trimmed strings or null', () => {
    const settings = loadTranslationSettings({
        AZURE_TRANSLATOR_KEY: ' key ',
        AZURE_TRANSLATOR_REGION: '',
        DEEPL_API_KEY: 'deepl-key',
        TRANSLATE_APPS_SCRIPT_URL: 'https://script.example/exec'
    }, ROOT);
    assert.equal(settings.azureTranslatorKey, 'key');
    assert.equal(settings.azureTranslatorRegion, null);
    assert.equal(settings.deeplApiKey, 'deepl-key');
    assert.equal(settings.appsScriptUrl, 'https://script.example/exec');
    assert.equal(settings.appsScriptToken, null);
});
