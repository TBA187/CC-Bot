// Rule resolution, message filtering and auto-translation orchestration.
'use strict';

const { EmbedBuilder, MessageType } = require('discord.js');
const { performance } = require('node:perf_hooks');
const { FailureStreak } = require('../../utils/failureStreak.js');
const {
    AUTO_LANGUAGE_CODE,
    compatibleLanguageScript,
    cousinLanguageGroup,
    detectLanguageHint,
    hasKnownWord,
    hasLanguageSignal,
    languageLabel,
    matchesIgnoredLanguage,
    normalizeDetectedLanguage,
    normalizeLanguageCode,
    sameLanguageFamily
} = require('./languages.js');
const {
    AllProvidersUnavailableError,
    DEFAULT_PROVIDER_MODE,
    TranslationResult,
    ruleProviderMode
} = require('./providers.js');
const {
    LESS_CHATTER,
    ruleChannelId,
    ruleIgnoredLanguages,
    ruleMinLetters,
    ruleSensitivity,
    ruleShortCheckLetters,
    ruleSkipWords,
    ruleProfanityFilter,
    ruleTypoTolerance
} = require('./store.js');
const { buildGlossaryPattern, protectGlossaryTerms } = require('./glossary.js');
const {
    containsCredentials,
    credentialPairPendingFragment,
    credentialPairUsernameFragment,
    detectCredentialPair,
    detectCredentialPrompt,
    detectCredentialTypes,
    detectMaskedSensitiveTypes,
    detectSensitiveTypes,
    detachEdgeDiscordTokens,
    extractMessageText,
    fitEmbedText,
    hasTranslatableText,
    isCandidatePairFollowup,
    isCandidatePromptReply,
    lessChatterView,
    matchesCredentialPromptReply,
    neutralizeBroadcastMentions,
    pairSecretStrength,
    protectDiscordTokens,
    repairPlaceholders,
    restoreDiscordTokens,
    safeAllowedMentions,
    sameEffectiveText,
    shouldSkipTranslation,
    stripNonTranslatableSegments
} = require('./filters.js');
const {
    SENSITIVE_NOTICE_COLOR,
    TRANSLATION_EMBED_COLOR,
    WARNING_EMOJI
} = require('./branding.js');

const TRANSLATION_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED_REPLIES = 500;
const MAX_MERGED_MESSAGES = 10;
const MERGED_ORIGINALS_LIMIT = 1500;
const MERGED_TRANSLATION_LIMIT = 1000;
const MAX_EMBED_FIELDS = 25;
const EMBED_TOTAL_BUDGET = 5600;
const DEFAULT_BURST_GRACE_SECONDS = 0.75;
const DEFAULT_TYPING_HOLD_SECONDS = 2.5;
const MAX_BURST_HOLD_SECONDS = 12.0;
const RECENT_CREDENTIAL_PAIR_SECONDS = 120.0;
const MAX_CREDENTIAL_PROMPT_TURN_GAP = 55;
const CREDENTIAL_HISTORY_PAGE_SIZE = 100;
const CREDENTIAL_HISTORY_MAX_PAGES = 3;
const MAX_TRACKED_CREDENTIAL_PROMPTS = 1000;
const MAX_FLAGGED_CREDENTIAL_MESSAGES = 500;
const FLAGGED_CREDENTIAL_RETENTION_SECONDS = 3600.0;
const MAX_LEARNED_USER_LANGUAGES = 500;
// Speaker memory: the languages detected in a member's recent longer messages, kept in memory only.
const MAX_SPEAKER_LANGUAGE_MEMBERS = 5000;
const SPEAKER_LANGUAGE_HISTORY = 8;
const SPEAKER_LANGUAGE_MIN_SAMPLES = 3;
const SPEAKER_LANGUAGE_MIN_LETTERS = 20;
const DEEPL_CONTEXT_MAX_MESSAGES = 5;
const DEEPL_CONTEXT_MAX_CHARS = 1000;
const DEEPL_CONTEXT_MAX_AGE_MS = 30 * 60 * 1000;
const ANY_PLACEHOLDER_TEXT_RE = /\[\[CC\p{Nd}+\]\]/gu;
const SENTENCE_END_RE = /[.?!:;…]\s*$/u;
const SENSITIVE_TYPE_ORDER = ['password', 'pin', '2fa_code', 'email', 'spoiler'];
const SENSITIVE_SUBJECT_FIRST = {
    password: 'A **password**',
    pin: 'A **PIN / passcode**',
    '2fa_code': 'A **2FA / security code**',
    email: 'An **email address**',
    spoiler: '**Spoiler text**'
};
const SENSITIVE_SUBJECT_NEXT = {
    password: '**password**',
    pin: '**PIN / passcode**',
    '2fa_code': '**2FA / security code**',
    email: '**email address**',
    spoiler: '**spoiler text**'
};
const STATIC_SENSITIVE_TEMPLATES = {
    es: [
        {
            password: 'una **contraseña**',
            pin: 'un **PIN / código de acceso**',
            '2fa_code': 'un **código 2FA / de seguridad**',
            email: 'una **dirección de correo**',
            spoiler: '**texto oculto (spoiler)**'
        },
        'Se detectó {noun} y no se tradujo.',
        'Se detectó {noun}, por lo que este mensaje no se tradujo.'
    ],
    pt: [
        {
            password: 'uma **senha**',
            pin: 'um **PIN / código de acesso**',
            '2fa_code': 'um **código 2FA / de segurança**',
            email: 'um **endereço de e-mail**',
            spoiler: '**texto com spoiler**'
        },
        'Foi detectado {noun} e não foi traduzido.',
        'Foi detectado {noun}, portanto esta mensagem não foi traduzida.'
    ],
    fr: [
        {
            password: 'un **mot de passe**',
            pin: 'un **code PIN**',
            '2fa_code': 'un **code 2FA / de sécurité**',
            email: 'une **adresse e-mail**',
            spoiler: 'du **texte masqué (spoiler)**'
        },
        'Élément détecté ({noun}) : non traduit.',
        "Élément détecté ({noun}) : ce message n'a pas été traduit."
    ],
    de: [
        {
            password: 'ein **Passwort**',
            pin: 'ein **PIN-Code**',
            '2fa_code': 'ein **2FA- / Sicherheitscode**',
            email: 'eine **E-Mail-Adresse**',
            spoiler: '**Spoiler-Text**'
        },
        'Hinweis: {noun} wurde erkannt und nicht übersetzt.',
        'Hinweis: {noun} wurde erkannt, daher wurde diese Nachricht nicht übersetzt.'
    ],
    it: [
        {
            password: 'una **password**',
            pin: 'un **PIN / codice di accesso**',
            '2fa_code': 'un **codice 2FA / di sicurezza**',
            email: 'un **indirizzo e-mail**',
            spoiler: '**testo spoiler**'
        },
        'Rilevato: {noun} — non tradotto.',
        'Rilevato: {noun} — questo messaggio non è stato tradotto.'
    ],
    nl: [
        {
            password: 'een **wachtwoord**',
            pin: 'een **pincode**',
            '2fa_code': 'een **2FA- / beveiligingscode**',
            email: 'een **e-mailadres**',
            spoiler: '**spoilertekst**'
        },
        'Er is {noun} gedetecteerd en niet vertaald.',
        'Er is {noun} gedetecteerd, dus dit bericht is niet vertaald.'
    ],
    pl: [
        {
            password: '**hasło**',
            pin: '**kod PIN**',
            '2fa_code': '**kod 2FA / bezpieczeństwa**',
            email: '**adres e-mail**',
            spoiler: '**tekst w spoilerze**'
        },
        'Wykryto {noun} — nie przetłumaczono.',
        'Wykryto {noun}, więc ta wiadomość nie została przetłumaczona.'
    ],
    ru: [
        {
            password: '**пароль**',
            pin: '**PIN-код**',
            '2fa_code': '**код 2FA / безопасности**',
            email: '**адрес электронной почты**',
            spoiler: '**текст под спойлером**'
        },
        'Обнаружен элемент ({noun}) — перевод не выполнен.',
        'Обнаружен элемент ({noun}), поэтому это сообщение не было переведено.'
    ],
    tr: [
        {
            password: 'bir **şifre**',
            pin: 'bir **PIN / erişim kodu**',
            '2fa_code': 'bir **2FA / güvenlik kodu**',
            email: 'bir **e-posta adresi**',
            spoiler: '**spoiler metni**'
        },
        '{noun} algılandı ve çevrilmedi.',
        '{noun} algılandı, bu nedenle bu mesaj çevrilmedi.'
    ],
    da: [
        {
            password: 'en **adgangskode**',
            pin: 'en **PIN-kode**',
            '2fa_code': 'en **2FA- / sikkerhedskode**',
            email: 'en **e-mailadresse**',
            spoiler: '**spoilertekst**'
        },
        'Der blev fundet {noun}, som ikke blev oversat.',
        'Der blev fundet {noun}, så denne besked blev ikke oversat.'
    ],
    no: [
        {
            password: 'et **passord**',
            pin: 'en **PIN-kode**',
            '2fa_code': 'en **2FA- / sikkerhetskode**',
            email: 'en **e-postadresse**',
            spoiler: '**spoilertekst**'
        },
        'Det ble oppdaget {noun}, og dette ble ikke oversatt.',
        'Det ble oppdaget {noun}, så denne meldingen ble ikke oversatt.'
    ],
    sv: [
        {
            password: 'ett **lösenord**',
            pin: 'en **PIN-kod**',
            '2fa_code': 'en **2FA- / säkerhetskod**',
            email: 'en **e-postadress**',
            spoiler: '**spoilertext**'
        },
        '{noun} upptäcktes och översattes inte.',
        '{noun} upptäcktes, så det här meddelandet översattes inte.'
    ],
    sq: [
        {
            password: 'një **fjalëkalim**',
            pin: 'një **PIN / kod qasjeje**',
            '2fa_code': 'një **kod 2FA / sigurie**',
            email: 'një **adresë emaili**',
            spoiler: '**tekst spoiler**'
        },
        'U zbulua {noun} dhe nuk u përkthye.',
        'U zbulua {noun}, prandaj ky mesazh nuk u përkthye.'
    ],
    ar: [
        {
            password: '**كلمة مرور**',
            pin: '**رمز PIN / مرور**',
            '2fa_code': '**رمز 2FA / أمان**',
            email: '**عنوان بريد إلكتروني**',
            spoiler: '**نص مخفي (Spoiler)**'
        },
        'تم اكتشاف {noun} ولم تتم ترجمته.',
        'تم اكتشاف {noun}، لذلك لم تتم ترجمة هذه الرسالة.'
    ],
    ja: [
        {
            password: '**パスワード**',
            pin: '**PIN / パスコード**',
            '2fa_code': '**2FA / セキュリティコード**',
            email: '**メールアドレス**',
            spoiler: '**スポイラーテキスト**'
        },
        '{noun} が検出されたため、翻訳されませんでした。',
        '{noun} が検出されたため、このメッセージは翻訳されませんでした。'
    ],
    ko: [
        {
            password: '**비밀번호**',
            pin: '**PIN / 패스코드**',
            '2fa_code': '**2FA / 보안 코드**',
            email: '**이메일 주소**',
            spoiler: '**스포일러 텍스트**'
        },
        '{noun}가 감지되어 번역되지 않았습니다.',
        '{noun}가 감지되어 이 메시지는 번역되지 않았습니다.'
    ],
    zh: [
        {
            password: '**密码**',
            pin: '**PIN / 通行码**',
            '2fa_code': '**2FA / 安全码**',
            email: '**电子邮箱**',
            spoiler: '**剧透隐藏文本**'
        },
        '检测到{noun}，未进行翻译。',
        '检测到{noun}，因此未翻译此消息。'
    ],
    'zh-tw': [
        {
            password: '**密碼**',
            pin: '**PIN / 通行碼**',
            '2fa_code': '**2FA / 安全碼**',
            email: '**電子郵件地址**',
            spoiler: '**劇透隱藏文字**'
        },
        '偵測到{noun}，未進行翻譯。',
        '偵測到{noun}，因此未翻譯此訊息。'
    ],
    vi: [
        {
            password: '**mật khẩu**',
            pin: '**mã PIN**',
            '2fa_code': '**mã 2FA / bảo mật**',
            email: '**địa chỉ email**',
            spoiler: '**văn bản spoiler**'
        },
        'Đã phát hiện {noun} và không dịch phần này.',
        'Đã phát hiện {noun} nên tin nhắn này không được dịch.'
    ],
    id: [
        {
            password: '**kata sandi**',
            pin: '**PIN / kode akses**',
            '2fa_code': '**kode 2FA / keamanan**',
            email: '**alamat email**',
            spoiler: '**teks spoiler**'
        },
        '{noun} terdeteksi dan tidak diterjemahkan.',
        '{noun} terdeteksi, sehingga pesan ini tidak diterjemahkan.'
    ],
    tl: [
        {
            password: '**password**',
            pin: '**PIN / passcode**',
            '2fa_code': '**2FA / security code**',
            email: '**email address**',
            spoiler: '**spoiler text**'
        },
        'May natukoy na {noun} at hindi ito isinalin.',
        'May natukoy na {noun}, kaya hindi isinalin ang mensaheng ito.'
    ]
};
const STATIC_SENSITIVE_NOTICES = {};
for (const [lang, [nouns, partialTemplate, skippedTemplate]] of Object.entries(STATIC_SENSITIVE_TEMPLATES)) {
    const entries = {};
    for (const [kind, noun] of Object.entries(nouns)) {
        entries[`${kind}:false`] = partialTemplate.replace('{noun}', () => noun);
        entries[`${kind}:true`] = skippedTemplate.replace('{noun}', () => noun);
    }
    STATIC_SENSITIVE_NOTICES[lang] = entries;
}
const RATE_LIMIT_NOTICE = '\u23f3 Translation limit reached: many messages were sent here in a short time. '
    + 'Auto-translation resumes {resume}. To translate a message before then, right-click the message '
    + 'and select **Apps -> Crow Control -> Translate Message**.';
const SKIP_REASON_TEXT = {
    empty: 'it has no text',
    command: 'it is a command',
    credentials: 'it looks like account credentials',
    tokens_only: 'it only contains links, emails, mentions, emoji, spoilers or code',
    too_short: 'it has too few letters',
    shorthand: 'it only contains shorthand such as ok or gg',
    skip_marker: 'it starts or ends with the skip marker'
};

class PendingBurstMessage {
    constructor(message, rawText, arrivedMs) {
        this.message = message;
        this.rawText = rawText;
        this.arrivedMs = arrivedMs;
    }
}

class TranslationTarget {
    constructor({
        targetLanguage,
        requiredSource = null,
        expectedSource = null,
        reverseFallback = null,
        providerMode = DEFAULT_PROVIDER_MODE,
        plausibleSources = [],
        ignoredSources = [],
        profanityFilter = false,
        typoTolerance = false
    }) {
        this.targetLanguage = targetLanguage;
        this.requiredSource = requiredSource;
        this.expectedSource = expectedSource;
        this.reverseFallback = reverseFallback;
        this.providerMode = providerMode;
        // Short message check: when set, a detected source outside these languages is treated as a misdetection.
        this.plausibleSources = plausibleSources;
        this.ignoredSources = ignoredSources;
        this.profanityFilter = profanityFilter;
        this.typoTolerance = typoTolerance;
    }
}

