// End-to-end credential, burst and prompt scenarios through the real store, router and service with a fake provider.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { MessageType } = require('discord.js');
const { TranslationStore } = require('../features/translation/store.js');
const { TranslationRouter } = require('../features/translation/providers.js');
const { TranslationService } = require('../features/translation/service.js');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Mirrors the provider used by the matching PokéLink tests: every line is tagged with the target language.
class FakeProvider {
    constructor() {
        this.name = 'azure';
        this.configured = true;
        this.calls = [];
        this.behavior = null;
    }

    async translate(text, { targetLanguage, sourceLanguage = null } = {}) {
        this.calls.push([text, targetLanguage, sourceLanguage]);
        if (this.behavior) return this.behavior(text, targetLanguage, sourceLanguage);
        const tag = targetLanguage.toUpperCase();
        const source = targetLanguage === 'es' ? 'en' : (targetLanguage === 'en' ? 'es' : (sourceLanguage || 'en'));
        return [text.split('\n').map(line => `[${tag}] ${line}`).join('\n'), source];
    }
}

function fakeChannel(id, guild) {
    const channel = {
        id,
        guild,
        deleted: [],
        isTextBased: () => true,
        isThread: () => false,
        messages: {
            cache: new Map(),
            fetch: async () => new Map(),
            async edit(messageId, payload) { return this.cache.get(messageId)?.edit(payload); },
            async delete(messageId) {
                channel.deleted.push(messageId);
                return this.cache.get(messageId)?.delete();
            }
        },
        send: async () => ({ id: `${id}-notice` })
    };
    return channel;
}

function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-translation-scenarios-'));
    const store = new TranslationStore({ db: null, filePath: path.join(dir, 't.json'), storageMode: 'json',
        logger: { log() {}, warn() {} } });
    const provider = new FakeProvider();
    const router = new TranslationRouter(store, { providers: { azure: provider }, providerOrder: ['azure'] });
    const guild = { id: '1', members: { cache: new Map() } };
    const channel = fakeChannel('555', guild);
    const service = new TranslationService({
        client: { guilds: { cache: new Map([['1', guild]]) }, channels: { fetch: async () => null } },
        store,
        router,
        settings: {
            defaultLanguage: 'en', minAlphaChars: 3, editSyncSeconds: 300,
            channelRateLimitCount: 12, channelRateLimitSeconds: 60
        },
        guildId: '1'
    });
    service.burstGraceSeconds = 0;
    service.typingHoldSeconds = 0;
    t.after(() => {
        router.close();
        store.stopSyncLoop();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return { store, provider, service, guild, channel };
}

function message(id, channel, authorId, content, roleIds = []) {
    const replies = [];
    const msg = {
        id: String(id),
        content,
        type: MessageType.Default,
        author: { id: String(authorId), bot: false },
        member: { id: String(authorId), roles: { cache: new Map(roleIds.map(roleId => [roleId, { id: roleId }])) } },
        guild: channel.guild,
        channel,
        channelId: channel.id,
        webhookId: null,
        createdAt: new Date(),
        replies,
        reply: async payload => {
            // Discord refuses a reply to a deleted message, unless the reply can do without it.
            if (msg.deleted && payload.failIfNotExists !== false) throw Object.assign(new Error('Unknown message'), { status: 400, code: 50035 });
            replies.push(payload);
            const sent = { id: `${id}-reply`, edit: async () => sent, delete: async () => sent };
            channel.messages.cache.set(sent.id, sent);
            return sent;
        }
    };
    channel.messages.cache.set(msg.id, msg);
    return msg;
}

const description = msg => msg.replies[0].embeds[0].toJSON().description;
const providerSaw = (provider, secret) => provider.calls.some(([text]) => text.includes(secret));

test('credentials in bursts and split messages are skipped with a bilingual notice', async t => {
    const { store, provider, service, guild, channel } = setup(t);
    service.burstGraceSeconds = 0.05;
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'es' });

    const m1 = message(710, channel, 100, 'Hola amigo');
    const m2 = message(711, channel, 100, 'usersanem123:y83hd90223');
    const t1 = service.handleMessage(m1);
    await sleep(10);
    await Promise.all([t1, service.handleMessage(m2)]);
    assert.equal(m1.replies.length, 1);
    assert.equal(m2.replies.length, 1);
    const notice = description(m2);
    for (const part of ['⚠️', '**EN:**', '**ES:**', '**password**', '**contraseña**']) assert.ok(notice.includes(part));
    assert.equal(notice.includes('y83hd90223'), false);
    assert.equal(providerSaw(provider, 'y83hd90223'), false);

    provider.calls.length = 0;
    const mixed = message(7100, channel, 100, 'Min kode er deezNuutz420 og du kan logge ind nu.');
    await service.handleMessage(mixed);
    assert.ok(description(mixed).includes('[ES] Min kode er ||deezNuutz420|| og du kan logge ind nu.'));
    assert.ok(description(mixed).includes('-# ⚠️ **EN:**'));
    assert.equal(provider.calls[0][0], 'Min kode er [[CC0]] og du kan logge ind nu.');
    assert.equal(providerSaw(provider, 'deezNuutz420'), false);
    const callsBeforeSecond = provider.calls.length;
    const second = message(7101, channel, 100, 'Min kode er AnotherSecret99 og du kan logge ind nu.');
    await service.handleMessage(second);
    assert.equal(provider.calls.length, callsBeforeSecond);
    assert.ok(description(second).includes('||AnotherSecret99||'));

    const lead = message(7102, channel, 100, 'Hej ven, se dette');
    const credential = message(7103, channel, 100, 'Password: Secret123');
    const leadTask = service.handleMessage(lead);
    await sleep(10);
    await Promise.all([leadTask, service.handleMessage(credential)]);
    assert.ok(description(credential).includes('-# Password: ||Secret123||'));
    assert.equal(providerSaw(provider, 'Secret123'), false);

    provider.calls.length = 0;
    const label = message(712, channel, 100, 'Password:');
    const value = message(713, channel, 100, 'Secret123');
    const labelTask = service.handleMessage(label);
    await sleep(10);
    await Promise.all([labelTask, service.handleMessage(value)]);
    assert.deepEqual(label.replies, []);
    assert.equal(value.replies.length, 1);
    assert.ok(description(value).includes('**contraseña**'));
    assert.equal(description(value).includes('Secret123'), false);
    assert.deepEqual(provider.calls, []);

    const emailOnly = message(714, channel, 100, 'ash@gmail.com');
    await service.handleMessage(emailOnly);
    assert.ok(description(emailOnly).includes('**email address**'));
    assert.ok(description(emailOnly).includes('**ES:**'));
    assert.equal(description(emailOnly).includes('ash@gmail.com'), false);
    assert.deepEqual(provider.calls, []);

    const quiet = message(715, fakeChannel('9999', guild), 100, 'usersanem123:y83hd90223');
    await service.handleMessage(quiet);
    assert.deepEqual(quiet.replies, []);

    const both = message(716, channel, 100, 'Contact me at ash@gmail.com for ||Secret123||');
    await service.handleMessage(both);
    assert.ok(description(both).includes('[ES] Contact me at ash@gmail.com for ||Secret123||'));
    assert.ok(description(both).includes('**email address** and **spoiler text**'));
    assert.ok(description(both).includes('-# ⚠️ **ES:**'));
    assert.equal(providerSaw(provider, 'ash@gmail.com') || providerSaw(provider, 'Secret123'), false);
});

