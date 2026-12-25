// Checks credential detection, Discord token protection and message skip reasons.
'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const {
    containsCredentials,
    credentialPairPendingFragment,
    detectCredentialPair,
    detectCredentialPrompt,
    detectCredentialTypes,
    detectMaskedSensitiveTypes,
    extractMessageText,
    findCredentialSpans,
    fitEmbedText,
    isCandidatePairFollowup,
    matchesCredentialPromptReply,
    neutralizeBroadcastMentions,
    protectDiscordTokens,
    repairPlaceholders,
    restoreDiscordTokens,
    safeAllowedMentions,
    sameEffectiveText,
    shouldSkipTranslation
} = require('../features/translation/filters.js');
const { Collection } = require('discord.js');

test('Discord tokens survive protection and restore unchanged', () => {
    const original = 'Hi <@123456789012345678>, check <#987654321098765432> and <:poke:112233445566778899> ||secret||';
    const [protectedText, tokens] = protectDiscordTokens(original);
    assert.match(protectedText, /\[\[CC0\]\]/);
    assert.match(protectedText, /\[\[CC1\]\]/);
    assert.doesNotMatch(protectedText, /123456789012345678/);
    assert.equal(restoreDiscordTokens(protectedText, tokens), original);
});

test('damaged placeholders are repaired or removed but never posted', () => {
    const channel = '<#11>';
    const member = '<@22>';
    const source = '[[CC0]] ka kya kare';
    for (const damaged of [
        'What to do with [[CC]]', 'What to do with [[ CC ]]', 'What to do with [CC]', 'What to do with [[CC0',
        'What to do with CC0', 'What to do with CC0]]', 'What to do with [[ЦЦ0]]', 'What to do with [[CC7]]',
        'What to do with [[CC 0]', 'What to do with [[CC०]]'
    ]) {
        const repaired = repairPlaceholders(damaged, [channel], source);
        assert.equal(restoreDiscordTokens(repaired, [channel]), 'What to do with <#11>', damaged);
    }
    assert.equal(repairPlaceholders('Ask [[CC in chat', [channel], source), 'Ask [[CC0]] in chat');

    // With two tokens, only the one that is missing can belong to the placeholder.
    const pair = '[[CC0]] me [[CC1]] ko bulao';
    assert.equal(repairPlaceholders('Call [[CC1]] in [[CC]]', [channel, member], pair), 'Call [[CC1]] in [[CC0]]');
    assert.equal(repairPlaceholders('Call [[CC१]] in [[CC०]]', [channel, member], pair), 'Call [[CC1]] in [[CC0]]');
    // Word order can change, so two lost numbers are not guessed; both tokens still reach the reader.
    assert.equal(repairPlaceholders('Call [[CC]] in [[CC]]', [channel, member], pair), 'Call … in … [[CC0]] [[CC1]]');
    assert.equal(repairPlaceholders('[[CC0]] and [[CC1]] [[CC]]', [channel, member], pair), '[[CC0]] and [[CC1]] …');
    const secrets = ['||Secret123||', '||482910||'];
    assert.equal(restoreDiscordTokens(
        repairPlaceholders('Password [[CC]] and code [[CC]]', secrets, '[[CC0]] y [[CC1]]'),
        secrets, { requiredIndices: new Set([0, 1]) }
    ), 'Password … and code … ||Secret123|| ||482910||');

    // A link or item the translator dropped follows at the end once; nothing is added to an empty result.
    const item = 'Garchomp';
    const trade = '[[CC0]] ke liye [[CC1]] aur [[CC2]]';
    assert.equal(repairPlaceholders('How much is it?', [item], '[[CC0]] kitna hai'), 'How much is it? [[CC0]]');
    assert.equal(repairPlaceholders('For [[CC1]]', [item, member, item], trade), 'For [[CC1]] [[CC0]]');
    assert.equal(repairPlaceholders('For [[CC2]]', [item, member, item], trade), 'For [[CC2]] [[CC1]]');
    assert.equal(repairPlaceholders(' ', [item], '[[CC0]] kitna hai'), ' ');

    // Intact text, text without tokens, and look-alikes the member typed stay as they are.
    for (const [text, tokens, original] of [
        ['Call [[CC1]] in [[CC0]]', [channel, member], pair],
        ['It shows [[CC]]', [], 'Muestra [[CC]]'],
        ['[[CC0]] shows [[CC]] and cc0', [channel], '[[CC0]] muestra [[CC]] y cc0'],
        ['[[CC0]] needs cc and [CCTV]', [channel], '[[CC0]] necesita cc y cámara']
    ]) {
        assert.equal(repairPlaceholders(text, tokens, original), text);
    }
});

