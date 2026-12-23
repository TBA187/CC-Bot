// Language registry, provider code mapping, and lightweight language detection.
'use strict';

class LanguageInfo {
    constructor(code, name, aliases = [], options = {}) {
        this.code = code;
        this.name = name;
        this.aliases = aliases;
        this.azureCode = options.azureCode ?? null;
        this.deeplTarget = options.deeplTarget ?? null;
        this.deeplSource = options.deeplSource ?? null;
        this.appsScriptCode = options.appsScriptCode ?? null;
        this.mymemoryCode = options.mymemoryCode ?? null;
    }
}

class LanguageHint {
    constructor(code, confidence) {
        this.code = code;
        this.confidence = confidence;
    }
}

const LANGUAGES = {
    en: new LanguageInfo('en', 'English', ['eng', 'en-us', 'en-gb', 'american', 'british'], { deeplTarget: 'EN-US', deeplSource: 'EN' }),
    es: new LanguageInfo('es', 'Spanish', ['esp', 'spa', 'espanol', 'español', 'castellano', 'es-es', 'es-419', 'es-mx', 'latam'], { deeplTarget: 'ES', deeplSource: 'ES' }),
    pt: new LanguageInfo('pt', 'Portuguese', ['por', 'pt-br', 'pt-pt', 'portugues', 'português', 'brazilian', 'brasil'], { deeplTarget: 'PT-BR', deeplSource: 'PT' }),
    fr: new LanguageInfo('fr', 'French', ['fra', 'fre', 'francais', 'français', 'fr-fr', 'fr-ca'], { deeplTarget: 'FR', deeplSource: 'FR' }),
    de: new LanguageInfo('de', 'German', ['deu', 'ger', 'deutsch', 'de-de', 'de-ch'], { deeplTarget: 'DE', deeplSource: 'DE' }),
    it: new LanguageInfo('it', 'Italian', ['ita', 'italiano'], { deeplTarget: 'IT', deeplSource: 'IT' }),
    nl: new LanguageInfo('nl', 'Dutch', ['nld', 'dut', 'nederlands', 'flemish'], { deeplTarget: 'NL', deeplSource: 'NL' }),
    pl: new LanguageInfo('pl', 'Polish', ['pol', 'polski'], { deeplTarget: 'PL', deeplSource: 'PL' }),
    ru: new LanguageInfo('ru', 'Russian', ['rus', 'русский'], { deeplTarget: 'RU', deeplSource: 'RU' }),
    uk: new LanguageInfo('uk', 'Ukrainian', ['ukr', 'українська'], { deeplTarget: 'UK', deeplSource: 'UK' }),
    tr: new LanguageInfo('tr', 'Turkish', ['tur', 'turkce', 'türkçe'], { deeplTarget: 'TR', deeplSource: 'TR' }),
    ar: new LanguageInfo('ar', 'Arabic', ['ara', 'العربية'], { deeplTarget: 'AR', deeplSource: 'AR' }),
    hi: new LanguageInfo('hi', 'Hindi', ['hin', 'हिन्दी'], { deeplTarget: 'HI', deeplSource: 'HI' }),
    ja: new LanguageInfo('ja', 'Japanese', ['jpn', 'jp', 'nihongo', '日本語'], { deeplTarget: 'JA', deeplSource: 'JA' }),
    ko: new LanguageInfo('ko', 'Korean', ['kor', 'kr', 'hangul', '한국어'], { deeplTarget: 'KO', deeplSource: 'KO' }),
    zh: new LanguageInfo('zh', 'Chinese (Simplified)', ['zho', 'chi', 'cn', 'zh-cn', 'zh-hans', 'mandarin', 'chinese', 'simplified chinese', '中文', '简体中文'], {
        azureCode: 'zh-Hans',
        deeplTarget: 'ZH-HANS',
        deeplSource: 'ZH',
        appsScriptCode: 'zh-CN',
        mymemoryCode: 'zh-CN'
    }),
    'zh-tw': new LanguageInfo('zh-tw', 'Chinese (Traditional)', ['zh-hant', 'tw', 'hk', 'traditional chinese', 'taiwanese', '繁體中文'], {
        azureCode: 'zh-Hant',
        deeplTarget: 'ZH-HANT',
        deeplSource: 'ZH',
        appsScriptCode: 'zh-TW',
        mymemoryCode: 'zh-TW'
    }),
    vi: new LanguageInfo('vi', 'Vietnamese', ['vie', 'vn', 'tieng viet', 'tiếng việt'], { deeplTarget: 'VI', deeplSource: 'VI' }),
    id: new LanguageInfo('id', 'Indonesian', ['ind', 'bahasa indonesia'], { deeplTarget: 'ID', deeplSource: 'ID' }),
    tl: new LanguageInfo('tl', 'Filipino', ['fil', 'tgl', 'tagalog', 'filipino'], { azureCode: 'fil', deeplTarget: 'TL', deeplSource: 'TL', appsScriptCode: 'tl', mymemoryCode: 'tl' }),
    th: new LanguageInfo('th', 'Thai', ['tha', 'ไทย'], { deeplTarget: 'TH', deeplSource: 'TH' }),
    ms: new LanguageInfo('ms', 'Malay', ['msa', 'may', 'bahasa melayu'], { deeplTarget: 'MS', deeplSource: 'MS' }),
    sq: new LanguageInfo('sq', 'Albanian', ['sqi', 'alb', 'shqip', 'shqipe', 'kosovar'], { deeplTarget: 'SQ', deeplSource: 'SQ' }),
    sv: new LanguageInfo('sv', 'Swedish', ['swe', 'svenska'], { deeplTarget: 'SV', deeplSource: 'SV' }),
    da: new LanguageInfo('da', 'Danish', ['dan', 'dansk'], { deeplTarget: 'DA', deeplSource: 'DA' }),
    no: new LanguageInfo('no', 'Norwegian', ['nor', 'nb', 'nn', 'norsk', 'bokmal', 'bokmål'], { azureCode: 'nb', deeplTarget: 'NB', deeplSource: 'NB' }),
    fi: new LanguageInfo('fi', 'Finnish', ['fin', 'suomi'], { deeplTarget: 'FI', deeplSource: 'FI' }),
    is: new LanguageInfo('is', 'Icelandic', ['isl', 'ice', 'islenska', 'íslenska'], { deeplTarget: 'IS', deeplSource: 'IS' }),
    cs: new LanguageInfo('cs', 'Czech', ['ces', 'cze', 'cestina', 'čeština'], { deeplTarget: 'CS', deeplSource: 'CS' }),
    sk: new LanguageInfo('sk', 'Slovak', ['slk', 'slo', 'slovencina', 'slovenčina'], { deeplTarget: 'SK', deeplSource: 'SK' }),
    ro: new LanguageInfo('ro', 'Romanian', ['ron', 'rum', 'romana', 'română'], { deeplTarget: 'RO', deeplSource: 'RO' }),
    hu: new LanguageInfo('hu', 'Hungarian', ['hun', 'magyar'], { deeplTarget: 'HU', deeplSource: 'HU' }),
    el: new LanguageInfo('el', 'Greek', ['ell', 'gre', 'ellinika', 'ελληνικά'], { deeplTarget: 'EL', deeplSource: 'EL' }),
    bg: new LanguageInfo('bg', 'Bulgarian', ['bul', 'български'], { deeplTarget: 'BG', deeplSource: 'BG' }),
    hr: new LanguageInfo('hr', 'Croatian', ['hrv', 'hrvatski'], { deeplTarget: 'HR', deeplSource: 'HR' }),
    sr: new LanguageInfo('sr', 'Serbian', ['srp', 'sr-latn', 'sr-cyrl', 'srpski', 'српски'], { azureCode: 'sr-Latn', deeplTarget: 'SR', deeplSource: 'SR' }),
    bs: new LanguageInfo('bs', 'Bosnian', ['bos', 'bosanski'], { deeplTarget: 'BS', deeplSource: 'BS' }),
    sl: new LanguageInfo('sl', 'Slovenian', ['slv', 'slovene', 'slovenscina', 'slovenščina'], { deeplTarget: 'SL', deeplSource: 'SL' }),
    mk: new LanguageInfo('mk', 'Macedonian', ['mkd', 'mac', 'македонски'], { deeplTarget: 'MK', deeplSource: 'MK' }),
    lt: new LanguageInfo('lt', 'Lithuanian', ['lit', 'lietuviu', 'lietuvių'], { deeplTarget: 'LT', deeplSource: 'LT' }),
    lv: new LanguageInfo('lv', 'Latvian', ['lav', 'latviesu', 'latviešu'], { deeplTarget: 'LV', deeplSource: 'LV' }),
    et: new LanguageInfo('et', 'Estonian', ['est', 'eesti'], { deeplTarget: 'ET', deeplSource: 'ET' }),
    be: new LanguageInfo('be', 'Belarusian', ['bel', 'беларуская'], { deeplTarget: 'BE', deeplSource: 'BE' }),
    he: new LanguageInfo('he', 'Hebrew', ['heb', 'iw', 'עברית'], { deeplTarget: 'HE', deeplSource: 'HE' }),
    fa: new LanguageInfo('fa', 'Persian', ['fas', 'per', 'farsi', 'فارسی'], { deeplTarget: 'FA', deeplSource: 'FA' }),
    ur: new LanguageInfo('ur', 'Urdu', ['urd', 'اردو'], { deeplTarget: 'UR', deeplSource: 'UR' }),
    bn: new LanguageInfo('bn', 'Bengali', ['ben', 'bangla', 'বাংলা'], { deeplTarget: 'BN', deeplSource: 'BN' }),
    pa: new LanguageInfo('pa', 'Punjabi', ['pan', 'ਪੰਜਾਬੀ'], { deeplTarget: 'PA', deeplSource: 'PA' }),
    gu: new LanguageInfo('gu', 'Gujarati', ['guj', 'ગુજરાતી'], { deeplTarget: 'GU', deeplSource: 'GU' }),
    mr: new LanguageInfo('mr', 'Marathi', ['mar', 'मराठी'], { deeplTarget: 'MR', deeplSource: 'MR' }),
    ta: new LanguageInfo('ta', 'Tamil', ['tam', 'தமிழ்'], { deeplTarget: 'TA', deeplSource: 'TA' }),
    te: new LanguageInfo('te', 'Telugu', ['tel', 'తెలుగు'], { deeplTarget: 'TE', deeplSource: 'TE' }),
    kn: new LanguageInfo('kn', 'Kannada', ['kan', 'ಕನ್ನಡ']),
    ml: new LanguageInfo('ml', 'Malayalam', ['mal', 'മലയാളം'], { deeplTarget: 'ML', deeplSource: 'ML' }),
    si: new LanguageInfo('si', 'Sinhala', ['sin', 'sinhalese', 'සිංහල']),
    ne: new LanguageInfo('ne', 'Nepali', ['nep', 'नेपाली'], { deeplTarget: 'NE', deeplSource: 'NE' }),
    my: new LanguageInfo('my', 'Burmese', ['mya', 'bur', 'myanmar', 'မြန်မာ'], { deeplTarget: 'MY', deeplSource: 'MY' }),
    km: new LanguageInfo('km', 'Khmer', ['khm', 'cambodian', 'ខ្មែរ']),
    lo: new LanguageInfo('lo', 'Lao', ['lao', 'laotian', 'ລາວ']),
    mn: new LanguageInfo('mn', 'Mongolian', ['mon', 'mn-cyrl', 'монгол'], { azureCode: 'mn-Cyrl', deeplTarget: 'MN', deeplSource: 'MN' }),
    ka: new LanguageInfo('ka', 'Georgian', ['kat', 'geo', 'ქართული'], { deeplTarget: 'KA', deeplSource: 'KA' }),
    hy: new LanguageInfo('hy', 'Armenian', ['hye', 'arm', 'հայերեն'], { deeplTarget: 'HY', deeplSource: 'HY' }),
    az: new LanguageInfo('az', 'Azerbaijani', ['aze', 'azeri', 'azərbaycan'], { deeplTarget: 'AZ', deeplSource: 'AZ' }),
    kk: new LanguageInfo('kk', 'Kazakh', ['kaz', 'қазақ'], { deeplTarget: 'KK', deeplSource: 'KK' }),
    uz: new LanguageInfo('uz', 'Uzbek', ['uzb', 'o\'zbek', 'ozbek'], { deeplTarget: 'UZ', deeplSource: 'UZ' }),
    af: new LanguageInfo('af', 'Afrikaans', ['afr'], { deeplTarget: 'AF', deeplSource: 'AF' }),
    sw: new LanguageInfo('sw', 'Swahili', ['swa', 'kiswahili'], { deeplTarget: 'SW', deeplSource: 'SW' }),
    am: new LanguageInfo('am', 'Amharic', ['amh', 'አማርኛ']),
    so: new LanguageInfo('so', 'Somali', ['som', 'soomaali'])
};