test('consecutive unlabeled credential messages are skipped and an unrelated message breaks the pair', async t => {
    const { store, provider, service, channel } = setup(t);
    service.burstGraceSeconds = 0.05;
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'es' });

    const first = message(720, channel, 100, 'usersanem123');
    const second = message(721, channel, 100, 'y83hd90223');
    const firstTask = service.handleMessage(first);
    await sleep(10);
    await Promise.all([firstTask, service.handleMessage(second)]);
    assert.deepEqual(first.replies, []);
    assert.equal(second.replies.length, 1);
    assert.ok(description(second).includes('**password**'));
    assert.equal(description(second).includes('y83hd90223'), false);
    assert.equal(providerSaw(provider, 'usersanem123') || providerSaw(provider, 'y83hd90223'), false);
    assert.equal(service.recentCredentialFragments.size, 0);

    service.burstGraceSeconds = 0;
    const username = message(722, channel, 100, 'ash_ketchum');
    const unrelated = message(723, channel, 100, 'Hello everyone');
    const password = message(724, channel, 100, 'Xk9!mP2q');
    await service.handleMessage(username);
    await service.handleMessage(unrelated);
    await service.handleMessage(password);
    assert.ok(password.replies.length);
    assert.equal(description(password).includes('**password**'), false);
    assert.equal(description(password).includes('⚠️'), false);
});

test('split labeled and reverse two-message credentials are skipped', async t => {
    const { store, provider, service, channel } = setup(t);
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'es' });

    const label = message(740, channel, 100, 'Password:');
    const value = message(741, channel, 100, 'Secret123');
    await service.handleMessage(label);
    await service.handleMessage(value);
    assert.equal(value.replies.length, 1);
    assert.ok(description(value).includes('**password**'));
    assert.equal(description(value).includes('Secret123'), false);

    const codeLabel = message(742, channel, 100, '2FA:');
    const code = message(743, channel, 100, '482910');
    await service.handleMessage(codeLabel);
    await service.handleMessage(code);
    assert.equal(code.replies.length, 1);
    assert.ok(description(code).includes('**2FA / security code**'));

    const secret = message(744, channel, 100, 'Xk9!mP2q');
    const user = message(745, channel, 100, 'usersanem123');
    await service.handleMessage(secret);
    await service.handleMessage(user);
    assert.equal(user.replies.length, 1);
    assert.ok(description(user).includes('**password**'));
    assert.equal(service.recentCredentialFragments.size, 0);
    for (const token of ['Secret123', '482910', 'usersanem123']) assert.equal(providerSaw(provider, token), false);
});

test('a reverse credential pair inside one burst clears the pending username fragment', async t => {
    const { store, provider, service, channel } = setup(t);
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'es' });
    service.burstGraceSeconds = 0.05;
    const burstSecret = message(746, channel, 100, 'Xk9!mP2q');
    const burstUser = message(747, channel, 100, 'usersanem123');
    const burstTask = service.handleMessage(burstSecret);
    await sleep(10);
    await Promise.all([burstTask, service.handleMessage(burstUser)]);
    assert.equal(service.recentCredentialFragments.size, 0);
    assert.equal(providerSaw(provider, 'Xk9!mP2q') || providerSaw(provider, 'usersanem123'), false);
});