test('credential types are detected in plain and masked text', () => {
    assert.deepEqual(detectCredentialTypes('my password is hunter2'), ['password']);
    assert.deepEqual(detectMaskedSensitiveTypes('email: ash@example.com'), ['email']);
    assert.deepEqual(detectMaskedSensitiveTypes('||hunter2||'), ['spoiler']);
    assert.equal(containsCredentials('my password is hunter2'), true);
    assert.equal(containsCredentials('hello there'), false);
});

test('reversed secret phrasing detects the value before its label', () => {
    assert.deepEqual(detectCredentialTypes('1234 is my PIN'), ['pin']);
    assert.deepEqual(detectCredentialTypes('482910 is the 2FA code'), ['2fa_code']);
    assert.deepEqual(detectCredentialTypes('Please use Secret123 as the password'), ['password']);
});

test('effective text comparison folds Greek sigma and sharp s but not dotless i', () => {
    assert.equal(sameEffectiveText('Ο κωδικός μου είναι Secret123', 'Ο ΚΩΔΙΚΟΣ ΜΟΥ ΕΙΝΑΙ SECRET123'), true);
    assert.equal(sameEffectiveText('Straße', 'STRASSE'), true);
    assert.equal(sameEffectiveText('Şifrem yanlış', 'ŞIFREM YANLIŞ'), false);
});

test('a masked password is recognised as masked every time it is checked', () => {
    for (let round = 0; round < 3; round++) {
        for (const text of ['Hello there, [[CC0]] is waiting for you', 'my password is [[CC1]]', 'pw [[CC2]]']) {
            assert.equal(containsCredentials(text, { ignorePlaceholders: true }), false, `${text} (round ${round + 1})`);
        }
        assert.equal(containsCredentials('[[CC0]] my password is hunter2', { ignorePlaceholders: true }), true);
    }
});

test('credential prompts and their replies are paired', () => {
    assert.equal(detectCredentialPrompt('What is your password?'), 'password');
    assert.equal(detectCredentialPrompt('Please send me your 2FA code'), '2fa_code');
    assert.equal(matchesCredentialPromptReply('password', 'hunter2'), 'password');
    assert.equal(matchesCredentialPromptReply('2fa_code', '482913'), '2fa_code');
    assert.equal(detectCredentialPair('trainer_bob', 'S3cure!Pass'), 'password');
    assert.equal(credentialPairPendingFragment('trainer_bob'), 'trainer_bob');
});

test('skip reasons cover empty, command, token-only and shorthand messages', () => {
    assert.deepEqual(shouldSkipTranslation(''), { skip: true, reason: 'empty' });
    assert.deepEqual(shouldSkipTranslation('/translate hello'), { skip: true, reason: 'command' });
    assert.deepEqual(shouldSkipTranslation('<@123456789012345678>'), { skip: true, reason: 'tokens_only' });
    assert.deepEqual(shouldSkipTranslation('ok gg'), { skip: true, reason: 'shorthand' });
    assert.deepEqual(shouldSkipTranslation('hello there, how are you?'), { skip: false, reason: null });
});

test('a private key block ends at its END line and the text after it stays translatable', () => {
    const text = 'Here is my key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\nPlease check it';
    const spans = findCredentialSpans(text);
    assert.equal(spans.length, 1);
    assert.equal(text.slice(spans[0].start, spans[0].end).endsWith('-----END RSA PRIVATE KEY-----'), true);
    const [protectedText] = protectDiscordTokens(text);
    assert.equal(protectedText, 'Here is my key:\n[[CC0]]\nPlease check it');
});