const POPULAR_LANGUAGE_CODES = [
    'en', 'es', 'pt', 'fr', 'de', 'it', 'nl', 'pl', 'ru', 'uk',
    'tr', 'ar', 'hi', 'ja', 'ko', 'zh', 'vi', 'id', 'tl', 'th',
    'sq', 'ro', 'sv', 'el', 'fa'
];

const AUTO_LANGUAGE_CODE = 'auto';
const AUTO_LANGUAGE_LABEL = 'Auto-Detect (auto)';
const _AUTO_ALIASES = new Set(['auto', 'auto-detect', 'autodetect', 'automatic', 'detect']);
const _BCP47_TAG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;

// Additional ISO language names outside the selectable rule registry for provider-detected labels.
const EXTRA_LANGUAGE_NAMES = {
    as: 'Assamese',
    bo: 'Tibetan',
    ca: 'Catalan',
    ceb: 'Cebuano',
    co: 'Corsican',
    cy: 'Welsh',
    eo: 'Esperanto',
    eu: 'Basque',
    fj: 'Fijian',
    fy: 'Frisian',
    ga: 'Irish',
    gd: 'Scottish Gaelic',
    gl: 'Galician',
    ha: 'Hausa',
    haw: 'Hawaiian',
    ht: 'Haitian Creole',
    ig: 'Igbo',
    jv: 'Javanese',
    ku: 'Kurdish',
    ky: 'Kyrgyz',
    la: 'Latin',
    lb: 'Luxembourgish',
    mg: 'Malagasy',
    mi: 'Maori',
    mt: 'Maltese',
    ny: 'Chichewa',
    or: 'Odia',
    ps: 'Pashto',
    rw: 'Kinyarwanda',
    sd: 'Sindhi',
    sm: 'Samoan',
    sn: 'Shona',
    st: 'Sesotho',
    su: 'Sundanese',
    tg: 'Tajik',
    tk: 'Turkmen',
    to: 'Tongan',
    tt: 'Tatar',
    ug: 'Uyghur',
    xh: 'Xhosa',
    yi: 'Yiddish',
    yo: 'Yoruba',
    zu: 'Zulu'
};

