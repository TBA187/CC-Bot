// Checks translation rule scopes, persisted recovery state, usage counters and the phrase cache.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
    TranslationStore,
    makeCacheKey,
    makeRuleKey,
    makeUsageKey,
    ruleChannelId,
    ruleSensitivity,
    utcDayKey,
    utcMonthKey
} = require('../features/translation/store.js');

const logger = { log() {}, warn() {} };
const NOW = new Date(Date.UTC(2026, 11, 14, 12, 0, 0));

function temporaryStore() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-translation-store-'));
    const filePath = path.join(directory, 'translation.json');
    const store = new TranslationStore({ db: null, filePath, storageMode: 'json', logger });
    return {
        directory,
        filePath,
        store,
        close() {
            store.stopSyncLoop();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    };
}

test('rule keys and scopes distinguish channel rules from member rules', async () => {
    const fixture = temporaryStore();
    try {
        assert.equal(makeRuleKey('user', '42', '500'), 'user:42:channel:500');
        assert.equal(makeRuleKey('user', '42', null), 'user:42');
        assert.equal(makeRuleKey('channel', '500', null), 'channel:500');

        const channelRule = await fixture.store.upsertRule({
            targetType: 'channel', targetId: '500', targetLanguage: 'es', counterpartLanguage: 'en'
        });
        const memberRule = await fixture.store.upsertRule({
            targetType: 'user', targetId: '42', channelId: '500', targetLanguage: 'es'
        });
        const everyChannelRule = await fixture.store.upsertRule({
            targetType: 'role', targetId: '77', targetLanguage: 'pt'
        });

        assert.equal(channelRule.channel_id, null);
        assert.equal(memberRule.channel_id, '500');
        assert.equal(everyChannelRule.channel_id, null);
        assert.equal(ruleChannelId(memberRule), '500');
        assert.equal(ruleChannelId(everyChannelRule), null);
        assert.deepEqual([...fixture.store.ruleChannelIds].sort(), ['500']);
        assert.equal(fixture.store.hasChannelWideRules, true);
        assert.deepEqual(fixture.store.listRules().map(rule => rule.rule_key), [
            'channel:500', 'role:77', 'user:42:channel:500'
        ]);
    } finally {
        fixture.close();
    }
});

test('paused and deleted rules stop advertising their channels', async () => {
    const fixture = temporaryStore();
    try {
        const rule = await fixture.store.upsertRule({
            targetType: 'user', targetId: '42', channelId: '500', targetLanguage: 'es'
        });
        assert.deepEqual([...fixture.store.ruleChannelIds], ['500']);

        await fixture.store.setRulePaused(rule.rule_key, true);
        assert.deepEqual([...fixture.store.ruleChannelIds], []);
        assert.equal(fixture.store.hasChannelWideRules, false);

        await fixture.store.setRulePaused(rule.rule_key, false);
        assert.deepEqual([...fixture.store.ruleChannelIds], ['500']);

        assert.equal(await fixture.store.deleteRule('user', '42', '500'), true);
        assert.deepEqual([...fixture.store.ruleChannelIds], []);
        assert.equal(await fixture.store.deleteRule('user', '42', '500'), false);
    } finally {
        fixture.close();
    }
});

test('rule edits apply only while the editor snapshot is current', async () => {
    const fixture = temporaryStore();
    try {
        const original = await fixture.store.upsertRule({
            targetType: 'user', targetId: '42', targetLanguage: 'es'
        });
        await fixture.store.upsertRule({ targetType: 'user', targetId: '42', targetLanguage: 'de' });

        assert.equal(await fixture.store.editRule(original, { target_language: 'fr' }), null);

        const current = fixture.store.getRule('user', '42');
        const edited = await fixture.store.editRule(current, {
            target_language: 'fr', bidirectional: false, sensitivity: 'less_chatter'
        });
        assert.equal(edited.target_language, 'fr');
        assert.equal(edited.bidirectional, false);
        assert.equal(ruleSensitivity(edited), 'less_chatter');
        assert.equal(ruleSensitivity({ sensitivity: 'unknown' }), 'standard');
    } finally {
        fixture.close();
    }
});

test('rules survive a restart through the JSON recovery file', async () => {
    const fixture = temporaryStore();
    try {
        await fixture.store.upsertRule({
            targetType: 'channel', targetId: '500', targetLanguage: 'es', providerMode: 'smart'
        });
        await fixture.store.saveLearnedLanguages({ channelLanguage: ['500', 'es'] });
        fixture.store.stopSyncLoop();

        const restored = new TranslationStore({
            db: null, filePath: fixture.filePath, storageMode: 'json', logger
        });
        assert.equal(restored.getRule('channel', '500').provider_mode, 'smart');
        assert.equal(restored.getRuntimeChannelState().channel_languages['500'], 'es');
        assert.equal(restored.listRules().length, 1);
        assert.deepEqual([...restored.ruleChannelIds], ['500']);
        restored.stopSyncLoop();
    } finally {
        fixture.close();
    }
});