test('a credential prompt from another speaker blocks a bare reply and follows edits and deletes', async t => {
    const { store, provider, service, channel } = setup(t);
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'es' });

    const ask = message(760, channel, 200, 'What is your password?');
    await service.handleMessage(ask);
    assert.equal(ask.replies.length, 1);
    assert.ok(service.recentCredentialPrompts.has(channel.id));

    const waiting = message(761, channel, 100, 'One sec please');
    await service.handleMessage(waiting);
    assert.equal(waiting.replies.length, 1);

    provider.calls.length = 0;
    const secret = message(762, channel, 100, 'deezNuutz420');
    await service.handleMessage(secret);
    assert.equal(secret.replies.length, 1);
    assert.ok(description(secret).includes('**password**'));
    assert.equal(description(secret).includes('deezNuutz420'), false);
    assert.deepEqual(provider.calls, []);
    assert.equal(service.recentCredentialPrompts.has(channel.id), false);

    const askCode = message(763, channel, 200, 'Send the 2FA code');
    await service.handleMessage(askCode);
    assert.ok(service.recentCredentialPrompts.has(channel.id));
    await service.handleMessageEdit(askCode, message(763, channel, 200, 'Never mind'));
    assert.equal(service.recentCredentialPrompts.has(channel.id), false);

    const askAgain = message(764, channel, 200, 'Send the 2FA code');
    await service.handleMessage(askAgain);
    assert.ok(service.recentCredentialPrompts.has(channel.id));
    await service.handleMessageDelete(askAgain);
    assert.equal(service.recentCredentialPrompts.has(channel.id), false);
});

test('an edit or delete while a message waits in its burst applies before anything is sent', async t => {
    const { store, service, channel } = setup(t);
    service.burstGraceSeconds = 0.08;
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'es' });

    const typo = message(700, channel, 100, 'Please start wenh ready');
    const pending = service.handleMessage(typo);
    await sleep(20);
    const fixed = message(700, channel, 100, 'Please start when ready');
    await service.handleMessageEdit(typo, fixed);
    await pending;
    assert.equal(typo.replies.length, 0);
    assert.equal(fixed.replies.length, 1);
    assert.equal(description(fixed), '[ES] Please start when ready');

    const accidental = message(701, channel, 100, 'Accidental message here');
    const deleting = service.handleMessage(accidental);
    await sleep(20);
    await service.handleMessageDelete(accidental);
    await deleting;
    assert.deepEqual(accidental.replies, []);
});

// Too long to be translated together with another message.
const LONG = 'Please start when ready. '.repeat(45).trim();

// Edits a message, or deletes it with null, at a moment of its translation. Returns the translations that stay visible
// and the texts that the translation service received.
async function changeMessage(t, texts, to, { position = 0, during, question = null }) {
    const { store, provider, service, channel } = setup(t);
    // All messages have to join the burst before it is translated, also on a busy computer.
    service.burstGraceSeconds = during === 'burst' ? 0.5 : 0.05;
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'es' });
    if (question) await service.handleMessage(message(600, channel, 200, question));
    const messages = texts.map((text, index) => message(700 + index, channel, 100, text));
    provider.calls.length = 0;
    let answer;
    const answered = new Promise(resolve => { answer = resolve; });
    const waiting = new Promise(resolve => {
        const slow = request => async (...args) => {
            resolve();
            await answered;
            return request(...args);
        };
        if (during === 'reply') messages.at(-1).reply = slow(messages.at(-1).reply);
        else provider.translate = slow(provider.translate.bind(provider));
    });
    const edits = [];
    channel.messages.edit = async (id, payload) => { edits.push([id, payload]); };

    const handled = messages.map(msg => service.handleMessage(msg));
    if (during === 'burst') while ((service.rawBurst.get(channel.id) ?? []).length < messages.length) await sleep(1);
    else if (during === 'afterwards') {
        answer();
        await Promise.all(handled);
    } else await waiting;
    const old = messages[position];
    if (to === null) {
        old.deleted = true;
        channel.messages.cache.delete(old.id);
        handled.push(service.handleMessageDelete(old));
    } else {
        messages.push(message(old.id, channel, 100, to));
        handled.push(service.handleMessageEdit(old, messages.at(-1)));
    }
    await sleep(10);
    answer();
    await Promise.all(handled);
    assert.equal(service.messageIsPendingInChannel(channel.id, old.id), false);
    const shown = new Map(messages.flatMap(msg => msg.replies.map(reply => [`${msg.id}-reply`, reply])));
    for (const [id, payload] of edits) shown.set(id, payload);
    for (const id of channel.deleted) shown.delete(id);
    return { shown: [...shown.values()].map(payload => payload.embeds[0].toJSON().description), sent: provider.calls.map(([text]) => text) };
}

test('a change while the bot waits for an answer reaches the posted translation', async t => {
    const [first, second, changed] = ['Please start when ready', 'I am waiting in the channel', 'Please wait for the payment'];
    for (const { texts, position, to, during, expected } of [
        { texts: [first], position: 0, to: changed, during: 'request', expected: [`[ES] ${changed}`] },
        { texts: [first], position: 0, to: changed, during: 'reply', expected: [`[ES] ${changed}`] },
        { texts: [first, second], position: 0, to: changed, during: 'request',
            expected: [`-# ${changed}\n-# ${second}\n\n[ES] ${changed}\n[ES] ${second}`] },
        { texts: [LONG, second], position: 1, to: changed, during: 'earlier request', expected: [`[ES] ${LONG}`, `[ES] ${changed}`] },
        { texts: [first], position: 0, to: null, during: 'request', expected: [] },
        { texts: [first, second], position: 0, to: null, during: 'request', expected: [`[ES] ${second}`] },
        { texts: [first, second], position: 1, to: null, during: 'request', expected: [`[ES] ${first}`] },
        { texts: [LONG, second], position: 1, to: null, during: 'earlier request', expected: [`[ES] ${LONG}`] }
    ]) {
        await t.test(`${to ? 'edit' : 'deletion'} of message ${position + 1} of ${texts.length} during the ${during}`, async t => {
            t.mock.method(console, 'warn', () => assert.fail('a deletion is no reason for an alert'));
            assert.deepEqual((await changeMessage(t, texts, to, { position, during })).shown, expected);
        });
    }
});