const _COMBINING_MARK_RE = /\p{M}/u;
const _COMBINING_CLASS_CACHE = new Map();

// Full case folding for sharp s and final sigma, which toLowerCase() leaves unfolded.
function _caseFold(text) {
    return text.toLowerCase().replaceAll('\u00df', 'ss').replaceAll('\u03c2', '\u03c3');
}

// Canonical ordering moves a mark past U+0334 (class 1) or U+0301 (class 230) only when the mark
// has a nonzero combining class, so spacing vowel signs in Indic and other scripts are kept.
function _hasCombiningClass(ch) {
    let result = _COMBINING_CLASS_CACHE.get(ch);
    if (result === undefined) {
        const beforeLow = `a${ch}\u0334`;
        const afterHigh = `a\u0301${ch}`;
        result = beforeLow.normalize('NFD') !== beforeLow || afterHigh.normalize('NFD') !== afterHigh;
        _COMBINING_CLASS_CACHE.set(ch, result);
    }
    return result;
}

function _foldKey(value) {
    const decomposed = _caseFold(String(value || '').trim()).normalize('NFKD');
    let folded = '';
    for (const ch of decomposed) {
        if (!_COMBINING_MARK_RE.test(ch) || !_hasCombiningClass(ch)) folded += ch;
    }
    return folded;
}

const _ALIAS_MAP = Object.create(null);
for (const [code, info] of Object.entries(LANGUAGES)) {
    _ALIAS_MAP[code] = code;
    _ALIAS_MAP[_foldKey(info.name)] = code;
    for (const alias of info.aliases) {
        _ALIAS_MAP[_foldKey(alias)] = code;
    }
}
// Alternate ISO tags returned by providers for Norwegian, Filipino, and Hebrew.
_ALIAS_MAP.nb = 'no';
_ALIAS_MAP.nn = 'no';
_ALIAS_MAP.fil = 'tl';
_ALIAS_MAP.iw = 'he';
const _EXTRA_NAME_CODES = Object.create(null);
for (const [code, name] of Object.entries(EXTRA_LANGUAGE_NAMES)) {
    _EXTRA_NAME_CODES[_foldKey(name)] = code;
}
// Google's older tag for Javanese.
const _LEGACY_DETECTED_CODES = { jw: 'jv' };
const _LANGUAGE_LIST_SPLIT_RE = /[,;\n]+/u;

function normalizeLanguageCode(value) {
    const key = _foldKey(value);
    if (!key) {
        return null;
    }
    if (key in _ALIAS_MAP) {
        return _ALIAS_MAP[key];
    }
    const base = key.split('-')[0].split('_')[0];
    return base in _ALIAS_MAP ? _ALIAS_MAP[base] : null;
}

function normalizeDetectedLanguage(value) {
    const canonical = normalizeLanguageCode(value);
    if (canonical) {
        return canonical;
    }
    const raw = String(value || '').trim().toLowerCase().replace(/_/g, '-');
    if (!raw || !_BCP47_TAG_RE.test(raw)) {
        return null;
    }
    const base = raw.split('-')[0];
    return Object.hasOwn(EXTRA_LANGUAGE_NAMES, base) ? base : raw;
}

// Normalizes a rule language, or a language only providers report (such as Javanese), to its code.
function normalizeKnownLanguage(value) {
    const canonical = normalizeLanguageCode(value);
    if (canonical) {
        return canonical;
    }
    const key = _foldKey(value);
    if (key in _EXTRA_NAME_CODES) {
        return _EXTRA_NAME_CODES[key];
    }
    const detected = normalizeDetectedLanguage(_LEGACY_DETECTED_CODES[key] ?? key);
    return detected && Object.hasOwn(EXTRA_LANGUAGE_NAMES, detected) ? detected : null;
}

// Whether a detected language, including a legacy provider tag such as jw, is an ignored code.
function matchesIgnoredLanguage(detected, code) {
    const raw = String(detected ?? '').trim().toLowerCase();
    return sameLanguageFamily(_LEGACY_DETECTED_CODES[raw] ?? raw, code);
}

// Splits a comma-separated list of language names or codes into { codes, unknown }.
function parseLanguageList(text) {
    const codes = [];
    const unknown = [];
    for (const part of String(text ?? '').split(_LANGUAGE_LIST_SPLIT_RE)) {
        const entry = part.trim();
        if (!entry) continue;
        const code = normalizeKnownLanguage(entry);
        if (code === null) {
            unknown.push(entry);
        } else if (!codes.includes(code)) {
            codes.push(code);
        }
    }
    return { codes, unknown };
}

