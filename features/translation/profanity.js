// Masking of swear words in the bot's own translations for rules with the profanity filter on.
'use strict';

// The word lists are shared with PokéLink and must stay byte-identical in both bots.
const PROFANITY_LISTS = require('./profanity_words.json');
const { _caseFold } = require('./languages.js');

const _GROUP_KEYS = new Set(['contains', 'prefixes', 'words', 'exceptions', 'substrings', 'substring_exceptions']);
// Azure wraps the swear words it finds in these tags when profanityMarker=Tag is requested.
const _PROFANITY_TAG_RE = /<profanity>([\s\S]*?)<\/profanity>/giu;
const _STRAY_TAG_RE = /<\/?profanity>/giu;
// Protected placeholders must reach the restore step unchanged, even inside text Azure tagged.
const _PLACEHOLDER_RE = /(\[\[CC\d+\]\])/u;
// A folded dotted capital I leaves a combining dot, and Hebrew points, Arabic vowel marks and Persian
// zero-width joiners are optional in writing, so none of them takes part in matching.
const _IGNORED_IN_KEYS_RE = /[\u0307\u0591-\u05c7\u0610-\u061a\u0640\u064b-\u065f\u0670\u06d6-\u06ed\u200c\u200d]/gu;
const _JOINERS = new Set(['\u200c', '\u200d']);
// Digits and symbols that stand for letters in disguised swear words, such as "sh1t", "a$$hole" or "sh!t".
// A "1" can also stand for an l, as in "a$$ho1e".
const _LEET_LETTERS = new Map(Object.entries({
    0: 'o', 1: 'il', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b',
    '@': 'a', $: 's', '!': 'i', '|': 'l', '+': 't'
}));
const _MAX_LEET_SPELLINGS = 8;
// After a word these are counts, punctuation or emphasis, as in "mp3" or "shit!", not hidden letters.
const _TRAILING_SYMBOLS = new Set('0123456789!|+');
// Three or more repeats of a letter are stretching, as in "fuuuck"; real words keep at most two.
const _STRETCH_RE = /(.)\1{2,}/gu;
const _HAS_STRETCH_RE = /(.)\1{2,}/u;
const _LETTER_RE = /^\p{L}$/u;
const _MARK_RE = /^\p{M}$/u;
// Discord shows a backslash-escaped asterisk literally instead of starting bold or italic text.
const _MASK = '\\*';

// Python's casefold also turns the long s into s, so both bots fold it the same way.
function _key(word) {
    const folded = _caseFold(String(word).normalize('NFC')).replaceAll('\u017f', 's');
    return folded.replace(_IGNORED_IN_KEYS_RE, '').normalize('NFC');
}

function _isLetter(ch) {
    return _LETTER_RE.test(ch);
}

function _isMark(ch) {
    return _JOINERS.has(ch) || _MARK_RE.test(ch);
}

function _isLatin(ch) {
    // Latin letter blocks, including IPA Extensions for the Azerbaijani schwa "ə".
    const code = ch.codePointAt(0);
    return code < 0x02B0 || (code >= 0x1D00 && code <= 0x1EFF) || (code >= 0x2C60 && code <= 0x2C7F)
        || (code >= 0xA720 && code <= 0xA7FF);
}

class _Matcher {
    constructor({ words, prefixes, contains, exceptions, substrings, substringExceptions }) {
        this.words = words;
        this.prefixes = prefixes;
        this.contains = contains;
        this.exceptions = exceptions;
        this.substrings = substrings;
        this.substringExceptions = substringExceptions;
    }

    matches(word) {
        const key = _key(word);
        if (!key) return false;
        const keys = new Set([key]);
        if (_HAS_STRETCH_RE.test(key)) {
            keys.add(key.replace(_STRETCH_RE, '$1$1'));
            keys.add(key.replace(_STRETCH_RE, '$1'));
        }
        if ([...keys].some(item => this.exceptions.has(item))) return false;
        return [...keys].some(item => this.words.has(item)
            || this.prefixes.some(prefix => item.startsWith(prefix))
            || this.contains.some(part => item.includes(part)));
    }
}

function _loadLists(data) {
    const groups = new Map([['', data.all_languages], ...Object.entries(data.languages)]);
    for (const [code, group] of groups) {
        const unknown = Object.keys(group).filter(key => !_GROUP_KEYS.has(key)).sort();
        if (unknown.length) {
            throw new Error(`Unknown profanity list keys for ${code || 'all_languages'}: ${unknown.join(', ')}`);
        }
    }
    const aliases = new Map(Object.entries(data.aliases).map(([alias, code]) => [String(alias), String(code)]));
    const allLanguages = groups.get('');
    groups.delete('');
    return { aliases, allLanguages, languages: groups };
}

const { aliases: _ALIASES, allLanguages: _ALL_LANGUAGES, languages: _LANGUAGES } = _loadLists(PROFANITY_LISTS);
const _MATCHERS = new Map();

// The word list that covers a language, or an empty string when only the shared English list applies.
function _listCode(language) {
    let code = _caseFold(String(language ?? '').trim()).split('-')[0];
    code = _ALIASES.get(code) ?? code;
    return _LANGUAGES.has(code) ? code : '';
}