test('an edit into a password never reaches a translation service', async t => {
    // A bare word is a password because of the question before it, for an edit just as for a new message.
    const secret = 'Hunter2xyz99';
    for (const during of ['burst', 'earlier request', 'request', 'reply', 'afterwards']) {
        const before = during === 'earlier request' ? LONG : 'I am waiting in the channel';
        for (const texts of during === 'earlier request' ? [[before, 'One second please my friend']] : [['One second please my friend'], [before, 'One second please my friend']]) {
            await t.test(`edit during the ${during}, ${texts.length} message(s)`, async t => {
                const { shown, sent } = await changeMessage(t, texts, secret, { position: texts.length - 1, during, question: 'What is your password?' });
                assert.deepEqual(sent.filter(text => text.includes(secret)), []);
                assert.deepEqual(shown, texts.length === 2 ? [`[ES] ${before}`] : []);
            });
        }
    }
});

test('an edit that leaves no words removes the translation', async t => {
    for (const to of ['😂😂', '...', '']) {
        assert.deepEqual((await changeMessage(t, ['Please start when ready'], to, { during: 'afterwards' })).shown, [], JSON.stringify(to));
    }
});

test('a deleted message does not take the translation before it along', async t => {
    const { store, provider, service, channel } = setup(t);
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'es' });
    let answer;
    const answered = new Promise(resolve => { answer = resolve; }), translate = provider.translate.bind(provider);
    const waiting = new Promise(resolve => {
        provider.translate = async (...args) => {
            resolve();
            await answered;
            return translate(...args);
        };
    });
    const first = message(700, channel, 100, 'Please start when ready');
    const handled = [service.handleMessage(first)];
    await waiting;
    // The second message arrives during the request and is deleted again.
    const second = message(701, channel, 100, 'Oops, wrong channel');
    handled.push(service.handleMessage(second));
    await sleep(5);
    await service.handleMessageDelete(second);
    answer();
    await Promise.all(handled);
    assert.equal(description(first), '[ES] Please start when ready');
    assert.deepEqual(second.replies, []);
});

test('an edit that is undone during its translation restores the first one', async t => {
    const { store, provider, service, channel } = setup(t);
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'es' });
    const [text, changed] = ['Please start when ready', 'Please wait for the payment'];
    const original = message(700, channel, 100, text), edits = [];
    channel.messages.edit = async (_id, payload) => { edits.push(payload.embeds[0].toJSON().description); };
    await service.handleMessage(original);
    let answer;
    const answered = new Promise(resolve => { answer = resolve; }), translate = provider.translate.bind(provider);
    const waiting = new Promise(resolve => {
        provider.translate = async (requested, ...args) => {
            if (requested === changed) {
                resolve();
                await answered;
            }
            return translate(requested, ...args);
        };
    });
    const edited = message(700, channel, 100, changed), restored = message(700, channel, 100, text);
    const handled = [service.handleMessageEdit(original, edited)];
    await waiting;
    handled.push(service.handleMessageEdit(edited, restored));
    await sleep(10);
    answer();
    await Promise.all(handled);
    assert.equal(edits.at(-1), `[ES] ${text}`);
});

test('Less Chatter skips chat replies in any language before the rate limit for every rule type', async t => {
    const chatReplies = [
        'Yes!', 'Yeah', 'Thanks', 'THANK YOU!', 'Ya!', 'sí', 'no', 'Gud gud', 'Eyy', 'Cutie :v', 'Awwww',
        'jajaja', 'wkwkwk', 'ㅋㅋㅋ', '哈哈哈', 'tamam abi', 'muchas gracias amigo', 'ok ty bro 😂'
    ];
    for (const [ruleType, authorId, targetId, roleIds] of [
        ['channel', 100, '555', []],
        ['user', 200, '200', []],
        ['role', 201, '300', ['300']]
    ]) {
        const { store, provider, service, channel } = setup(t);
        provider.behavior = text => [`[EN] ${text}`, 'es'];
        await store.upsertRule({ targetType: ruleType, targetId, targetLanguage: 'auto', sensitivity: 'less_chatter' });

        let id = 80;
        for (const text of chatReplies) {
            const msg = message(id++, channel, authorId, text, roleIds);
            await service.handleMessage(msg);
            assert.deepEqual(msg.replies, [], `${ruleType}: ${text}`);
        }
        assert.deepEqual(provider.calls, []);
        assert.equal(service.floodWindows.has(channel.id), false);

        const question = message(id++, channel, authorId, '¿Cuánto cuesta el envío?', roleIds);
        await service.handleMessage(question);
        assert.equal(question.replies.length, 1, ruleType);
        assert.deepEqual(provider.calls.map(([text]) => text), ['¿Cuánto cuesta el envío?']);
    }
});