class TrackedSourceMessage {
    constructor(messageId, content, results, createdMs) {
        this.messageId = String(messageId);
        this.content = content;
        this.results = results;
        this.createdMs = createdMs;
    }
}

class TrackedTranslationReply {
    constructor({ channelId, authorId, replyMessageId, sources, lastMessageMs }) {
        this.channelId = String(channelId);
        this.authorId = String(authorId);
        this.replyMessageId = String(replyMessageId);
        this.sources = sources;
        this.lastMessageMs = lastMessageMs;
    }
}

class TrackedCredentialPrompt {
    constructor({ authorId, messageId, category }) {
        this.authorId = String(authorId);
        this.messageId = String(messageId);
        this.category = category;
        this.totalTurns = 0;
        this.turnsByAuthor = new Map();
    }

    otherTurnsFor(responderId) {
        return this.totalTurns - (this.turnsByAuthor.get(String(responderId)) ?? 0);
    }

    minPossibleOtherTurns() {
        let maxResponderTurns = 0;
        for (const [uid, count] of this.turnsByAuthor) {
            if (uid !== this.authorId && count > maxResponderTurns) maxResponderTurns = count;
        }
        return this.totalTurns - maxResponderTurns;
    }
}

function isCombinedGroup(tracked) {
    return tracked.sources.length > 1 && tracked.sources.slice(0, -1).some(source => source.results.length === 0);
}

function combineBurstTexts(texts) {
    const cleaned = texts.map(text => String(text || '').trim()).filter(Boolean);
    if (!cleaned.length) return '';
    let combined = cleaned[0];
    let prev = cleaned[0];
    for (const current of cleaned.slice(1)) {
        const joinWithSpace = !prev.includes('\n')
            && !current.includes('\n')
            && !prev.includes('```')
            && !current.includes('```')
            && !SENTENCE_END_RE.test(prev)
            && prev.split(/\s+/u).filter(Boolean).length <= 2;
        combined = joinWithSpace ? `${combined} ${current}` : `${combined}\n${current}`;
        prev = current;
    }
    return combined;
}

function isBurstNoise(text, skipMarker = '') {
    const result = shouldSkipTranslation(text, { minAlphaChars: 1, skipMarker });
    return result.skip ? [true, result.reason] : [false, null];
}

// Every Unicode line boundary, so a stray \r or U+2028 cannot leave a line without its -# prefix.
const LINE_BREAK_RE = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u;

function originalSubtext(text) {
    // A combined reply shows less than this, and escaping the Markdown of a very long message can take seconds.
    const shown = String(text ?? '').slice(0, MERGED_ORIGINALS_LIMIT + 1);
    const [protectedText, tokens] = protectDiscordTokens(neutralizeBroadcastMentions(shown));
    const lines = [];
    for (const line of escapeMarkdownSafe(protectedText).split(LINE_BREAK_RE)) {
        const restored = restoreDiscordTokens(line, tokens).split(LINE_BREAK_RE).join(' ').trim();
        if (restored) lines.push(`-# ${restored}`);
    }
    return lines.join('\n');
}