test('emoji count as one character each, so they never pass for secrets', () => {
    assert.equal(containsCredentials('pw: \u{1f525}\u{1f525}'), false);
    assert.equal(containsCredentials('password: \u{1f600}\u{1f600}'), false);
    assert.equal(isCandidatePairFollowup('\u{1f525}\u{1f525}'), false);
    assert.deepEqual(detectCredentialTypes('code: \u{1d7cf}\u{1d7d0}\u{1d7d1}\u{1d7d2}\u{1d7d3}\u{1d7d4}'), ['2fa_code']);
});

test('embed text is cut within the UTF-16 limit without splitting an emoji', () => {
    const fitted = fitEmbedText(`ab${'\u{1f600}'.repeat(10)}`, 8);
    assert.equal(fitted, 'ab\u{1f600}...');
    assert.ok(fitted.length <= 8);
});

test('message text comes from content or a forwarded snapshot, never from embeds', () => {
    const snapshots = new Collection([['1', { content: 'Hola amigo, como estas?' }]]);
    assert.equal(extractMessageText({ content: '', messageSnapshots: snapshots }), 'Hola amigo, como estas?');
    assert.equal(extractMessageText({ content: '', embeds: [{ title: 'Bot embed', description: 'Not a member message.' }] }), '');
    assert.equal(extractMessageText({ content: '  Hello there  ', messageSnapshots: snapshots }), 'Hello there');
});

test('broadcast mentions are neutralized and replies never ping', () => {
    assert.equal(neutralizeBroadcastMentions('@everyone help'), '@\u200beveryone help');
    assert.deepEqual(safeAllowedMentions(), { parse: [], repliedUser: false });
});

test('no chat message takes long to check', () => {
    // A backtracking pattern can need minutes for a few letters, and the bot answers nothing meanwhile.
    const code = `const { isLaughter } = require('./features/translation/chatter.js');
        for (const unit of ['haa', 'ahaa', 'jaa', 'ajaa', 'xaa', 'axaa', 'хаа', 'ахаа', 'kaa', 'ha', 'rs', 'wk', 'js', 'sk', 'lol', 'xd']) {
            if (isLaughter(unit.repeat(60) + 'zq')) throw new Error(unit);
        }`;
    execFileSync(process.execPath, ['-e', code], { cwd: path.join(__dirname, '..'), timeout: 20_000, stdio: 'pipe' });
});

test('typo tolerance checks a word that is far longer than every chat word without delay', () => {
    const { lessChatterView } = require('../features/translation/filters.js');
    const word = Array.from({ length: 10_000 }, (_, index) => 'abcdefghijklmnoprstuvwz'[(index * 7 + (index >> 3)) % 23]).join('');
    const started = performance.now();
    assert.equal(lessChatterView(word, { typos: true }).chatter, false);
    assert.ok(performance.now() - started < 1_000);
});

test('typo tolerance accepts swapped letters only when set', () => {
    const { lessChatterView } = require('../features/translation/filters.js');
    for (const text of ['thnaks', 'thnak you', 'graicas', 'mabye bro', 'plaese']) {
        assert.equal(lessChatterView(text).chatter, false, text);
        assert.equal(lessChatterView(text, { typos: true }).chatter, true, text);
    }
    // A missing or wrong letter, or a short word, is never treated as a typo.
    for (const text of ['tanks', 'thinks', 'okya']) assert.equal(lessChatterView(text, { typos: true }).chatter, false, text);
    assert.equal(lessChatterView('sheehs', { builtin: false, skipWords: ['sheesh'], typos: true }).chatter, true);
    assert.equal(lessChatterView('sheehs', { builtin: false, skipWords: ['sheesh'] }).chatter, false);
});