test('the short message check trusts short messages only in the rule languages', async t => {
    const detected = {
        'Come in now': 'en', 'Ven ahora': 'es', 'Gud stuff': 'da', 'Vent her': 'da', 'Vent lidt': 'da',
        'Jeg kommer om lidt, vent venligst': 'da'
    };
    const { store, provider, service, channel } = setup(t);
    provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`, detected[text] ?? 'en'];
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'en',
        counterpartLanguage: 'es', sensitivity: 'less_chatter', shortCheckLetters: 10 });
    const chat = message(90, channel, 100, 'Yeah!');
    await service.handleMessage(chat);
    assert.deepEqual([chat.replies, provider.calls], [[], []]);

    const replies = {};
    let id = 91;
    for (const text of Object.keys(detected)) {
        const msg = message(id++, channel, 100, text);
        await service.handleMessage(msg);
        replies[text] = msg.replies.length ? description(msg) : null;
    }
    // Short English still reaches the Spanish side, and short Spanish the English side.
    assert.ok(replies['Come in now'].includes('[ES] Come in now'));
    assert.ok(replies['Ven ahora'].includes('[EN] Ven ahora'));
    // A short message detected as a third language is a misdetection, unless one of its words belongs to
    // that language; a long one is not.
    assert.deepEqual([replies['Gud stuff'], replies['Vent her']], [null, null]);
    assert.ok(replies['Vent lidt'].includes('[EN] Vent lidt'));
    assert.ok(replies['Jeg kommer om lidt, vent venligst'].includes('[EN] Jeg kommer om lidt, vent venligst'));

    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'en',
        counterpartLanguage: 'es', sensitivity: 'less_chatter' });
    const unfiltered = message(97, channel, 100, 'Vent her');
    await service.handleMessage(unfiltered);
    assert.equal(unfiltered.replies.length, 1);

    const manual = await service.translateTextWithProtection('Yeah!', { targetLanguage: 'es' });
    assert.equal(manual.text, '[ES] Yeah!');
});

test('the short message check keeps real Hindi and restores the channel link', async t => {
    const guesses = {
        '[[CC0]] ka kya kare': ['What to do with [[CC]]', 'hi'], 'kitna hai': ['how much is it', 'hi'],
        Kardo: ['Cardo', 'it'], cardo: ['thistle', 'es'], 'z cystal guide?': ['With Cystal Guide?', 'pl']
    };
    const { store, provider, service, channel } = setup(t);
    provider.behavior = text => guesses[text];
    const repliesFor = async firstId => {
        const found = {};
        let id = firstId;
        for (const text of ['<#999> ka kya kare', 'kitna hai', 'Kardo', 'cardo', 'z cystal guide?']) {
            const msg = message(id++, channel, 100, text);
            await service.handleMessage(msg);
            found[text] = msg.replies.length ? description(msg) : null;
        }
        return found;
    };
    const rule = { targetType: 'channel', targetId: channel.id, targetLanguage: 'auto', bidirectional: false,
        sensitivity: 'less_chatter', minLetters: 5, typoTolerance: true };
    await store.upsertRule({ ...rule, shortCheckLetters: 15 });
    const checked = await repliesFor(150);
    assert.ok(checked['<#999> ka kya kare'].includes('What to do with <#999>'));
    assert.ok(checked['kitna hai'].includes('how much is it'));
    assert.deepEqual([checked.Kardo, checked.cardo, checked['z cystal guide?']], [null, null, null]);

    // With the check off, the same rule still translates everything it is given.
    await store.upsertRule(rule);
    assert.ok(Object.values(await repliesFor(160)).every(Boolean));
});

test('the short message check ignores the learned language of one-way rules', async t => {
    for (const [bidirectional, expectedReplies] of [[false, 0], [true, 1]]) {
        const { store, provider, service, channel } = setup(t);
        provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`, 'pl'];
        await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto',
            bidirectional, shortCheckLetters: 15 });
        await service.handleMessage(message(170, channel, 100, 'Dorno crystal guide na staff vault'));
        assert.equal(service.learnedChannelLanguages.get(channel.id), 'pl');
        const short = message(171, channel, 100, 'z cystal guide?');
        await service.handleMessage(short);
        assert.equal(short.replies.length, expectedReplies, String(bidirectional));
    }
});

