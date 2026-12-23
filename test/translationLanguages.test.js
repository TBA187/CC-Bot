// Checks language normalization, autocomplete ranking and provider dialect mapping.
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
    AUTO_LANGUAGE_CODE,
    LANGUAGES,
    POPULAR_LANGUAGE_CODES,
    compatibleLanguageScript,
    cousinLanguageGroup,
    detectLanguageHint,
    hasKnownWord,
    hasLanguageSignal,
    languageChoices,
    languageLabel,
    normalizeDetectedLanguage,
    normalizeLanguageCode,
    normalizeRuleLanguage,
    providerLanguageCode,
    sameLanguageFamily
} = require('../features/translation/languages.js');

test('language names, aliases and dialect tags normalize to canonical codes', () => {
    assert.equal(normalizeLanguageCode('Spanish'), 'es');
    assert.equal(normalizeLanguageCode('EN-us'), 'en');
    assert.equal(normalizeLanguageCode('pt_BR'), 'pt');
    assert.equal(normalizeLanguageCode('zh_TW'), 'zh');
    assert.equal(normalizeLanguageCode('nonsense'), null);
    assert.equal(normalizeLanguageCode(''), null);

    assert.equal(normalizeDetectedLanguage('en-US'), 'en');
    assert.equal(normalizeDetectedLanguage('xx-YY'), 'xx-yy');
    assert.equal(normalizeDetectedLanguage('not a tag'), null);

    assert.equal(normalizeRuleLanguage('Auto-Detect'), null);
    assert.equal(normalizeRuleLanguage('Auto-Detect', { allowAuto: true }), AUTO_LANGUAGE_CODE);
    assert.equal(normalizeRuleLanguage('German', { allowAuto: true }), 'de');
});

test('language labels include the code and preserve unknown entries', () => {
    assert.equal(languageLabel('es'), 'Spanish (es)');
    assert.equal(languageLabel('auto'), 'Auto-Detect (auto)');
    assert.equal(languageLabel('tlh'), 'tlh');
    assert.equal(languageLabel(''), 'Unknown');
});

test('autocomplete lists popular languages first and can include Auto-Detect', () => {
    const popular = languageChoices('', { limit: 3 });
    assert.deepEqual(popular.map(([, code]) => code), POPULAR_LANGUAGE_CODES.slice(0, 3));
    assert.equal(popular[0][0], `${LANGUAGES[POPULAR_LANGUAGE_CODES[0]].name} (${POPULAR_LANGUAGE_CODES[0]})`);

    const withAuto = languageChoices('', { limit: 2, includeAuto: true });
    assert.deepEqual(withAuto, [['Auto-Detect (auto)', 'auto'], popular[0]]);

    assert.deepEqual(languageChoices('span').slice(0, 1), [['Spanish (es)', 'es']]);
    assert.deepEqual(languageChoices('es').slice(0, 1), [['Spanish (es)', 'es']]);
    assert.equal(languageChoices('zzzz').length, 0);
});

test('provider languages use each provider dialect', () => {
    assert.equal(providerLanguageCode('azure', 'zh'), 'zh-Hans');
    assert.equal(providerLanguageCode('azure', 'zh-tw'), 'zh-Hant');
    assert.equal(providerLanguageCode('apps_script', 'zh'), 'zh-CN');
    assert.equal(providerLanguageCode('mymemory', 'zh-tw'), 'zh-TW');
    assert.equal(providerLanguageCode('deepl', 'en'), 'EN-US');
    assert.equal(providerLanguageCode('deepl', 'en', { isSource: true }), 'EN');
    assert.equal(providerLanguageCode('deepl', 'pt-br'), 'PT-BR');
    assert.equal(providerLanguageCode('azure', 'nonsense'), null);
});

test('related language families and detection groups stay distinct', () => {
    assert.equal(sameLanguageFamily('en', 'en-US'), true);
    assert.equal(sameLanguageFamily('zh', 'zh-tw'), true);
    assert.equal(sameLanguageFamily('da', 'no'), true);
    assert.equal(sameLanguageFamily('en', 'es'), false);

    assert.equal(cousinLanguageGroup('es', 'pt'), true);
    assert.equal(cousinLanguageGroup('ru', 'uk'), true);
    assert.equal(cousinLanguageGroup('en', 'es'), false);
    assert.equal(cousinLanguageGroup('auto', 'es'), false);
});

test('script compatibility and language hints recognize representative text', () => {
    assert.equal(compatibleLanguageScript('Hola, ¿cómo estás?', 'es'), true);
    assert.equal(compatibleLanguageScript('Hola', 'ja'), false);
    assert.equal(compatibleLanguageScript('こんにちは', 'ja'), true);
    assert.equal(compatibleLanguageScript('123 !!!', 'es'), true);
    assert.equal(compatibleLanguageScript('123 !!!', 'ja'), false);

    assert.equal(hasLanguageSignal('Hola, ¿cómo estás?', 'es'), true);
    const hint = detectLanguageHint('Hola, ¿cómo estás?');
    assert.equal(hint.code, 'es');
    assert.equal(detectLanguageHint('こんにちは').code, 'ja');
    assert.equal(detectLanguageHint(''), null);
});

test('known words identify a language only when they are not English', () => {
    for (const [text, language] of [
        ['ka kya kare', 'hi'], ['Kitna hai?', 'hi'], ['kitna hai', 'ur'], ['wie viel', 'de'],
        ['cuanto cuesta', 'es'], ['vent lidt', 'da'], ['vent lidt', 'no'], ['quanto custa', 'pt'],
        ['combien ?', 'fr'], ['hoeveel kost dit', 'nl'], ['ile kosztuje', 'pl'], ['berapa harga', 'id']
    ]) {
        assert.equal(hasKnownWord(text, language), true, text);
    }
    for (const [text, language] of [
        ['Kardo', 'it'], ['cardo', 'es'], ['z cystal guide?', 'pl'], ['mons', 'fr'], ['Kardo', 'hi'],
        ['main acc', 'hi'], ['die now', 'de'], ['van dat', 'nl'], ['pour it', 'fr'], ['send it', 'en'],
        ['kitna hai', 'es'], ['mana potion', 'id'], ['john cena', 'pl'], ['', 'hi']
    ]) {
        assert.equal(hasKnownWord(text, language), false, text);
    }
    // The Latin-letter Hindi list stays out of the general language hints.
    assert.equal(detectLanguageHint('ka kya kare'), null);
    assert.equal(hasLanguageSignal('ka kya kare', 'hi'), false);
});

test('language lists accept languages only providers report', () => {
    const {
        languageLabel,
        matchesIgnoredLanguage,
        normalizeDetectedLanguage,
        parseLanguageList
    } = require('../features/translation/languages.js');
    assert.deepEqual(parseLanguageList('Javanese, jv, jw; Sundanese\nDanish, Klingon, es, Haitian Creole'),
        { codes: ['jv', 'su', 'da', 'es', 'ht'], unknown: ['Klingon'] });
    assert.deepEqual(parseLanguageList(''), { codes: [], unknown: [] });
    assert.equal(normalizeDetectedLanguage('jw'), 'jw');
    assert.equal(languageLabel('jw'), 'jw');
    assert.equal(matchesIgnoredLanguage('jw', 'jv'), true);
    assert.equal(matchesIgnoredLanguage('id', 'jv'), false);
});