// Escapes Discord markdown characters, plus quote, heading and list markers at the start of a \n-separated line.
const MARKDOWN_STOCK_RE = /[_\\~|*`]|(?<=^|\n)>(?:>>)?\s|\[.+\]\(.+\)|(?<=^|\n)#{1,3}|(?<=^|\n)\s*-/gu;

function escapeMarkdownSafe(text) {
    return String(text ?? '').replace(MARKDOWN_STOCK_RE, match => `\\${match}`);
}

function rawBurstFits(existing, candidateText) {
    if (existing.length + 1 > MAX_MERGED_MESSAGES) return false;
    const blocks = existing.map(item => originalSubtext(item.rawText)).filter(Boolean);
    let originalsLength = blocks.join('\n').length;
    const candidateOriginal = originalSubtext(candidateText);
    if (candidateOriginal) originalsLength += (originalsLength ? 1 : 0) + candidateOriginal.length;
    const combinedLength = combineBurstTexts([...existing.map(item => item.rawText), candidateText]).length;
    return originalsLength <= MERGED_ORIGINALS_LIMIT && combinedLength <= MERGED_TRANSLATION_LIMIT;
}

function leansToward(text, language) {
    if (!language) return false;
    const hint = detectLanguageHint(text);
    return hint !== null && sameLanguageFamily(hint.code, language);
}

function equivalentEdit(beforeText, afterText, glossaryPattern = null) {
    if (beforeText === afterText) return true;
    let [beforeProtected, beforeTokens] = protectDiscordTokens(beforeText);
    let [afterProtected, afterTokens] = protectDiscordTokens(afterText);
    if (glossaryPattern !== null && glossaryPattern !== undefined) {
        beforeProtected = protectGlossaryTerms(beforeProtected, beforeTokens, glossaryPattern);
        afterProtected = protectGlossaryTerms(afterProtected, afterTokens, glossaryPattern);
    }
    const hasWords = text => /[\p{L}\p{N}]/u.test(text);
    return JSON.stringify(beforeTokens) === JSON.stringify(afterTokens)
        && hasWords(beforeProtected) === hasWords(afterProtected)
        && sameEffectiveText(beforeProtected, afterProtected);
}

function compareIds(first, second) {
    const left = BigInt(first);
    const right = BigInt(second);
    return left < right ? -1 : left > right ? 1 : 0;
}

// A 404 means the message or channel is gone and a 403 means the bot lost access; neither is logged.
function isGoneOrForbidden(error) {
    return error?.status === 404 || error?.status === 403;
}

// Role rules need the guild member: a discord.js message author is a User without roles.
function messageMember(message) {
    const author = message?.author ?? null;
    return message?.member
        ?? (author?.id ? message?.guild?.members?.cache?.get?.(String(author.id)) : null)
        ?? author;
}

function isSameId(first, second) {
    if (first === null || first === undefined || second === null || second === undefined) return false;
    return String(first) === String(second);
}

function englishSensitiveSentence(kinds, wholeMessageSkipped) {
    const ordered = SENSITIVE_TYPE_ORDER.filter(kind => kinds.includes(kind));
    if (!ordered.length) return '';
    let subject;
    if (ordered.length === 1) {
        subject = SENSITIVE_SUBJECT_FIRST[ordered[0]];
    } else if (ordered.length === 2) {
        subject = `${SENSITIVE_SUBJECT_FIRST[ordered[0]]} and ${SENSITIVE_SUBJECT_NEXT[ordered[1]]}`;
    } else {
        const middle = ordered.slice(1, -1).map(kind => SENSITIVE_SUBJECT_NEXT[kind]).join(', ');
        subject = `${SENSITIVE_SUBJECT_FIRST[ordered[0]]}, ${middle}, and ${SENSITIVE_SUBJECT_NEXT[ordered[ordered.length - 1]]}`;
    }
    const verb = ordered.length > 1 ? 'were' : 'was';
    if (wholeMessageSkipped) return `${subject} ${verb} detected, so this message was not translated.`;
    return `${subject} ${verb} detected and ${verb} not translated.`;
}

function resolveNoticeLanguages(languages) {
    const nonEnglish = [];
    for (const rawCode of languages) {
        const normalized = normalizeLanguageCode(rawCode);
        if (!normalized || normalized === AUTO_LANGUAGE_CODE
            || sameLanguageFamily(normalized, 'en') || nonEnglish.includes(normalized)) continue;
        nonEnglish.push(normalized);
        if (nonEnglish.length >= 3) break;
    }
    return ['en', ...nonEnglish];
}

function collectMaskedSensitiveTypes(texts) {
    const found = new Set();
    for (const text of texts) {
        for (const kind of detectSensitiveTypes(text)) found.add(kind);
    }
    return SENSITIVE_TYPE_ORDER.filter(kind => found.has(kind));
}

function buildSensitiveNoticeEmbed(notice) {
    return new EmbedBuilder()
        .setDescription(fitEmbedText(notice))
        .setColor(SENSITIVE_NOTICE_COLOR);
}

function buildTranslationEmbed(results, { sensitiveNotice = null } = {}) {
    const noticeClean = sensitiveNotice ? fitEmbedText(sensitiveNotice, 800) : '';
    if (results.length === 1) {
        const item = results[0];
        const sourceLabel = item.sourceLanguage ? languageLabel(item.sourceLanguage) : 'Auto-Detected';
        const targetLabel = languageLabel(item.targetLanguage);
        const bodyLimit = noticeClean ? Math.max(200, 3800 - noticeClean.length - 2) : 3800;
        const body = fitEmbedText(item.text, bodyLimit);
        const description = noticeClean ? `${body}\n\n${noticeClean}` : body;
        return new EmbedBuilder()
            .setDescription(description)
            .setColor(TRANSLATION_EMBED_COLOR)
            .setAuthor({ name: `${sourceLabel} \u2192 ${targetLabel}`.slice(0, 256) });
    }
    const maxResultFields = MAX_EMBED_FIELDS - (noticeClean ? 1 : 0);
    const items = results.slice(0, maxResultFields);
    const budget = Math.max(500, EMBED_TOTAL_BUDGET - (noticeClean ? noticeClean.length + 20 : 0));
    const perFieldLimit = Math.min(1000, Math.max(120, Math.floor(budget / Math.max(1, items.length)) - 80));
    const embed = new EmbedBuilder().setColor(TRANSLATION_EMBED_COLOR).setAuthor({ name: 'Translation' });
    for (const item of items) {
        const sourceLabel = item.sourceLanguage ? languageLabel(item.sourceLanguage) : 'Auto-Detected';
        const targetLabel = languageLabel(item.targetLanguage);
        embed.addFields({
            name: `${sourceLabel} \u2192 ${targetLabel}`.slice(0, 256),
            value: fitEmbedText(item.text, perFieldLimit),
            inline: false
        });
    }
    if (noticeClean) embed.addFields({ name: '\u200b', value: fitEmbedText(noticeClean, 1000), inline: false });
    return embed;
}

function directionLabel(sourceLanguages, targetLanguage) {
    const labels = [];
    for (const code of sourceLanguages) {
        const label = code ? languageLabel(code) : null;
        if (label && !labels.includes(label)) labels.push(label);
    }
    return `${labels.join(' / ') || 'Auto-Detected'} \u2192 ${languageLabel(targetLanguage)}`.slice(0, 256);
}

function mergedParts(entries) {
    const originals = entries
        .map(([text]) => originalSubtext(text))
        .filter(Boolean)
        .join('\n');
    const byTarget = new Map();
    for (const [, results] of entries) {
        for (const item of results) {
            let group = byTarget.get(item.targetLanguage);
            if (!group) {
                group = { sources: [], lines: [] };
                byTarget.set(item.targetLanguage, group);
            }
            group.sources.push(item.sourceLanguage);
            group.lines.push(item.text);
        }
    }
    return { originals, byTarget };
}

function mergedEmbedFits(entries) {
    if (entries.length > MAX_MERGED_MESSAGES) return false;
    const { originals, byTarget } = mergedParts(entries);
    if (originals.length > MERGED_ORIGINALS_LIMIT || byTarget.size > MAX_EMBED_FIELDS) return false;
    let totalChars = originals.length;
    for (const group of byTarget.values()) {
        const joinedLength = group.lines.join('\n').length;
        if (joinedLength > MERGED_TRANSLATION_LIMIT) return false;
        totalChars += joinedLength + 60;
    }
    return totalChars <= 5500;
}

function buildMergedTranslationEmbed(entries, { sensitiveNotice = null } = {}) {
    if (entries.length === 1) {
        return buildTranslationEmbed(entries[0][1], { sensitiveNotice });
    }
    const noticeClean = sensitiveNotice ? fitEmbedText(sensitiveNotice, 800) : '';
    const merged = mergedParts(entries);
    const originals = fitEmbedText(merged.originals, MERGED_ORIGINALS_LIMIT);
    const { byTarget } = merged;
    if (byTarget.size === 1) {
        const [[target, group]] = [...byTarget.entries()];
        const noticeLength = noticeClean ? noticeClean.length + 2 : 0;
        const bodyLimit = Math.max(200, 3800 - originals.length - 2 - noticeLength);
        const body = fitEmbedText(group.lines.join('\n'), bodyLimit);
        const description = noticeClean
            ? `${originals}\n\n${body}\n\n${noticeClean}`
            : `${originals}\n\n${body}`;
        return new EmbedBuilder()
            .setDescription(description)
            .setColor(TRANSLATION_EMBED_COLOR)
            .setAuthor({ name: directionLabel(group.sources, target) });
    }
    const maxTargetFields = MAX_EMBED_FIELDS - (noticeClean ? 1 : 0);
    const targetItems = [...byTarget.entries()].slice(0, maxTargetFields);
    const remainingBudget = Math.max(
        500,
        EMBED_TOTAL_BUDGET - originals.length - (noticeClean ? noticeClean.length + 20 : 0)
    );
    const perFieldLimit = Math.min(
        MERGED_TRANSLATION_LIMIT,
        Math.max(100, Math.floor(remainingBudget / Math.max(1, targetItems.length)) - 80)
    );
    const embed = new EmbedBuilder().setDescription(originals).setColor(TRANSLATION_EMBED_COLOR)
        .setAuthor({ name: 'Translation' });
    for (const [target, group] of targetItems) {
        embed.addFields({
            name: directionLabel(group.sources, target),
            value: fitEmbedText(group.lines.join('\n'), perFieldLimit),
            inline: false
        });
    }
    if (noticeClean) embed.addFields({ name: '\u200b', value: fitEmbedText(noticeClean, 1000), inline: false });
    return embed;
}

class TranslationService {
    constructor({ client, store, router, settings, guildId = null, alerts = null, consoleObject = console,
        debugLog = null, now = () => Date.now(), monotonic = () => performance.now() }) {
        this.client = client;
        this.store = store;
        this.router = router;
        this.settings = settings ?? {};
        this.guildId = guildId === null || guildId === undefined ? null : String(guildId);
        this.alerts = alerts;
        this.console = consoleObject;
        this.debugLog = debugLog;
        this.now = now;
        this.monotonic = monotonic;
        this.channelLocks = new Map();
        this.pulseWaiters = new Map();
        this.burstGraceSeconds = DEFAULT_BURST_GRACE_SECONDS;
        this.typingHoldSeconds = DEFAULT_TYPING_HOLD_SECONDS;
        this.recentCredentialPairSeconds = RECENT_CREDENTIAL_PAIR_SECONDS;
        this.closing = false;
        this.replyMap = new Map();
        this.waiting = new Map();
        this.pendingWaitingEdits = new Map();
        this.pendingWaitingDeletes = new Set();
        // Messages per channel whose text was taken for a translation, kept until no handler runs in the channel. A change
        // to one of them waits for the channel lock, and then corrects the posted translation.
        this.translating = new Map();
        this.rawBurst = new Map();
        this.held = new Map();
        this.heldMessages = new Map();
        this.heldFirstMs = new Map();
        this.typingUntil = new Map();
        this.recentCredentialFragments = new Map();
        this.recentCredentialPrompts = new Map();
        this.flaggedCredentialMessages = new Map();
        this.learnedChannelLanguages = new Map();
        this.learnedUserChannelLanguages = new Map();
        this.learnedUserLanguages = new Map();
        this.learnedRoleLanguages = new Map();
        this.speakerLanguages = new Map();
        this.floodWindows = new Map();
        this.rateNoticeUntil = new Map();
        this.glossaryTerms = null;
        this.glossaryPattern = buildGlossaryPattern();
        this.cleanupTimer = null;
        this.cleanupFailures = new FailureStreak();
        this.hydrateRuntimeState();
    }

    hydrateRuntimeState() {
        const loader = this.store?.getRuntimeChannelState;
        if (typeof loader !== 'function') return;
        const runtime = loader.call(this.store);
        if (!runtime || typeof runtime !== 'object') return;
        this.learnedChannelLanguages = new Map(Object.entries(runtime.channel_languages || {}));
        this.learnedUserLanguages = new Map(Object.entries(runtime.user_languages || {}));
        this.learnedUserChannelLanguages = new Map(Object.entries(runtime.user_channel_languages || {}));
        this.learnedRoleLanguages = new Map(Object.entries(runtime.role_languages || {}));
        this.speakerLanguages = new Map(Object.entries(runtime.speaker_languages || {})
            .map(([userId, lang]) => [userId, Array(SPEAKER_LANGUAGE_MIN_SAMPLES).fill(lang)]));
    }

    get glossary() {
        const terms = (this.settings.glossaryTerms || []).map(term => String(term));
        if (this.glossaryTerms === null || JSON.stringify(terms) !== JSON.stringify(this.glossaryTerms)) {
            this.glossaryTerms = terms;
            this.glossaryPattern = buildGlossaryPattern(terms);
        }
        return this.glossaryPattern;
    }

    get defaultLanguage() {
        return normalizeLanguageCode(this.settings.defaultLanguage) || 'en';
    }

    get minAlphaChars() {
        return Math.max(1, Number(this.settings.minAlphaChars ?? 3) || 3);
    }

    get deeplContextMessages() {
        const value = Math.trunc(Number(this.settings.deeplContextMessages ?? 3));
        return Number.isFinite(value) ? Math.max(0, Math.min(DEEPL_CONTEXT_MAX_MESSAGES, value)) : 0;
    }

    // Returns up to deeplContextMessages earlier messages in the channel as DeepL background text. Only
    // cached human messages from the last half hour count, oldest first. A message that looks like it
    // holds credentials, or that the bot flagged as one, is never included.
    deeplContext(message) {
        const limit = this.deeplContextMessages;
        const channelId = message?.channelId ?? message?.channel?.id;
        if (limit <= 0 || channelId === undefined || channelId === null || message?.id === undefined) return null;
        const created = message.createdTimestamp ?? message.createdAt?.getTime?.() ?? null;
        const prior = this.cachedMessagesFor(message.channel)
            .filter(item => this.isHumanChannelMessage(item, channelId)
                && compareIds(item.id, message.id) < 0
                && !this.flaggedCredentialMessages.has(String(item.id)))
            .sort((left, right) => compareIds(right.id, left.id));
        const lines = [];
        for (const item of prior) {
            if (lines.length >= limit) break;
            const itemCreated = item.createdTimestamp ?? item.createdAt?.getTime?.() ?? null;
            if (created !== null && itemCreated !== null && created - itemCreated > DEEPL_CONTEXT_MAX_AGE_MS) break;
            const credentialIndices = new Set();
            const [protectedText] = protectDiscordTokens(extractMessageText(item), { credentialIndicesOut: credentialIndices });
            if (credentialIndices.size || containsCredentials(protectedText, { ignorePlaceholders: true })) continue;
            const line = protectedText.replace(ANY_PLACEHOLDER_TEXT_RE, ' ').split(/\s+/u).filter(Boolean).join(' ');
            // Flags are kept in memory only, so a restart loses those of the messages before it.
            if (!line || this.detectCrossMessageCredentialTypes(item).length || this.completesCredentialPair(item, prior)) continue;
            lines.push(line);
        }
        if (!lines.length) return null;
        return [...lines.reverse().join('\n')].slice(-DEEPL_CONTEXT_MAX_CHARS).join('');
    }

    // Whether a message holds the password for a login in the author's previous message, also with others in between.
    completesCredentialPair(message, prior) {
        const previous = prior.find(item => isSameId(item.author.id, message.author.id) && compareIds(item.id, message.id) < 0);
        return previous !== undefined && this.withinCredentialWindow(previous, message, this.recentCredentialPairSeconds)
            && Boolean(detectCredentialPair(extractMessageText(previous), extractMessageText(message)));
    }

    get skipMarker() {
        return String(this.settings.skipMarker ?? '').trim();
    }

    get editSyncSeconds() {
        const value = Number(this.settings.editSyncSeconds ?? 300);
        return Number.isFinite(value) ? Math.max(0, value) : 300;
    }

    get rateLimitMax() {
        const value = Number(this.settings.channelRateLimitCount ?? 30);
        return Number.isFinite(value) ? Math.max(1, value) : 30;
    }

    get rateLimitWindowSeconds() {
        const value = Number(this.settings.channelRateLimitSeconds ?? 60);
        return Number.isFinite(value) ? Math.max(5, value) : 60;
    }

    get editSyncMs() {
        return this.editSyncSeconds * 1000;
    }

    beginShutdown() {
        this.closing = true;
        for (const waiters of this.pulseWaiters.values()) {
            for (const resolve of [...waiters]) resolve();
        }
    }

    async close() {
        this.beginShutdown();
        this.stopCleanupLoop();
    }

    startCleanupLoop() {
        if (this.cleanupTimer !== null) return;
        this.cleanupTimer = setInterval(() => {
            this.runCleanup().catch(error => this.cleanupFailures.fail('translation cleanup', '[TRANSLATION] Cleanup failed:', error));
        }, TRANSLATION_CLEANUP_INTERVAL_MS);
        this.cleanupTimer.unref?.();
    }

    stopCleanupLoop() {
        if (this.cleanupTimer !== null) clearInterval(this.cleanupTimer);
        this.cleanupTimer = null;
    }

    async runCleanup() {
        try {
            await this.pruneDeletedChannels();
            this.pruneExpiredMemory();
            if (typeof this.store?.pruneRetention === 'function') await this.store.pruneRetention();
        } catch (error) {
            this.cleanupFailures.fail('translation cleanup', '[TRANSLATION] Cleanup failed:', error);
            return;
        }
        this.cleanupFailures.succeed('translation cleanup', '[TRANSLATION] Cleanup recovered');
    }

    isEligibleChannel(channel) {
        if (!channel) return false;
        const guild = channel.guild ?? null;
        if (!guild || !isSameId(guild.id, this.guildId)) return false;
        if (typeof channel.isTextBased === 'function' && channel.isTextBased()) return true;
        return typeof channel.isThread === 'function' && channel.isThread();
    }

    // Channels with an unpaused rule of their own, or every channel while an unpaused member or role rule
    // covers every channel. Other channels return before any rule lookup.
    isTranslationChannel(channel) {
        if (!this.isEligibleChannel(channel)) return false;
        return Boolean(this.store?.ruleChannelIds?.has(String(channel.id)) || this.store?.hasChannelWideRules);
    }

    withChannelLock(channelId, work) {
        const key = String(channelId);
        const previous = this.channelLocks.get(key) ?? Promise.resolve();
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const next = previous.then(() => gate);
        this.channelLocks.set(key, next);
        return previous.catch(() => undefined).then(async () => {
            try {
                return await work();
            } finally {
                release();
                if (this.channelLocks.get(key) === next) this.channelLocks.delete(key);
            }
        });
    }

    pulseChannel(channelId) {
        const waiters = this.pulseWaiters.get(String(channelId));
        if (!waiters) return;
        for (const resolve of [...waiters]) resolve();
    }

    waitForPulse(channelId, timeoutMs) {
        const key = String(channelId);
        return new Promise(resolve => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                const waiters = this.pulseWaiters.get(key);
                if (waiters) {
                    waiters.delete(finish);
                    if (!waiters.size) this.pulseWaiters.delete(key);
                }
                resolve();
            };
            const timer = setTimeout(finish, Math.max(0, timeoutMs));
            let waiters = this.pulseWaiters.get(key);
            if (!waiters) {
                waiters = new Set();
                this.pulseWaiters.set(key, waiters);
            }
            waiters.add(finish);
        });
    }

    withinChannelRateLimit(channelId) {
        const now = this.monotonic();
        const key = String(channelId);
        let window = this.floodWindows.get(key);
        if (!window) {
            window = [];
            this.floodWindows.set(key, window);
        }
        const cutoff = now - this.rateLimitWindowSeconds * 1000;
        while (window.length && window[0] < cutoff) window.shift();
        if (window.length >= this.rateLimitMax) return false;
        window.push(now);
        return true;
    }

    async notifyRateLimited(channel) {
        const now = this.monotonic();
        const key = String(channel.id);
        if ((this.rateNoticeUntil.get(key) ?? 0) > now) return;
        this.rateNoticeUntil.set(key, now + this.rateLimitWindowSeconds * 1000);
        this.console.log(`[TRANSLATION] Channel ${key} reached its translation limit `
            + `(${this.rateLimitMax} messages/${this.rateLimitWindowSeconds}s); pausing auto-translation briefly.`);
        const window = this.floodWindows.get(key);
        const waitSeconds = window && window.length
            ? (window[0] + this.rateLimitWindowSeconds * 1000 - now) / 1000 : 0;
        const resumeUnix = Math.floor(this.now() / 1000 + Math.max(0, waitSeconds)) + 1;
        try {
            await channel.send({
                content: RATE_LIMIT_NOTICE.replace('{resume}', `<t:${resumeUnix}:R>`),
                allowedMentions: safeAllowedMentions()
            });
        } catch (error) {
            if (isGoneOrForbidden(error)) return;
            this.console.warn(`[TRANSLATION] Failed to send the translation limit notice in ${key}:`, error);
        }
    }

    trackReply(sourceMessageId, entry) {
        const key = String(sourceMessageId);
        if (!this.replyMap.has(key) && this.replyMap.size >= MAX_TRACKED_REPLIES) {
            let oldestKey = null;
            let oldestMs = Infinity;
            for (const [id, tracked] of this.replyMap) {
                if (tracked.lastMessageMs < oldestMs) {
                    oldestMs = tracked.lastMessageMs;
                    oldestKey = id;
                }
            }
            if (oldestKey !== null) this.replyMap.delete(oldestKey);
        }
        this.replyMap.set(key, entry);
    }

    sourceOf(tracked, messageId) {
        return tracked.sources.find(source => isSameId(source.messageId, messageId)) ?? null;
    }

    forgetGroup(tracked) {
        for (const source of tracked.sources) {
            if (this.replyMap.get(String(source.messageId)) === tracked) this.replyMap.delete(String(source.messageId));
        }
    }

    recordTyping(channel, user) {
        if (this.closing || !channel || !user || user.bot) return;
        const guild = channel.guild ?? null;
        if (!guild || !isSameId(guild.id, this.guildId)) return;
        if (!this.isTranslationChannel(channel) || this.typingHoldSeconds <= 0) return;
        this.typingUntil.set(`${String(channel.id)}:${String(user.id)}`,
            this.monotonic() + this.typingHoldSeconds * 1000);
        this.pulseChannel(channel.id);
    }

    nextWaitingIsSameAuthor(message) {
        const waiting = this.waiting.get(String(message.channel.id)) ?? [];
        const index = waiting.indexOf(message);
        if (index < 0) return false;
        return index + 1 < waiting.length && isSameId(waiting[index + 1].author?.id, message.author?.id);
    }

    hasNextWaiting(message) {
        const waiting = this.waiting.get(String(message.channel.id)) ?? [];
        const index = waiting.indexOf(message);
        return index >= 0 && index + 1 < waiting.length;
    }

    messageIsPendingInChannel(channelId, messageId) {
        const key = String(channelId);
        if (this.translating.get(key)?.has(String(messageId))) return true;
        if ((this.rawBurst.get(key) ?? []).some(item => isSameId(item.message.id, messageId))) return true;
        if ((this.held.get(key) ?? []).some(item => isSameId(item.messageId, messageId))) return true;
        return (this.waiting.get(key) ?? []).some(msg => isSameId(msg.id, messageId));
    }

    async waitForFollowup(channelId, message, arrivedMs) {
        if (this.closing) return false;
        if (this.nextWaitingIsSameAuthor(message)) return true;
        const key = String(channelId);
        if (this.hasNextWaiting(message) || !((this.rawBurst.get(key) ?? []).length || (this.held.get(key) ?? []).length)) {
            return false;
        }
        const firstMs = this.heldFirstMs.get(key) ?? arrivedMs;
        const hardCap = firstMs + MAX_BURST_HOLD_SECONDS * 1000;
        const baseDeadline = arrivedMs + Math.max(0, this.burstGraceSeconds) * 1000;
        while (!this.closing) {
            const typingDeadline = this.typingUntil.get(`${key}:${String(message.author?.id)}`) ?? 0;
            const deadline = Math.min(hardCap, Math.max(baseDeadline, typingDeadline));
            const remaining = deadline - this.monotonic();
            if (remaining <= 0) return this.nextWaitingIsSameAuthor(message);
            const wait = this.waitForPulse(key, remaining);
            if (this.hasNextWaiting(message)) {
                await wait;
                return this.nextWaitingIsSameAuthor(message);
            }
            await wait;
            if (this.hasNextWaiting(message)) return this.nextWaitingIsSameAuthor(message);
        }
        return false;
    }

    learnedUserLanguage(userId, channelId = null) {
        const uid = String(userId);
        if (channelId !== null && channelId !== undefined) {
            const scoped = this.learnedUserChannelLanguages.get(`${String(channelId)}:${uid}`);
            if (scoped) return scoped;
        }
        return this.learnedUserLanguages.get(uid) ?? null;
    }

    learnedRoleLanguage(roleId, channelId = null) {
        if (channelId === null || channelId === undefined) return null;
        return this.learnedRoleLanguages.get(`${String(channelId)}:${String(roleId)}`) ?? null;
    }

    // Returns the language most of a member's recent longer messages were detected in, if one clearly leads.
    speakerLanguage(userId) {
        const history = this.speakerLanguages.get(String(userId));
        if (!history || history.length < SPEAKER_LANGUAGE_MIN_SAMPLES) return null;
        const counts = new Map();
        let best = null;
        for (const language of history) {
            counts.set(language, (counts.get(language) ?? 0) + 1);
            if (best === null || counts.get(language) > counts.get(best)) best = language;
        }
        return counts.get(best) * 3 >= history.length * 2 ? best : null;
    }

    // Records the detected language of a message long enough for detection to be reliable.
    rememberSpeakerLanguage(userId, language, text) {
        const code = normalizeLanguageCode(language) || normalizeDetectedLanguage(language);
        if (!code || this.filterViewOf(text).contentLetters < SPEAKER_LANGUAGE_MIN_LETTERS) return;
        const uid = String(userId);
        let history = this.speakerLanguages.get(uid);
        if (history) {
            this.speakerLanguages.delete(uid);
        } else {
            if (this.speakerLanguages.size >= MAX_SPEAKER_LANGUAGE_MEMBERS) {
                this.speakerLanguages.delete(this.speakerLanguages.keys().next().value);
            }
            history = [];
        }
        history.push(code);
        if (history.length > SPEAKER_LANGUAGE_HISTORY) history.shift();
        this.speakerLanguages.set(uid, history);
    }

    // Remembers a detected language, and saves the member's usual language when it changed.
    async recordSpeakerLanguage(userId, language, text) {
        const previous = this.speakerLanguage(userId);
        this.rememberSpeakerLanguage(userId, language, text);
        const current = this.speakerLanguage(userId);
        if (current === previous || typeof this.store?.saveSpeakerLanguage !== 'function') return;
        try {
            await this.store.saveSpeakerLanguage(userId, current);
        } catch (error) {
            console.log(`[TRANSLATION] Failed to save the usual language of member ${userId}: ${error?.message ?? error}`);
        }
    }

    filterViewOf(text, { builtin = true, skipWords = [], typos = false } = {}) {
        const [protectedText, tokens] = protectDiscordTokens(text);
        return lessChatterView(protectGlossaryTerms(protectedText, tokens, this.glossary, { typos }),
            { builtin, skipWords, typos });
    }

    // Languages a rule translates between, with the one a two-way Auto-Detect rule learned. A one-way rule
    // never translates into its learned language, and one wrong detection is enough to change that
    // language, so it does not count there.
    ruleLanguages(rule, channelId) {
        const languages = new Set();
        for (const code of [
            normalizeLanguageCode(rule.target_language),
            normalizeLanguageCode(rule.counterpart_language) || this.defaultLanguage
        ]) {
            if (code) languages.add(code);
        }
        if (rule.target_language === AUTO_LANGUAGE_CODE && rule.bidirectional !== false
            && channelId !== null && channelId !== undefined) {
            let learned;
            if (rule.target_type === 'channel') learned = this.learnedChannelLanguages.get(String(channelId));
            else if (rule.target_type === 'user') learned = this.learnedUserLanguage(rule.target_id, channelId);
            else learned = this.learnedRoleLanguage(rule.target_id, channelId);
            if (learned) languages.add(learned);
        }
        return languages;
    }

    // Applies a rule's optional filters; returns null to skip the message, or the languages it may be
    // detected as (empty allows any). Every filter is off until it is set on the rule: Less Chatter's
    // shared chat words, the rule's own skip words, the minimum letters, and the short message check.
    ruleFilter(viewFor, { rule, authorId, channelId }) {
        const lessChatter = ruleSensitivity(rule) === LESS_CHATTER;
        const skipWords = ruleSkipWords(rule);
        const minimum = ruleMinLetters(rule);
        const shortCheck = ruleShortCheckLetters(rule);
        if (!lessChatter && !skipWords.length && !minimum && !shortCheck) return [];
        const view = viewFor(lessChatter, skipWords, ruleTypoTolerance(rule));
        if (view.chatter || (minimum && view.letters < minimum)) return null;
        if (!shortCheck) return [];
        return this.shortCheckSources(view, { threshold: shortCheck, rule, authorId, channelId });
    }

    // Returns the languages a short message may be detected as (empty allows any). Providers guess the
    // language of short text unreliably, so a message below the threshold, without accented or
    // non-Latin letters, may only be detected as one of the rule's languages or the member's usual
    // language. Up to twice the threshold, the same applies once the member's usual language is known.
    shortCheckSources(view, { threshold, rule, authorId, channelId }) {
        if (view.distinctiveLetters || view.contentLetters >= 2 * threshold) return [];
        const speaker = this.speakerLanguage(authorId);
        if (view.contentLetters >= threshold && !speaker) return [];
        const languages = this.ruleLanguages(rule, channelId);
        if (speaker) languages.add(speaker);
        return [...languages].sort();
    }

    roleIdsOf(author) {
        const roles = author?.roles;
        if (!roles) return new Set();
        const cached = roles.cache;
        if (cached && typeof cached.keys === 'function') return new Set([...cached.keys()].map(String));
        if (Array.isArray(roles)) return new Set(roles.map(role => String(role?.id ?? role)));
        if (typeof roles[Symbol.iterator] === 'function') {
            return new Set([...roles].map(role => String(role?.id ?? role)));
        }
        return new Set();
    }

    // Whether the text is long or distinctive enough for its detected language to be reliable.
    identifiesLanguage(text, language) {
        const view = this.filterViewOf(text);
        return view.distinctiveLetters
            || view.contentLetters >= SPEAKER_LANGUAGE_MIN_LETTERS
            || hasKnownWord(stripNonTranslatableSegments(text), language);
    }

    // Remembers the author's detected language for two-way Auto-Detect replies. A short text that could be
    // a misdetection may set the first language, but never replaces a learned one: replies would go out in
    // the wrong language until the next longer message.
    async recordLearnedLanguages({ channelId, context, author, results, text }) {
        const replaces = (previous, source) => !previous || sameLanguageFamily(previous, source)
            || this.identifiesLanguage(text, source);
        const authorRoleIds = this.roleIdsOf(author);
        let channelUpdate = null;
        const userUpdates = [];
        const roleUpdates = [];
        for (const item of results) {
            const source = normalizeLanguageCode(item.sourceLanguage);
            if (!source) continue;
            const channelRule = context.channelRule ?? null;
            if (channelRule !== null && channelRule.target_language === AUTO_LANGUAGE_CODE) {
                const counterpart = normalizeLanguageCode(channelRule.counterpart_language) || this.defaultLanguage;
                const previous = this.learnedChannelLanguages.get(String(channelId));
                if (!sameLanguageFamily(source, counterpart) && previous !== source && replaces(previous, source)) {
                    this.learnedChannelLanguages.set(String(channelId), source);
                    channelUpdate = [String(channelId), source];
                }
            }
            for (const rule of context.userRules ?? []) {
                if (rule.target_language !== AUTO_LANGUAGE_CODE || !isSameId(rule.target_id, author?.id)) continue;
                const counterpart = normalizeLanguageCode(rule.counterpart_language) || this.defaultLanguage;
                if (sameLanguageFamily(source, counterpart)) continue;
                const userId = String(author.id);
                const scopedKey = `${String(channelId)}:${userId}`;
                const prevScoped = this.learnedUserChannelLanguages.get(scopedKey);
                const prevGlobal = this.learnedUserLanguages.get(userId);
                if (!replaces(prevScoped || prevGlobal, source)) continue;
                this.learnedUserChannelLanguages.set(scopedKey, source);
                if (!this.learnedUserLanguages.has(userId) && this.learnedUserLanguages.size >= MAX_LEARNED_USER_LANGUAGES) {
                    const oldest = this.learnedUserLanguages.keys().next().value;
                    if (oldest !== undefined) this.learnedUserLanguages.delete(oldest);
                }
                this.learnedUserLanguages.set(userId, source);
                if (prevScoped !== source || prevGlobal !== source) userUpdates.push([String(channelId), userId, source]);
            }
            for (const rule of context.roleRules ?? []) {
                const roleId = String(rule.target_id);
                if (rule.target_language !== AUTO_LANGUAGE_CODE || !authorRoleIds.has(roleId)) continue;
                const counterpart = normalizeLanguageCode(rule.counterpart_language) || this.defaultLanguage;
                if (sameLanguageFamily(source, counterpart)) continue;
                const key = `${String(channelId)}:${roleId}`;
                const previous = this.learnedRoleLanguages.get(key);
                if (previous === source || !replaces(previous, source)) continue;
                this.learnedRoleLanguages.set(key, source);
                roleUpdates.push([String(channelId), roleId, source]);
            }
        }
        if (typeof this.store?.saveLearnedLanguages === 'function'
            && (channelUpdate !== null || userUpdates.length || roleUpdates.length)) {
            await this.store.saveLearnedLanguages({
                channelLanguage: channelUpdate,
                userChannelLanguages: userUpdates,
                roleChannelLanguages: roleUpdates
            });
        }
    }

    noticeNeedsProvider(kinds, languages) {
        const ordered = SENSITIVE_TYPE_ORDER.filter(kind => kinds.includes(kind));
        if (!ordered.length) return false;
        const resolved = resolveNoticeLanguages(languages);
        for (const code of resolved.slice(1)) {
            if (ordered.length !== 1 || !Object.hasOwn(STATIC_SENSITIVE_NOTICES, code)) return true;
        }
        return false;
    }

    async formatSensitiveNotice(kinds, { languages = [], wholeMessageSkipped = false } = {}) {
        const ordered = SENSITIVE_TYPE_ORDER.filter(kind => kinds.includes(kind));
        if (!ordered.length) return null;
        const english = englishSensitiveSentence(ordered, wholeMessageSkipped);
        const lines = [`-# ${WARNING_EMOJI} **EN:** ${english}`];
        const resolved = resolveNoticeLanguages(languages);
        for (const code of resolved.slice(1)) {
            let localized = ordered.length === 1
                ? STATIC_SENSITIVE_NOTICES[code]?.[`${ordered[0]}:${Boolean(wholeMessageSkipped)}`] ?? null
                : null;
            if (localized === null) {
                try {
                    const translated = await this.router.translate(english, {
                        targetLanguage: code,
                        sourceLanguage: 'en',
                        useCache: true
                    });
                    const candidate = String(translated?.text ?? '').trim();
                    if (candidate) localized = candidate;
                } catch (error) {
                    if (!(error instanceof AllProvidersUnavailableError)) throw error;
                    localized = null;
                }
            }
            if (localized) lines.push(`-# ${WARNING_EMOJI} **${code.toUpperCase()}:** ${localized}`);
        }
        return lines.join('\n');
    }

    contextLanguages(channelId, context, rawText) {
        const langs = [];
        const [hintSample] = protectDiscordTokens(rawText);
        const hint = detectLanguageHint(hintSample);
        if (hint !== null && hint.confidence >= 0.78) langs.push(hint.code);
        const allRules = [];
        if (context.channelRule) allRules.push(context.channelRule);
        allRules.push(...(context.userRules ?? []), ...(context.roleRules ?? []));
        for (const rule of allRules) {
            let target = String(rule.target_language || '');
            if (target === AUTO_LANGUAGE_CODE) {
                const targetType = rule.target_type;
                const targetId = String(rule.target_id ?? '');
                if (targetType === 'channel') target = this.learnedChannelLanguages.get(targetId) ?? '';
                else if (targetType === 'user') target = this.learnedUserLanguage(targetId, channelId) ?? '';
                else if (targetType === 'role') target = this.learnedRoleLanguage(targetId, channelId) ?? '';
            }
            if (target) langs.push(target);
            if (rule.counterpart_language) langs.push(String(rule.counterpart_language));
        }
        return langs;
    }

    async sendSensitiveNotice(message, kinds, { context = null, rawText = null } = {}) {
        if (!kinds.length) return;
        const resolved = context ?? await this.resolveChannelContext(message.channel);
        if (!(resolved.channelRule || (resolved.userRules ?? []).length || (resolved.roleRules ?? []).length)) return;
        if (!this.withinChannelRateLimit(message.channel.id)) return;
        const sample = rawText !== null && rawText !== undefined ? rawText : extractMessageText(message);
        const langs = this.contextLanguages(message.channel.id, resolved, sample);
        const notice = await this.formatSensitiveNotice(kinds, { languages: langs, wholeMessageSkipped: true });
        if (!notice) return;
        try {
            await message.reply({
                embeds: [buildSensitiveNoticeEmbed(notice)],
                allowedMentions: safeAllowedMentions()
            });
        } catch (error) {
            if (isGoneOrForbidden(error)) return;
            this.console.warn(`[TRANSLATION] Failed to send sensitive-content notice in ${message.channel.id}:`, error);
        }
    }

    async buildGroupEmbed(sources) {
        const maskedKinds = collectMaskedSensitiveTypes(sources.map(source => source.content));
        let notice = null;
        if (maskedKinds.length) {
            const noticeLanguages = [];
            for (const source of sources) {
                for (const result of source.results) {
                    noticeLanguages.push(result.sourceLanguage, result.targetLanguage);
                }
            }
            notice = await this.formatSensitiveNotice(maskedKinds, {
                languages: noticeLanguages,
                wholeMessageSkipped: false
            });
        }
        return buildMergedTranslationEmbed(sources.map(source => [source.content, source.results]), {
            sensitiveNotice: notice
        });
    }

    // discord.js caches received, sent and fetched messages per channel and sweeps old ones.
    cachedMessagesFor(channel) {
        const cache = channel?.messages?.cache;
        return cache && typeof cache.values === 'function' ? [...cache.values()] : [];
    }

    async sendReply(replyTo, authorId, sources) {
        const embed = await this.buildGroupEmbed(sources);
        let sent;
        try {
            sent = await replyTo.reply({ embeds: [embed], allowedMentions: safeAllowedMentions(), failIfNotExists: false });
        } catch (error) {
            if (isGoneOrForbidden(error)) return;
            this.console.warn(`[TRANSLATION] Failed to send translation reply in ${replyTo.channel?.id}:`, error);
            return;
        }
        if (this.editSyncSeconds <= 0) return;
        const tracked = new TrackedTranslationReply({
            channelId: replyTo.channel.id,
            authorId,
            replyMessageId: sent.id,
            sources: [...sources],
            lastMessageMs: this.monotonic()
        });
        for (const source of sources) this.trackReply(source.messageId, tracked);
    }

    async flushHeld(channelId) {
        const key = String(channelId);
        const sources = this.held.get(key) ?? [];
        // The deletion of a message waits for the channel lock, and then removes its text from the reply.
        const messages = (this.heldMessages.get(key) ?? []).filter(message => !this.pendingWaitingDeletes.has(String(message.id)));
        this.held.delete(key);
        this.heldMessages.delete(key);
        this.heldFirstMs.delete(key);
        if (sources.length && messages.length) {
            const last = messages[messages.length - 1];
            await this.sendReply(last, last.author?.id, sources);
        }
    }

    async editGroupReply(channel, tracked) {
        const embed = await this.buildGroupEmbed(tracked.sources);
        try {
            // MessageManager edits and deletes by ID with one request, cached or not.
            await channel.messages.edit(String(tracked.replyMessageId), {
                embeds: [embed],
                allowedMentions: safeAllowedMentions()
            });
        } catch (error) {
            if (isGoneOrForbidden(error)) {
                this.forgetGroup(tracked);
                return false;
            }
            this.console.warn(`[TRANSLATION] Failed to update edited translation in ${channel.id}:`, error);
            return false;
        }
        return true;
    }

    async deleteReplySafely(channel, messageId) {
        try {
            await channel.messages.delete(String(messageId));
        } catch {
            // The reply or its message was already gone.
        }
    }

    async retranslateCombinedSources(channel, authorId, sources, { author = null, logMessage = null } = {}) {
        let resolvedAuthor = author;
        if (resolvedAuthor === null) {
            const guild = channel?.guild ?? null;
            resolvedAuthor = guild?.members?.cache?.get?.(String(authorId))
                ?? guild?.members?.cache?.get?.(authorId)
                ?? { id: String(authorId), roles: [] };
        }
        const combinedText = combineBurstTexts(sources.map(source => source.content));
        const skipResult = shouldSkipTranslation(combinedText, { minAlphaChars: this.minAlphaChars, skipMarker: this.skipMarker });
        if (skipResult.skip) return [];
        const context = await this.resolveChannelContext(channel);
        const targets = this.neededTargets({
            context,
            author: resolvedAuthor,
            cleanText: combinedText,
            channelId: channel.id
        });
        if (!targets.length) return [];
        if (!this.withinChannelRateLimit(channel.id)) {
            if (logMessage !== null) this.logNotTranslated(logMessage, "the channel's translation limit was reached");
            await this.notifyRateLimited(channel);
            return null;
        }
        let results;
        try {
            results = await this.translateMessageIntoTargets(combinedText, {
                targets,
                raiseOnUnavailable: true
            });
        } catch (error) {
            if (error instanceof AllProvidersUnavailableError) {
                if (logMessage !== null) this.logNotTranslated(logMessage, 'no translation service was available');
                return null;
            }
            throw error;
        }
        if (results.length) {
            await this.recordLearnedLanguages({
                channelId: channel.id,
                context,
                author: resolvedAuthor,
                results,
                text: combinedText
            });
        }
        return results;
    }

    async removeSource(channel, tracked, source) {
        const wasCombined = isCombinedGroup(tracked);
        const index = tracked.sources.indexOf(source);
        if (index >= 0) tracked.sources.splice(index, 1);
        if (this.replyMap.get(String(source.messageId)) === tracked) {
            this.replyMap.delete(String(source.messageId));
        }
        if (!tracked.sources.length) {
            await this.deleteReplySafely(channel, tracked.replyMessageId);
            return;
        }
        if (wasCombined) {
            const results = await this.retranslateCombinedSources(channel, tracked.authorId, tracked.sources);
            if (results === null) return;
            if (!results.length) {
                this.forgetGroup(tracked);
                await this.deleteReplySafely(channel, tracked.replyMessageId);
                return;
            }
            for (const item of tracked.sources.slice(0, -1)) item.results = [];
            tracked.sources[tracked.sources.length - 1].results = results;
        }
        await this.editGroupReply(channel, tracked);
    }

    async resolveChannelContext(channel, { includePaused = false } = {}) {
        const channelId = String(channel?.id ?? '');
        const rules = this.store.listRules();
        let channelRule = null;
        const scoped = { user: new Map(), role: new Map() };
        const everywhere = { user: new Map(), role: new Map() };
        for (const rule of rules) {
            if (rule.paused && !includePaused) continue;
            const ruleType = rule.target_type;
            if (ruleType === 'channel') {
                if (isSameId(rule.target_id, channelId)) channelRule = rule;
                continue;
            }
            if (ruleType !== 'user' && ruleType !== 'role') continue;
            const targetId = String(rule.target_id);
            const scope = ruleChannelId(rule);
            if (scope !== null && scope === channelId) {
                scoped[ruleType].set(targetId, rule);
            } else if (scope === null) {
                everywhere[ruleType].set(targetId, rule);
            }
        }
        const activeFor = type => {
            const active = [...scoped[type].values()];
            for (const [targetId, rule] of everywhere[type]) {
                if (!scoped[type].has(targetId)) active.push(rule);
            }
            return active;
        };
        return {
            channelRule,
            userRules: activeFor('user'),
            roleRules: activeFor('role')
        };
    }

    neededTargets({ context, author, cleanText, channelId = null }) {
        const hint = detectLanguageHint(cleanText);
        const authorRoleIds = this.roleIdsOf(author);
        const authorId = String(author?.id ?? '');
        const needed = [];
        const seenTargets = new Set();
        const filterViews = new Map();
        const filterView = (builtin, skipWords, typos) => {
            const key = JSON.stringify([builtin, skipWords, typos]);
            if (!filterViews.has(key)) filterViews.set(key, this.filterViewOf(cleanText, { builtin, skipWords, typos }));
            return filterViews.get(key);
        };

        const add = (targetLanguage, expectedSource, {
            rule,
            requiredSource = null,
            reverseFallback = null
        } = {}) => {
            const normalized = normalizeLanguageCode(targetLanguage);
            if (!normalized || seenTargets.has(normalized)) return;
            const normalizedRequired = requiredSource ? normalizeLanguageCode(requiredSource) : null;
            const normalizedFallback = reverseFallback ? normalizeLanguageCode(reverseFallback) : null;
            if (hint !== null) {
                if (normalizedRequired) {
                    if (hint.confidence >= 0.78 && sameLanguageFamily(hint.code, normalized)) return;
                    if (hint.confidence >= 0.78
                        && !sameLanguageFamily(hint.code, normalizedRequired)
                        && !cousinLanguageGroup(hint.code, normalizedRequired)) return;
                } else if (hint.confidence >= 0.78 && sameLanguageFamily(hint.code, normalized)) {
                    return;
                }
            }
            // A rule that filters the message out leaves the direction free for other rules.
            const plausibleSources = this.ruleFilter(filterView, { rule, authorId, channelId });
            if (plausibleSources === null) return;
            seenTargets.add(normalized);
            const fallback = normalizedFallback === normalized ? null : normalizedFallback;
            needed.push(new TranslationTarget({
                targetLanguage: normalized,
                requiredSource: normalizedRequired,
                expectedSource,
                reverseFallback: fallback,
                providerMode: ruleProviderMode(rule),
                plausibleSources,
                ignoredSources: ruleIgnoredLanguages(rule),
                profanityFilter: ruleProfanityFilter(rule),
                typoTolerance: ruleTypoTolerance(rule)
            }));
        };

        const channelRule = context.channelRule ?? null;
        if (channelRule !== null) {
            const targetLanguage = channelRule.target_language;
            const counterpartRaw = channelRule.counterpart_language || this.defaultLanguage;
            const bidirectional = channelRule.bidirectional !== false;
            if (targetLanguage === AUTO_LANGUAGE_CODE) {
                const learned = channelId !== null && bidirectional
                    ? this.learnedChannelLanguages.get(String(channelId)) : null;
                if (learned && !sameLanguageFamily(learned, counterpartRaw)) {
                    if (hint !== null && sameLanguageFamily(hint.code, counterpartRaw)) {
                        add(learned, counterpartRaw, { rule: channelRule, requiredSource: counterpartRaw });
                    } else {
                        add(counterpartRaw, null, { rule: channelRule, reverseFallback: learned });
                    }
                } else {
                    add(counterpartRaw, null, { rule: channelRule });
                }
            } else if (bidirectional && hint !== null && sameLanguageFamily(hint.code, targetLanguage)) {
                add(counterpartRaw, targetLanguage, { rule: channelRule, requiredSource: targetLanguage });
            } else {
                const reverse = bidirectional ? counterpartRaw : null;
                add(targetLanguage, bidirectional ? counterpartRaw : null, {
                    rule: channelRule,
                    reverseFallback: reverse
                });
            }
        }

        for (const rule of context.userRules ?? []) {
            const targetLanguage = rule.target_language;
            const counterpartRaw = rule.counterpart_language || this.defaultLanguage;
            const bidirectional = rule.bidirectional !== false;
            const isTarget = isSameId(rule.target_id, authorId);
            const channelScoped = ruleChannelId(rule) !== null;
            if (targetLanguage === AUTO_LANGUAGE_CODE) {
                if (isTarget) {
                    add(counterpartRaw, null, { rule });
                } else if (channelScoped && bidirectional) {
                    const learned = this.learnedUserLanguage(rule.target_id, channelId);
                    if (learned && !sameLanguageFamily(learned, counterpartRaw)) {
                        add(learned, counterpartRaw, { rule });
                    }
                }
                continue;
            }
            if (isTarget) {
                if (bidirectional) {
                    const required = rule.translate_other_languages ? null : targetLanguage;
                    add(counterpartRaw, targetLanguage, { rule, requiredSource: required });
                }
            } else if (channelScoped) {
                add(targetLanguage, bidirectional ? counterpartRaw : null, { rule });
            }
        }

        for (const rule of context.roleRules ?? []) {
            const targetLanguage = rule.target_language;
            const counterpartRaw = rule.counterpart_language || this.defaultLanguage;
            const bidirectional = rule.bidirectional !== false;
            const roleId = String(rule.target_id ?? '');
            const isTarget = authorRoleIds.has(roleId);
            const channelScoped = ruleChannelId(rule) !== null;
            if (targetLanguage === AUTO_LANGUAGE_CODE) {
                if (isTarget) {
                    add(counterpartRaw, null, { rule });
                } else if (channelScoped && bidirectional && channelId !== null) {
                    const learned = this.learnedRoleLanguages.get(`${String(channelId)}:${roleId}`);
                    if (learned && !sameLanguageFamily(learned, counterpartRaw)) {
                        add(learned, counterpartRaw, { rule });
                    }
                }
                continue;
            }
            if (isTarget) {
                if (bidirectional) {
                    const required = rule.translate_other_languages ? null : targetLanguage;
                    add(counterpartRaw, targetLanguage, { rule, requiredSource: required });
                }
            } else if (channelScoped) {
                add(targetLanguage, bidirectional ? counterpartRaw : null, { rule });
            }
        }

        return needed;
    }

    async translateTextWithProtection(rawText, {
        targetLanguage,
        sourceLanguage = null,
        requiredSourceLanguage = null,
        fallbackSourceLanguage = null,
        retryFromFallbackSource = false,
        providerMode = null,
        useCache = true,
        skipReasons = null,
        detectedOut = null,
        context = null,
        profanityFilter = false,
        typoTolerance = false
    } = {}) {
        const skip = reason => {
            if (skipReasons) skipReasons.push(`${languageLabel(targetLanguage)}: ${reason}`);
        };
        const [edgePrefix, coreText, edgeSuffix] = detachEdgeDiscordTokens(rawText);
        const credentialIndices = new Set();
        let [protectedText, tokens] = protectDiscordTokens(coreText, { credentialIndicesOut: credentialIndices });
        if (containsCredentials(protectedText, { ignorePlaceholders: true })) {
            skip('it still contains unmasked credentials');
            return null;
        }
        protectedText = protectGlossaryTerms(protectedText, tokens, this.glossary, { typos: typoTolerance });
        if (!hasTranslatableText(protectedText)) {
            skip('it only contains game terms or tokens');
            return null;
        }
        const hint = detectLanguageHint(protectedText);
        let initialSource = sourceLanguage;
        if (initialSource === null && fallbackSourceLanguage
            && !sameLanguageFamily(fallbackSourceLanguage, targetLanguage)
            && hint !== null && hint.confidence >= 0.78
            && sameLanguageFamily(hint.code, fallbackSourceLanguage)) {
            initialSource = normalizeLanguageCode(fallbackSourceLanguage);
        }
        let result = await this.router.translate(protectedText, {
            targetLanguage,
            sourceLanguage: initialSource,
            fallbackSourceLanguage,
            providerMode,
            useCache,
            context,
            profanityFilter
        });
        if (retryFromFallbackSource && initialSource === null && fallbackSourceLanguage
            && result.sourceLanguage
            && sameLanguageFamily(result.sourceLanguage, result.targetLanguage)
            && !sameLanguageFamily(fallbackSourceLanguage, result.targetLanguage)
            && !leansToward(protectedText, result.targetLanguage)
            && hasLanguageSignal(protectedText, fallbackSourceLanguage)) {
            result = await this.router.translate(protectedText, {
                targetLanguage,
                sourceLanguage: fallbackSourceLanguage,
                providerMode,
                useCache,
                context,
                profanityFilter
            });
        }
        const unconfirmedShortGuess = Boolean(requiredSourceLanguage && (
            leansToward(protectedText, requiredSourceLanguage)
            || (result.sourceLanguage === null && hasLanguageSignal(protectedText, requiredSourceLanguage))
            || (result.detectionScore !== null && result.detectionScore !== undefined
                && result.detectionScore < 0.75
                && hasLanguageSignal(protectedText, requiredSourceLanguage)
                && !(hint !== null && result.sourceLanguage
                    && sameLanguageFamily(hint.code, result.sourceLanguage)))
        ));
        if (requiredSourceLanguage && initialSource === null
            && !(result.sourceLanguage && sameLanguageFamily(result.sourceLanguage, result.targetLanguage))
            && !(result.sourceLanguage && sameLanguageFamily(result.sourceLanguage, requiredSourceLanguage))
            && compatibleLanguageScript(protectedText, requiredSourceLanguage)
            && ((result.sourceLanguage && cousinLanguageGroup(result.sourceLanguage, requiredSourceLanguage))
                || unconfirmedShortGuess)) {
            result = await this.router.translate(protectedText, {
                targetLanguage,
                sourceLanguage: requiredSourceLanguage,
                providerMode,
                useCache,
                context,
                profanityFilter
            });
        }
        if (detectedOut && result.sourceLanguage) detectedOut.push(result.sourceLanguage);
        if (result.sourceLanguage && sameLanguageFamily(result.sourceLanguage, result.targetLanguage)) {
            skip(`the message was detected as ${languageLabel(result.sourceLanguage)} already`);
            return null;
        }
        if (requiredSourceLanguage && (!result.sourceLanguage
            || !sameLanguageFamily(result.sourceLanguage, requiredSourceLanguage))) {
            const detectedLabel = result.sourceLanguage
                ? languageLabel(result.sourceLanguage) : 'an unconfirmed language';
            skip(`the message was detected as ${detectedLabel}, `
                + `not ${languageLabel(requiredSourceLanguage)}`);
            return null;
        }
        const translatedText = repairPlaceholders(result.text, tokens, protectedText);
        if (sameEffectiveText(protectedText, translatedText)) {
            skip('the translation matched the original text');
            return null;
        }
        const restoredCore = restoreDiscordTokens(
            translatedText,
            tokens,
            credentialIndices.size ? { requiredIndices: credentialIndices } : {}
        );
        if (sameEffectiveText(coreText, restoredCore)) {
            skip('the translation matched the original text');
            return null;
        }
        const restored = neutralizeBroadcastMentions(edgePrefix) + restoredCore
            + neutralizeBroadcastMentions(edgeSuffix);
        let source = result.sourceLanguage;
        if (fallbackSourceLanguage && sameLanguageFamily(source, fallbackSourceLanguage)) {
            source = normalizeLanguageCode(fallbackSourceLanguage);
        }
        return new TranslationResult({
            text: restored,
            sourceLanguage: source,
            targetLanguage: result.targetLanguage,
            provider: result.provider,
            cached: result.cached
        });
    }

    // Translates into each target; with speakerId, remembers the detected language for that member.
    async translateMessageIntoTargets(rawContent, {
        targets,
        skipReasons = null,
        raiseOnUnavailable = false,
        speakerId = null,
        context = null
    } = {}) {
        const results = [];
        let detectionTrusted = true;
        const unavailable = () => {
            if (skipReasons) skipReasons.push('no translation service was available');
            return results;
        };
        const rejected = (item, detected) => {
            if (!detected) return false;
            let reason;
            if (item.ignoredSources.some(code => matchesIgnoredLanguage(detected, code))) {
                reason = `${languageLabel(detected)} is ignored by the rule`;
            } else if (item.plausibleSources.length
                && !item.plausibleSources.some(code => cousinLanguageGroup(detected, code))
                && !hasKnownWord(stripNonTranslatableSegments(rawContent), detected)) {
                detectionTrusted = false;
                reason = `the message is too short to trust its detected language, ${languageLabel(detected)}`;
            } else {
                return false;
            }
            if (skipReasons) skipReasons.push(`${languageLabel(item.targetLanguage)}: ${reason}`);
            return true;
        };
        const emittedTargets = new Set();
        let detectedMessageLanguage = null;
        for (const item of targets) {
            const targetLanguage = item.targetLanguage;
            const requiredSource = item.requiredSource;
            const expectedSource = item.expectedSource;
            const reverseFallback = item.reverseFallback;
            const providerMode = item.providerMode;
            if (detectedMessageLanguage !== null) {
                if (rejected(item, detectedMessageLanguage)) continue;
                if (sameLanguageFamily(detectedMessageLanguage, targetLanguage)) {
                    if (skipReasons) {
                        skipReasons.push(`${languageLabel(targetLanguage)}: the message was detected as `
                            + `${languageLabel(detectedMessageLanguage)} already`);
                    }
                    continue;
                }
                if (requiredSource && !sameLanguageFamily(detectedMessageLanguage, requiredSource)) {
                    if (skipReasons) {
                        skipReasons.push(`${languageLabel(targetLanguage)}: the message was detected as `
                            + `${languageLabel(detectedMessageLanguage)}, not ${languageLabel(requiredSource)}`);
                    }
                    continue;
                }
            }
            const callDetected = [];
            let translated;
            try {
                translated = await this.translateTextWithProtection(rawContent, {
                    targetLanguage,
                    sourceLanguage: null,
                    requiredSourceLanguage: requiredSource,
                    fallbackSourceLanguage: expectedSource,
                    retryFromFallbackSource: reverseFallback === null,
                    providerMode,
                    skipReasons,
                    detectedOut: callDetected,
                    context,
                    profanityFilter: item.profanityFilter,
                    typoTolerance: item.typoTolerance
                });
            } catch (error) {
                if (error instanceof AllProvidersUnavailableError) {
                    if (raiseOnUnavailable) throw error;
                    return unavailable();
                }
                throw error;
            }
            if (callDetected.length && detectedMessageLanguage === null) {
                detectedMessageLanguage = callDetected[callDetected.length - 1];
            }
            if (rejected(item, callDetected.at(-1) ?? null)) continue;
            if (translated !== null) {
                if (!emittedTargets.has(translated.targetLanguage)) {
                    emittedTargets.add(translated.targetLanguage);
                    results.push(translated);
                }
            } else if (reverseFallback && !emittedTargets.has(reverseFallback)) {
                const fallbackDetected = [];
                let fallbackTranslated;
                try {
                    fallbackTranslated = await this.translateTextWithProtection(rawContent, {
                        targetLanguage: reverseFallback,
                        sourceLanguage: null,
                        requiredSourceLanguage: targetLanguage,
                        fallbackSourceLanguage: targetLanguage,
                        providerMode,
                        skipReasons,
                        detectedOut: fallbackDetected,
                        context,
                        profanityFilter: item.profanityFilter,
                        typoTolerance: item.typoTolerance
                    });
                } catch (error) {
                    if (error instanceof AllProvidersUnavailableError) {
                        if (raiseOnUnavailable) throw error;
                        return unavailable();
                    }
                    throw error;
                }
                if (fallbackDetected.length && detectedMessageLanguage === null) {
                    detectedMessageLanguage = fallbackDetected[fallbackDetected.length - 1];
                }
                if (fallbackTranslated !== null) {
                    emittedTargets.add(fallbackTranslated.targetLanguage);
                    results.push(fallbackTranslated);
                }
            }
        }
        if (speakerId !== null && detectionTrusted && detectedMessageLanguage) {
            await this.recordSpeakerLanguage(speakerId, detectedMessageLanguage, rawContent);
        }
        return results;
    }

    // Per-message diagnostics stay out of the console and log file unless a debugLog sink is supplied.
    logNotTranslated(message, reason) {
        this.debugLog?.(`[TRANSLATION] Message ${message?.id} in channel ${message?.channel?.id} was not translated: ${reason}.`);
    }

    recentCredentialPair(key, messageId, text, now) {
        const previous = this.recentCredentialFragments.get(key);
        this.recentCredentialFragments.delete(key);
        if (previous) {
            const [seenAt, fragment, previousId] = previous;
            if (now - seenAt <= this.recentCredentialPairSeconds * 1000) {
                const category = detectCredentialPair(fragment, text);
                if (category) return [category, previousId];
            }
        }
        const fragment = credentialPairPendingFragment(text);
        if (fragment) this.recentCredentialFragments.set(key, [now, fragment, String(messageId)]);
        return null;
    }

    recordFlaggedCredentialMessage(messageId, channelId, kinds, now = null) {
        if (!messageId || !kinds?.length) return;
        const key = String(messageId);
        if (!this.flaggedCredentialMessages.has(key)
            && this.flaggedCredentialMessages.size >= MAX_FLAGGED_CREDENTIAL_MESSAGES) {
            let oldest = null;
            let oldestMs = Infinity;
            for (const [id, entry] of this.flaggedCredentialMessages) {
                if (entry[0] < oldestMs) {
                    oldestMs = entry[0];
                    oldest = id;
                }
            }
            if (oldest !== null) this.flaggedCredentialMessages.delete(oldest);
        }
        this.flaggedCredentialMessages.set(key, [
            now === null ? this.monotonic() : now,
            String(channelId),
            [...kinds]
        ]);
    }

    discardRawBurstMessage(channelId, messageId) {
        const key = String(channelId);
        const batch = this.rawBurst.get(key);
        if (!batch) return;
        const filtered = batch.filter(item => !isSameId(item.message.id, messageId));
        if (filtered.length) this.rawBurst.set(key, filtered);
        else this.rawBurst.delete(key);
    }

    discardHeldUsernameMessage(channelId, messageId) {
        const key = String(channelId);
        const held = this.held.get(key);
        if (!held) return;
        const target = held.find(source => isSameId(source.messageId, messageId));
        if (!target || target.content.trim().split(/\s+/u).filter(Boolean).length !== 1) return;
        held.splice(held.indexOf(target), 1);
        if (this.heldMessages.has(key)) {
            this.heldMessages.set(key, this.heldMessages.get(key).filter(msg => !isSameId(msg.id, messageId)));
        }
        if (!held.length) {
            this.held.delete(key);
            this.heldMessages.delete(key);
            this.heldFirstMs.delete(key);
        }
    }

    refreshRecentCredentialFragment(message, text) {
        const channel = message?.channel;
        const author = message?.author;
        if (!channel || !author) return;
        const key = `${String(channel.id)}:${String(author.id)}`;
        const previous = this.recentCredentialFragments.get(key);
        if (!previous || !isSameId(previous[2], message.id)) return;
        const fragment = credentialPairPendingFragment(text);
        if (fragment) this.recentCredentialFragments.set(key, [this.monotonic(), fragment, String(message.id)]);
        else this.recentCredentialFragments.delete(key);
    }

    forgetRecentCredentialFragment(message) {
        const channel = message?.channel;
        const author = message?.author;
        if (!channel || !author) return;
        const key = `${String(channel.id)}:${String(author.id)}`;
        const previous = this.recentCredentialFragments.get(key);
        if (previous && isSameId(previous[2], message.id)) this.recentCredentialFragments.delete(key);
    }

    checkCredentialPromptFlow(channelId, authorId, messageId, text) {
        const key = String(channelId);
        let previous = this.recentCredentialPrompts.get(key) ?? null;
        if (previous !== null && previous.minPossibleOtherTurns() > MAX_CREDENTIAL_PROMPT_TURN_GAP) {
            this.recentCredentialPrompts.delete(key);
            previous = null;
        }
        const promptCategory = detectCredentialPrompt(text);
        if (promptCategory) {
            this.recentCredentialPrompts.delete(key);
            if (this.recentCredentialPrompts.size >= MAX_TRACKED_CREDENTIAL_PROMPTS) {
                const oldest = this.recentCredentialPrompts.keys().next().value;
                if (oldest !== undefined) this.recentCredentialPrompts.delete(oldest);
            }
            this.recentCredentialPrompts.set(key, new TrackedCredentialPrompt({
                authorId,
                messageId,
                category: promptCategory
            }));
            return null;
        }
        const authorKey = String(authorId);
        if (previous !== null && previous.authorId !== authorKey) {
            const otherTurns = previous.otherTurnsFor(authorKey);
            if (otherTurns <= MAX_CREDENTIAL_PROMPT_TURN_GAP) {
                const numericReply = /^\d+$/u.test(text.trim());
                if (!(numericReply && otherTurns >= 3 && !['2fa_code', 'pin'].includes(previous.category))) {
                    const matched = matchesCredentialPromptReply(previous.category, text);
                    if (matched) {
                        this.recentCredentialPrompts.delete(key);
                        return matched;
                    }
                }
            }
        }
        if (previous !== null) {
            if (containsCredentials(text)
                || (previous.authorId !== authorKey && detectMaskedSensitiveTypes(text).includes('spoiler'))) {
                this.recentCredentialPrompts.delete(key);
            } else {
                previous.totalTurns += 1;
                previous.turnsByAuthor.set(authorKey, (previous.turnsByAuthor.get(authorKey) ?? 0) + 1);
                if (previous.minPossibleOtherTurns() > MAX_CREDENTIAL_PROMPT_TURN_GAP) {
                    this.recentCredentialPrompts.delete(key);
                }
            }
        }
        return null;
    }

    withinCredentialWindow(firstMessage, secondMessage, windowSeconds) {
        const firstDate = firstMessage?.createdAt ?? firstMessage?.createdTimestamp;
        const secondDate = secondMessage?.createdAt ?? secondMessage?.createdTimestamp;
        if (firstDate !== undefined && secondDate !== undefined) {
            const firstMs = firstDate instanceof Date ? firstDate.getTime() : Number(firstDate);
            const secondMs = secondDate instanceof Date ? secondDate.getTime() : Number(secondDate);
            if (Number.isFinite(firstMs) && Number.isFinite(secondMs)) {
                return Math.abs(secondMs - firstMs) / 1000 <= windowSeconds;
            }
        }
        return true;
    }

    resolveCachedReference(message, cachedList = null) {
        const referenced = message?.referencedMessage;
        if (referenced?.author?.id) return referenced;
        const reference = message?.reference;
        if (!reference) return null;
        const resolved = reference.resolved;
        if (resolved?.author?.id) return resolved;
        const referenceId = reference.messageId;
        if (referenceId && cachedList) {
            const found = cachedList.find(item => isSameId(item.id, referenceId) && item?.author?.id);
            if (found) return found;
        }
        return null;
    }

    isHumanChannelMessage(candidate, channelId) {
        const candidateChannelId = candidate?.channelId ?? candidate?.channel?.id;
        return isSameId(candidateChannelId, channelId)
            && !candidate?.author?.bot
            && (candidate?.webhookId === null || candidate?.webhookId === undefined)
            && candidate?.id !== undefined && candidate?.id !== null
            && candidate?.author?.id !== undefined && candidate?.author?.id !== null;
    }

    scanPriorMessagesForCredentials(message, text, priorHumans, { referencedMessage = null } = {}) {
        const candPrompt = isCandidatePromptReply(text);
        const candPair = isCandidatePairFollowup(text);
        if (!candPrompt && !candPair) return { found: null, exhausted: true };
        const authorId = message?.author?.id;
        if (authorId === undefined || authorId === null) return { found: null, exhausted: true };

        if (candPrompt && referencedMessage
            && !referencedMessage?.author?.bot
            && (referencedMessage?.webhookId === null || referencedMessage?.webhookId === undefined)
            && !isSameId(referencedMessage?.author?.id, authorId)) {
            const referencePrompt = detectCredentialPrompt(extractMessageText(referencedMessage));
            if (referencePrompt) {
                const matched = matchesCredentialPromptReply(referencePrompt, text);
                if (matched) return { found: [matched, null], exhausted: true };
            }
        }

        let otherTurns = 0;
        let exhausted = !candPrompt && priorHumans.length > 0;
        for (let index = 0; index < priorHumans.length; index += 1) {
            const prior = priorHumans[index];
            const priorText = extractMessageText(prior);
            if (index === 0 && candPair && isSameId(prior?.author?.id, authorId)) {
                const pairCategory = detectCredentialPair(priorText, text);
                if (pairCategory) {
                    const previousIsPendingLabel = credentialPairUsernameFragment(priorText) === null
                        && pairSecretStrength(priorText.trim()) === 0;
                    if (previousIsPendingLabel
                        || (this.withinCredentialWindow(prior, message, this.recentCredentialPairSeconds)
                            && credentialPairUsernameFragment(text) === null)) {
                        return { found: [pairCategory, prior.id], exhausted: true };
                    }
                }
            }
            if (!candPrompt) {
                exhausted = true;
                break;
            }
            if (!isSameId(prior?.author?.id, authorId) && otherTurns > MAX_CREDENTIAL_PROMPT_TURN_GAP) {
                exhausted = true;
                break;
            }
            if (this.flaggedCredentialMessages.has(String(prior.id))
                || containsCredentials(priorText)
                || (isSameId(prior?.author?.id, authorId)
                    && detectMaskedSensitiveTypes(priorText).includes('spoiler'))) {
                exhausted = true;
                break;
            }
            if (!isSameId(prior?.author?.id, authorId)) {
                const promptCategory = detectCredentialPrompt(priorText);
                if (promptCategory) {
                    const numericReply = /^\d+$/u.test(text.trim());
                    if (!(numericReply && otherTurns >= 3 && !['2fa_code', 'pin'].includes(promptCategory))) {
                        const matched = matchesCredentialPromptReply(promptCategory, text);
                        if (matched) return { found: [matched, null], exhausted: true };
                    }
                }
                otherTurns += 1;
            }
        }
        return { found: null, exhausted };
    }

    inspectPriorMessagesForCredentials(message, text, priorHumans, { referencedMessage = null } = {}) {
        return this.scanPriorMessagesForCredentials(message, text, priorHumans, { referencedMessage }).found;
    }

    needsHistoryCredentialLookup(message, rawText = null) {
        const text = rawText !== null && rawText !== undefined ? rawText : extractMessageText(message);
        if (!isCandidatePromptReply(text) && !isCandidatePairFollowup(text)) return false;
        const channel = message?.channel;
        return Boolean(channel && (typeof channel.messages?.fetch === 'function'));
    }

    async lookupHistoryCredentialContext(message, text) {
        if (!isCandidatePromptReply(text) && !isCandidatePairFollowup(text)) return null;
        const messageId = message?.id;
        const channel = message?.channel;
        const authorId = message?.author?.id;
        const channelId = channel?.id;
        if (!messageId || !channelId || !authorId) return null;

        const cachedList = this.cachedMessagesFor(channel);
        let referencedMessage = this.resolveCachedReference(message, cachedList);
        if (referencedMessage === null) {
            const referenceId = message?.reference?.messageId;
            if (referenceId && typeof channel.messages?.fetch === 'function') {
                try {
                    referencedMessage = await channel.messages.fetch(String(referenceId));
                } catch {
                    referencedMessage = null;
                }
            }
        }

        const byId = new Map();
        for (const item of cachedList) {
            if (this.isHumanChannelMessage(item, channelId) && compareIds(item.id, messageId) < 0) {
                byId.set(String(item.id), item);
            }
        }
        const sortedPrior = () => [...byId.values()].sort((first, second) => compareIds(second.id, first.id));
        let outcome = this.scanPriorMessagesForCredentials(message, text, sortedPrior(), { referencedMessage });
        if (outcome.found !== null || outcome.exhausted) return outcome.found;

        let cursor = String(messageId);
        for (let page = 0; page < CREDENTIAL_HISTORY_MAX_PAGES; page += 1) {
            let items;
            try {
                const fetched = await channel.messages.fetch({ limit: CREDENTIAL_HISTORY_PAGE_SIZE, before: cursor });
                items = [...fetched.values()];
            } catch {
                break;
            }
            if (!items.length) break;
            for (const item of items) {
                if (this.isHumanChannelMessage(item, channelId) && compareIds(item.id, messageId) < 0) {
                    byId.set(String(item.id), item);
                }
            }
            outcome = this.scanPriorMessagesForCredentials(message, text, sortedPrior(), { referencedMessage });
            if (outcome.found !== null) return outcome.found;
            if (outcome.exhausted || items.length < CREDENTIAL_HISTORY_PAGE_SIZE) break;
            const ids = items.map(item => item.id).filter(Boolean);
            if (!ids.length) break;
            cursor = ids.reduce((min, id) => (compareIds(id, min) < 0 ? id : min), ids[0]);
        }
        return null;
    }

    detectCrossMessageCredentialTypes(message, rawText = null) {
        const text = rawText !== null && rawText !== undefined ? rawText : extractMessageText(message);
        const messageId = message?.id;
        if (messageId !== undefined && messageId !== null) {
            const flagged = this.flaggedCredentialMessages.get(String(messageId));
            if (flagged) {
                const retention = Math.max(
                    FLAGGED_CREDENTIAL_RETENTION_SECONDS,
                    this.recentCredentialPairSeconds,
                    this.editSyncSeconds
                ) * 1000;
                if (this.monotonic() - flagged[0] <= retention) return flagged[2];
                this.flaggedCredentialMessages.delete(String(messageId));
            }
        }
        const channel = message?.channel;
        const authorId = message?.author?.id;
        const channelId = channel?.id;
        if (messageId === undefined || messageId === null || channelId === undefined || authorId === undefined) return [];

        const cachedList = this.cachedMessagesFor(channel);
        const referencedMessage = this.resolveCachedReference(message, cachedList);
        const channelHumans = cachedList.filter(item => this.isHumanChannelMessage(item, channelId));
        const priorHumans = channelHumans
            .filter(item => compareIds(item.id, messageId) < 0)
            .sort((first, second) => compareIds(second.id, first.id));

        const found = this.inspectPriorMessagesForCredentials(message, text, priorHumans, { referencedMessage });
        if (found !== null) return [found[0]];

        const nextSameAuthor = channelHumans
            .filter(item => compareIds(item.id, messageId) > 0 && isSameId(item?.author?.id, authorId))
            .sort((first, second) => compareIds(first.id, second.id));
        if (nextSameAuthor.length
            && this.withinCredentialWindow(message, nextSameAuthor[0], this.recentCredentialPairSeconds)) {
            const nextText = extractMessageText(nextSameAuthor[0]);
            const category = detectCredentialPair(text, nextText);
            if (category && pairSecretStrength(text.trim()) === 2) return [category];
        }
        return [];
    }

    async resolveCrossMessageCredentialTypes(message, rawText = null) {
        const text = rawText !== null && rawText !== undefined ? rawText : extractMessageText(message);
        const syncKinds = this.detectCrossMessageCredentialTypes(message, text);
        if (syncKinds.length) return syncKinds;
        const historyMatch = await this.lookupHistoryCredentialContext(message, text);
        return historyMatch !== null ? [historyMatch[0]] : [];
    }

    detectMessageCredentialTypes(message, rawText = null) {
        const text = rawText !== null && rawText !== undefined ? rawText : extractMessageText(message);
        const direct = detectCredentialTypes(text);
        if (direct.length) return direct;
        return this.detectCrossMessageCredentialTypes(message, text);
    }

    async handleMessage(message) {
        if (this.closing) return;
        if (!message?.guild || !isSameId(message.guild.id, this.guildId)) return;
        if (message.author?.bot || (message.webhookId !== null && message.webhookId !== undefined)) return;
        if (message.type !== MessageType.Default && message.type !== MessageType.Reply) return;
        if (!this.isTranslationChannel(message.channel)) return;

        const channelId = String(message.channel.id);
        const arrived = this.monotonic();
        this.typingUntil.delete(`${channelId}:${String(message.author.id)}`);
        let waiting = this.waiting.get(channelId);
        if (!waiting) {
            waiting = [];
            this.waiting.set(channelId, waiting);
        }
        let current = message;
        waiting.push(current);
        this.pulseChannel(channelId);
        try {
            await this.withChannelLock(channelId, async () => {
                if (this.closing) return;
                const rawBurst = this.rawBurst.get(channelId);
                const heldMessages = this.heldMessages.get(channelId);
                const rawAuthorChanged = rawBurst?.length
                    && !isSameId(rawBurst[rawBurst.length - 1].message?.author?.id, current.author?.id);
                const heldAuthorChanged = heldMessages?.length
                    && !isSameId(heldMessages[heldMessages.length - 1]?.author?.id, current.author?.id);
                if (rawAuthorChanged || heldAuthorChanged) {
                    await this.translateRawBurst(channelId);
                    await this.flushHeld(channelId);
                }

                const currentId = String(current.id);
                if (this.pendingWaitingDeletes.has(currentId)) {
                    if (!this.nextWaitingIsSameAuthor(current)) {
                        // The author's previous messages were left to this one.
                        await this.translateRawBurst(channelId);
                        await this.flushHeld(channelId);
                    }
                    return;
                }
                const editedWaiting = this.pendingWaitingEdits.get(currentId);
                if (editedWaiting !== undefined) {
                    this.pendingWaitingEdits.delete(currentId);
                    const index = waiting.indexOf(current);
                    if (index >= 0) waiting[index] = editedWaiting;
                    current = editedWaiting;
                }

                const rawText = extractMessageText(current);
                const authorKey = `${channelId}:${String(current.author.id)}`;
                let pairMatch = this.recentCredentialPair(authorKey, current.id, rawText, arrived);
                let promptMatch = null;
                if (!pairMatch) {
                    promptMatch = this.checkCredentialPromptFlow(channelId, current.author.id, current.id, rawText);
                }
                if (!pairMatch && !promptMatch) {
                    const historyMatch = await this.lookupHistoryCredentialContext(current, rawText);
                    if (historyMatch !== null) {
                        const [historyCategory, historyPairedId] = historyMatch;
                        if (historyPairedId !== null && historyPairedId !== undefined) {
                            pairMatch = [historyCategory, historyPairedId];
                        } else {
                            promptMatch = historyCategory;
                        }
                    }
                }

                let noisy;
                let noiseReason;
                if (pairMatch) {
                    this.discardRawBurstMessage(channelId, pairMatch[1]);
                    this.discardHeldUsernameMessage(channelId, pairMatch[1]);
                    this.recentCredentialFragments.delete(authorKey);
                    this.recentCredentialPrompts.delete(channelId);
                    noisy = true;
                    noiseReason = 'credentials';
                } else if (promptMatch) {
                    this.recentCredentialFragments.delete(authorKey);
                    noisy = true;
                    noiseReason = 'credentials';
                } else {
                    if (this.recentCredentialPrompts.has(channelId) && containsCredentials(rawText)) {
                        this.recentCredentialPrompts.delete(channelId);
                    }
                    [noisy, noiseReason] = isBurstNoise(rawText, this.skipMarker);
                }

                if (noisy) {
                    this.logNotTranslated(current,
                        SKIP_REASON_TEXT[noiseReason] ?? noiseReason ?? 'it was filtered');
                    if (noiseReason === 'credentials') {
                        const credentialKinds = pairMatch
                            ? [pairMatch[0]]
                            : (promptMatch ? [promptMatch] : detectCredentialTypes(rawText));
                        this.recordFlaggedCredentialMessage(current.id, channelId,
                            credentialKinds.length ? credentialKinds : ['password'], arrived);
                    }
                    if (noiseReason === 'credentials'
                        || (noiseReason === 'tokens_only' && detectMaskedSensitiveTypes(rawText).length > 0)) {
                        const sensitiveKinds = pairMatch
                            ? [pairMatch[0]]
                            : (promptMatch ? [promptMatch] : detectSensitiveTypes(rawText));
                        if (sensitiveKinds.length) {
                            await this.sendSensitiveNotice(current, sensitiveKinds, { rawText });
                        }
                    }
                } else {
                    const existingRaw = this.rawBurst.get(channelId) ?? [];
                    if (existingRaw.length && !rawBurstFits(existingRaw, rawText)) {
                        await this.translateRawBurst(channelId);
                        await this.flushHeld(channelId);
                    }
                    if (!this.heldFirstMs.has(channelId)) this.heldFirstMs.set(channelId, arrived);
                    const burst = this.rawBurst.get(channelId) ?? [];
                    burst.push(new PendingBurstMessage(current, rawText, arrived));
                    this.rawBurst.set(channelId, burst);
                    // The checks above can wait for an answer, and the message can change meanwhile.
                    const lateEdit = this.pendingWaitingEdits.get(currentId);
                    this.pendingWaitingEdits.delete(currentId);
                    if (this.pendingWaitingDeletes.has(currentId)) this.discardRawBurstMessage(channelId, currentId);
                    else if (lateEdit !== undefined) await this.handleMessageEdit(current, lateEdit);
                }

                if (await this.waitForFollowup(channelId, current, arrived)) return;
                if (this.closing) return;
                await this.translateRawBurst(channelId);
                if (this.nextWaitingIsSameAuthor(current)) return;
                await this.flushHeld(channelId);
            });
        } catch (error) {
            if (!this.nextWaitingIsSameAuthor(current)) {
                try {
                    await this.flushHeld(channelId);
                } catch {
                    // The original failure is reported by the event handler.
                }
            }
            throw error;
        } finally {
            const currentId = String(current.id);
            this.pendingWaitingEdits.delete(currentId);
            this.pendingWaitingDeletes.delete(currentId);
            const index = waiting.indexOf(current);
            if (index >= 0) waiting.splice(index, 1);
            if (!waiting.length && this.waiting.get(channelId) === waiting) {
                this.waiting.delete(channelId);
                this.translating.delete(channelId);
                this.rawBurst.delete(channelId);
                this.held.delete(channelId);
                this.heldMessages.delete(channelId);
                this.heldFirstMs.delete(channelId);
            }
        }
    }

    async translateRawBurst(channelKey) {
        const batch = this.rawBurst.get(channelKey) ?? [];
        this.rawBurst.delete(channelKey);
        if (!batch.length) return;
        const translating = this.translating.get(channelKey) ?? new Set();
        for (const item of batch) translating.add(String(item.message.id));
        this.translating.set(channelKey, translating);
        for (const item of batch.filter(({ edited }) => edited)) {
            if (await this.editEndsTranslation(item.message, item.rawText)) batch.splice(batch.indexOf(item), 1);
        }
        if (!batch.length) return;
        const lastItem = batch[batch.length - 1];
        const message = lastItem.message;
        const context = await this.resolveChannelContext(message.channel);
        if (!(context.channelRule || context.userRules.length || context.roleRules.length)) return;
        const combinedText = combineBurstTexts(batch.map(item => item.rawText));
        const skipResult = shouldSkipTranslation(combinedText, { minAlphaChars: this.minAlphaChars, skipMarker: this.skipMarker });
        if (skipResult.skip) {
            const reason = skipResult.reason;
            this.logNotTranslated(message, SKIP_REASON_TEXT[reason] ?? reason ?? 'it was filtered');
            if (reason === 'credentials') {
                this.recentCredentialFragments.delete(`${channelKey}:${String(message.author.id)}`);
                const burstKinds = detectCredentialTypes(combinedText);
                const kinds = burstKinds.length ? burstKinds : ['password'];
                for (const item of batch) {
                    this.recordFlaggedCredentialMessage(item.message.id, channelKey, kinds);
                }
            }
            if (reason === 'credentials'
                || (reason === 'tokens_only' && detectMaskedSensitiveTypes(combinedText).length > 0)) {
                const sensitiveKinds = detectSensitiveTypes(combinedText);
                if (sensitiveKinds.length) {
                    await this.sendSensitiveNotice(message, sensitiveKinds, { context, rawText: combinedText });
                }
            }
            return;
        }
        const [maskedCleanText] = protectDiscordTokens(combinedText);
        const targets = this.neededTargets({
            context,
            author: messageMember(message),
            cleanText: maskedCleanText,
            channelId: channelKey
        });
        if (!targets.length) {
            this.logNotTranslated(message, 'it already appears to be in every language the rules need');
            const hint = detectLanguageHint(maskedCleanText);
            if (hint !== null && hint.confidence >= 0.78) {
                await this.recordSpeakerLanguage(message.author.id, hint.code, combinedText);
            }
            return;
        }
        if (!this.withinChannelRateLimit(channelKey)) {
            this.logNotTranslated(message, "the channel's translation limit was reached");
            await this.notifyRateLimited(message.channel);
            return;
        }
        const skipReasons = [];
        const results = await this.translateMessageIntoTargets(combinedText, {
            targets,
            skipReasons,
            speakerId: message.author.id,
            context: this.deeplContext(batch[0].message)
        });
        if (!results.length) {
            this.logNotTranslated(message, skipReasons.join('; ') || 'no translation was returned');
            const burstCredentialTypes = detectCredentialTypes(combinedText);
            if (burstCredentialTypes.length) {
                this.recentCredentialFragments.delete(`${channelKey}:${String(message.author.id)}`);
                for (const item of batch) {
                    this.recordFlaggedCredentialMessage(item.message.id, channelKey, burstCredentialTypes);
                }
                const sensitiveKinds = detectSensitiveTypes(combinedText);
                if (sensitiveKinds.length) {
                    await this.sendSensitiveNotice(message, sensitiveKinds, { context, rawText: combinedText });
                }
            }
            return;
        }
        await this.recordLearnedLanguages({
            channelId: channelKey,
            context,
            author: messageMember(message),
            results,
            text: combinedText
        });
        const now = this.monotonic();
        const newSources = batch.slice(0, -1)
            .map(item => new TrackedSourceMessage(item.message.id, item.rawText, [], now));
        newSources.push(new TrackedSourceMessage(lastItem.message.id, lastItem.rawText, results, now));
        const held = this.held.get(channelKey) ?? [];
        if (held.length && !mergedEmbedFits([
            ...held.map(source => [source.content, source.results]),
            ...newSources.map(source => [source.content, source.results])
        ])) {
            await this.flushHeld(channelKey);
        }
        const heldList = this.held.get(channelKey) ?? [];
        heldList.push(...newSources);
        this.held.set(channelKey, heldList);
        const heldMessageList = this.heldMessages.get(channelKey) ?? [];
        heldMessageList.push(...batch.map(item => item.message));
        this.heldMessages.set(channelKey, heldMessageList);
    }

    // Returns whether an edited message is not translated any more, and flags it if it shares a credential. A bare word
    // can be a password only because of the messages before it, as for a new message.
    async editEndsTranslation(message, text) {
        const [noisy, reason] = isBurstNoise(text, this.skipMarker);
        let kinds = [];
        if (reason === 'credentials') {
            kinds = detectCredentialTypes(text);
            if (!kinds.length) kinds = ['password'];
        } else if (!noisy) kinds = await this.resolveCrossMessageCredentialTypes(message, text);
        if (kinds.length) this.recordFlaggedCredentialMessage(message.id, message.channel.id, kinds);
        return noisy || kinds.length > 0;
    }

    async handleMessageEdit(before, after) {
        if (this.closing || !after) return;
        const afterText = extractMessageText(after);
        this.refreshRecentCredentialFragment(after, afterText);
        const editChannel = after.channel ?? null;
        if (editChannel) {
            const channelKey = String(editChannel.id);
            const promptEntry = this.recentCredentialPrompts.get(channelKey);
            if (promptEntry && isSameId(promptEntry.messageId, after.id)) {
                const updatedPrompt = detectCredentialPrompt(afterText);
                if (updatedPrompt) promptEntry.category = updatedPrompt;
                else this.recentCredentialPrompts.delete(channelKey);
            }
        }
        const afterId = String(after.id);
        if (this.flaggedCredentialMessages.has(afterId)) {
            const editedCreds = detectCredentialTypes(afterText);
            if (editedCreds.length) {
                this.recordFlaggedCredentialMessage(after.id, after.channel?.id ?? '0', editedCreds);
            } else {
                this.flaggedCredentialMessages.delete(afterId);
            }
        }
        if (this.editSyncSeconds <= 0) return;
        const channel = after.channel ?? null;
        if (!channel) return;
        const channelId = String(channel.id);

        const rawBatch = this.rawBurst.get(channelId);
        if (rawBatch?.length) {
            for (const item of [...rawBatch]) {
                if (!isSameId(item.message.id, after.id)) continue;
                const [noisy, noiseReason] = isBurstNoise(afterText, this.skipMarker);
                if (noisy) {
                    if (noiseReason === 'credentials') {
                        const kinds = detectCredentialTypes(afterText);
                        this.recordFlaggedCredentialMessage(after.id, channelId,
                            kinds.length ? kinds : ['password']);
                    }
                    const index = rawBatch.indexOf(item);
                    if (index >= 0) rawBatch.splice(index, 1);
                    this.pulseChannel(channelId);
                } else {
                    item.message = after;
                    item.rawText = afterText;
                    item.edited = true;
                }
                return;
            }
        }

        if (!this.replyMap.has(afterId)
            && !this.translating.get(channelId)?.has(afterId)
            && !(this.held.get(channelId) ?? []).some(source => isSameId(source.messageId, after.id))
            && (this.waiting.get(channelId) ?? []).some(msg => isSameId(msg.id, after.id))) {
            this.pendingWaitingEdits.set(afterId, after);
            return;
        }

        if (!this.replyMap.has(afterId) && !this.messageIsPendingInChannel(channelId, after.id)) return;
        if (!after.guild || !this.isTranslationChannel(channel)) return;

        await this.withChannelLock(channelId, async () => {
            const heldSources = this.held.get(channelId) ?? [];
            const heldSource = heldSources.find(source => isSameId(source.messageId, after.id)) ?? null;
            if (heldSource !== null) {
                if (equivalentEdit(heldSource.content, afterText, this.glossary)) {
                    heldSource.content = afterText;
                    return;
                }
                if (await this.editEndsTranslation(after, afterText)) {
                    const index = heldSources.indexOf(heldSource);
                    if (index >= 0) heldSources.splice(index, 1);
                    this.heldMessages.set(channelId,
                        (this.heldMessages.get(channelId) ?? []).filter(msg => !isSameId(msg.id, after.id)));
                    if (!heldSources.length) {
                        this.held.delete(channelId);
                        this.heldMessages.delete(channelId);
                        return;
                    }
                } else {
                    heldSource.content = afterText;
                }
                const results = await this.retranslateCombinedSources(channel, after.author?.id, heldSources, {
                    author: messageMember(after),
                    logMessage: after
                });
                if (results !== null && results.length) {
                    for (const item of heldSources.slice(0, -1)) item.results = [];
                    heldSources[heldSources.length - 1].results = results;
                } else if (results !== null && !results.length) {
                    this.held.delete(channelId);
                    this.heldMessages.delete(channelId);
                }
                return;
            }

            const tracked = this.replyMap.get(afterId);
            const source = tracked !== undefined ? this.sourceOf(tracked, after.id) : null;
            if (tracked === undefined || source === null) return;
            if (this.monotonic() - source.createdMs > this.editSyncMs) {
                this.replyMap.delete(afterId);
                return;
            }
            if (equivalentEdit(source.content, afterText, this.glossary)) {
                source.content = afterText;
                return;
            }
            if (await this.editEndsTranslation(after, afterText)) {
                await this.removeSource(channel, tracked, source);
                return;
            }
            if (isCombinedGroup(tracked)) {
                const candidateSources = tracked.sources.map(item => new TrackedSourceMessage(
                    item.messageId,
                    item === source ? afterText : item.content,
                    item.results,
                    item.createdMs
                ));
                const results = await this.retranslateCombinedSources(channel, after.author?.id, candidateSources, {
                    author: messageMember(after),
                    logMessage: after
                });
                if (results === null) return;
                if (!results.length) {
                    this.forgetGroup(tracked);
                    await this.deleteReplySafely(channel, tracked.replyMessageId);
                    return;
                }
                const previousContent = source.content;
                const previousResults = tracked.sources.map(item => item.results);
                source.content = afterText;
                for (const item of tracked.sources.slice(0, -1)) item.results = [];
                tracked.sources[tracked.sources.length - 1].results = results;
                if (!await this.editGroupReply(channel, tracked)) {
                    source.content = previousContent;
                    tracked.sources.forEach((item, index) => { item.results = previousResults[index]; });
                }
                return;
            }

            if (shouldSkipTranslation(afterText, { minAlphaChars: this.minAlphaChars, skipMarker: this.skipMarker }).skip) {
                await this.removeSource(channel, tracked, source);
                return;
            }

            const context = await this.resolveChannelContext(channel);
            const targets = this.neededTargets({
                context,
                author: messageMember(after),
                cleanText: afterText,
                channelId
            });
            if (!targets.length) {
                await this.removeSource(channel, tracked, source);
                return;
            }
            if (!this.withinChannelRateLimit(channelId)) {
                this.logNotTranslated(after, "the channel's translation limit was reached");
                await this.notifyRateLimited(channel);
                return;
            }
            let results;
            try {
                results = await this.translateMessageIntoTargets(afterText, {
                    targets,
                    raiseOnUnavailable: true,
                    context: this.deeplContext(after)
                });
            } catch (error) {
                if (error instanceof AllProvidersUnavailableError) {
                    this.logNotTranslated(after, 'no translation service was available');
                    return;
                }
                throw error;
            }
            if (!results.length) {
                await this.removeSource(channel, tracked, source);
                return;
            }
            await this.recordLearnedLanguages({
                channelId,
                context,
                author: messageMember(after),
                results,
                text: afterText
            });
            const previousContent = source.content;
            const previousResults = source.results;
            source.content = afterText;
            source.results = results;
            if (!await this.editGroupReply(channel, tracked)) {
                source.content = previousContent;
                source.results = previousResults;
            }
        });
    }

    async handleMessageDelete(message) {
        if (this.closing || !message) return;
        this.forgetRecentCredentialFragment(message);
        const messageId = message.id;
        if (messageId !== undefined && messageId !== null) {
            this.flaggedCredentialMessages.delete(String(messageId));
        }
        const channel = message.channel ?? null;
        if (channel) {
            const channelKey = String(channel.id);
            const promptEntry = this.recentCredentialPrompts.get(channelKey);
            if (promptEntry && isSameId(promptEntry.messageId, messageId)) {
                this.recentCredentialPrompts.delete(channelKey);
            }
            const rawBatch = this.rawBurst.get(channelKey);
            if (rawBatch?.length) {
                const beforeLength = rawBatch.length;
                const filtered = rawBatch.filter(item => !isSameId(item.message.id, message.id));
                if (filtered.length !== beforeLength) {
                    if (filtered.length) this.rawBurst.set(channelKey, filtered);
                    else this.rawBurst.delete(channelKey);
                    this.pulseChannel(channelKey);
                    return;
                }
            }
            if (messageId !== undefined && messageId !== null
                && !this.replyMap.has(String(messageId))
                && !this.translating.get(channelKey)?.has(String(messageId))
                && !(this.held.get(channelKey) ?? []).some(source => isSameId(source.messageId, messageId))
                && (this.waiting.get(channelKey) ?? []).some(msg => isSameId(msg.id, messageId))) {
                this.pendingWaitingEdits.delete(String(messageId));
                this.pendingWaitingDeletes.add(String(messageId));
                this.pulseChannel(channelKey);
                return;
            }
        }

        const tracked = this.replyMap.get(String(message.id));
        const pending = channel !== null && this.messageIsPendingInChannel(channel.id, message.id);
        if ((tracked === undefined && !pending) || this.editSyncSeconds <= 0) {
            this.replyMap.delete(String(message.id));
            return;
        }
        if (channel === null) {
            this.replyMap.delete(String(message.id));
            return;
        }

        const channelId = String(channel.id);
        await this.withChannelLock(channelId, async () => {
            const heldSources = this.held.get(channelId) ?? [];
            const heldSource = heldSources.find(source => isSameId(source.messageId, message.id)) ?? null;
            if (heldSource !== null) {
                heldSources.splice(heldSources.indexOf(heldSource), 1);
                this.heldMessages.set(channelId,
                    (this.heldMessages.get(channelId) ?? []).filter(msg => !isSameId(msg.id, message.id)));
                if (!heldSources.length) {
                    this.held.delete(channelId);
                    this.heldMessages.delete(channelId);
                    return;
                }
                const results = await this.retranslateCombinedSources(
                    channel,
                    message.author?.id ?? '0',
                    heldSources
                );
                if (results !== null && results.length) {
                    for (const item of heldSources.slice(0, -1)) item.results = [];
                    heldSources[heldSources.length - 1].results = results;
                } else if (results !== null && !results.length) {
                    this.held.delete(channelId);
                    this.heldMessages.delete(channelId);
                }
                return;
            }

            const activeTracked = this.replyMap.get(String(message.id));
            this.replyMap.delete(String(message.id));
            if (activeTracked === undefined) return;
            const source = this.sourceOf(activeTracked, message.id);
            if (source === null || this.monotonic() - source.createdMs > this.editSyncMs) return;
            if (activeTracked.sources.includes(source)) {
                await this.removeSource(channel, activeTracked, source);
            }
        });
    }

    clearChannelState(channelId) {
        const key = String(channelId);
        this.floodWindows.delete(key);
        this.rateNoticeUntil.delete(key);
        this.rawBurst.delete(key);
        for (const msg of this.waiting.get(key) ?? []) {
            this.pendingWaitingEdits.delete(String(msg.id));
            this.pendingWaitingDeletes.delete(String(msg.id));
        }
        this.translating.delete(key);
        this.held.delete(key);
        this.heldMessages.delete(key);
        this.heldFirstMs.delete(key);
        for (const fragmentKey of [...this.recentCredentialFragments.keys()]) {
            if (fragmentKey.split(':', 1)[0] === key) this.recentCredentialFragments.delete(fragmentKey);
        }
        this.recentCredentialPrompts.delete(key);
        for (const [messageId, entry] of [...this.flaggedCredentialMessages]) {
            if (entry[1] === key) this.flaggedCredentialMessages.delete(messageId);
        }
        const waiters = this.pulseWaiters.get(key);
        if (waiters) {
            for (const resolve of [...waiters]) resolve();
            this.pulseWaiters.delete(key);
        }
        this.learnedChannelLanguages.delete(key);
        for (const typingKey of [...this.typingUntil.keys()]) {
            if (typingKey.split(':', 1)[0] === key) this.typingUntil.delete(typingKey);
        }
        for (const pair of [...this.learnedUserChannelLanguages.keys()]) {
            if (pair.split(':', 1)[0] === key) this.learnedUserChannelLanguages.delete(pair);
        }
        for (const pair of [...this.learnedRoleLanguages.keys()]) {
            if (pair.split(':', 1)[0] === key) this.learnedRoleLanguages.delete(pair);
        }
        for (const [messageId, tracked] of [...this.replyMap]) {
            if (tracked.channelId === key) this.replyMap.delete(messageId);
        }
    }

    async handleChannelDelete(channelId) {
        const key = String(channelId);
        this.clearChannelState(key);
        try {
            await this.store.deleteChannelRules(key);
        } catch (error) {
            this.console.warn(`[TRANSLATION] Failed to clean up translation rules for deleted channel ${key}:`, error);
        }
    }

    async pruneDeletedChannels() {
        if (typeof this.store?.trackedChannelIds !== 'function') return 0;
        const channelIds = this.store.trackedChannelIds();
        if (!channelIds.size) return 0;
        const guild = this.client?.guilds?.cache?.get?.(String(this.guildId)) ?? null;
        if (!guild) return 0;
        let removed = 0;
        for (const channelId of [...channelIds].sort(compareIds)) {
            if (this.closing) break;
            if (guild.channels.cache.has(String(channelId))) continue;
            try {
                await this.client.channels.fetch(String(channelId));
                continue;
            } catch (error) {
                if (error?.code !== 10003) continue;
            }
            await this.handleChannelDelete(channelId);
            removed += 1;
        }
        if (removed) this.console.log(`[TRANSLATION] Cleaned up translation state for ${removed} channel(s) deleted while offline.`);
        return removed;
    }

    pruneExpiredMemory() {
        const now = this.monotonic();
        const editWindow = this.editSyncMs;
        if (editWindow <= 0) {
            this.replyMap.clear();
        } else {
            for (const [messageId, entry] of [...this.replyMap]) {
                if (now - entry.lastMessageMs > editWindow) this.replyMap.delete(messageId);
            }
        }

        const cutoff = now - this.rateLimitWindowSeconds * 1000;
        for (const [channelId, window] of [...this.floodWindows]) {
            while (window.length && window[0] < cutoff) window.shift();
            if (!window.length) this.floodWindows.delete(channelId);
        }
        for (const [channelId, until] of [...this.rateNoticeUntil]) {
            if (until <= now) this.rateNoticeUntil.delete(channelId);
        }
        for (const [key, until] of [...this.typingUntil]) {
            if (until <= now) this.typingUntil.delete(key);
        }
        for (const [key, [seenAt]] of [...this.recentCredentialFragments]) {
            if (now - seenAt > this.recentCredentialPairSeconds * 1000) this.recentCredentialFragments.delete(key);
        }
        for (const [channelId, entry] of [...this.recentCredentialPrompts]) {
            if (entry.minPossibleOtherTurns() > MAX_CREDENTIAL_PROMPT_TURN_GAP) {
                this.recentCredentialPrompts.delete(channelId);
            }
        }
        const flaggedRetention = Math.max(
            FLAGGED_CREDENTIAL_RETENTION_SECONDS,
            this.recentCredentialPairSeconds,
            this.editSyncSeconds
        ) * 1000;
        for (const [messageId, [seenAt]] of [...this.flaggedCredentialMessages]) {
            if (now - seenAt > flaggedRetention) this.flaggedCredentialMessages.delete(messageId);
        }
    }
}

module.exports = {
    TranslationService,
    TranslationTarget,
    PendingBurstMessage,
    TrackedSourceMessage,
    TrackedTranslationReply,
    buildSensitiveNoticeEmbed,
    buildTranslationEmbed,
    buildMergedTranslationEmbed,
    mergedEmbedFits,
    combineBurstTexts,
    directionLabel,
    englishSensitiveSentence,
    resolveNoticeLanguages
};
