// Chat words, laughter and emoticons that Less Chatter rules leave untranslated.
'use strict';

const CHATTER_GROUPS = require('./chatter_words.json');
const { _LATIN_STOPWORDS, _caseFold, _foldKey } = require('./languages.js');

// Laughter and keyboard mashes in many scripts, matched against one lower-cased word. A repeated group must not start
// with an optional letter that the end of the group also accepts, because a long word could then take minutes to check.
const _LAUGHTER_RE = new RegExp(
    '^(?:'
    + '(?:ha|he|hi|ho|ja|je|ka|rs){2,}[hahejikars]*|k{3,}|l+o+l+|l+m+f*a+o+|r+o+f+l+|x+d+|w{3,}'
    + '|[aeiou]?(?:h[aeiou]+){2,}h*' // haha, hehe, ahaha
    + '|[aeiou]?(?:j[aeiou]+){2,}j*' // jaja, jeje (Spanish)
    + '|[aeiou]?(?:x[aeiou]+){2,}' // xaxa (Greek), xixi (Indonesian, Chinese)
    + '|(?:k[aeiou]+){3,}k*|k{2,}' // kekeke, kkkk (Portuguese, Vietnamese)
    + '|(?:rs)+' // rsrs (Portuguese)
    + '|a?w*(?:wk|kw)+[wk]*' // wkwk (Indonesian)
    + '|(?:js|sj){2,}[js]*|(?:sk|ks){2,}[sk]*' // jsjs (Spanish), sksk (Turkish)
    + '|l+o+l+(?:o+l+)*z*|l+e+l+|l+u+l+|k+e+k+w*|(?:x+d+)+|w{2,}'
    + '|а?(?:ха+)+х*|(?:х[аеи]+){2,}|ах(?:ах)+а?|ы{2,}' // хаха, ахах (Russian, Ukrainian)
    + '|(?:χα+){2,}' // χαχα (Greek)
    + '|ه{2,}|خ{3,}' // ههههه (Arabic)
    + '|[ㅋㅎㅠㅜ]+' // ㅋㅋ, ㅎㅎ (Korean)
    + '|[哈呵嘿嘻]{2,}' // 哈哈 (Chinese)
    + '|(?:ฮ่?า)+ๆ*' // ฮ่าๆ (Thai)
    + '|ח{2,}' // חחח (Hebrew)
    + '|[笑草]+' // 笑, 草 (Japanese)
    + ')$',
    'u',
);

// Emoticons are removed before words are matched, so ":v" or "xD" leave no letters behind.
const _EMOTICON_RE = new RegExp(
    String.raw`(?<!\S)(?:`
    + String.raw`[:;=8][\-'^o]?[)(\]\[dDpP3vVcC|/\\*oO0@$]+`
    + String.raw`|=\)+|:\)+|\(+:|:'[(v]|7u7|<3+|<\/3`
    + String.raw`|\^[_\-.o]?\^|T[_.]T|;[_\-];|-_-|>[_.]<|o_o|O_O|\._\.|\.-\.|o7|\\o\/`
    + String.raw`|[xX][dD]+|[uUoO][wW][uUoO]`
    + String.raw`|¯\\_\(ツ\)_\/¯`
    + String.raw`)(?!\S)`,
    'gu',
);
const _SHORTCODE_RE = /:[a-z0-9_+-]+:/giu;
const _RUN_RE = /(.)\1+/gu;
const _LONG_RUN_RE = /(.)\1{2,}/gu;
const _HAS_LONG_RUN_RE = /(.)\1{2,}/u;
// Scripts written without spaces, where several chat words can share one run of text.
const _UNSPACED_SCRIPT_RE = /[぀-ヿ㐀-䶿一-鿿฀-๿]/u;
const _WORD_CHAR_RE = /^[\p{L}\p{N}\p{M}]$/u;
const _DIGITS_RE = /^\p{Nd}+$/u;
const _APOSTROPHES = new Set(["'", '’']);
const _MAX_UNSPACED_LENGTH = 100;
const _TYPO_MIN_LETTERS = 5;
const _LETTERS_ONLY_RE = /^\p{L}+$/u;