test('a short misdetection never replaces a learned reply language', async t => {
    const spanish = 'Necesito ayuda con mi pedido por favor';
    const english = 'Please send the payment when you are ready';
    const guesses = { [spanish]: 'es', 'z cystal guide?': 'pl', 'wie viel': 'de', 'Merhaba, siparişim nerede': 'tr' };
    for (const targetType of ['channel', 'user', 'role']) {
        const { store, provider, service, channel } = setup(t);
        provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`, guesses[text] ?? 'en'];
        await store.upsertRule({ targetType, targetId: { channel: channel.id, user: '100', role: '300' }[targetType],
            channelId: targetType === 'channel' ? null : channel.id, targetLanguage: 'auto', bidirectional: true });
        const replyLanguageAfter = async (id, text) => {
            await service.handleMessage(message(id, channel, 100, text, ['300']));
            const answer = message(id + 1, channel, 200, english);
            await service.handleMessage(answer);
            return description(answer).match(/\[([A-Z]{2})\]/)[1];
        };
        // The first detection counts; a short guess does not change it, a known word or longer text does.
        assert.equal(await replyLanguageAfter(700, spanish), 'ES', targetType);
        assert.equal(await replyLanguageAfter(710, 'z cystal guide?'), 'ES', targetType);
        assert.equal(await replyLanguageAfter(720, 'wie viel'), 'DE', targetType);
        assert.equal(await replyLanguageAfter(730, 'Merhaba, siparişim nerede'), 'TR', targetType);
    }
});

test('a usual language is saved when it changes and survives a restart', async t => {
    const spanish = 'Necesito ayuda con mi pedido de anoche por favor';
    const english = 'I will send the payment after the trade';
    const { store, provider, service, channel } = setup(t);
    provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`, 'es'];
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto', shortCheckLetters: 15 });
    const save = t.mock.method(store, 'saveSpeakerLanguage');
    for (let id = 180; id < 185; id += 1) {
        await service.handleMessage(message(id, channel, 100, `${spanish} ${id}`));
    }
    assert.deepEqual(save.mock.calls.map(call => call.arguments), [['100', 'es']]);

    const reloaded = new TranslationStore({ db: null, filePath: store.filePath, storageMode: 'json',
        maxSpeakerLanguages: 2, logger: { log() {}, warn() {} } });
    const restarted = new TranslationService({ client: service.client, store: reloaded, router: service.router,
        settings: service.settings, guildId: '1' });
    assert.equal(restarted.speakerLanguage('100'), 'es');
    // Newer messages still outweigh the saved language, and an unclear one is forgotten.
    const saved = () => reloaded.getRuntimeChannelState().speaker_languages;
    for (let count = 0; count < 2; count += 1) await restarted.recordSpeakerLanguage('100', 'en', english);
    assert.equal(restarted.speakerLanguage('100'), null);
    assert.deepEqual(saved(), {});
    for (let count = 0; count < 4; count += 1) await restarted.recordSpeakerLanguage('100', 'en', english);
    assert.deepEqual(saved(), { 100: 'en' });

    // A failed save never costs the translation.
    save.mock.mockImplementation(async () => { throw new Error('disk full'); });
    const log = t.mock.method(console, 'log', () => {});
    service.speakerLanguages.clear();
    for (let id = 190; id < 193; id += 1) {
        const msg = message(id, channel, 100, `${spanish} ${id}`);
        await service.handleMessage(msg);
        assert.equal(msg.replies.length, 1);
    }
    assert.match(log.mock.calls[0].arguments[0], /Failed to save the usual language of member 100: disk full/);

    await reloaded.saveSpeakerLanguage('111111111111111111', 'de');
    await reloaded.saveSpeakerLanguage('222222222222222222', 'de');
    assert.deepEqual(saved(), { '111111111111111111': 'de', '222222222222222222': 'de' });
    assert.deepEqual(reloaded.state.pending_mysql_state['learned:speaker:100'], { action: 'delete' });
});

test('the short message check compares medium messages with the member\'s usual language', async t => {
    const { store, provider, service, channel } = setup(t);
    provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`,
        text === 'Gud stuff my friend' ? 'da' : 'en'];
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto', shortCheckLetters: 10 });
    let id = 120;
    for (const text of [
        'I am waiting outside the gym in Vermilion City right now',
        'I will send the payment after the trade is done',
        'Let me know when the order is ready for pickup'
    ]) {
        await service.handleMessage(message(id++, channel, 200, text));
    }
    assert.equal(service.speakerLanguage('200'), 'en');
    assert.equal(service.speakerLanguage('100'), null);

    const regular = message(130, channel, 200, 'Gud stuff my friend');
    const newcomer = message(131, channel, 100, 'Gud stuff my friend');
    await service.handleMessage(regular);
    await service.handleMessage(newcomer);
    assert.deepEqual(regular.replies, []);
    assert.equal(newcomer.replies.length, 1);

    for (let index = 0; index < 20; index += 1) service.rememberSpeakerLanguage('200', 'en', 'short');
    assert.equal(service.speakerLanguages.get('200').length, 3);
});

test('ignored languages are never translated from', async t => {
    const { store, provider, service, channel } = setup(t);
    provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`,
        text.includes('ampun') ? 'jw' : 'id'];
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto', ignoredLanguages: ['jv'] });
    const javanese = message(140, channel, 100, 'Ya ampun gimana sih kok bisa begitu ya');
    const indonesian = message(141, channel, 100, 'Saya mau beli dua barang sekarang');
    await service.handleMessage(javanese);
    await service.handleMessage(indonesian);
    assert.deepEqual(javanese.replies, []);
    assert.equal(indonesian.replies.length, 1);
});