test('translation usage updates day and month counters and the phrase cache', async () => {
    const fixture = temporaryStore();
    try {
        await fixture.store.recordTranslationSuccess('azure', {
            chars: 120,
            now: NOW,
            cacheEntry: {
                sourceLang: 'es',
                targetLang: 'en',
                sourceText: 'Hola  mundo',
                translatedText: 'Hello world'
            }
        });

        const usage = fixture.store.getUsageSnapshot('azure', { now: NOW });
        assert.equal(usage.day_key, utcDayKey(NOW));
        assert.equal(usage.month_key, utcMonthKey(NOW));
        assert.deepEqual(usage.day, { requests: 1, chars: 120, cache_hits: 0, errors: 0, rate_limits: 0 });
        assert.deepEqual(usage.month, { requests: 1, chars: 120, cache_hits: 0, errors: 0, rate_limits: 0 });
        assert.equal(fixture.store.getTrackedTotalChars('azure'), 120);

        const cached = await fixture.store.getCachedTranslation('ES', 'EN', '  Hola mundo ');
        assert.equal(cached.translated_text, 'Hello world');
        assert.equal(cached.hits, 2);

        assert.equal(await fixture.store.getCachedTranslation('es', 'en', 'Hola mundo', {
            providerScope: 'deepl'
        }), null);
        assert.notEqual(
            makeCacheKey('es', 'en', 'Hola mundo', { providerScope: 'deepl' }),
            makeCacheKey('es', 'en', 'Hola mundo')
        );

        await fixture.store.recordUsage('azure', {
            requests: 1,
            chars: 30,
            errors: 1,
            rateLimits: 2,
            cooldownUntil: new Date(NOW.getTime() + 15 * 60 * 1000),
            lastError: 'Service unavailable',
            now: NOW
        });
        const cooled = fixture.store.getUsageSnapshot('azure', { now: NOW });
        assert.equal(cooled.day.requests, 2);
        assert.equal(cooled.day.chars, 150);
        assert.equal(cooled.day.errors, 1);
        assert.equal(cooled.day.rate_limits, 2);
        assert.equal(cooled.cooldown_until, new Date(NOW.getTime() + 15 * 60 * 1000).toISOString());
        assert.equal(cooled.last_error, 'Service unavailable');

        await fixture.store.clearProviderCooldown('azure');
        assert.equal(fixture.store.getUsageSnapshot('azure', { now: NOW }).cooldown_until, null);
    } finally {
        fixture.close();
    }
});

test('usage rows are pruned to the 60 most recent days', async () => {
    const fixture = temporaryStore();
    try {
        const DAY_MS = 24 * 60 * 60 * 1000;
        for (let offset = 0; offset < 62; offset += 1) {
            await fixture.store.recordUsage('deepl', {
                requests: 1, chars: 10, now: new Date(NOW.getTime() - offset * DAY_MS)
            });
        }
        await fixture.store.pruneRetention();
        assert.ok(fixture.store.state.usage[makeUsageKey('day', utcDayKey(NOW), 'deepl')]);
        assert.ok(fixture.store.state.usage[makeUsageKey(
            'day', utcDayKey(new Date(NOW.getTime() - 59 * DAY_MS)), 'deepl')]);
        assert.equal(fixture.store.state.usage[makeUsageKey(
            'day', utcDayKey(new Date(NOW.getTime() - 60 * DAY_MS)), 'deepl')], undefined);
        assert.equal(Object.values(fixture.store.state.usage).filter(row => row.period_type === 'day').length, 60);
    } finally {
        fixture.close();
    }
});

test('rule filter settings default, clamp and persist', async () => {
    const {
        ruleIgnoredLanguages, ruleMinLetters, ruleProfanityFilter, ruleShortCheckLetters, ruleSkipWords, ruleTypoTolerance
    } = require('../features/translation/store.js');
    assert.deepEqual([ruleTypoTolerance({}), ruleTypoTolerance({ typo_tolerance: 1 }), ruleTypoTolerance({ typo_tolerance: true })],
        [false, false, true]);
    assert.deepEqual([ruleProfanityFilter({}), ruleProfanityFilter({ profanity_filter: 'yes' }),
        ruleProfanityFilter({ profanity_filter: true })], [false, false, true]);
    assert.deepEqual([ruleMinLetters({}), ruleShortCheckLetters({})], [0, 0]);
    for (const [raw, expected] of [[99, 50], [-3, 0], ['12', 12], ['x', 0], [null, 0], [true, 0]]) {
        assert.equal(ruleMinLetters({ min_letters: raw }), expected, String(raw));
        assert.equal(ruleShortCheckLetters({ short_check_letters: raw }), expected, String(raw));
    }
    assert.deepEqual(ruleIgnoredLanguages({ ignored_languages: ['jv', 'JV', '', 'su'] }), ['jv', 'su']);
    assert.deepEqual(ruleIgnoredLanguages({ ignored_languages: 'jv' }), []);
    assert.deepEqual(ruleSkipWords({ skip_words: ['  pog ', 'POG', '', 'good   game', 'x'.repeat(60)] }),
        ['pog', 'good game', 'x'.repeat(50)]);
    assert.deepEqual(ruleSkipWords({ skip_words: 'pog' }), []);
    const fixture = temporaryStore();
    try {
        await fixture.store.upsertRule({ targetType: 'channel', targetId: '5', targetLanguage: 'auto' });
        const original = fixture.store.getRule('channel', '5');
        const fields = rule => [rule.min_letters, rule.short_check_letters, rule.ignored_languages, rule.skip_words,
            rule.profanity_filter, rule.typo_tolerance];
        assert.deepEqual(fields(original), [0, 0, [], [], false, false]);
        await fixture.store.editRule(original, {
            ...original, min_letters: 15, short_check_letters: 8, ignored_languages: ['jv'], skip_words: ['pog'],
            profanity_filter: true, typo_tolerance: true
        }, { updatedById: '1', updatedByName: 'Admin' });
        fixture.store.stopSyncLoop();
        const restored = new TranslationStore({ db: null, filePath: fixture.filePath, storageMode: 'json', logger });
        assert.deepEqual(fields(restored.getRule('channel', '5')), [15, 8, ['jv'], ['pog'], true, true]);
        restored.stopSyncLoop();
    } finally {
        fixture.close();
    }
});
