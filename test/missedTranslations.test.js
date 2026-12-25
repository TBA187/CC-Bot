// Checks that messages from a time without events are translated once, and only the end of each conversation.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection, MessageType, SnowflakeUtil } = require('discord.js');
const { catchUpTranslations } = require('../features/missed-events/translations.js');
const { TranslationResult } = require('../features/translation/providers.js');
const { TranslationService } = require('../features/translation/service.js');

const MINUTE = 60_000;
const START = Date.now(), SINCE = START - 60 * MINUTE;
const idAt = at => String(SnowflakeUtil.generate({ timestamp: at }));
const lost = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });

function fixture() {
    const client = { user: { id: 'bot' }, guilds: { cache: new Map() }, rest: { get: async () => [] } };
    const guild = { id: 'guild', client, channels: { cache: new Collection() }, members: { me: { id: 'bot' }, cache: new Collection() } };
    const rules = [], translated = [], lines = [];
    const service = new TranslationService({
        client, guildId: 'guild', settings: { defaultLanguage: 'en', minAlphaChars: 3, editSyncSeconds: 300, channelRateLimitCount: 30, channelRateLimitSeconds: 60 },
        store: { listRules: () => rules, ruleChannelIds: new Set(), hasChannelWideRules: false, saveLearnedLanguages: async () => {}, trackedChannelIds: () => new Set(),
            getRuntimeChannelState: () => ({ channel_languages: {}, user_languages: {}, user_channel_languages: {}, role_languages: {} }) },
        router: { translate: async (text, { targetLanguage }) => {
            translated.push(text);
            return new TranslationResult({ text: `${text} (${targetLanguage})`, sourceLanguage: 'es', targetLanguage, provider: 'fake' });
        } },
        consoleObject: { log() {}, warn: line => lines.push(line) }
    });
    service.burstGraceSeconds = service.typingHoldSeconds = 0;

    // The answers of the bot stay in the channel, as they do across a restart.
    const addChannel = (id, { withRule = true, readable = true } = {}) => {
        const messages = [], channel = { id, guild, client, guildId: 'guild', isTextBased: () => true, isThread: () => false, isVoiceBased: () => false, fetches: 0, failures: [], messages: { cache: new Collection() },
            permissionsFor: () => ({ has: () => readable }), get lastMessageId() { return messages.at(-1)?.id ?? null; }, send: async () => assert.fail('no notice is expected') };
        channel.messages.fetch = async ({ limit }) => {
            channel.fetches++;
            return new Collection(messages.slice(-limit).toReversed().map(message => [message.id, message]));
        };
        channel.add = (author, at, content, extra = {}) => {
            const message = { id: idAt(at), author: { id: author, bot: author === 'bot' }, member: { id: author, roles: { cache: new Collection() } }, content, channel, channelId: id, guild,
                type: MessageType.Default, webhookId: null, messageSnapshots: new Collection(), createdAt: new Date(at), createdTimestamp: at, ...extra };
            message.reply = async () => {
                if (channel.failures.shift()) throw lost();
                return channel.add('bot', Date.now(), '', { reference: { messageId: message.id } });
            };
            messages.push(message);
            return message;
        };
        channel.answered = () => messages.filter(({ author }) => author.id === 'bot').map(({ reference }) => messages.find(({ id: other }) => other === reference.messageId).content);
        guild.channels.cache.set(id, channel);
        if (withRule) {
            service.store.ruleChannelIds.add(id);
            rules.push({ rule_key: id, target_type: 'channel', target_id: id, channel_id: null, target_language: 'en', counterpart_language: 'es', bidirectional: true,
                translate_other_languages: true, provider_mode: 'auto', sensitivity: 'standard', paused: false });
        }
        return channel;
    };
    const run = (span = { since: SINCE, until: START }) => catchUpTranslations(guild, { translation: { service } },
        { ...span, consoleObject: { log: line => lines.push(line), error: (...args) => lines.push(args.map(value => value?.message ?? value).join(' ')) } });
    return { addChannel, run, service, translated, lines };
}