function normalizeRuleLanguage(value, { allowAuto = false } = {}) {
    if (allowAuto && _AUTO_ALIASES.has(_foldKey(value))) {
        return AUTO_LANGUAGE_CODE;
    }
    return normalizeLanguageCode(value);
}

function languageLabel(code) {
    if (_AUTO_ALIASES.has(_foldKey(code))) {
        return AUTO_LANGUAGE_LABEL;
    }
    const canonical = normalizeLanguageCode(code);
    if (canonical && Object.hasOwn(LANGUAGES, canonical)) {
        return `${LANGUAGES[canonical].name} (${canonical})`;
    }
    const detected = normalizeDetectedLanguage(code);
    if (detected && Object.hasOwn(EXTRA_LANGUAGE_NAMES, detected)) {
        return `${EXTRA_LANGUAGE_NAMES[detected]} (${detected})`;
    }
    const raw = String(code || '').trim();
    return raw || 'Unknown';
}

function languageChoices(query, { limit = 25, includeAuto = false } = {}) {
    const needle = _foldKey(query);
    const popular = new Set(POPULAR_LANGUAGE_CODES);
    const ordered = POPULAR_LANGUAGE_CODES.map(code => LANGUAGES[code]).concat(
        Object.entries(LANGUAGES).filter(([code]) => !popular.has(code)).map(([, info]) => info)
    );
    if (!needle) {
        const entries = ordered.map(info => [`${info.name} (${info.code})`, info.code]);
        if (includeAuto) {
            entries.unshift([AUTO_LANGUAGE_LABEL, AUTO_LANGUAGE_CODE]);
        }
        return entries.slice(0, limit);
    }

    const scored = [];
    if (includeAuto) {
        const foldedAuto = _foldKey(AUTO_LANGUAGE_LABEL);
        if (_AUTO_ALIASES.has(needle) || foldedAuto === needle) {
            scored.push([-1, -1, AUTO_LANGUAGE_LABEL, AUTO_LANGUAGE_CODE]);
        } else if (AUTO_LANGUAGE_CODE.startsWith(needle) || 'auto-detect'.startsWith(needle) || [..._AUTO_ALIASES].some(alias => alias.startsWith(needle))) {
            scored.push([0, -1, AUTO_LANGUAGE_LABEL, AUTO_LANGUAGE_CODE]);
        } else if (foldedAuto.includes(needle) || [..._AUTO_ALIASES].some(alias => alias.includes(needle))) {
            scored.push([2, -1, AUTO_LANGUAGE_LABEL, AUTO_LANGUAGE_CODE]);
        }
    }

    for (let index = 0; index < ordered.length; index++) {
        const info = ordered[index];
        const foldedName = _foldKey(info.name);
        const foldedAliases = info.aliases.map(alias => _foldKey(alias));
        let rank;
        if (info.code === needle || foldedName === needle) {
            rank = 0;
        } else if (info.code.startsWith(needle) || foldedName.startsWith(needle)) {
            rank = 1;
        } else if (foldedAliases.includes(needle) || foldedAliases.some(alias => alias.startsWith(needle))) {
            rank = 2;
        } else if (foldedName.includes(needle) || foldedAliases.some(alias => alias.includes(needle))) {
            rank = 3;
        } else {
            continue;
        }
        scored.push([rank, index, `${info.name} (${info.code})`, info.code]);
    }

    scored.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    return scored.slice(0, limit).map(item => [item[2], item[3]]);
}

function providerLanguageCode(provider, code, { isSource = false } = {}) {
    const canonical = normalizeLanguageCode(code);
    if (!canonical || !Object.hasOwn(LANGUAGES, canonical)) {
        return null;
    }
    const info = LANGUAGES[canonical];
    if (provider === 'azure') {
        return info.azureCode || info.code;
    }
    if (provider === 'deepl') {
        return isSource ? info.deeplSource : info.deeplTarget;
    }
    if (provider === 'apps_script') {
        return info.appsScriptCode || info.code;
    }
    if (provider === 'mymemory') {
        return info.mymemoryCode || info.code;
    }
    return info.code;
}

const _LANGUAGE_FAMILY_GROUPS = [
    new Set(['zh', 'zh-tw']),
    new Set(['bs', 'hr', 'sr']),
    new Set(['id', 'ms']),
    // Providers often detect short Danish text as Norwegian Bokmål and the reverse.
    new Set(['da', 'no'])
];

const _COUSIN_LANGUAGE_GROUPS = [
    new Set(['da', 'no', 'sv']),
    new Set(['es', 'pt']),
    new Set(['cs', 'sk', 'pl']),
    new Set(['ru', 'uk', 'be']),
    new Set(['nl', 'af'])
];

function sameLanguageFamily(first, second) {
    const left = normalizeLanguageCode(first) || normalizeDetectedLanguage(first);
    const right = normalizeLanguageCode(second) || normalizeDetectedLanguage(second);
    if (!left || !right) {
        return false;
    }
    if (left === right) {
        return true;
    }
    for (const group of _LANGUAGE_FAMILY_GROUPS) {
        if (group.has(left) && group.has(right)) {
            return true;
        }
    }
    return false;
}

function cousinLanguageGroup(first, second) {
    if (sameLanguageFamily(first, second)) {
        return true;
    }
    const left = normalizeLanguageCode(first);
    const right = normalizeLanguageCode(second);
    if (!left || !right) {
        return false;
    }
    for (const group of _COUSIN_LANGUAGE_GROUPS) {
        if (group.has(left) && group.has(right)) {
            return true;
        }
    }
    return false;
}

const _NON_LATIN_SCRIPT_LANGUAGES = new Set([
    'ja', 'ko', 'zh', 'zh-tw', 'ru', 'uk', 'be', 'bg', 'mk', 'ar', 'fa', 'ur', 'he',
    'el', 'th', 'hi', 'bn', 'pa', 'gu', 'mr', 'ta', 'te', 'kn', 'ml', 'si', 'ne',
    'my', 'km', 'lo', 'ka', 'hy', 'am'
]);