test('the Azure language check saves the same-language call before a reverse translation', async t => {
    for (const [detectFirst, expectedCalls] of [
        [false, [['Only lvl', 'en'], ['Only lvl', 'it']]],
        [true, [['Only lvl', 'it']]]
    ]) {
        const { store, provider, service, channel } = setup(t);
        provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`, 'en'];
        provider.detect = async () => ['en', 0.98];
        service.router.detectFirst = detectFirst;
        service.learnedChannelLanguages.set(channel.id, 'it');
        await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto' });
        const msg = message(190, channel, 100, 'Only lvl');
        await service.handleMessage(msg);
        assert.ok(description(msg).includes('[IT] Only lvl'), String(detectFirst));
        assert.deepEqual(provider.calls.map(([text, target]) => [text, target]), expectedCalls, String(detectFirst));
    }
});

test('DeepL context uses recent human messages and can be turned off', async t => {
    const { service, channel } = setup(t);
    const now = Date.UTC(2026, 11, 19, 12, 0);
    const otherChannel = fakeChannel('556', channel.guild);
    const make = (id, authorId, content, { where = channel, minutesAgo = 1, bot = false } = {}) => {
        const msg = message(id, where, authorId, content);
        msg.createdTimestamp = now - minutesAgo * 60_000;
        msg.author.bot = bot;
        return msg;
    };
    make(1, 100, 'Way too old', { minutesAgo: 45 });
    make(2, 200, 'Can you come to Vermilion?');
    make(3, 100, 'password: hunter2');
    make(4, 999, '[EN] bot reply', { bot: true });
    make(5, 100, 'Other channel', { where: otherChannel });
    make(6, 200, 'I am waiting at <@100> the gym');
    make(7, 100, 'Flagged one');
    service.recordFlaggedCredentialMessage('7', channel.id, ['password']);
    const current = make(8, 100, 'Yes', { minutesAgo: 0 });
    assert.equal(service.deeplContext(current), 'Can you come to Vermilion?\nI am waiting at the gym');
    service.settings.deeplContextMessages = 0;
    assert.equal(service.deeplContext(current), null);
    service.settings.deeplContextMessages = 1;
    assert.equal(service.deeplContext(current), 'I am waiting at the gym');
    service.settings.deeplContextMessages = 9;
    assert.equal(service.deeplContext(current), 'Can you come to Vermilion?\nI am waiting at the gym');
});

test('DeepL context leaves out a secret that only its conversation reveals, also after a restart', async t => {
    const { service, channel } = setup(t);
    message(1, channel, 200, 'What is your password?');
    message(2, channel, 100, 'Hunter2xyz99');
    message(3, channel, 100, 'I am waiting at the gym');
    // A restarted bot remembers no flagged messages, and the catch-up loads the latest ones into the cache.
    assert.equal(service.flaggedCredentialMessages.size, 0);
    assert.equal(service.deeplContext(message(4, channel, 200, 'On my way')), 'What is your password?\nI am waiting at the gym');

    // A login and its password also belong together when someone else writes in between.
    const other = setup(t);
    message(1, other.channel, 100, 'usersanem123');
    message(2, other.channel, 200, 'hello there');
    message(3, other.channel, 100, 'y83hd90223');
    assert.doesNotMatch(other.service.deeplContext(message(4, other.channel, 200, 'On my way')), /y83hd90223/u);
});

test('DeepL context skips messages that consist of server emojis before the longer credential check', t => {
    const { service, channel } = setup(t);
    message(1, channel, 100, 'I am waiting at the gym');
    for (let id = 2; id < 50; id++) message(id, channel, 100, '<:poke:112233445566778899>');
    const check = t.mock.method(service, 'detectCrossMessageCredentialTypes');
    assert.equal(service.deeplContext(message(50, channel, 200, 'On my way')), 'I am waiting at the gym');
    assert.equal(check.mock.callCount(), 1);
});

test('DeepL rules send recent messages as context', async t => {
    const { store, service, channel } = setup(t);
    const contexts = [];
    const deepl = {
        name: 'deepl',
        configured: true,
        dailyCallLimit: 0,
        monthlyCharLimit: 0,
        translate: async (text, { targetLanguage, context = null }) => {
            contexts.push(context);
            return [`[${targetLanguage.toUpperCase()}] ${text}`, 'es'];
        }
    };
    service.router = new TranslationRouter(store, { providers: { deepl }, providerOrder: ['deepl'] });
    t.after(() => service.router.close());
    service.settings.deeplContextMessages = 2;
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto', providerMode: 'deepl' });
    message(200, channel, 200, 'Can you come to the gym?');
    const reply = message(201, channel, 100, 'Sí, voy ahora mismo');
    await service.handleMessage(reply);
    assert.equal(reply.replies.length, 1);
    assert.deepEqual(contexts, ['Can you come to the gym?']);
});

test('the profanity filter masks translations only for rules that turn it on', async t => {
    for (const [enabled, expected] of [[false, '[EN] Eres un shit'], [true, '[EN] Eres un s\\*\\*t']]) {
        const { store, provider, service, channel } = setup(t);
        provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`, 'es'];
        await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto', profanityFilter: enabled });
        const msg = message(enabled ? 151 : 150, channel, 100, 'Eres un shit');
        await service.handleMessage(msg);
        assert.ok(description(msg).includes(expected), String(enabled));
    }
});

test('typo tolerance skips chat typos and misspelled game terms only when set', async t => {
    for (const typos of [false, true]) {
        const { store, provider, service, channel } = setup(t);
        provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`, 'es'];
        await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto',
            sensitivity: 'less_chatter', typoTolerance: typos });
        const chat = message(typos ? 162 : 160, channel, 100, 'Thnaks bro');
        const gameTerm = message(typos ? 163 : 161, channel, 100, 'Charizzard');
        await service.handleMessage(chat);
        await service.handleMessage(gameTerm);
        assert.deepEqual([chat.replies.length > 0, gameTerm.replies.length > 0], [!typos, !typos], String(typos));
        if (typos) assert.deepEqual(provider.calls, []);
    }
});

test('rule filters do nothing until set and Standard stays unchanged', async t => {
    const { store, provider, service, channel } = setup(t);
    service.settings.channelRateLimitCount = 100;
    provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`, 'es'];
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto' });
    let id = 150;
    for (const text of ['ㅋㅋㅋ', '哈哈哈', 'wkwkwk', 'Gud gud', 'Ya!', 'Cutie :v', 'Hola', 'sheesh --i']) {
        const msg = message(id++, channel, 100, text);
        await service.handleMessage(msg);
        assert.equal(msg.replies.length, 1, text);
    }

    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto',
        minLetters: 5, skipWords: ['sheesh', 'no way bro'] });
    id = 160;
    for (const [text, translated] of [
        ['Hola', false], ['Hola amigo', true], ['多少钱', true], ['Sheeeesh!!', false],
        ['no way bro', false], ['sheesh eso es genial', true], ['ㅋㅋㅋㅋㅋ', true]
    ]) {
        const msg = message(id++, channel, 100, text);
        await service.handleMessage(msg);
        assert.equal(msg.replies.length, Number(translated), text);
    }
});