test('lessChatterView recognizes chat in many languages and keeps meaningful short messages', () => {
    const { lessChatterView } = require('../features/translation/filters.js');
    for (const text of [
        'Gud gud', 'Gut gut', 'Tf', 'Eyy', 'Eyyyy', 'Cutie :v', 'Ya', 'Awwwwww', 'HAHAHA', 'wkwkwk', 'kkkkk',
        'jajaja', 'rsrs', 'LMAOOO', 'ok ty', 'Thx bro', 'thank you so much!!', 'Okkk', 'graciasss',
        'muchas gracias amigo', 'Cảm ơn', 'cam on', 'dạ', 'Teşekkürler', 'tşk knk', 'Спасибо', 'ахахах', '谢谢',
        '哈哈哈好的', 'ㅋㅋㅋㅋ', 'ㅇㅋ', '감사합니다', 'ありがとう', 'www', '草', '555', 'ขอบคุณครับ', 'ฮ่าๆๆ',
        'شكرا', 'ههههه', 'תודה', 'χαχαχα', 'vlw mano', 'blz', 'mdr', 'merci beaucoup', 'danke schön',
        'makasih bang', 'sige po', 'haan bhai', 'theek hai', 'faleminderit', 'flm vlla', '😂😂', ':pog:',
        'nice one bro', 'congrats!!', 'brb', 'uwu', '^^', '=)))', 'T_T', '<@12345> ok', '[[CC0]] gg'
    ]) {
        assert.equal(lessChatterView(text).chatter, true, text);
    }
    for (const text of [
        'ne?', 'kya?', 'ya voy', 'hindi ko alam', 'nahi pata', 'tamam ama ne zaman', 'ok how much?',
        'ty, when will it be ready?', 'si pero cuanto cuesta', 'gg the order is ready', 'wait', 'done', 'ready?',
        'litt', 'du', 'Necesito ayuda con mi pedido', '谢谢, 多少钱?', 'merci, c\'est combien ?'
    ]) {
        assert.equal(lessChatterView(text).chatter, false, text);
    }
    assert.equal(lessChatterView('lol I need help').contentLetters, 9);
    assert.equal(lessChatterView('jajaja que bueno').contentLetters, 0);
    assert.equal(lessChatterView('Come in now').distinctiveLetters, false);
    assert.equal(lessChatterView('¿Dónde estás?').distinctiveLetters, true);
    assert.equal(lessChatterView('Привет, сколько?').distinctiveLetters, true);
    assert.ok(lessChatterView('多少钱').contentLetters >= 9);

    const standard = lessChatterView('Hola amigo', { builtin: false });
    assert.deepEqual([standard.chatter, standard.letters, standard.contentLetters], [false, 9, 9]);
    assert.equal(lessChatterView('Sheeesh!! no way bro', { builtin: false, skipWords: ['sheesh', 'no way bro'] }).chatter, true);
    assert.equal(lessChatterView('sheesh that is great', { builtin: false, skipWords: ['sheesh'] }).chatter, false);
    assert.equal(lessChatterView('ㅋㅋㅋ', { builtin: false, skipWords: ['sheesh'] }).chatter, false);
    assert.equal(lessChatterView('ok [[CC0]] 100k').letters, 2);
});

test('Standard skips laughter as before and the skip marker only when set', () => {
    for (const text of ['hahaha', 'jajaja', 'kkkk', 'lol', 'lmao', 'xD']) {
        assert.deepEqual(shouldSkipTranslation(text), { skip: true, reason: 'shorthand' }, text);
    }
    for (const text of ['ㅋㅋㅋ', '哈哈哈', 'хахаха', 'ههههه', 'wkwkwk', 'jsjsjs', 'χαχα', 'חחח', 'ฮ่าๆ']) {
        assert.deepEqual(shouldSkipTranslation(text), { skip: false, reason: null }, text);
    }
    for (const text of ['Hello there --i', '--I hola amigo']) {
        assert.deepEqual(shouldSkipTranslation(text, { skipMarker: '--i' }), { skip: true, reason: 'skip_marker' }, text);
    }
    for (const text of ['Hello there --nt', '--I hola amigo', '--NT hola']) {
        assert.deepEqual(shouldSkipTranslation(text, { skipMarker: '--nt, --i,' }), { skip: true, reason: 'skip_marker' }, text);
    }
    for (const [text, marker] of [
        ['Hello there --i', ''],
        ['Hello there --i', ', ,'],
        ['Hello --i there', '--i'],
        ['Hello there--i', '--i'],
        ['Hello --nt there', '--nt,--i'],
        ['Hello there --x', '--nt,--i']
    ]) {
        assert.deepEqual(shouldSkipTranslation(text, { skipMarker: marker }), { skip: false, reason: null }, text);
    }
});