function compatibleLanguageScript(text, language) {
    const target = normalizeLanguageCode(language);
    if (!target) {
        return false;
    }
    const cleaned = String(text || '').replace(_PLACEHOLDER_RE, ' ').trim();
    if (!cleaned) {
        return true;
    }
    const script = _scriptHint(cleaned);
    if (script === null) {
        return !_NON_LATIN_SCRIPT_LANGUAGES.has(target);
    }
    if (cousinLanguageGroup(script.code, target)) {
        return true;
    }
    if (script.code === 'ru') {
        return ['ru', 'uk', 'be', 'bg', 'mk', 'sr', 'mn', 'kk'].includes(target);
    }
    if (script.code === 'ar') {
        return ['ar', 'fa', 'ur'].includes(target);
    }
    if (script.code === 'hi') {
        return ['hi', 'mr', 'ne'].includes(target);
    }
    return false;
}

const _LETTER_RE = /\p{L}/u;
const _WORD_RE = /[\p{L}]+/gu;
const _APOSTROPHE_RE = /(?<=[\p{L}\p{N}_])['\u2019](?=[\p{L}\p{N}_])/gu;
const _PLACEHOLDER_RE = /\[\[CC\d+\]\]/gi;
const _UKRAINIAN_CHARS = new Set('єіїґЄІЇҐ');
const _BELARUSIAN_CHARS = new Set('ўЎ');

// Distinctive Latin stopwords for lightweight offline hint detection.
// Words shared across major Romance/English pairs (such as "no", "me", "come", "in", "on") are intentionally excluded.
const _LATIN_STOPWORDS = {
    en: new Set([
        'the', 'and', 'you', 'your', 'yours', 'youre', 'for', 'that', 'this', 'these', 'those',
        'with', 'without', 'have', 'has', 'had', 'are', 'was', 'were', 'been', 'being',
        'not', 'dont', 'cant', 'wont', 'didnt', 'isnt', 'arent', 'but', 'can', 'could',
        'will', 'would', 'should', 'what', 'when', 'where', 'how', 'why', 'who', 'which',
        'please', 'need', 'needs', 'needed', 'want', 'wants', 'trade', 'trading', 'ready',
        'wait', 'waiting', 'here', 'there', 'now', 'thanks', 'thank', 'hello', 'from',
        'into', 'about', 'they', 'them', 'their', 'theyre', 'just', 'im', 'ive', 'ill',
        'its', 'thats', 'whats', 'heres', 'theres', 'weve', 'our',
        'give', 'send', 'sent', 'accept', 'join', 'online', 'offline', 'almost', 'already',
        'still', 'done', 'finished', 'finish', 'minute', 'minutes', 'mins', 'second',
        'seconds', 'secs', 'hour', 'hours', 'sorry', 'yeah', 'yep', 'nope', 'sure',
        'good', 'great', 'nice', 'check', 'server', 'pokecenter', 'price', 'paid',
        'much', 'many', 'let', 'lets', 'back', 'again', 'tomorrow', 'today'
    ]),
    es: new Set([
        'el', 'la', 'los', 'las', 'una', 'uno', 'pero', 'hola', 'gracias',
        'necesito', 'quiero', 'puedo', 'puedes', 'tengo', 'estoy', 'estas', 'estás',
        'aquí', 'donde', 'dónde', 'cuando', 'cuándo', 'quien', 'quién', 'bueno',
        'vale', 'entonces', 'también', 'muchas', 'ahora', 'listo', 'espera', 'esperando',
        'cuanto', 'cuánto', 'minutos', 'conectado', 'intercambio', 'cambiar', 'ayuda'
    ]),
    pt: new Set([
        'não', 'nao', 'voce', 'você', 'uma', 'mais', 'ola', 'olá', 'obrigado',
        'obrigada', 'preciso', 'quero', 'posso', 'tenho', 'estou', 'onde',
        'quando', 'quem', 'bom', 'tudo', 'bem', 'entao', 'então', 'também',
        'muito', 'agora', 'pronto', 'esperar', 'troca', 'ajuda'
    ]),
    fr: new Set([
        'bonjour', 'merci', 'salut', 'avec', 'pour', 'dans', 'pas', 'une', 'des',
        'les', 'est', 'sont', 'mais', 'vous', 'nous', 'tout', 'quoi', 'quand',
        'comment', 'pourquoi', 'besoin', 'veux', 'peux', 'attends', 'maintenant',
        'voila', 'voilà', 'tres', 'très', 'bien', 'oui', 'aussi', 'cest', 'jai', 'nest', 'suis', 'pret', 'prêt'
    ]),
    de: new Set([
        'hallo', 'danke', 'bitte', 'und', 'nicht', 'mit', 'für', 'fur', 'das', 'der',
        'die', 'ein', 'eine', 'ich', 'du', 'wir', 'ihr', 'sie', 'ist', 'sind',
        'aber', 'wenn', 'wann', 'warum', 'wie', 'kann', 'brauche', 'warte', 'jetzt',
        'auch', 'sehr', 'gut', 'schon', 'hier', 'alles', 'bereit', 'tausch',
        'machst', 'machen', 'mache', 'macht', 'geht', 'gehts', 'hast', 'habe', 'hab',
        'habt', 'bist', 'seid', 'dir', 'mir', 'mich', 'dich', 'euch', 'uns',
        'kein', 'keine', 'keinen', 'oder', 'noch', 'immer', 'heute', 'guten',
        'abend', 'nacht', 'gerade', 'fertig', 'komm', 'komme', 'kommst',
        'kannst', 'willst', 'musst', 'soll'
    ]),
    it: new Set([
        'ciao', 'grazie', 'prego', 'per', 'con', 'che', 'non', 'una', 'sono', 'sei',
        'siamo', 'quando', 'dove', 'perche', 'perché', 'voglio', 'posso',
        'aspetta', 'adesso', 'molto', 'bene', 'tutto', 'questo', 'quello', 'anche'
    ]),
    nl: new Set([
        'hallo', 'dank', 'bedankt', 'alsjeblieft', 'met', 'voor', 'niet', 'een',
        'het', 'dat', 'dit', 'van', 'zijn', 'ben', 'heb', 'kan', 'maar', 'waar',
        'wanneer', 'waarom', 'hoe', 'wacht', 'nu', 'goed', 'alles', 'ook', 'heel'
    ]),
    pl: new Set([
        'czesc', 'cześć', 'dzieki', 'dzięki', 'prosze', 'proszę', 'nie', 'tak', 'jest',
        'mam', 'chce', 'chcę', 'moge', 'mogę', 'jak', 'kiedy', 'gdzie', 'dlaczego',
        'teraz', 'poczekaj', 'dobrze', 'bardzo', 'wszystko', 'tutaj', 'dla', 'ale'
    ]),
    tr: new Set([
        'merhaba', 'selam', 'tesekkurler', 'teşekkürler', 'lutfen', 'lütfen', 'bir',
        'ama', 've', 'icin', 'için', 'nasil', 'nasıl', 'neden', 'nerede', 'ne',
        'evet', 'hayir', 'hayır', 'bekle', 'simdi', 'şimdi', 'tamam', 'cok', 'çok', 'hazir', 'hazırım'
    ]),
    sq: new Set([
        'pershendetje', 'përshëndetje', 'faleminderit', 'lutem', 'jam', 'jeni',
        'mund', 'duhet', 'prit', 'tani', 'gati', 'shume', 'shumë', 'mire', 'mirë',
        'ku', 'kur', 'pse', 'sepse', 'edhe', 'por', 'nuk', 'jo', 'po', 'ndihme', 'ndihmë'
    ]),
    id: new Set([
        'halo', 'terima', 'kasih', 'tolong', 'yang', 'dan', 'tidak', 'bisa', 'mau',
        'saya', 'kamu', 'ada', 'untuk', 'dengan', 'dari', 'apa', 'kapan', 'dimana',
        'bagaimana', 'tunggu', 'sekarang', 'sudah', 'belum', 'baik', 'juga'
    ]),
    tl: new Set([
        'kamusta', 'kumusta', 'salamat', 'oo', 'hindi', 'ako', 'ikaw', 'tayo',
        'naman', 'lang', 'yung', 'ung', 'ang', 'mga', 'saan', 'kailan',
        'paano', 'bakit', 'hintay', 'ngayon', 'meron', 'wala', 'pwede', 'gusto'
    ]),
    ro: new Set([
        'salut', 'buna', 'bună', 'multumesc', 'mulțumesc', 'pentru', 'este', 'sunt',
        'cand', 'când', 'unde', 'vreau', 'pot', 'asteapta', 'așteaptă', 'acum',
        'bine', 'foarte', 'tot', 'aici', 'dar', 'sau'
    ]),
    da: new Set([
        'jeg', 'ikke', 'hvordan', 'hvorfor', 'hvem', 'også', 'skal', 'være', 'det', 'er', 'og', 'på',
        'har', 'med', 'hvad', 'mig', 'dig', 'meget', 'noget', 'nogen', 'efter', 'sådan', 'lige', 'tak',
        'nej', 'hej', 'nemmere', 'venligst', 'godt', 'måske', 'kun', 'lidt',
        'lad', 'os', 'teste', 'laver', 'forstår', 'forstar', 'går', 'hvornår', 'hvornar', 'hvor',
        'venter', 'kommer', 'gerne', 'mange', 'igen', 'eller', 'når', 'før', 'fra', 'hos', 'ved',
        'vores', 'jeres', 'jer', 'bliver', 'blev', 'havde', 'får', 'fik', 'gør', 'gjorde', 'siger',
        'sagde', 'tror', 'synes', 'hjælp', 'hjaelp', 'klar', 'kan', 'vil', 'må', 'du', 'vi', 'hun'
    ]),
    no: new Set([
        'jeg', 'ikke', 'hvordan', 'hvorfor', 'hvem', 'også', 'skal', 'være', 'det', 'er', 'og', 'på',
        'har', 'med', 'hva', 'meg', 'deg', 'mye', 'noe', 'noen', 'etter', 'sånn', 'takk', 'nei',
        'hei', 'kanskje', 'litt', 'bra', 'forstår', 'gjør', 'kommer', 'venter'
    ]),
    sv: new Set([
        'jag', 'och', 'inte', 'är', 'vad', 'hur', 'varför', 'tack', 'också', 'bara', 'nej', 'hej',
        'kanske', 'mycket', 'något', 'mig', 'dig', 'det', 'på', 'har', 'med', 'här',
        'förstår', 'gör', 'kommer', 'väntar', 'var', 'när', 'från', 'eller'
    ]),
    vi: new Set([
        'xin', 'chao', 'chào', 'cam', 'cảm', 'ơn', 'khong', 'không', 'duoc',
        'được', 'toi', 'tôi', 'ban', 'bạn', 'này', 'cho', 'với', 'nhưng',
        'khi', 'đâu', 'tại', 'sao', 'chờ', 'bây', 'giờ'
    ])
};

// Everyday Hindi and Urdu words as members type them in Latin letters. Only hasKnownWord reads them:
// in _LATIN_STOPWORDS they would also change language hints and Less Chatter matching. Words that are
// also English ("main", "to", "ho") or common in English chat ("bhai", "yaar") stay out.
const _ROMANIZED_HINDI_WORDS = new Set([
    'kya', 'kyu', 'kyun', 'kyon', 'kaise', 'kaisa', 'kaisi', 'kahan', 'kab', 'kaun', 'kitna', 'kitne',
    'kitni', 'hai', 'hain', 'hoon', 'tha', 'thi', 'hoga', 'hogi', 'hogaya', 'hogya', 'hua', 'hui', 'gaya',
    'gayi', 'kar', 'karo', 'karna', 'karne', 'kare', 'karu', 'karun', 'karenge', 'karega', 'karke', 'kiya',
    'raha', 'rahe', 'rahi', 'rha', 'rhe', 'rhi', 'nahi', 'nahin', 'nhi', 'mera', 'meri', 'tera', 'teri',
    'apna', 'apne', 'mujhe', 'muje', 'tujhe', 'tum', 'tumhe', 'aap', 'yeh', 'woh', 'abhi', 'aaj', 'kal',
    'phir', 'lekin', 'aur', 'bhi', 'sirf', 'bahut', 'bohot', 'thoda', 'jaldi', 'baad', 'pehle', 'paise',
    'paisa', 'chahiye', 'chaiye', 'milega', 'dena', 'dedo', 'dunga', 'lena', 'lelo', 'bata', 'batao',
    'bolo', 'dekho', 'ruko', 'matlab', 'kuch', 'koi', 'sab', 'wala', 'wale', 'wali'
]);
// Price and question words, which often make up a whole short message ("quanto custa"). Like the Hindi
// list, only hasKnownWord reads them. Accented spellings already identify a language on their own, and
// words that are English, names or game talk ("was", "cat", "mana", "cena") stay out.
const _QUESTION_WORDS = {
    es: ['cuesta', 'cuestan', 'cuantos', 'cuantas', 'precio', 'porque', 'puede'],
    pt: ['quanto', 'quanta', 'quantos', 'quantas', 'custa', 'custam', 'preco', 'qual', 'quais', 'cade'],
    fr: ['combien', 'coute', 'quel', 'quelle', 'quels', 'quelles', 'qui'],
    it: ['quanto', 'quanta', 'quanti', 'costa', 'costano', 'prezzo', 'cosa', 'quale'],
    de: ['viel', 'viele', 'wieviel', 'kostet', 'kosten', 'preis', 'wer', 'welche', 'welcher', 'welches'],
    nl: ['hoeveel', 'kost', 'kosten', 'prijs', 'wie', 'welke'],
    pl: ['ile', 'kosztuje', 'kto', 'ktory'],
    cs: ['kolik', 'stoji', 'kde', 'kdo', 'kdy'],
    hr: ['koliko', 'kosta', 'gdje', 'gde', 'kada', 'zasto'],
    hu: ['mennyi', 'mennyibe', 'kerul', 'mikor'],
    ro: ['cati', 'cate', 'costa'],
    tr: ['kac', 'fiyat', 'kadar', 'nekadar', 'hangi'],
    sq: ['sa', 'kushton', 'cmimi'],
    id: ['berapa', 'harga', 'siapa', 'gimana', 'kenapa'],
    tl: ['magkano', 'presyo', 'sino'],
    vi: ['nhieu'],
    da: ['koster', 'pris', 'prisen'],
    no: ['koster', 'pris', 'prisen', 'hvor', 'mye'],
    sv: ['kostar', 'pris', 'priset', 'hur', 'mycket'],
    fi: ['paljonko', 'maksaa', 'milloin', 'kuka', 'hinta']
};
// Stopwords of other languages that are also English words or chat shorthand, so they identify nothing.
const _ENGLISH_LOOKALIKES = new Set([
    'ada', 'ale', 'ama', 'ban', 'ben', 'bra', 'cam', 'chao', 'comment', 'con', 'dan', 'dank', 'dat', 'die',
    'dig', 'er', 'est', 'fur', 'gusto', 'gut', 'halo', 'hast', 'heel', 'hindi', 'hoe', 'hun', 'jag', 'jam',
    'jest', 'jo', 'lad', 'lang', 'les', 'mam', 'mange', 'med', 'meg', 'met', 'mire', 'mit', 'ne', 'non',
    'nu', 'og', 'oo', 'os', 'pas', 'per', 'po', 'pot', 'pour', 'tack', 'tot', 'tout', 'uno', 'van', 'var'
]);
// [language, its everyday words that are not also English], built once because the lists never change.
const _KNOWN_WORDS_BY_LANGUAGE = [
    ...Object.entries(_LATIN_STOPWORDS),
    ...Object.entries(_QUESTION_WORDS),
    ['hi', _ROMANIZED_HINDI_WORDS],
    ['ur', _ROMANIZED_HINDI_WORDS]
].map(([language, words]) => [language, new Set([...words].filter(word =>
    !_ENGLISH_LOOKALIKES.has(word) && !_LATIN_STOPWORDS.en.has(word)))]);

const _VIETNAMESE_TONE_CHARS = new Set([...'ơưƠƯ', ...Array.from({ length: 0x1EFA - 0x1EA0 }, (_, index) => String.fromCodePoint(0x1EA0 + index))]);

const _CHAR_HINTS = [
    ['es', new Set('ñÑ¿¡'), 2.5],
    ['pt', new Set('ãõÃÕ'), 2.5],
    ['de', new Set('ß'), 2.5],
    ['tr', new Set('ğĞşŞıİ'), 2.5],
    ['pl', new Set('ąćęłńśźżĄĆĘŁŃŚŹŻ'), 2.5],
    ['ro', new Set('ăĂșȘțȚ'), 2.5],
    ['cs', new Set('ěščřžůĚŠČŘŽŮ'), 2.5],
    ['hu', new Set('őűŐŰ'), 2.5],
    ['sq', new Set('ëË'), 1.5],
    ['da', new Set('æøÆØ'), 2.5],
    ['no', new Set('æøÆØ'), 2.5],
    ['da', new Set('åÅ'), 1.0],
    ['no', new Set('åÅ'), 1.0],
    ['sv', new Set('åÅ'), 1.0],
    ['vi', _VIETNAMESE_TONE_CHARS, 2.5],
    ['vi', new Set('đĐ'), 1.5]
];

function _scriptHint(text) {
    const counts = {
        ko: 0, ja_kana: 0, zh_han: 0, cyrillic: 0,
        ar: 0, el: 0, th: 0, hi: 0, he: 0,
        bn: 0, ta: 0, te: 0, gu: 0, kn: 0, ml: 0, pa: 0, si: 0,
        my: 0, km: 0, lo: 0, ka: 0, hy: 0, am: 0, latin: 0
    };
    let ukMarkers = 0;
    let beMarkers = 0;
    for (const ch of text) {
        if (!_LETTER_RE.test(ch)) {
            continue;
        }
        const code = ch.codePointAt(0);
        if ((code >= 0xAC00 && code <= 0xD7AF) || (code >= 0x1100 && code <= 0x11FF) || (code >= 0x3130 && code <= 0x318F)) {
            counts.ko += 1;
        } else if ((code >= 0x3040 && code <= 0x30FF) || (code >= 0x31F0 && code <= 0x31FF)) {
            counts.ja_kana += 1;
        } else if ((code >= 0x4E00 && code <= 0x9FFF) || (code >= 0x3400 && code <= 0x4DBF)) {
            counts.zh_han += 1;
        } else if (code >= 0x0400 && code <= 0x04FF) {
            counts.cyrillic += 1;
            if (_UKRAINIAN_CHARS.has(ch)) {
                ukMarkers += 1;
            } else if (_BELARUSIAN_CHARS.has(ch)) {
                beMarkers += 1;
            }
        } else if ((code >= 0x0600 && code <= 0x06FF) || (code >= 0x0750 && code <= 0x077F)) {
            counts.ar += 1;
        } else if (code >= 0x0370 && code <= 0x03FF) {
            counts.el += 1;
        } else if (code >= 0x0E00 && code <= 0x0E7F) {
            counts.th += 1;
        } else if (code >= 0x0900 && code <= 0x097F) {
            counts.hi += 1;
        } else if (code >= 0x0980 && code <= 0x09FF) {
            counts.bn += 1;
        } else if (code >= 0x0A00 && code <= 0x0A7F) {
            counts.pa += 1;
        } else if (code >= 0x0A80 && code <= 0x0AFF) {
            counts.gu += 1;
        } else if (code >= 0x0B80 && code <= 0x0BFF) {
            counts.ta += 1;
        } else if (code >= 0x0C00 && code <= 0x0C7F) {
            counts.te += 1;
        } else if (code >= 0x0C80 && code <= 0x0CFF) {
            counts.kn += 1;
        } else if (code >= 0x0D00 && code <= 0x0D7F) {
            counts.ml += 1;
        } else if (code >= 0x0D80 && code <= 0x0DFF) {
            counts.si += 1;
        } else if (code >= 0x1000 && code <= 0x109F) {
            counts.my += 1;
        } else if (code >= 0x1780 && code <= 0x17FF) {
            counts.km += 1;
        } else if (code >= 0x0E80 && code <= 0x0EFF) {
            counts.lo += 1;
        } else if ((code >= 0x10A0 && code <= 0x10FF) || (code >= 0x2D00 && code <= 0x2D2F)) {
            counts.ka += 1;
        } else if (code >= 0x0530 && code <= 0x058F) {
            counts.hy += 1;
        } else if (code >= 0x1200 && code <= 0x137F) {
            counts.am += 1;
        } else if (code >= 0x0590 && code <= 0x05FF) {
            counts.he += 1;
        } else if (('A' <= ch && ch <= 'Z') || ('a' <= ch && ch <= 'z') || (code >= 0x00C0 && code <= 0x024F) || (code >= 0x1E00 && code <= 0x1EFF)) {
            counts.latin += 1;
        }
    }

    const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
    if (total === 0) {
        return null;
    }
    if (counts.ja_kana >= 2 || (counts.ja_kana >= 1 && counts.ja_kana + counts.zh_han >= counts.latin)) {
        return new LanguageHint('ja', 0.95);
    }
    if (counts.ko >= 2 && counts.ko >= counts.latin) {
        return new LanguageHint('ko', 0.95);
    }
    if (counts.zh_han >= 2 && counts.zh_han >= counts.latin) {
        return new LanguageHint('zh', 0.92);
    }
    if (counts.cyrillic >= 3 && counts.cyrillic >= counts.latin) {
        if (ukMarkers > 0) {
            return new LanguageHint('uk', 0.9);
        }
        if (beMarkers > 0) {
            return new LanguageHint('be', 0.9);
        }
        return new LanguageHint('ru', 0.9);
    }
    for (const script of ['ar', 'el', 'th', 'hi', 'he', 'bn', 'ta', 'te', 'gu', 'kn', 'ml', 'pa', 'si', 'my', 'km', 'lo', 'ka', 'hy', 'am']) {
        if (counts[script] >= 3 && counts[script] >= counts.latin) {
            return new LanguageHint(script, 0.92);
        }
    }
    return null;
}

function hasLanguageSignal(text, language) {
    const target = normalizeLanguageCode(language);
    if (!target) {
        return false;
    }
    const cleaned = String(text || '').replace(_PLACEHOLDER_RE, ' ').trim();
    if (!cleaned) {
        return false;
    }
    const script = _scriptHint(cleaned);
    if (script !== null) {
        return sameLanguageFamily(script.code, target);
    }
    for (const [lang, chars] of _CHAR_HINTS) {
        if (sameLanguageFamily(lang, target) && [...cleaned].some(ch => chars.has(ch))) {
            return true;
        }
    }
    const words = new Set([...cleaned.replace(_APOSTROPHE_RE, '').matchAll(_WORD_RE)].map(match => _caseFold(match[0])));
    if (words.size === 0) {
        return false;
    }
    for (const [lang, vocab] of Object.entries(_LATIN_STOPWORDS)) {
        if (sameLanguageFamily(lang, target) && [...vocab].some(word => words.has(word))) {
            return true;
        }
    }
    return false;
}

// Whether the text contains an everyday word of the language that is not also an English word.
function hasKnownWord(text, language) {
    const words = [...String(text || '').replace(_APOSTROPHE_RE, '').matchAll(_WORD_RE)].map(([word]) => _caseFold(word));
    return _KNOWN_WORDS_BY_LANGUAGE.some(([code, known]) =>
        sameLanguageFamily(code, language) && words.some(word => known.has(word)));
}

function detectLanguageHint(text) {
    const cleaned = String(text || '').replace(_PLACEHOLDER_RE, ' ').trim();
    if (!cleaned) {
        return null;
    }
    const script = _scriptHint(cleaned);
    if (script !== null) {
        return script;
    }

    const words = [...cleaned.replace(_APOSTROPHE_RE, '').matchAll(_WORD_RE)].map(match => _caseFold(match[0]));
    if (words.length === 0) {
        return null;
    }

    const scores = {};
    for (const [lang, chars, weight] of _CHAR_HINTS) {
        if ([...cleaned].some(ch => chars.has(ch))) {
            scores[lang] = (scores[lang] ?? 0.0) + weight;
        }
    }

    for (const word of words) {
        for (const [lang, vocab] of Object.entries(_LATIN_STOPWORDS)) {
            if (vocab.has(word)) {
                scores[lang] = (scores[lang] ?? 0.0) + 1.0;
            }
        }
    }

    if (Object.keys(scores).length === 0) {
        return null;
    }

    const ranked = Object.entries(scores).sort((left, right) => right[1] - left[1]);
    const [bestLang, bestScore] = ranked[0];
    const secondScore = ranked.length > 1 ? ranked[1][1] : 0.0;
    const margin = bestScore - secondScore;

    if (bestScore >= 2.5 && margin >= 1.5) {
        return new LanguageHint(bestLang, Math.min(0.95, 0.68 + 0.06 * bestScore));
    }
    if (bestScore >= 2.0 && margin >= 1.5 && words.length >= 2) {
        return new LanguageHint(bestLang, Math.min(0.9, 0.68 + 0.06 * bestScore));
    }
    if (bestScore >= 1.0 && secondScore === 0.0) {
        return new LanguageHint(bestLang, 0.72);
    }
    return null;
}

module.exports = {
    LANGUAGES,
    POPULAR_LANGUAGE_CODES,
    AUTO_LANGUAGE_CODE,
    AUTO_LANGUAGE_LABEL,
    EXTRA_LANGUAGE_NAMES,
    normalizeLanguageCode,
    normalizeDetectedLanguage,
    normalizeKnownLanguage,
    matchesIgnoredLanguage,
    parseLanguageList,
    normalizeRuleLanguage,
    languageLabel,
    languageChoices,
    providerLanguageCode,
    sameLanguageFamily,
    cousinLanguageGroup,
    compatibleLanguageScript,
    hasLanguageSignal,
    hasKnownWord,
    detectLanguageHint,
    LanguageInfo,
    LanguageHint,
    _LATIN_STOPWORDS,
    _caseFold,
    _foldKey
};
