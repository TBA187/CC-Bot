// Multi-provider translation clients, fallback routing, quota guards, and usage accounting.
'use strict';

const { FailureStreak } = require('../../utils/failureStreak.js');
const { readResponseBuffer } = require('../../utils/readResponseBuffer.js');
const {
    detectLanguageHint,
    normalizeDetectedLanguage,
    normalizeLanguageCode,
    providerLanguageCode,
    sameLanguageFamily
} = require('./languages.js');
const { normalizeCacheText } = require('./store.js');
const { maskProfanity } = require('./profanity.js');

const DEFAULT_PROVIDER_ORDER = ['azure', 'apps_script', 'mymemory', 'deepl'];
const DEFAULT_PROVIDER_MODE = 'auto';
const DEEPL_USAGE_CACHE_SECONDS = 300;
const MAX_REMEMBERED_DETECTIONS = 500;
// While a provider does not answer, every message would wait for its time limit first. After this many unanswered
// requests in a row, the provider is left out for a minute.
const UNANSWERED_REQUEST_LIMIT = 2;
const UNANSWERED_PAUSE_MS = 60_000;
// Google Apps Script and MyMemory report no detected language of their own, so with the free language check
// they translate from the language Azure detected, like the providers that detect it themselves.
const NO_DETECTION_PROVIDERS = new Set(['apps_script', 'mymemory']);
const BLANK_LINES_RE = /\n(?:[^\S\n]*\n)+/gu;
const HAS_BLANK_LINE_RE = /\n(?:[^\S\n]*\n)+/u;
// Formality preferences DeepL applies where the target language supports them and ignores elsewhere.
const DEEPL_FORMALITY_VALUES = { less: 'prefer_less', prefer_less: 'prefer_less', more: 'prefer_more', prefer_more: 'prefer_more' };
const TRANSLATION_OUTAGE_ALERT_DELAY = 300;
const MAX_RESPONSE_BYTES = 1000000;
const AUTH_COOLDOWN_MINUTES = 15;
const RESPONSE_DECODER = new TextDecoder();

const PROVIDER_DISPLAY_NAMES = {
    azure: 'Azure AI Translator',
    apps_script: 'Google Apps Script',
    mymemory: 'MyMemory',
    deepl: 'DeepL'
};
const PROVIDER_SHORT_NAMES = {
    azure: 'Azure',
    apps_script: 'Google',
    mymemory: 'MyMemory',
    deepl: 'DeepL'
};
const PROVIDER_MODE_ORDER = [
    'auto', 'smart', 'secure', 'fast', 'cheap', 'unlimited', 'azure', 'apps_script', 'mymemory', 'deepl'
];
const INDIVIDUAL_PROVIDER_MODES = new Set(['azure', 'apps_script', 'mymemory', 'deepl']);
const SECURE_PROVIDER_MODE = 'secure';
// Secure uses only providers that keep no texts. Azure Translator stores and logs no translated text; DeepL's free
// plan may keep texts to train its models, Google's Apps Script translation makes no such promise, and MyMemory adds
// texts to a public translation memory.
const PROVIDER_MODE_CHAINS = {
    smart: ['deepl', 'azure', 'apps_script', 'mymemory'],
    [SECURE_PROVIDER_MODE]: ['azure'],
    fast: ['azure', 'deepl', 'mymemory', 'apps_script'],
    cheap: ['mymemory', 'apps_script', 'azure', 'deepl'],
    unlimited: ['apps_script', 'mymemory', 'azure', 'deepl'],
    azure: ['azure', 'apps_script', 'mymemory', 'deepl'],
    apps_script: ['apps_script', 'azure', 'mymemory', 'deepl'],
    mymemory: ['mymemory', 'azure', 'apps_script', 'deepl'],
    deepl: ['deepl', 'azure', 'apps_script', 'mymemory']
};
const PROVIDER_MODE_TITLES = {
    auto: 'Auto',
    smart: 'Smart',
    secure: 'Secure',
    fast: 'Fast',
    cheap: 'Cheap',
    unlimited: 'Unlimited First',
    azure: 'Azure First',
    apps_script: 'Google First',
    mymemory: 'MyMemory First',
    deepl: 'DeepL First'
};
const PROVIDER_NAME_ALIASES = {
    azure: 'azure',
    'azure ai translator': 'azure',
    apps_script: 'apps_script',
    'apps-script': 'apps_script',
    google: 'apps_script',
    'google apps script': 'apps_script',
    mymemory: 'mymemory',
    'my memory': 'mymemory',
    deepl: 'deepl'
};
const PROVIDER_MODE_ALIASES = {
    ...PROVIDER_NAME_ALIASES,
    auto: 'auto',
    default: 'auto',
    smart: 'smart',
    secure: 'secure',
    fast: 'fast',
    cheap: 'cheap',
    unlimited: 'unlimited',
    'unlimited first': 'unlimited',
    unlimited_first: 'unlimited',
    free: 'unlimited',
    'azure first': 'azure',
    'google first': 'apps_script',
    'mymemory first': 'mymemory',
    'deepl first': 'deepl'
};
const HTML_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
    iexcl: '\u00a1', cent: '\u00a2', pound: '\u00a3', curren: '\u00a4', yen: '\u00a5',
    sect: '\u00a7', copy: '\u00a9', laquo: '\u00ab', reg: '\u00ae', deg: '\u00b0',
    plusmn: '\u00b1', sup2: '\u00b2', sup3: '\u00b3', micro: '\u00b5', para: '\u00b6',
    middot: '\u00b7', sup1: '\u00b9', raquo: '\u00bb', frac14: '\u00bc', frac12: '\u00bd',
    frac34: '\u00be', iquest: '\u00bf',
    Agrave: '\u00c0', Aacute: '\u00c1', Acirc: '\u00c2', Atilde: '\u00c3', Auml: '\u00c4',
    Aring: '\u00c5', AElig: '\u00c6', Ccedil: '\u00c7', Egrave: '\u00c8', Eacute: '\u00c9',
    Ecirc: '\u00ca', Euml: '\u00cb', Igrave: '\u00cc', Iacute: '\u00cd', Icirc: '\u00ce',
    Iuml: '\u00cf', Ntilde: '\u00d1', Ograve: '\u00d2', Oacute: '\u00d3', Ocirc: '\u00d4',
    Otilde: '\u00d5', Ouml: '\u00d6', Oslash: '\u00d8', Ugrave: '\u00d9', Uacute: '\u00da',
    Ucirc: '\u00db', Uuml: '\u00dc', Yacute: '\u00dd', szlig: '\u00df',
    agrave: '\u00e0', aacute: '\u00e1', acirc: '\u00e2', atilde: '\u00e3', auml: '\u00e4',
    aring: '\u00e5', aelig: '\u00e6', ccedil: '\u00e7', egrave: '\u00e8', eacute: '\u00e9',
    ecirc: '\u00ea', euml: '\u00eb', igrave: '\u00ec', iacute: '\u00ed', icirc: '\u00ee',
    iuml: '\u00ef', ntilde: '\u00f1', ograve: '\u00f2', oacute: '\u00f3', ocirc: '\u00f4',
    otilde: '\u00f5', ouml: '\u00f6', oslash: '\u00f8', ugrave: '\u00f9', uacute: '\u00fa',
    ucirc: '\u00fb', uuml: '\u00fc', yacute: '\u00fd', yuml: '\u00ff',
    ndash: '\u2013', mdash: '\u2014', lsquo: '\u2018', rsquo: '\u2019', sbquo: '\u201a',
    ldquo: '\u201c', rdquo: '\u201d', bdquo: '\u201e', dagger: '\u2020', Dagger: '\u2021',
    bull: '\u2022', hellip: '\u2026', prime: '\u2032', Prime: '\u2033', lsaquo: '\u2039',
    rsaquo: '\u203a', euro: '\u20ac', trade: '\u2122', larr: '\u2190', uarr: '\u2191',
    rarr: '\u2192', darr: '\u2193', harr: '\u2194', minus: '\u2212', times: '\u00d7',
    divide: '\u00f7', ne: '\u2260', le: '\u2264', ge: '\u2265'
};
const ENTITY_PATTERN = /&(#[0-9]+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/g;

function htmlUnescape(value) {
    return String(value ?? '').replace(ENTITY_PATTERN, (match, body) => {
        if (body[0] === '#') {
            const hex = body[1] === 'x' || body[1] === 'X';
            const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
            if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
                return '\ufffd';
            }
            return String.fromCodePoint(code);
        }
        return Object.hasOwn(HTML_ENTITIES, body) ? HTML_ENTITIES[body] : match;
    });
}

function charLength(text) {
    return Array.from(String(text ?? '')).length;
}