test('a rule that filters a message leaves its direction to other rules', async t => {
    const { store, provider, service, channel } = setup(t);
    provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`, 'es'];
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto', sensitivity: 'less_chatter' });
    await store.upsertRule({ targetType: 'user', targetId: '200', targetLanguage: 'auto' });
    const msg = message(170, channel, 200, 'Gud gud');
    await service.handleMessage(msg);
    assert.equal(msg.replies.length, 1);
});

test('the skip marker keeps messages untranslated only when set', async t => {
    const { store, provider, service, channel } = setup(t);
    provider.behavior = (text, targetLanguage) => [`[${targetLanguage.toUpperCase()}] ${text}`, 'es'];
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto' });
    const unset = message(180, channel, 100, 'Necesito ayuda --i');
    await service.handleMessage(unset);
    assert.equal(unset.replies.length, 1);

    service.settings.skipMarker = '--i';
    let id = 181;
    for (const text of ['Necesito ayuda ahora --i', '--I necesito ayuda']) {
        const msg = message(id++, channel, 100, text);
        await service.handleMessage(msg);
        assert.deepEqual(msg.replies, [], text);
    }
    const translated = message(183, channel, 100, 'Necesito ayuda con mi pedido');
    await service.handleMessage(translated);
    assert.equal(translated.replies.length, 1);
    await service.handleMessageEdit(translated, message(183, channel, 100, 'Necesito ayuda con mi pedido --i'));
    assert.deepEqual(channel.deleted, ['183-reply']);
});

test('Less Chatter keeps burst context and removes replies that become acknowledgments only', async t => {
    const { store, provider, service, channel } = setup(t);
    service.burstGraceSeconds = 0.1;
    await store.upsertRule({ targetType: 'channel', targetId: channel.id, targetLanguage: 'auto',
        bidirectional: false, sensitivity: 'less_chatter' });

    const thanks = message(92, channel, 100, 'Thanks');
    const details = message(93, channel, 100, 'puedes entrar cuando estés listo');
    await Promise.all([service.handleMessage(thanks), service.handleMessage(details)]);
    assert.deepEqual(provider.calls.map(([text]) => text), ['Thanks puedes entrar cuando estés listo']);
    assert.equal(details.replies.length, 1);

    await service.handleMessageDelete(details);
    assert.deepEqual(channel.deleted, ['93-reply']);
    assert.equal(provider.calls.length, 1);

    const original = message(94, channel, 100, 'Ya puedo entrar');
    await service.handleMessage(original);
    assert.equal(original.replies.length, 1);
    await service.handleMessageEdit(original, message(94, channel, 100, 'Thank you!'));
    assert.deepEqual(channel.deleted, ['93-reply', '94-reply']);
    assert.equal(provider.calls.length, 2);
});

test('Auto-Detect learns a member language for replies in its channel and for an auto channel rule', async t => {
    const { store, provider, service, guild, channel } = setup(t);
    const { detectLanguageHint } = require('../features/translation/languages.js');
    provider.behavior = (text, targetLanguage) => {
        const detected = detectLanguageHint(text)?.code ?? 'en';
        return detected === targetLanguage ? [text, detected] : [`[${targetLanguage.toUpperCase()} from ${detected}] ${text}`, detected];
    };
    await store.upsertRule({ targetType: 'user', targetId: '200', targetLanguage: 'auto', channelId: channel.id });

    const spanish = message(90, channel, 200, 'Hola amigo, gracias por esperar ahora');
    await service.handleMessage(spanish);
    assert.ok(description(spanish).includes('[EN from es]'));
    const english = message(91, channel, 100, 'Please meet me at Vermilion now');
    await service.handleMessage(english);
    assert.ok(description(english).includes('[ES from en]'));

    const danish = message(92, channel, 200, 'hvad laver du nu');
    await service.handleMessage(danish);
    assert.ok(description(danish).includes('[EN from da]'));
    const englishAgain = message(93, channel, 100, 'Please start trading when ready');
    await service.handleMessage(englishAgain);
    assert.ok(description(englishAgain).includes('[DA from en]'));
    assert.equal(store.getRuntimeChannelState().user_channel_languages[`${channel.id}:200`], 'da');

    const autoChannel = fakeChannel('888', guild);
    await store.upsertRule({ targetType: 'channel', targetId: autoChannel.id, targetLanguage: 'auto' });
    const incoming = message(94, autoChannel, 200, 'lad os teste nu');
    await service.handleMessage(incoming);
    assert.ok(description(incoming).includes('[EN from da]'));
    const back = message(95, autoChannel, 100, 'Please check the trade now');
    await service.handleMessage(back);
    assert.ok(description(back).includes('[DA from en]'));
});