function _fold(word) {
    let folded = '';
    for (const ch of _foldKey(word)) {
        if (!_APOSTROPHES.has(ch)) folded += ch;
    }
    return folded;
}

// Folds case and accents and cuts letters repeated three or more times to two ("Okkk" -> "okk").
function _key(word) {
    return _fold(word).replace(_LONG_RUN_RE, '$1$1');
}

function _shortKey(folded) {
    return folded.replace(_RUN_RE, '$1');
}

function _isStretched(folded) {
    const chars = [...folded];
    return _HAS_LONG_RUN_RE.test(folded) || (chars.length >= 2 && chars.at(-1) === chars.at(-2));
}

// Combining marks stay inside the word, so Thai, Devanagari and similar scripts are not split apart.
function _isWordChar(ch) {
    return _WORD_CHAR_RE.test(ch);
}

// Splits text into words, keeping apostrophes inside a word ("d'accord").
function splitWords(text) {
    const chars = [...String(text ?? '')];
    const words = [];
    let current = '';
    for (let index = 0; index < chars.length; index += 1) {
        const ch = chars[index];
        const innerApostrophe = _APOSTROPHES.has(ch) && current !== ''
            && index + 1 < chars.length && _isWordChar(chars[index + 1]);
        if (_isWordChar(ch) || innerApostrophe) {
            current += ch;
        } else if (current) {
            words.push(current);
            current = '';
        }
    }
    if (current) words.push(current);
    return words;
}

function _buildVocabulary(entries) {
    const phrases = new Set();
    const shortWords = new Set();
    const joined = new Set();
    const words = new Set();
    let longestPhrase = 0;
    let longestJoined = 0;
    for (const entry of entries) {
        const keys = splitWords(entry).map(_key);
        if (!keys.length) continue;
        phrases.add(keys.join(' '));
        for (const key of keys) words.add(key);
        const joinedKey = keys.join('');
        joined.add(joinedKey);
        longestPhrase = Math.max(longestPhrase, keys.length);
        longestJoined = Math.max(longestJoined, [...joinedKey].length);
        if (keys.length === 1) shortWords.add(_shortKey(_fold(entry)));
    }
    return { phrases, shortWords, joined, longestPhrase, longestJoined, words };
}

const BUILTIN_VOCABULARY = _buildVocabulary(Object.values(CHATTER_GROUPS)
    .flatMap(languages => Object.values(languages).flat()));
// Real words are never shortened to reach a chat word, so Norwegian "litt" stays apart from "lit".
const _KNOWN_WORDS = new Set(Object.values(_LATIN_STOPWORDS).flatMap(vocabulary => [...vocabulary].map(_fold)));
const _CUSTOM_VOCABULARIES = new Map();
const MAX_CUSTOM_VOCABULARIES = 256;

// Vocabulary for a rule's own skip words; matched like the built-in list.
function customVocabulary(entries) {
    const cacheKey = JSON.stringify(entries);
    let vocabulary = _CUSTOM_VOCABULARIES.get(cacheKey);
    if (!vocabulary) {
        vocabulary = _buildVocabulary(entries);
        if (_CUSTOM_VOCABULARIES.size >= MAX_CUSTOM_VOCABULARIES) {
            _CUSTOM_VOCABULARIES.delete(_CUSTOM_VOCABULARIES.keys().next().value);
        }
        _CUSTOM_VOCABULARIES.set(cacheKey, vocabulary);
    }
    return vocabulary;
}

// The chat word a key becomes when two neighbouring letters are swapped back, or the key itself.
// Only words of at least _TYPO_MIN_LETTERS letters are corrected, and never a chat word or a known real
// word. A swap is the one common typo that rarely turns one real word into another, while a missing,
// extra or wrong letter often does ("tanks", "thinks").
function _correctedKey(key, vocabularies) {
    const letters = [...key];
    if (letters.length < _TYPO_MIN_LETTERS || !_LETTERS_ONLY_RE.test(key) || _KNOWN_WORDS.has(key)) return key;
    // A swap keeps the length, so a word that is longer than every chat word cannot become one.
    if (vocabularies.every(vocabulary => letters.length > vocabulary.longestJoined)) return key;
    if (vocabularies.some(vocabulary => vocabulary.words.has(key))) return key;
    for (let index = 0; index < letters.length - 1; index += 1) {
        if (letters[index] === letters[index + 1]) continue;
        const swapped = [...letters.slice(0, index), letters[index + 1], letters[index], ...letters.slice(index + 2)].join('');
        if (vocabularies.some(vocabulary => vocabulary.words.has(swapped))) return swapped;
    }
    return key;
}