function _matcherFor(code) {
    let matcher = _MATCHERS.get(code);
    if (matcher === undefined) {
        const groups = [_ALL_LANGUAGES, ...(code ? [_LANGUAGES.get(code)] : [])];
        const entries = (key, { fold = true } = {}) => {
            const values = groups.flatMap(group => group[key] ?? []);
            return fold ? values.map(_key) : values;
        };
        matcher = new _Matcher({
            words: new Set(entries('words')),
            prefixes: entries('prefixes'),
            contains: entries('contains'),
            exceptions: new Set(entries('exceptions')),
            substrings: entries('substrings', { fold: false }),
            substringExceptions: entries('substring_exceptions', { fold: false })
        });
        _MATCHERS.set(code, matcher);
    }
    return matcher;
}

function _clusters(word) {
    const clusters = [];
    for (const ch of word) {
        if (clusters.length && _isMark(ch)) clusters[clusters.length - 1] += ch;
        else clusters.push(ch);
    }
    return clusters;
}

function _maskLetters(word) {
    const clusters = _clusters(word);
    if (clusters.length >= 4) return clusters[0] + _MASK.repeat(clusters.length - 2) + clusters.at(-1);
    if (clusters.length === 3) return clusters[0] + _MASK.repeat(2);
    return _MASK.repeat(clusters.length);
}

function _maskTokens(text, shouldMask) {
    // A word ends where Latin letters meet another script, so "shitだ" or "блядьfuck" splits in two.
    const out = [];
    let token = [];
    let tokenLatin = false;
    const flush = () => {
        if (token.length) {
            const word = token.join('');
            out.push(shouldMask(word) ? _maskLetters(word) : word);
            token = [];
        }
    };
    for (const ch of text) {
        if (_isLetter(ch)) {
            const latin = _isLatin(ch);
            if (token.length && latin !== tokenLatin) flush();
            token.push(ch);
            tokenLatin = latin;
        } else if (token.length && _isMark(ch)) {
            token.push(ch);
        } else {
            flush();
            out.push(ch);
        }
    }
    flush();
    return out.join('');
}

function _leetSpellings(word) {
    let spellings = [''];
    for (const ch of word) {
        const choices = _LEET_LETTERS.get(ch) ?? ch;
        spellings = spellings.flatMap(spelling => [...choices].map(choice => spelling + choice)).slice(0, _MAX_LEET_SPELLINGS);
    }
    return spellings;
}

// Masks words that hide letters behind digits or symbols, such as "sh1t" or "$hit".
function _maskDisguised(text, matcher) {
    const out = [];
    let run = [];
    const flush = () => {
        const trailing = [];
        while (run.length && _TRAILING_SYMBOLS.has(run.at(-1))) trailing.unshift(run.pop());
        const word = run.join('');
        const disguised = run.some(ch => _LEET_LETTERS.has(ch)) && run.filter(_isLetter).length >= 2;
        out.push(disguised && _leetSpellings(word).some(spelling => matcher.matches(spelling)) ? _maskLetters(word) : word);
        out.push(...trailing);
        run = [];
    };
    for (const ch of text) {
        if (_LEET_LETTERS.has(ch) || _isLetter(ch) || (run.length && _isMark(ch))) {
            run.push(ch);
        } else {
            flush();
            out.push(ch);
        }
    }
    flush();
    return out.join('');
}

function _findAll(text, needle) {
    const spans = [];
    let start = text.indexOf(needle);
    while (start !== -1) {
        spans.push([start, start + needle.length]);
        start = text.indexOf(needle, start + 1);
    }
    return spans;
}

// Masks list entries for scripts written without spaces, where a word cannot be told apart by itself.
function _maskSubstrings(text, matcher) {
    const spans = matcher.substrings.flatMap(needle => _findAll(text, needle));
    if (!spans.length) return text;
    const excused = matcher.substringExceptions.flatMap(needle => _findAll(text, needle));
    const merged = [];
    for (const [start, end] of spans.sort((left, right) => left[0] - right[0] || left[1] - right[1])) {
        if (excused.some(([left, right]) => left <= start && end <= right)) continue;
        const last = merged.at(-1);
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else merged.push([start, end]);
    }
    const out = [];
    let last = 0;
    for (const [start, end] of merged) {
        out.push(text.slice(last, start), _MASK.repeat(_clusters(text.slice(start, end)).length));
        last = end;
    }
    out.push(text.slice(last));
    return out.join('');
}

function _outsidePlaceholders(text, mask) {
    return text.split(_PLACEHOLDER_RE).map((part, index) => (index % 2 ? part : mask(part))).join('');
}

// Hides the middle of each word, such as "shit" -> "s**t". Three-letter words keep only the first
// letter and shorter ones are hidden fully.
function maskWord(text) {
    return _outsidePlaceholders(String(text ?? ''), part => _maskTokens(part, () => true));
}

// Masks swear words that Azure tagged and those on the word lists for the language. Every target
// language gets the shared English list, which covers swear words left untranslated. Stretched letters
// ("fuuuck") and letters written as digits or symbols ("sh1t") are matched too.
function maskProfanity(text, { language = null } = {}) {
    const matcher = _matcherFor(_listCode(language));
    const maskListed = part => _maskTokens(_maskDisguised(_maskSubstrings(part, matcher), matcher), word => matcher.matches(word));
    // Azure can tag a whole phrase, such as "son of a bitch": the listed words in it are masked, and only a
    // phrase without any listed word is masked word by word.
    const maskTagged = (_match, inner) => {
        const listed = _outsidePlaceholders(inner, maskListed);
        return listed !== inner ? listed : maskWord(inner);
    };
    const masked = String(text ?? '').replace(_PROFANITY_TAG_RE, maskTagged).replace(_STRAY_TAG_RE, '');
    return _outsidePlaceholders(masked, maskListed);
}

module.exports = {
    PROFANITY_LISTS,
    maskProfanity,
    maskWord
};
