// Checks that glossary terms use CC placeholder tokens and respect Pokémon context.
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
    GlossaryMatcher,
    buildGlossaryPattern,
    protectGlossaryTerms
} = require('../features/translation/glossary.js');

test('always-matched game terms and unique Pokémon stay untranslated', () => {
    const tokens = [];
    const text = protectGlossaryTerms(
        'Crow Control and Pikachu offer PvP rewards with Leftovers',
        tokens,
        buildGlossaryPattern()
    );
    assert.equal(text, '[[CC0]] and [[CC1]] offer [[CC2]] rewards with [[CC3]]');
    assert.deepEqual(tokens, ['Crow Control', 'Pikachu', 'PvP', 'Leftovers']);
});

test('case-sensitive terms match only in capitals', () => {
    const tokens = [];
    const text = protectGlossaryTerms('PRO player or pro player?', tokens, buildGlossaryPattern());
    assert.equal(text, '[[CC0]] player or pro player?');
    assert.deepEqual(tokens, ['PRO']);
});

test('context-only terms need Pokémon context', () => {
    const tokens = [];
    const plain = protectGlossaryTerms('Persian is a language', tokens, buildGlossaryPattern());
    assert.equal(plain, 'Persian is a language');
    assert.deepEqual(tokens, []);

    const contextual = [];
    const matched = protectGlossaryTerms('Persian (Pokémon) used Nasty Plot', contextual, buildGlossaryPattern());
    assert.equal(matched, '[[CC0]] ([[CC1]]) used Nasty Plot');
    assert.deepEqual(contextual, ['Persian', 'Pokémon']);
});

test('custom glossary terms extend the always-matched list', () => {
    const tokens = [];
    const text = protectGlossaryTerms('Sell your Shadow Ball now', tokens, buildGlossaryPattern(['Shadow Ball']));
    assert.equal(text, 'Sell your [[CC0]] now');

    const before = new Set(tokens);
    const again = protectGlossaryTerms('Shadow Ball and Shadow Ball', tokens, buildGlossaryPattern());
    assert.equal(again, 'Shadow Ball and Shadow Ball');
    assert.equal(tokens.length, before.size);
});

test('terms only match as whole words', () => {
    const tokens = [];
    const text = protectGlossaryTerms('Shipping and shinyness and shinies', tokens, buildGlossaryPattern());
    assert.equal(text, 'Shipping and shinyness and [[CC0]]');
    assert.deepEqual(tokens, ['shinies']);
});

test('typo tolerance protects long game terms with a swap or a repeated letter', () => {
    const glossary = buildGlossaryPattern();
    for (const [text, expected] of [
        ['I want Charizzard and Pikachuuu', ['Charizzard', 'Pikachuuu']],
        ['Garhcomp with Leftovres', ['Garhcomp', 'Leftovres']],
        ['golden seeking Seaking electrode', []]
    ]) {
        const plainTokens = [];
        protectGlossaryTerms(text, plainTokens, glossary);
        const typoTokens = [];
        protectGlossaryTerms(text, typoTokens, glossary, { typos: true });
        assert.deepEqual([plainTokens, typoTokens], [[], expected], text);
    }
});

test('typo tolerance checks a word that is far longer than every game term without delay', () => {
    const word = Array.from({ length: 10_000 }, (_, index) => 'abcdefghijklmnoprstuvwz'[(index * 7 + (index >> 3)) % 23]).join('');
    const tokens = [], started = performance.now();
    assert.equal(protectGlossaryTerms(word, tokens, buildGlossaryPattern(), { typos: true }), word);
    assert.ok(performance.now() - started < 1_000);
});

test('a matcher accepts a precompiled pattern', () => {
    const matcher = buildGlossaryPattern();
    assert.ok(matcher instanceof GlossaryMatcher);
    const tokens = [];
    protectGlossaryTerms('Pikachu', tokens, matcher.patternFor('Pikachu'));
    assert.deepEqual(tokens, ['Pikachu']);
});