function isLaughter(word) {
    return _LAUGHTER_RE.test(_caseFold(String(word ?? '')).normalize('NFC'));
}

function _isChatterWord(word, vocabularies, laughter) {
    if (_DIGITS_RE.test(word) || (laughter && isLaughter(word))) return true;
    const folded = _fold(word);
    const key = folded.replace(_LONG_RUN_RE, '$1$1');
    const shortened = !_KNOWN_WORDS.has(folded) && _isStretched(folded) ? _shortKey(folded) : null;
    for (const vocabulary of vocabularies) {
        if (vocabulary.phrases.has(key) || (shortened !== null && vocabulary.shortWords.has(shortened))) return true;
    }
    return _UNSPACED_SCRIPT_RE.test(word) && _splitsIntoChatter(word, vocabularies, laughter);
}

// Whether text written without spaces is made only of chat words and, optionally, laughter.
function _splitsIntoChatter(text, vocabularies, laughter) {
    const chars = [..._caseFold(text).normalize('NFC')];
    if (chars.length > _MAX_UNSPACED_LENGTH) return false;
    // Accent folding can shorten text, so a piece may be longer than its folded entry.
    const longestPiece = 2 * Math.max(...vocabularies.map(vocabulary => vocabulary.longestJoined));
    const reachable = [true, ...new Array(chars.length).fill(false)];
    for (let start = 0; start < chars.length; start += 1) {
        if (!reachable[start]) continue;
        for (let end = start + 1; end <= Math.min(chars.length, start + longestPiece); end += 1) {
            const piece = chars.slice(start, end).join('');
            const key = _key(piece);
            if (vocabularies.some(vocabulary => vocabulary.joined.has(key)) || (laughter && isLaughter(piece))) {
                reachable[end] = true;
            }
        }
    }
    return reachable[chars.length];
}

// Returns each word of the text as [word, covered]. `builtin` uses the shared vocabulary and
// laughter patterns; `custom` adds a rule's own skip words. Numbers always count as covered.
// Returns each word with whether it is covered as chatter. builtin uses the shared vocabulary and
// laughter patterns, custom adds a rule's own skip words, and typos also accepts a chat word with two
// neighbouring letters swapped ("thnaks"). Numbers always count as covered.
function chatterCoverage(text, { builtin = true, custom = [], typos = false } = {}) {
    const vocabularies = [...(builtin ? [BUILTIN_VOCABULARY] : []), ...(custom.length ? [customVocabulary(custom)] : [])];
    const cleaned = String(text ?? '').replace(_SHORTCODE_RE, ' ').replace(_EMOTICON_RE, ' ');
    const words = splitWords(cleaned);
    if (!vocabularies.length) return words.map(word => [word, false]);
    let keys = words.map(_key);
    if (typos) keys = keys.map(key => _correctedKey(key, vocabularies));
    const longestPhrase = Math.max(...vocabularies.map(vocabulary => vocabulary.longestPhrase));
    const covered = new Array(words.length).fill(false);
    let index = 0;
    while (index < words.length) {
        let size = 0;
        for (let length = Math.min(longestPhrase, words.length - index); length > 1; length -= 1) {
            const phrase = keys.slice(index, index + length).join(' ');
            if (vocabularies.some(vocabulary => vocabulary.phrases.has(phrase))) {
                size = length;
                break;
            }
        }
        if (!size && (_isChatterWord(words[index], vocabularies, builtin)
            || (typos && vocabularies.some(vocabulary => vocabulary.phrases.has(keys[index]))))) size = 1;
        for (let offset = 0; offset < size; offset += 1) covered[index + offset] = true;
        index += Math.max(size, 1);
    }
    return words.map((word, position) => [word, covered[position]]);
}

module.exports = {
    chatterCoverage,
    customVocabulary,
    isLaughter,
    splitWords
};