test('messages from the time without events are translated once, and lines of one member become one translation', async () => {
    const { addChannel, run, service, translated, lines } = fixture();
    const chat = addChannel('chat'), quiet = addChannel('quiet'), ruleless = addChannel('ruleless', { withRule: false }), hidden = addChannel('hidden', { readable: false });
    quiet.add('amy', SINCE - MINUTE, 'mensaje de antes de la pausa');
    ruleless.add('amy', SINCE + MINUTE, 'hola a todos, buenos dias');
    hidden.add('amy', SINCE + MINUTE, 'hola a todos, buenos dias');
    chat.add('amy', SINCE - MINUTE, 'mensaje de antes de la pausa');
    chat.add('amy', SINCE + MINUTE, 'hola, quiero comprar algo');
    chat.add('amy', SINCE + 2 * MINUTE, 'necesito ayuda con el precio');
    chat.add('ben', SINCE + 3 * MINUTE, 'buenas tardes, tengo una pregunta');
    chat.add('hook', SINCE + 4 * MINUTE, 'texto de un webhook cualquiera', { webhookId: 'hook' });
    chat.add('cat', START + MINUTE, 'este mensaje ya llega en directo');
    await run();
    assert.deepEqual(translated, ['hola, quiero comprar algo\nnecesito ayuda con el precio', 'buenas tardes, tengo una pregunta']);
    assert.deepEqual(chat.answered(), ['necesito ayuda con el precio', 'buenas tardes, tengo una pregunta']);
    assert.deepEqual([quiet.fetches, ruleless.fetches, hidden.fetches], [0, 0, 0]);
    assert.deepEqual(lines, ['[CC LOG] Translation catch-up: 3 missed message(s) checked against the translation rules.']);

    await run();
    assert.equal(translated.length, 2, 'a second start repeats nothing');
    await catchUpTranslations(chat.guild, { translation: null }, { since: SINCE, until: START });
    assert.equal(service.waiting.size, 0);
});

test('only the last messages of a busy channel are translated', async () => {
    const { addChannel, run, translated } = fixture();
    const chat = addChannel('chat');
    for (let index = 0; index < 40; index++) chat.add(`member${index}`, SINCE + (index + 1) * MINUTE, `este es el mensaje de texto ${'abcdefghij'[index % 10].repeat(4)} ${index}`);
    await run();
    assert.deepEqual(translated.map(text => Number(text.split(' ').at(-1))), [30, 31, 32, 33, 34, 35, 36, 37, 38, 39]);
});

test('a catch-up that was cut off continues with the messages that have no answer yet', async t => {
    const { addChannel, run, service, translated } = fixture();
    const first = addChannel('first'), second = addChannel('second');
    for (const [channel, name] of [[first, 'primer'], [second, 'segundo']]) {
        channel.add('amy', SINCE + MINUTE, `hola, tengo una pregunta para el ${name} canal`);
        channel.add('ben', SINCE + 2 * MINUTE, `necesito ayuda con el ${name} canal`);
    }
    // The bot translated the first message right before it was killed, after its last saved time online.
    first.add('bot', SINCE + MINUTE + 1000, '', { reference: { messageId: (await first.messages.fetch({ limit: 100 })).last().id } });
    const fetch = second.messages.fetch;
    second.messages.fetch = async () => { throw lost(); };
    await assert.rejects(run(), { code: 'ECONNRESET' });
    assert.deepEqual(translated, ['necesito ayuda con el primer canal']);

    second.messages.fetch = fetch;
    t.mock.method(service, 'handleMessage', service.handleMessage);
    await run();
    assert.deepEqual(translated.slice(1), ['hola, tengo una pregunta para el segundo canal', 'necesito ayuda con el segundo canal']);
    assert.equal(service.handleMessage.mock.callCount(), 2);
});