function formatCount(value) {
    return String(Math.trunc(Number(value) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function isDictionary(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeProviderName(raw) {
    const text = String(raw ?? '').trim().toLowerCase();
    return text ? PROVIDER_NAME_ALIASES[text] ?? null : null;
}

function providerChainText(order) {
    return (order || []).map(name => PROVIDER_SHORT_NAMES[name] || name).join(' \u2192 ');
}

function normalizeProviderMode(raw) {
    const text = String(raw ?? '').trim().toLowerCase();
    if (!text) return null;
    if (Object.hasOwn(PROVIDER_MODE_ALIASES, text)) return PROVIDER_MODE_ALIASES[text];
    const base = text.split('(', 1)[0].trim();
    return Object.hasOwn(PROVIDER_MODE_ALIASES, base) ? PROVIDER_MODE_ALIASES[base] : null;
}

function providerModeOrder(mode, { defaultOrder = DEFAULT_PROVIDER_ORDER } = {}) {
    const canonical = normalizeProviderMode(mode) || DEFAULT_PROVIDER_MODE;
    if (canonical === DEFAULT_PROVIDER_MODE) {
        return defaultOrder && defaultOrder.length ? [...defaultOrder] : [...DEFAULT_PROVIDER_ORDER];
    }
    const chain = PROVIDER_MODE_CHAINS[canonical];
    if (chain) return [...chain];
    return defaultOrder && defaultOrder.length ? [...defaultOrder] : [...DEFAULT_PROVIDER_ORDER];
}

function providerModeLabel(mode, { defaultOrder = DEFAULT_PROVIDER_ORDER, includeChain = true } = {}) {
    const canonical = normalizeProviderMode(mode) || DEFAULT_PROVIDER_MODE;
    const title = PROVIDER_MODE_TITLES[canonical] ?? canonical;
    if (!includeChain) return title;
    return `${title} (${providerChainText(providerModeOrder(canonical, { defaultOrder }))})`;
}

function ruleProviderMode(rule) {
    const raw = rule?.providerMode ?? rule?.provider_mode ?? null;
    return normalizeProviderMode(raw) || DEFAULT_PROVIDER_MODE;
}

function providerModeChoices(query = '', { defaultOrder = DEFAULT_PROVIDER_ORDER } = {}) {
    const needle = String(query ?? '').trim().toLowerCase();
    const choices = [];
    for (const mode of PROVIDER_MODE_ORDER) {
        const label = providerModeLabel(mode, { defaultOrder });
        if (needle) {
            const title = PROVIDER_MODE_TITLES[mode].toLowerCase();
            const chain = providerChainText(providerModeOrder(mode, { defaultOrder })).toLowerCase();
            if (!mode.includes(needle) && !title.includes(needle) && !label.toLowerCase().includes(needle)
                && !chain.includes(needle)) {
                continue;
            }
        }
        choices.push([label.slice(0, 100), mode]);
    }
    return choices;
}

function utcDayReset(now) {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

function utcMonthReset(now) {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

function parseRetryAfter(value, fallback = 120) {
    if (!value) return fallback;
    const parsed = Number(String(value).trim());
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(10, parsed);
}

function splitUtf8Chunks(text, maxBytes = 440) {
    const raw = String(text ?? '');
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return [raw];

    const chunks = [];
    let current = '';
    for (const token of raw.split(' ')) {
        const candidate = current ? `${current} ${token}`.trim() : token;
        if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
            current = candidate;
            continue;
        }
        if (current) {
            chunks.push(current);
            current = '';
        }
        if (Buffer.byteLength(token, 'utf8') <= maxBytes) {
            current = token;
        } else {
            let piece = '';
            for (const ch of token) {
                if (Buffer.byteLength(piece + ch, 'utf8') > maxBytes) {
                    if (piece) chunks.push(piece);
                    piece = ch;
                } else {
                    piece += ch;
                }
            }
            current = piece;
        }
    }
    if (current) chunks.push(current);
    return chunks.length ? chunks : [raw];
}

// The request stops at its timeout or as soon as the router closes, whichever comes first.
function timeoutSignal(seconds, signal = null) {
    const milliseconds = Math.max(1, Math.round((Number(seconds) || 0) * 1000));
    const timeout = AbortSignal.timeout(milliseconds);
    return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

async function readResponseText(response) {
    const buffer = await readResponseBuffer(response, MAX_RESPONSE_BYTES,
        () => new Error('Translation response too large'));
    return RESPONSE_DECODER.decode(buffer);
}

// Caps concurrent provider calls without discarding queued work.
class ConcurrencyLimiter {
    constructor(limit) {
        this.limit = Math.max(1, Math.trunc(Number(limit) || 1));
        this.active = 0;
        this.waiters = [];
    }

    async run(task) {
        if (this.active >= this.limit) await new Promise(resolve => this.waiters.push(resolve));
        else this.active += 1;
        try {
            return await task();
        } finally {
            const next = this.waiters.shift();
            if (next) next();
            else this.active -= 1;
        }
    }
}

class TranslationResult {
    constructor({ text, sourceLanguage, targetLanguage, provider, cached = false, detectionScore = null }) {
        this.text = text;
        this.sourceLanguage = sourceLanguage;
        this.targetLanguage = targetLanguage;
        this.provider = provider;
        this.cached = cached;
        this.detectionScore = detectionScore;
    }
}

class TranslationProviderError extends Error {
    constructor(message) {
        super(message);
        this.name = 'TranslationProviderError';
    }
}

class ProviderUnsupportedLanguageError extends TranslationProviderError {
    constructor(message) {
        super(message);
        this.name = 'ProviderUnsupportedLanguageError';
    }
}

class ProviderQuotaExceeded extends TranslationProviderError {
    constructor(message, { retryAfterSeconds = null, period = 'transient' } = {}) {
        super(message);
        this.name = 'ProviderQuotaExceeded';
        this.retryAfterSeconds = retryAfterSeconds;
        this.period = period;
    }
}

class ProviderRequestError extends TranslationProviderError {
    constructor(message, { transient = true, cooldownProvider = false, authFailure = false } = {}) {
        super(message);
        this.name = 'ProviderRequestError';
        this.transient = transient;
        this.authFailure = authFailure;
        this.cooldownProvider = cooldownProvider || authFailure;
    }
}

class AllProvidersUnavailableError extends Error {
    constructor(message) {
        super(message);
        this.name = 'AllProvidersUnavailableError';
    }
}

function copyResult(result, cached) {
    return new TranslationResult({
        text: result.text,
        sourceLanguage: result.sourceLanguage,
        targetLanguage: result.targetLanguage,
        provider: result.provider,
        cached,
        detectionScore: result.detectionScore
    });
}

class AzureTranslatorProvider {
    constructor({ apiKey = null, region = null, endpoint = 'https://api.cognitive.microsofttranslator.com',
        monthlyCharLimit = 1950000, timeoutSeconds = 8, fetchImpl = fetch, signal = null } = {}) {
        this.name = 'azure';
        this.signal = signal;
        this.apiKey = String(apiKey ?? '').trim() || null;
        this.region = String(region ?? '').trim() || null;
        this.endpoint = String(endpoint).replace(/\/+$/, '');
        this.monthlyCharLimit = Math.max(0, Math.trunc(Number(monthlyCharLimit) || 0));
        this.timeoutSeconds = Number(timeoutSeconds);
        this.fetch = fetchImpl;
    }

    get configured() {
        return Boolean(this.apiKey);
    }

    get displayName() {
        return PROVIDER_DISPLAY_NAMES.azure;
    }

    async translate(text, { targetLanguage, sourceLanguage = null, includeScore = false, profanityFilter = false } = {}) {
        const dst = providerLanguageCode(this.name, targetLanguage);
        if (!dst) throw new ProviderUnsupportedLanguageError(`Unsupported Azure target language: ${targetLanguage}`);
        const params = new URLSearchParams({ 'api-version': '3.0', to: dst });
        if (profanityFilter) {
            params.set('profanityAction', 'Marked');
            params.set('profanityMarker', 'Tag');
        }
        if (sourceLanguage) {
            const src = providerLanguageCode(this.name, sourceLanguage, { isSource: true });
            if (src) params.set('from', src);
        }
        const headers = {
            'Ocp-Apim-Subscription-Key': this.apiKey || '',
            'Content-Type': 'application/json'
        };
        if (this.region) headers['Ocp-Apim-Subscription-Region'] = this.region;

        const response = await this.fetch(`${this.endpoint}/translate?${params.toString()}`, {
            method: 'POST',
            headers,
            body: JSON.stringify([{ Text: text }]),
            signal: timeoutSignal(this.timeoutSeconds, this.signal)
        });
        const bodyText = await readResponseText(response);

        if (response.status === 401 || response.status === 403 || response.status === 429) {
            const lowered = bodyText.toLowerCase();
            if (response.status === 403 && (lowered.includes('quota') || lowered.includes('403001'))) {
                throw new ProviderQuotaExceeded('Azure monthly character quota reached.', { period: 'month' });
            }
            if (response.status === 429) {
                const retryAfter = parseRetryAfter(response.headers.get('retry-after'), 120);
                throw new ProviderQuotaExceeded('Azure rate limit reached.', { retryAfterSeconds: retryAfter });
            }
            throw new ProviderRequestError(`Azure auth/permission error (${response.status}).`,
                { transient: false, authFailure: true });
        }
        if (response.status >= 400) {
            throw new ProviderRequestError(`Azure HTTP ${response.status}.`,
                { transient: response.status >= 500, cooldownProvider: false });
        }

        let item;
        let translation;
        try {
            const payload = JSON.parse(bodyText);
            if (!Array.isArray(payload) || !payload.length || !isDictionary(payload[0])) {
                throw new Error('unexpected Azure response payload');
            }
            item = payload[0];
            const translations = item.translations;
            if (!Array.isArray(translations) || !translations.length || !isDictionary(translations[0])) {
                throw new Error('unexpected Azure translations field');
            }
            if (!Object.hasOwn(translations[0], 'text')) throw new Error('missing Azure translation text');
            translation = String(translations[0].text);
        } catch {
            throw new ProviderRequestError('Azure returned an unreadable translation response.', { transient: true });
        }

        let detectedInfo = item.detectedLanguage;
        if (!isDictionary(detectedInfo)) detectedInfo = {};
        const detected = normalizeDetectedLanguage(detectedInfo.language) || sourceLanguage;
        const rawScore = detectedInfo.score;
        const score = typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : null;
        return includeScore ? [translation, detected, score] : [translation, detected];
    }

    // Returns Azure's detected language and score; Azure does not bill characters sent to Detect.
    async detect(text) {
        const headers = {
            'Ocp-Apim-Subscription-Key': this.apiKey || '',
            'Content-Type': 'application/json'
        };
        if (this.region) headers['Ocp-Apim-Subscription-Region'] = this.region;
        const response = await this.fetch(`${this.endpoint}/detect?api-version=3.0`, {
            method: 'POST',
            headers,
            body: JSON.stringify([{ Text: text }]),
            signal: timeoutSignal(this.timeoutSeconds, this.signal)
        });
        const bodyText = await readResponseText(response);
        if (response.status >= 400) {
            throw new ProviderRequestError(`Azure detection HTTP ${response.status}.`, { transient: response.status >= 429 });
        }
        let item;
        try {
            const payload = JSON.parse(bodyText);
            item = payload[0];
            if (!isDictionary(item)) throw new Error('unexpected Azure detection payload');
        } catch {
            throw new ProviderRequestError('Azure returned an unreadable detection response.', { transient: true });
        }
        const rawScore = item.score;
        return [
            normalizeDetectedLanguage(item.language),
            typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : null
        ];
    }
}

class DeepLTranslatorProvider {
    constructor({ apiKey = null, monthlyCharLimit = 0, timeoutSeconds = 8, fetchImpl = fetch, signal = null,
        formality = '' } = {}) {
        this.name = 'deepl';
        this.signal = signal;
        this.apiKey = String(apiKey ?? '').trim() || null;
        this.formality = DEEPL_FORMALITY_VALUES[String(formality ?? '').trim().toLowerCase()] ?? '';
        this.endpoint = this.apiKey && this.apiKey.endsWith(':fx')
            ? 'https://api-free.deepl.com/v2/translate'
            : 'https://api.deepl.com/v2/translate';
        this.monthlyCharLimit = Math.max(0, Math.trunc(Number(monthlyCharLimit) || 0));
        this.timeoutSeconds = Number(timeoutSeconds);
        this.fetch = fetchImpl;
    }

    get configured() {
        return Boolean(this.apiKey);
    }

    get displayName() {
        return PROVIDER_DISPLAY_NAMES.deepl;
    }

    async translate(text, { targetLanguage, sourceLanguage = null, context = null } = {}) {
        const dst = providerLanguageCode(this.name, targetLanguage);
        if (!dst) throw new ProviderUnsupportedLanguageError(`Unsupported DeepL target language: ${targetLanguage}`);
        const payload = { text: [text], target_lang: dst };
        if (sourceLanguage) {
            const src = providerLanguageCode(this.name, sourceLanguage, { isSource: true });
            if (src) payload.source_lang = src;
        }
        // DeepL reads context only as background for the translation and does not bill its characters.
        if (context) payload.context = context;
        if (this.formality) payload.formality = this.formality;
        const headers = {
            Authorization: `DeepL-Auth-Key ${this.apiKey}`,
            'Content-Type': 'application/json'
        };

        const response = await this.fetch(this.endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: timeoutSignal(this.timeoutSeconds, this.signal)
        });
        const bodyText = await readResponseText(response);

        if (response.status === 456) {
            const period = this.monthlyCharLimit <= 0 ? 'lifetime' : 'month';
            throw new ProviderQuotaExceeded('DeepL character quota exhausted.', { period });
        }
        if (response.status === 429) {
            const retryAfter = parseRetryAfter(response.headers.get('retry-after'), 120);
            throw new ProviderQuotaExceeded('DeepL rate limit reached.', { retryAfterSeconds: retryAfter });
        }
        if (response.status === 401 || response.status === 403) {
            throw new ProviderRequestError(`DeepL auth error (${response.status}).`,
                { transient: false, authFailure: true });
        }
        if (response.status >= 400) {
            throw new ProviderRequestError(`DeepL HTTP ${response.status}.`,
                { transient: response.status >= 500, cooldownProvider: false });
        }

        let entry;
        let translatedText;
        try {
            const data = JSON.parse(bodyText);
            if (!isDictionary(data)) throw new Error('unexpected DeepL JSON payload');
            const translations = data.translations;
            if (!Array.isArray(translations) || !translations.length || !isDictionary(translations[0])) {
                throw new Error('unexpected DeepL translations field');
            }
            entry = translations[0];
            if (!Object.hasOwn(entry, 'text')) throw new Error('missing DeepL translation text');
            translatedText = String(entry.text);
        } catch {
            throw new ProviderRequestError('DeepL returned an unreadable translation response.', { transient: true });
        }

        const detected = normalizeDetectedLanguage(entry.detected_source_language) || sourceLanguage;
        return [translatedText, detected];
    }

    async fetchAccountUsage() {
        const usageUrl = `${this.endpoint.slice(0, this.endpoint.lastIndexOf('/'))}/usage`;
        const response = await this.fetch(usageUrl, {
            method: 'GET',
            headers: { Authorization: `DeepL-Auth-Key ${this.apiKey}` },
            signal: timeoutSignal(this.timeoutSeconds, this.signal)
        });
        if (response.status >= 400) {
            throw new ProviderRequestError(`DeepL usage HTTP ${response.status}.`,
                { transient: response.status >= 500 });
        }
        const bodyText = await readResponseText(response);
        let data;
        try {
            data = JSON.parse(bodyText);
        } catch {
            throw new ProviderRequestError('DeepL usage returned an unreadable response.', { transient: true });
        }
        if (!isDictionary(data)) {
            throw new ProviderRequestError('DeepL usage returned an unreadable response.', { transient: true });
        }
        const chars = Number(data.character_count);
        const limit = Number(data.character_limit);
        if (!Number.isFinite(chars) || !Number.isFinite(limit)) {
            throw new ProviderRequestError('DeepL usage returned an unreadable response.', { transient: true });
        }
        return { chars: Math.trunc(chars), limit: Math.trunc(limit) };
    }
}

class GoogleAppsScriptProvider {
    constructor({ webappUrl = null, secretToken = null, dailyCallLimit = 0, maxConcurrency = 4,
        timeoutSeconds = 8, fetchImpl = fetch, signal = null } = {}) {
        this.name = 'apps_script';
        this.signal = signal;
        this.webappUrl = String(webappUrl ?? '').trim() || null;
        this.secretToken = String(secretToken ?? '').trim() || null;
        this.dailyCallLimit = Math.max(0, Math.trunc(Number(dailyCallLimit) || 0));
        this.timeoutSeconds = Number(timeoutSeconds);
        this.fetch = fetchImpl;
        this.limiter = new ConcurrencyLimiter(Math.max(1, Math.trunc(Number(maxConcurrency) || 1)));
    }

    get configured() {
        return Boolean(this.webappUrl);
    }

    get displayName() {
        return PROVIDER_DISPLAY_NAMES.apps_script;
    }

    async translate(text, { targetLanguage, sourceLanguage = null } = {}) {
        const dst = providerLanguageCode(this.name, targetLanguage);
        if (!dst) {
            throw new ProviderUnsupportedLanguageError(`Unsupported Google Apps Script language: ${targetLanguage}`);
        }
        const src = sourceLanguage ? providerLanguageCode(this.name, sourceLanguage, { isSource: true }) : '';
        const body = { text, source: src || '', target: dst };
        if (this.secretToken) body.token = this.secretToken;

        const raw = await this.limiter.run(async () => {
            const response = await this.fetch(this.webappUrl || '', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: timeoutSignal(this.timeoutSeconds, this.signal)
            });
            const bodyText = await readResponseText(response);
            if (response.status === 429) {
                throw new ProviderQuotaExceeded('Apps Script rate limit reached.', { retryAfterSeconds: 180 });
            }
            if (response.status === 401 || response.status === 403) {
                throw new ProviderRequestError(`Apps Script auth error (${response.status}).`,
                    { transient: false, authFailure: true });
            }
            if (response.status >= 400) {
                throw new ProviderRequestError(`Apps Script HTTP ${response.status}.`,
                    { transient: response.status >= 500, cooldownProvider: false });
            }
            return bodyText;
        });

        let data;
        try {
            data = JSON.parse(raw);
        } catch {
            throw new ProviderRequestError(
                'Apps Script returned non-JSON output; verify Web App access is set to Anyone.',
                { transient: false, authFailure: true });
        }
        if (!isDictionary(data)) {
            throw new ProviderRequestError('Apps Script returned an unexpected JSON shape.', { transient: true });
        }
        if (!data.ok) {
            const message = String(data.error || 'Apps Script error');
            const lowered = message.toLowerCase();
            if (lowered.includes('in a short time')) {
                throw new ProviderQuotaExceeded(message, { retryAfterSeconds: 180 });
            }
            if (lowered.includes('too many times') || lowered.includes('quota') || lowered.includes('limit')) {
                throw new ProviderQuotaExceeded(message, { period: 'day' });
            }
            if (lowered.includes('unauthorized') || lowered.includes('token')) {
                throw new ProviderRequestError(message, { transient: false, authFailure: true });
            }
            throw new ProviderRequestError(message, { transient: true, cooldownProvider: false });
        }
        if (!Object.hasOwn(data, 'translatedText')) {
            throw new ProviderRequestError('Apps Script response omitted translatedText.', { transient: true });
        }

        let detected = sourceLanguage;
        if (!detected) {
            const hint = detectLanguageHint(text);
            if (hint !== null && hint !== undefined) detected = hint.code;
        }
        return [String(data.translatedText), detected];
    }
}

class MyMemoryProvider {
    constructor({ enabled = true, email = null, dailyCharLimit = null, timeoutSeconds = 8,
        fetchImpl = fetch, signal = null } = {}) {
        this.name = 'mymemory';
        this.signal = signal;
        this.enabled = Boolean(enabled);
        this.email = String(email ?? '').trim() || null;
        this.dailyCharLimit = dailyCharLimit === null || dailyCharLimit === undefined
            ? (this.email ? 45000 : 4500)
            : Math.max(0, Math.trunc(Number(dailyCharLimit) || 0));
        this.timeoutSeconds = Number(timeoutSeconds);
        this.fetch = fetchImpl;
    }

    get configured() {
        return this.enabled;
    }

    get displayName() {
        return PROVIDER_DISPLAY_NAMES.mymemory;
    }

    async translate(text, { targetLanguage, sourceLanguage = null, fallbackSourceLanguage = null } = {}) {
        const dst = providerLanguageCode(this.name, targetLanguage);
        if (!dst) throw new ProviderUnsupportedLanguageError(`Unsupported MyMemory target language: ${targetLanguage}`);

        let sourceKnown = true;
        let resolvedSource = sourceLanguage;
        if (!resolvedSource) {
            const hint = detectLanguageHint(text);
            if (hint !== null && hint !== undefined) resolvedSource = hint.code;
        }
        if (!resolvedSource && fallbackSourceLanguage && !sameLanguageFamily(fallbackSourceLanguage, targetLanguage)) {
            resolvedSource = fallbackSourceLanguage;
        }
        if (!resolvedSource) {
            if (sameLanguageFamily(targetLanguage, 'en')) {
                throw new ProviderUnsupportedLanguageError(
                    'MyMemory requires a known source language when translating into English.');
            }
            resolvedSource = 'en';
            sourceKnown = false;
        }
        if (sameLanguageFamily(resolvedSource, targetLanguage)) return [text, resolvedSource];

        const src = providerLanguageCode(this.name, resolvedSource, { isSource: true }) || resolvedSource;
        const chunks = splitUtf8Chunks(text, 440);
        const translatedParts = [];
        let detectedSource = sourceKnown ? resolvedSource : null;

        for (const chunk of chunks) {
            const params = new URLSearchParams({ q: chunk, langpair: `${src}|${dst}` });
            if (this.email) params.set('de', this.email);
            const response = await this.fetch(`https://api.mymemory.translated.net/get?${params.toString()}`, {
                method: 'GET',
                signal: timeoutSignal(this.timeoutSeconds, this.signal)
            });
            const bodyText = await readResponseText(response);
            if (response.status === 429) {
                throw new ProviderQuotaExceeded('MyMemory HTTP 429.', { retryAfterSeconds: 300 });
            }
            if (response.status >= 400) {
                throw new ProviderRequestError(`MyMemory HTTP ${response.status}.`,
                    { transient: response.status >= 500, cooldownProvider: false });
            }
            const data = JSON.parse(bodyText);
            if (!isDictionary(data)) {
                throw new ProviderRequestError('MyMemory returned an unreadable JSON payload.', { transient: true });
            }
            let responseStatus = 200;
            const rawStatus = data.responseStatus || 200;
            const parsedStatus = Number(rawStatus);
            if (Number.isFinite(parsedStatus)) responseStatus = Math.trunc(parsedStatus);
            const details = String(data.responseDetails || '');
            const upperDetails = details.toUpperCase();
            if (data.quotaFinished || responseStatus === 429 || upperDetails.includes('MYMEMORY WARNING')) {
                throw new ProviderQuotaExceeded(details || 'MyMemory daily quota reached.', { period: 'day' });
            }
            if (upperDetails.includes('INVALID LANGUAGE PAIR') || upperDetails.includes('TWO DISTINCT LANGUAGES')) {
                throw new ProviderUnsupportedLanguageError(details || 'MyMemory unsupported language pair.');
            }
            if (responseStatus !== 200) {
                throw new ProviderRequestError(details || `MyMemory status ${responseStatus}.`,
                    { transient: responseStatus >= 500, cooldownProvider: false });
            }

            const responseData = data.responseData;
            if (!isDictionary(responseData)) {
                throw new ProviderRequestError('MyMemory response omitted responseData.', { transient: true });
            }
            const translated = htmlUnescape(String(responseData.translatedText || ''));
            if (translated.toUpperCase().includes('MYMEMORY WARNING')) {
                throw new ProviderQuotaExceeded(translated, { period: 'day' });
            }
            translatedParts.push(translated);
            if (responseData.detectedSourceLanguage) {
                detectedSource = normalizeDetectedLanguage(responseData.detectedSourceLanguage) || detectedSource;
            }
        }

        return [translatedParts.join(' '), detectedSource];
    }
}

class TranslationRouter {
    constructor(store, { providers = {}, providerOrder = DEFAULT_PROVIDER_ORDER, alertThresholds = [80, 90, 100],
        deeplUsageTtlSeconds = DEEPL_USAGE_CACHE_SECONDS, alerts = null, abortController = null,
        detectFirst = false } = {}) {
        this.store = store;
        this.abortController = abortController;
        this.detectFirst = Boolean(detectFirst);
        this.detections = new Map();
        this.unanswered = new Map();
        this.silentUntil = new Map();
        this.providers = providers instanceof Map ? providers : new Map(Object.entries(providers));
        const normalizedOrder = [];
        for (const rawName of providerOrder || []) {
            const canonical = normalizeProviderName(rawName) || String(rawName ?? '').trim().toLowerCase();
            if (this.providers.has(canonical) && !normalizedOrder.includes(canonical)) normalizedOrder.push(canonical);
        }
        const defaultOrder = DEFAULT_PROVIDER_ORDER.filter(name => this.providers.has(name));
        this.providerOrder = normalizedOrder.length
            ? normalizedOrder
            : (defaultOrder.length ? defaultOrder : [...DEFAULT_PROVIDER_ORDER]);
        this.alertThresholds = [...new Set((alertThresholds || [])
            .map(value => Math.trunc(Number(value)))
            .filter(value => Number.isFinite(value) && value >= 1 && value <= 100))]
            .sort((left, right) => left - right);
        this.alerts = alerts;
        this.deeplUsageTtlSeconds = Math.max(0, Number(deeplUsageTtlSeconds) || 0);
        this.closed = false;
        this.inflight = new Map();
        this.deeplUsageCache = null;
        this.authAlertedProviders = new Set();
        this.outageAlerted = false;
        this.failureStreak = new FailureStreak();
    }

    reportAlert(event) {
        this.alerts?.report?.(event);
    }

    close() {
        this.closed = true;
        this.abortController?.abort();
        this.inflight.clear();
    }

    notifyCooldownCleared(providerName) {
        if (!this.authAlertedProviders.has(providerName)) return;
        this.authAlertedProviders.delete(providerName);
        this.reportAlert({ key: `translation-auth:${providerName}`, recovered: true });
    }

    reportAuthFailure(providerName) {
        if (this.authAlertedProviders.has(providerName)) return;
        this.authAlertedProviders.add(providerName);
        const displayName = PROVIDER_DISPLAY_NAMES[providerName] || providerName;
        this.reportAlert({
            key: `translation-auth:${providerName}`,
            title: `${displayName} authentication`,
            description: `${displayName} rejected requests due to an authentication or access error and is on a `
                + '15-minute cooldown. Check its credentials, region or Web App permissions.',
            delay: 0,
            recoverable: true,
            fields: []
        });
    }

    markProviderRecovered(providerName) {
        this.failureStreak.succeed('translation', '[CC LOG] Translation providers recovered');
        if (this.authAlertedProviders.has(providerName)) this.notifyCooldownCleared(providerName);
        if (this.outageAlerted) {
            this.outageAlerted = false;
            this.reportAlert({ key: 'translation-providers', recovered: true });
        }
    }

    async getAccountUsage(providerName, { useCached = false } = {}) {
        const provider = this.providers.get(providerName);
        if (typeof provider?.fetchAccountUsage !== 'function' || !provider.configured) return null;
        if (useCached && providerName === 'deepl' && this.deeplUsageCache !== null
            && (Date.now() / 1000 - this.deeplUsageCache.fetchedAt) < this.deeplUsageTtlSeconds) {
            return { chars: this.deeplUsageCache.chars, limit: this.deeplUsageCache.limit };
        }
        if (this.closed) {
            console.log(`[CC LOG] Could not read ${providerName} account usage: Translation router is closed.`);
            return null;
        }
        let usage;
        try {
            usage = await provider.fetchAccountUsage();
        } catch (error) {
            console.log(`[CC LOG] Could not read ${providerName} account usage: ${error?.message ?? error}`);
            return null;
        }
        if (providerName === 'deepl' && usage !== null) {
            this.deeplUsageCache = { chars: Number(usage.chars), limit: Number(usage.limit), fetchedAt: Date.now() / 1000 };
        }
        return usage;
    }

    advanceCachedDeeplUsage(charCount) {
        if (this.deeplUsageCache === null) return true;
        const { chars, limit, fetchedAt } = this.deeplUsageCache;
        const newChars = chars + Math.max(0, Math.trunc(Number(charCount) || 0));
        if ((Date.now() / 1000 - fetchedAt) >= this.deeplUsageTtlSeconds) return true;
        if (limit > 0) {
            const oldPercent = (chars / limit) * 100;
            const newPercent = (newChars / limit) * 100;
            if (this.alertThresholds.some(threshold => oldPercent < threshold && threshold <= newPercent)) return true;
        }
        this.deeplUsageCache = { chars: newChars, limit, fetchedAt };
        return false;
    }

    providerCaps(providerName) {
        const provider = this.providers.get(providerName);
        if (!provider) return { dailyCalls: 0, dailyChars: 0, monthlyChars: 0 };
        return {
            dailyCalls: Math.trunc(Number(provider.dailyCallLimit ?? 0)) || 0,
            dailyChars: Math.trunc(Number(provider.dailyCharLimit ?? 0)) || 0,
            monthlyChars: Math.trunc(Number(provider.monthlyCharLimit ?? 0)) || 0
        };
    }

    withinBudget(providerName, textLength, snapshot) {
        const caps = this.providerCaps(providerName);
        const day = snapshot.day;
        const month = snapshot.month;
        if (caps.dailyCalls > 0 && day.requests + 1 > caps.dailyCalls) return [false, 'Daily call cap reached'];
        if (caps.dailyChars > 0 && day.chars + textLength > caps.dailyChars) {
            return [false, 'Daily character cap reached'];
        }
        if (caps.monthlyChars > 0 && month.chars + textLength > caps.monthlyChars) {
            return [false, 'Monthly character cap reached'];
        }
        return [true, null];
    }

    resolveProviderOrder(providerMode = null) {
        const mode = normalizeProviderMode(providerMode) || DEFAULT_PROVIDER_MODE;
        if (mode === DEFAULT_PROVIDER_MODE) return this.providerOrder;
        const desired = PROVIDER_MODE_CHAINS[mode] || this.providerOrder;
        const filtered = desired.filter(name => this.providers.has(name));
        // Without Azure, Secure translates nothing rather than fall back to a provider that may keep texts.
        if (mode === SECURE_PROVIDER_MODE) return filtered;
        return filtered.length ? filtered : this.providerOrder;
    }

    // With detectFirst, detects the language through Azure's unbilled Detect call whenever Azure is in the
    // provider order and can run, whichever provider would translate, so no provider bills a same-language
    // translation. A provider order without Azure never sends text to Azure. Failures return null and the
    // text is translated as usual.
    async freeDetection(text, { order, target, source }) {
        if (!this.detectFirst || source !== null || this.closed || !order.includes('azure')) return null;
        const provider = this.providers.get('azure');
        if (typeof provider?.detect !== 'function') return null;
        if (!await this.providerCanRun('azure', { target, source: null, charLength: charLength(text) })) return null;
        const remembered = this.detections.get(text);
        if (remembered) {
            this.detections.delete(text);
            this.detections.set(text, remembered);
            return remembered;
        }
        let detection;
        try {
            detection = await this.answerOf('azure', provider.detect(text));
        } catch (error) {
            console.log(`[CC LOG] Azure language detection failed, so the text is translated directly: ${error?.message ?? error}`);
            return null;
        }
        if (!detection?.[0]) return null;
        this.detections.set(text, detection);
        while (this.detections.size > MAX_REMEMBERED_DETECTIONS) this.detections.delete(this.detections.keys().next().value);
        return detection;
    }

    isSilent(name) {
        return Date.now() < (this.silentUntil.get(name) ?? 0);
    }

    // Waits for a provider and notes when it keeps letting requests run into their time limit.
    async answerOf(name, request) {
        const unanswered = this.unanswered.get(name) ?? 0;
        this.unanswered.delete(name);
        try {
            return await request;
        } catch (error) {
            if (error?.name === 'TimeoutError') {
                this.unanswered.set(name, unanswered + 1);
                if (unanswered + 1 >= UNANSWERED_REQUEST_LIMIT) {
                    this.unanswered.delete(name);
                    this.silentUntil.set(name, Date.now() + UNANSWERED_PAUSE_MS);
                    console.log(`[CC LOG] Translation provider ${name} does not answer and is left out for a minute.`);
                }
            }
            throw error;
        }
    }

    async providerCanRun(name, { target, source, charLength: textLength }) {
        const provider = this.providers.get(name);
        if (!provider || !provider.configured || this.isSilent(name)) return false;
        if (!providerLanguageCode(name, target)) return false;
        if (source && !providerLanguageCode(name, source, { isSource: true })) return false;
        const snapshot = await this.store.getUsageSnapshot(name, { now: new Date() });
        if (snapshot.cooldown_until) return false;
        const [allowed] = this.withinBudget(name, textLength, snapshot);
        return allowed;
    }

    // profanityFilter masks swear words in the returned copy with the shared word lists, whichever
    // provider translated, and also asks Azure to tag the swear words it finds.
    async translate(text, { targetLanguage, sourceLanguage = null, fallbackSourceLanguage = null,
        providerMode = null, useCache = true, context = null, profanityFilter = false } = {}) {
        const result = await this.translateRaw(text, {
            targetLanguage,
            sourceLanguage,
            fallbackSourceLanguage,
            providerMode,
            useCache,
            context,
            profanityTags: profanityFilter
        });
        if (!profanityFilter) return result;
        return new TranslationResult({ ...result, text: maskProfanity(result.text, { language: result.targetLanguage }) });
    }

    async translateRaw(text, { targetLanguage, sourceLanguage = null, fallbackSourceLanguage = null,
        providerMode = null, useCache = true, context = null, profanityTags = false } = {}) {
        const target = normalizeLanguageCode(targetLanguage);
        if (!target) throw new Error(`Unsupported target language: ${targetLanguage}`);
        const source = sourceLanguage ? normalizeLanguageCode(sourceLanguage) : null;
        const fallbackSource = fallbackSourceLanguage ? normalizeLanguageCode(fallbackSourceLanguage) : null;
        const mode = normalizeProviderMode(providerMode) || DEFAULT_PROVIDER_MODE;
        const order = this.resolveProviderOrder(mode);
        const preferredProvider = INDIVIDUAL_PROVIDER_MODES.has(mode) ? mode : null;
        const normalizedText = normalizeCacheText(text);

        if (useCache) {
            let inflightKey = `${mode}\x1f${source || 'auto'}\x1f${target}\x1f${normalizedText}`;
            if (profanityTags) inflightKey += '\x1fprofanity-tags';
            const running = this.inflight.get(inflightKey);
            if (running) return copyResult(await running, true);

            let cached = null;
            if (preferredProvider !== null) {
                const scoped = await this.cachedTranslation(source, target, normalizedText, preferredProvider,
                    { profanityTags });
                if (scoped !== null && scoped !== undefined && scoped.provider === preferredProvider) {
                    cached = scoped;
                } else {
                    const standard = await this.cachedTranslation(source, target, normalizedText, null,
                        { profanityTags });
                    if (standard !== null && standard !== undefined) {
                        if (standard.provider === preferredProvider) cached = standard;
                        else if (!await this.providerCanRun(preferredProvider, {
                            target, source, charLength: charLength(normalizedText)
                        })) cached = standard;
                    }
                }
            } else {
                cached = await this.cachedTranslation(source, target, normalizedText, null, { profanityTags });
            }

            if (cached !== null && cached !== undefined) {
                await this.store.recordUsage(cached.provider, { cacheHits: 1 });
                return new TranslationResult({
                    text: cached.translated_text,
                    sourceLanguage: cached.detected_source_lang || source,
                    targetLanguage: target,
                    provider: cached.provider,
                    cached: true
                });
            }

            const detection = await this.freeDetection(normalizedText, { order, target, source });
            if (detection !== null && sameLanguageFamily(detection[0], target)) {
                // Azure would bill the characters of a same-language translation, so none is requested.
                return new TranslationResult({
                    text: normalizedText,
                    sourceLanguage: detection[0],
                    targetLanguage: target,
                    provider: 'azure',
                    cached: false,
                    detectionScore: detection[1]
                });
            }

            let entry = this.inflight.get(inflightKey);
            const isLeader = !entry;
            if (isLeader) {
                const promise = this.translateLive(normalizedText, {
                    target,
                    source,
                    fallbackSource,
                    providerOrder: order,
                    preferredProvider,
                    useCache: true,
                    context,
                    profanityTags,
                    detectedSource: detection !== null ? detection[0] : null
                });
                entry = promise;
                this.inflight.set(inflightKey, promise);
                const forget = () => {
                    if (this.inflight.get(inflightKey) === promise) this.inflight.delete(inflightKey);
                };
                promise.then(forget, forget);
            }
            let shared = await entry;
            if (detection !== null && (shared.detectionScore === null || shared.detectionScore === undefined)
                && shared.sourceLanguage && sameLanguageFamily(shared.sourceLanguage, detection[0])) {
                // Providers without a confidence score get Azure's, so short-message checks work the same
                // whichever provider translated.
                shared = new TranslationResult({ ...shared, detectionScore: detection[1] });
            }
            return isLeader ? shared : copyResult(shared, true);
        }

        return this.translateLive(normalizedText, {
            target,
            source,
            fallbackSource,
            providerOrder: order,
            preferredProvider,
            useCache: false,
            context,
            profanityTags
        });
    }

    // Returns a cached translation for one scope, kept apart for requests that want Azure's profanity tags.
    async cachedTranslation(source, target, text, scope, { profanityTags }) {
        const options = scope ? { providerScope: scope } : undefined;
        if (!profanityTags) {
            return options
                ? this.store.getCachedTranslation(source, target, text, options)
                : this.store.getCachedTranslation(source, target, text);
        }
        const tagged = await this.store.getCachedTranslation(source, target, text,
            { providerScope: taggedScope(scope) });
        if (tagged !== null && tagged !== undefined) return tagged;
        const plain = options
            ? await this.store.getCachedTranslation(source, target, text, options)
            : await this.store.getCachedTranslation(source, target, text);
        // Other providers cannot tag swear words, so their cached text is what a new call would return. A
        // plain Azure translation has no tags, so Azure is asked again.
        if (plain !== null && plain !== undefined && plain.provider !== 'azure') return plain;
        return null;
    }

    async translateLive(text, { target, source, fallbackSource, providerOrder = null, preferredProvider = null,
        useCache, context = null, profanityTags = false, detectedSource = null }) {
        if (this.closed) throw new AllProvidersUnavailableError('Translation router is closed.');
        const textLength = charLength(text);
        const now = new Date();
        const errors = [];

        for (const name of providerOrder ?? this.providerOrder) {
            if (this.closed) throw new AllProvidersUnavailableError('Translation router is closed.');
            const provider = this.providers.get(name);
            if (!provider || !provider.configured) continue;
            if (!providerLanguageCode(name, target)) {
                errors.push(`${name}: unsupported target language ${target}`);
                continue;
            }
            if (source && !providerLanguageCode(name, source, { isSource: true })) {
                errors.push(`${name}: unsupported source language ${source}`);
                continue;
            }

            const snapshot = await this.store.getUsageSnapshot(name, { now });
            if (snapshot.cooldown_until) {
                errors.push(`${name}: cooling down until ${snapshot.cooldown_until}`);
                continue;
            }
            if (this.isSilent(name)) {
                errors.push(`${name}: did not answer in time`);
                continue;
            }

            const [allowed, reason] = this.withinBudget(name, textLength, snapshot);
            if (!allowed) {
                const forcedPeriod = String(reason || '').includes('Monthly') ? 'month' : 'day';
                const cooldownUntil = forcedPeriod === 'month' ? utcMonthReset(now) : utcDayReset(now);
                await this.store.recordUsage(name, { cooldownUntil, lastError: reason, now });
                await this.maybeEmitQuotaAlerts(name, { now, forcedPeriod, forcedReason: reason });
                errors.push(`${name}: ${reason}`);
                continue;
            }

            let translated;
            let detected;
            let detectionScore = null;
            let profanityTagged = false;
            try {
                const callOptions = { targetLanguage: target, sourceLanguage: source };
                if (name === 'azure' && provider instanceof AzureTranslatorProvider) {
                    callOptions.includeScore = true;
                    if (profanityTags) callOptions.profanityFilter = true;
                    profanityTagged = profanityTags;
                }
                if (source === null && detectedSource && NO_DETECTION_PROVIDERS.has(name)
                    && providerLanguageCode(name, detectedSource, { isSource: true })) {
                    callOptions.sourceLanguage = detectedSource;
                }
                if (name === 'mymemory' && fallbackSource) callOptions.fallbackSourceLanguage = fallbackSource;
                if (name === 'deepl' && context) callOptions.context = context;
                const output = await this.answerOf(name, provider.translate(text, callOptions));
                if (Array.isArray(output) && output.length === 3) {
                    [translated, detected, detectionScore] = output;
                } else {
                    [translated, detected] = output;
                    detectionScore = null;
                }
            } catch (error) {
                // A request aborted by shutdown says nothing about the provider's health.
                if (this.closed) throw new AllProvidersUnavailableError('Translation router is closed.');
                const message = String(error?.message ?? error);
                if (error instanceof ProviderUnsupportedLanguageError) {
                    errors.push(`${name}: ${message}`);
                    continue;
                }
                if (error instanceof ProviderQuotaExceeded) {
                    let until;
                    if (error.period === 'month' || error.period === 'lifetime') until = utcMonthReset(now);
                    else if (error.period === 'day') until = utcDayReset(now);
                    else until = new Date(now.getTime() + Math.round((error.retryAfterSeconds || 180) * 1000));
                    await this.store.recordUsage(name, {
                        errors: 1,
                        rateLimits: 1,
                        cooldownUntil: until,
                        lastError: message,
                        now
                    });
                    if (error.period === 'day' || error.period === 'month' || error.period === 'lifetime') {
                        await this.maybeEmitQuotaAlerts(name, { now, forcedPeriod: error.period, forcedReason: message });
                    }
                    errors.push(`${name}: ${message}`);
                    console.log(`[CC LOG] Translation provider ${name} hit quota/rate limit: ${message}`);
                    continue;
                }
                const shouldCooldown = Boolean(error?.cooldownProvider);
                const cooldown = shouldCooldown
                    ? new Date(now.getTime() + AUTH_COOLDOWN_MINUTES * 60 * 1000)
                    : null;
                await this.store.recordUsage(name, { errors: 1, cooldownUntil: cooldown, lastError: message, now });
                if (error?.authFailure) this.reportAuthFailure(name);
                errors.push(`${name}: ${message}`);
                // Quota, authentication and outage alerts cover lasting failures, so each failed call stays in the console.
                console.log(`[CC LOG] Translation provider ${name} failed: ${message}`);
                continue;
            }

            translated = keepLineBreaks(text, translated);
            let cacheEntry = null;
            if (useCache) {
                let cacheScope = preferredProvider && name === preferredProvider ? preferredProvider : null;
                if (profanityTagged) cacheScope = taggedScope(cacheScope);
                cacheEntry = {
                    sourceLang: source,
                    targetLang: target,
                    detectedSourceLang: detected,
                    sourceText: text,
                    translatedText: translated,
                    providerScope: cacheScope
                };
            }
            if (typeof this.store.recordTranslationSuccess === 'function') {
                await this.store.recordTranslationSuccess(name, { chars: textLength, now, cacheEntry });
            } else {
                await this.store.recordUsage(name, { requests: 1, chars: textLength, now });
                if (cacheEntry !== null) await this.store.saveCachedTranslation({ ...cacheEntry, provider: name });
            }

            const deeplRefreshNeeded = name === 'deepl' ? this.advanceCachedDeeplUsage(textLength) : false;
            await this.maybeEmitQuotaAlerts(name, { now, refreshDeeplUsage: deeplRefreshNeeded });
            this.markProviderRecovered(name);
            return new TranslationResult({
                text: translated,
                sourceLanguage: detected || source,
                targetLanguage: target,
                provider: name,
                cached: false,
                detectionScore
            });
        }

        const summary = errors.length ? errors.join('; ') : 'no translation providers are enabled';
        const error = new AllProvidersUnavailableError(summary);
        this.failureStreak.fail('translation',
            `[CC LOG] Translation providers failed: ${summary}`, error, { expected: true });
        const anyConfigured = [...this.providers.values()].some(provider => provider.configured);
        if (anyConfigured && !this.outageAlerted) {
            this.outageAlerted = true;
            this.reportAlert({
                key: 'translation-providers',
                title: 'Translation providers',
                description: 'All configured translation providers are currently unavailable or out of quota. '
                    + 'Auto-translation will resume automatically when a provider recovers.',
                // Alert delays are milliseconds.
                delay: TRANSLATION_OUTAGE_ALERT_DELAY * 1000,
                recoverable: true,
                fields: []
            });
        }
        throw error;
    }

    async providerChainSummary({ now }) {
        const lines = [];
        let primaryAssigned = false;
        let position = 0;
        for (const name of this.providerOrder) {
            const provider = this.providers.get(name);
            if (!provider || !provider.configured) continue;
            position += 1;
            const snapshot = await this.store.getUsageSnapshot(name, { now });
            const display = PROVIDER_DISPLAY_NAMES[name] || name;
            let status;
            if (snapshot.cooldown_until) {
                status = 'Cooldown';
            } else if (!primaryAssigned) {
                status = 'Active (Primary)';
                primaryAssigned = true;
            } else if (name === 'deepl') {
                status = 'Ready (Last Fallback)';
            } else {
                status = 'Ready (Fallback)';
            }
            lines.push(`${position}. ${display} \u2014 ${status}`);
        }
        return lines.length ? lines.join('\n') : 'No configured providers';
    }

    async maybeEmitQuotaAlerts(providerName, { now, forcedPeriod = null, forcedReason = null,
        refreshDeeplUsage = false }) {
        if (!this.alertThresholds.length) return;
        if (typeof this.store.isQuotaAlertSent !== 'function'
            || typeof this.store.markQuotaAlertsSent !== 'function') return;

        const snapshot = await this.store.getUsageSnapshot(providerName, { now });
        const caps = this.providerCaps(providerName);
        const day = snapshot.day;
        const month = snapshot.month;
        const displayName = PROVIDER_DISPLAY_NAMES[providerName] || providerName;

        const checks = [
            { metric: 'daily_calls', periodType: 'day', periodKey: snapshot.day_key, used: day.requests,
                cap: caps.dailyCalls, unit: 'reqs', labelWords: 'daily request', reset: utcDayReset(now) },
            { metric: 'daily_chars', periodType: 'day', periodKey: snapshot.day_key, used: day.chars,
                cap: caps.dailyChars, unit: 'chars', labelWords: 'daily character', reset: utcDayReset(now) },
            { metric: 'monthly_chars', periodType: 'month', periodKey: snapshot.month_key, used: month.chars,
                cap: caps.monthlyChars, unit: 'chars', labelWords: 'monthly character', reset: utcMonthReset(now) }
        ];
        let matchedForced = false;
        let chainSummary = null;

        for (const check of checks) {
            if (check.cap <= 0) continue;
            const actualPercent = Math.min(100, (check.used / check.cap) * 100);
            const isForced = forcedPeriod === check.periodType;
            if (isForced) matchedForced = true;
            const effectivePercent = isForced ? 100 : actualPercent;

            const crossed = [];
            for (const threshold of this.alertThresholds) {
                if (effectivePercent >= threshold) {
                    const alertKey = `${providerName}:${check.periodType}:${check.periodKey}:${check.metric}:${threshold}`;
                    if (!await this.store.isQuotaAlertSent(alertKey)) crossed.push([threshold, alertKey]);
                }
            }
            if (!crossed.length) continue;

            const highest = Math.max(...crossed.map(([threshold]) => threshold));
            if (chainSummary === null) chainSummary = await this.providerChainSummary({ now });
            const remaining = Math.max(0, check.cap - check.used);
            const periodLabel = check.periodType === 'month'
                ? `Month ${check.periodKey}` : `Day ${check.periodKey}`;
            const resetUnix = Math.floor(check.reset.getTime() / 1000);

            let alertTitle;
            let description;
            if (highest >= 100) {
                alertTitle = `Warning: ${displayName} Quota Reached (100%)`;
                description = `${displayName} has reached its ${check.labelWords} limit and is on cooldown. `
                    + 'Translations will automatically switch to the next available provider until the limit resets.';
            } else {
                alertTitle = `Warning: ${displayName} Quota at ${highest}%`;
                description = `${displayName} has used ${actualPercent.toFixed(1)}% of its ${check.labelWords} allowance. `
                    + 'If the limit is reached, translations will automatically switch to the next available provider.';
            }

            let usageValue = `${formatCount(check.used)} / ${formatCount(check.cap)} ${check.unit} `
                + `(${actualPercent.toFixed(1)}%)\nRemaining: ${formatCount(remaining)} ${check.unit}`;
            if (forcedReason && highest >= 100) usageValue += `\nReason: \`${forcedReason}\``;

            this.reportAlert({
                key: `translation-quota:${providerName}:${check.periodType}:${check.periodKey}:${check.metric}:${highest}`,
                title: 'Translation API Usage',
                description,
                delay: 0,
                recoverable: false,
                alertTitle,
                fields: [
                    ['Quota Usage', usageValue],
                    ['Period (UTC)', `${periodLabel} (resets <t:${resetUnix}:R>)`],
                    ['Activity', activityText(day, month)],
                    ['Provider Chain', chainSummary]
                ]
            });
            await this.store.markQuotaAlertsSent(crossed.map(([, key]) => key), { now });
        }

        if (providerName === 'deepl' && forcedPeriod === 'lifetime') {
            matchedForced = true;
            const crossedForcedLifetime = [];
            for (const threshold of this.alertThresholds) {
                const alertKey = `deepl:lifetime:all:lifetime_chars:${threshold}`;
                if (!await this.store.isQuotaAlertSent(alertKey)) crossedForcedLifetime.push([threshold, alertKey]);
            }
            if (crossedForcedLifetime.length) {
                if (chainSummary === null) chainSummary = await this.providerChainSummary({ now });
                this.reportAlert({
                    key: 'translation-quota:deepl:lifetime:all:lifetime_chars:100',
                    title: 'Translation API Usage',
                    description: `${displayName} has exhausted its one-time character pool and is on cooldown. `
                        + 'Add another provider or update the DeepL plan if fallback capacity is needed.',
                    delay: 0,
                    recoverable: false,
                    alertTitle: `Warning: ${displayName} Lifetime Quota Reached (100%)`,
                    fields: [
                        ['Details', `\`${forcedReason || 'DeepL character quota exhausted'}\``],
                        ['Period', 'One-time lifetime pool (does not reset)'],
                        ['Activity', activityText(day, month)],
                        ['Provider Chain', chainSummary]
                    ]
                });
                await this.store.markQuotaAlertsSent(crossedForcedLifetime.map(([, key]) => key), { now });
            }
        }

        if (providerName === 'deepl' && forcedPeriod === null && caps.monthlyChars <= 0
            && caps.dailyChars <= 0 && caps.dailyCalls <= 0) {
            const account = await this.getAccountUsage('deepl', { useCached: !refreshDeeplUsage });
            if (account !== null && (account.limit || 0) > 0) {
                const used = Math.trunc(Number(account.chars));
                const cap = Math.trunc(Number(account.limit));
                const actualPercent = Math.min(100, (used / cap) * 100);
                const crossedLifetime = [];
                for (const threshold of this.alertThresholds) {
                    if (actualPercent >= threshold) {
                        const alertKey = `deepl:lifetime:all:lifetime_chars:${threshold}`;
                        if (!await this.store.isQuotaAlertSent(alertKey)) crossedLifetime.push([threshold, alertKey]);
                    }
                }
                if (crossedLifetime.length) {
                    const highest = Math.max(...crossedLifetime.map(([threshold]) => threshold));
                    if (chainSummary === null) chainSummary = await this.providerChainSummary({ now });
                    const remaining = Math.max(0, cap - used);
                    let alertTitle;
                    let description;
                    if (highest >= 100) {
                        alertTitle = `Warning: ${displayName} Lifetime Quota Reached (100%)`;
                        description = `${displayName} has used its one-time character pool. `
                            + 'Add another provider or update the DeepL plan if fallback capacity is needed.';
                    } else {
                        alertTitle = `Warning: ${displayName} Lifetime Quota at ${highest}%`;
                        description = `${displayName} has used ${actualPercent.toFixed(1)}% of its one-time `
                            + 'character pool. This pool does not reset monthly.';
                    }
                    this.reportAlert({
                        key: `translation-quota:deepl:lifetime:all:lifetime_chars:${highest}`,
                        title: 'Translation API Usage',
                        description,
                        delay: 0,
                        recoverable: false,
                        alertTitle,
                        fields: [
                            ['Quota Usage', `${formatCount(used)} / ${formatCount(cap)} chars `
                                + `(${actualPercent.toFixed(1)}%)\nRemaining: ${formatCount(remaining)} chars`],
                            ['Period', 'One-time lifetime pool (does not reset)'],
                            ['Activity', activityText(day, month)],
                            ['Provider Chain', chainSummary]
                        ]
                    });
                    await this.store.markQuotaAlertsSent(crossedLifetime.map(([, key]) => key), { now });
                }
            }
        }

        if ((forcedPeriod === 'day' || forcedPeriod === 'month') && !matchedForced
            && this.alertThresholds.includes(100)) {
            const periodKey = forcedPeriod === 'month' ? snapshot.month_key : snapshot.day_key;
            const alertKey = `${providerName}:${forcedPeriod}:${periodKey}:upstream:100`;
            if (!await this.store.isQuotaAlertSent(alertKey)) {
                const resetDate = forcedPeriod === 'month' ? utcMonthReset(now) : utcDayReset(now);
                const resetUnix = Math.floor(resetDate.getTime() / 1000);
                const periodLabel = forcedPeriod === 'month' ? `Month ${periodKey}` : `Day ${periodKey}`;
                if (chainSummary === null) chainSummary = await this.providerChainSummary({ now });
                this.reportAlert({
                    key: `translation-quota:${providerName}:${forcedPeriod}:${periodKey}:upstream:100`,
                    title: 'Translation API Usage',
                    description: `${displayName} reported that its quota is exhausted and is now on cooldown. `
                        + 'Translations will automatically switch to the next available provider until the limit resets.',
                    delay: 0,
                    recoverable: false,
                    alertTitle: `Warning: ${displayName} Quota Reached (100%)`,
                    fields: [
                        ['Details', `\`${forcedReason || 'Provider quota exhausted'}\``],
                        ['Period (UTC)', `${periodLabel} (resets <t:${resetUnix}:R>)`],
                        ['Activity', activityText(day, month)],
                        ['Provider Chain', chainSummary]
                    ]
                });
                await this.store.markQuotaAlertsSent([alertKey], { now });
            }
        }
    }

    async getAllUsageSnapshots() {
        const now = new Date();
        const rows = [];
        const seen = new Set();
        const extraConfigured = [];
        for (const [name, provider] of this.providers) {
            if (!this.providerOrder.includes(name) && provider.configured) extraConfigured.push(name);
        }
        for (const name of [...this.providerOrder, ...extraConfigured]) {
            if (seen.has(name)) continue;
            const provider = this.providers.get(name);
            if (!provider) continue;
            seen.add(name);
            const snapshot = await this.store.getUsageSnapshot(name, { now });
            rows.push({
                ...snapshot,
                configured: Boolean(provider.configured),
                inAutoOrder: this.providerOrder.includes(name),
                displayName: PROVIDER_DISPLAY_NAMES[name] || name,
                caps: this.providerCaps(name)
            });
        }
        return rows;
    }
}

function activityText(day, month) {
    return `Today: ${formatCount(day.requests)} reqs \u2022 ${formatCount(day.chars)} chars `
        + `\u2022 ${formatCount(day.cache_hits)} cache hits\n`
        + `Month: ${formatCount(month.requests)} reqs \u2022 ${formatCount(month.chars)} chars `
        + `\u2022 ${formatCount(month.cache_hits)} cache hits`;
}

// Drops blank lines that a provider added; Google Apps Script can return one line break as two.
function keepLineBreaks(source, translated) {
    if (HAS_BLANK_LINE_RE.test(source)) return translated;
    return String(translated).replace(BLANK_LINES_RE, '\n');
}

// Cache scope for Azure translations whose swear words are wrapped in profanity tags.
function taggedScope(scope) {
    return scope ? `${scope}+profanity-tags` : 'profanity-tags';
}

function createTranslationRouter({ settings, store, alerts, fetchImpl = fetch } = {}) {
    const rawOrder = settings?.providerOrder;
    const parts = Array.isArray(rawOrder) ? rawOrder : String(rawOrder ?? '').split(',');
    const parsedOrder = [];
    for (const part of parts) {
        const cleaned = String(part ?? '').trim();
        if (!cleaned) continue;
        const canonical = normalizeProviderName(cleaned);
        if (canonical === null) {
            console.warn(`[CC LOG] Ignoring unknown provider "${cleaned}" in TRANSLATE_PROVIDER_ORDER.`);
            continue;
        }
        if (!parsedOrder.includes(canonical)) parsedOrder.push(canonical);
    }

    const timeoutSeconds = Number(settings?.timeoutSeconds ?? 8);
    const formality = String(settings?.deeplFormality ?? '').trim().toLowerCase();
    if (formality && !Object.hasOwn(DEEPL_FORMALITY_VALUES, formality)) {
        console.warn(`[CC LOG] Ignoring unknown TRANSLATE_DEEPL_FORMALITY value "${formality}"; use less or more.`);
    }
    const shutdown = new AbortController();
    const signal = shutdown.signal;
    const providers = new Map([
        ['azure', new AzureTranslatorProvider({
            apiKey: settings?.azureTranslatorKey ?? null,
            region: settings?.azureTranslatorRegion ?? null,
            endpoint: settings?.azureTranslatorEndpoint || 'https://api.cognitive.microsofttranslator.com',
            monthlyCharLimit: settings?.azureTranslatorMonthlyCharLimit ?? 1950000,
            timeoutSeconds,
            fetchImpl,
            signal
        })],
        ['apps_script', new GoogleAppsScriptProvider({
            webappUrl: settings?.appsScriptUrl ?? null,
            secretToken: settings?.appsScriptToken ?? null,
            dailyCallLimit: settings?.appsScriptDailyCallLimit ?? 0,
            timeoutSeconds,
            fetchImpl,
            signal
        })],
        ['deepl', new DeepLTranslatorProvider({
            apiKey: settings?.deeplApiKey ?? null,
            monthlyCharLimit: settings?.deeplMonthlyCharLimit ?? 0,
            timeoutSeconds,
            fetchImpl,
            signal,
            formality
        })],
        ['mymemory', new MyMemoryProvider({
            enabled: settings?.myMemoryEnabled ?? true,
            email: settings?.myMemoryEmail ?? null,
            dailyCharLimit: settings?.myMemoryDailyCharLimit ?? null,
            timeoutSeconds,
            fetchImpl,
            signal
        })]
    ]);

    return new TranslationRouter(store, {
        providers,
        providerOrder: parsedOrder.length ? parsedOrder : DEFAULT_PROVIDER_ORDER,
        alertThresholds: settings?.quotaAlertThresholds ?? [80, 90, 100],
        alerts,
        abortController: shutdown,
        detectFirst: settings?.azureDetectFirst ?? true
    });
}

module.exports = {
    DEFAULT_PROVIDER_ORDER,
    DEFAULT_PROVIDER_MODE,
    DEEPL_USAGE_CACHE_SECONDS,
    TRANSLATION_OUTAGE_ALERT_DELAY,
    PROVIDER_DISPLAY_NAMES,
    PROVIDER_SHORT_NAMES,
    PROVIDER_MODE_ORDER,
    INDIVIDUAL_PROVIDER_MODES,
    SECURE_PROVIDER_MODE,
    PROVIDER_MODE_CHAINS,
    PROVIDER_MODE_TITLES,
    normalizeProviderName,
    providerChainText,
    providerModeOrder,
    providerModeLabel,
    normalizeProviderMode,
    ruleProviderMode,
    providerModeChoices,
    TranslationResult,
    TranslationProviderError,
    ProviderUnsupportedLanguageError,
    ProviderQuotaExceeded,
    ProviderRequestError,
    AllProvidersUnavailableError,
    AzureTranslatorProvider,
    DeepLTranslatorProvider,
    GoogleAppsScriptProvider,
    MyMemoryProvider,
    TranslationRouter,
    createTranslationRouter
};
