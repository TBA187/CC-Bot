// Checks rule direction, burst merging and the embed builders of the translation service.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Collection, MessageType } = require('discord.js');
const { TranslationResult } = require('../features/translation/providers.js');
const { createTranslationFeature } = require('../features/translation/index.js');
const {
    TranslationService,
    buildSensitiveNoticeEmbed,
    buildTranslationEmbed,
    combineBurstTexts,
    englishSensitiveSentence,
    mergedEmbedFits
} = require('../features/translation/service.js');

function rule(overrides = {}) {
    return {
        rule_key: 'rule-1',
        target_type: 'channel',
        target_id: '500',
        channel_id: null,
        target_language: 'es',
        counterpart_language: 'en',
        bidirectional: true,
        translate_other_languages: true,
        provider_mode: 'auto',
        sensitivity: 'standard',
        paused: false,
        ...overrides
    };
}

function buildService(rules = [], router = null, settingsOverrides = {}) {
    const store = {
        listRules: () => rules,
        get ruleChannelIds() {
            const ids = new Set();
            for (const item of rules) {
                if (item.paused) continue;
                if (item.target_type === 'channel') ids.add(String(item.target_id));
                else if (item.channel_id) ids.add(String(item.channel_id));
            }
            return ids;
        },
        get hasChannelWideRules() {
            return rules.some(item => !item.paused && item.target_type !== 'channel' && !item.channel_id);
        },
        getRuntimeChannelState: () => ({
            channel_languages: {}, user_languages: {}, user_channel_languages: {}, role_languages: {}
        }),
        saveLearnedLanguages: async () => {},
        deleteChannelRules: async () => {},
        trackedChannelIds: () => new Set()
    };
    const service = new TranslationService({
        client: { guilds: { cache: new Map() }, channels: { fetch: async () => null } },
        store,
        router: router ?? {
            translate: async (text, options) => new TranslationResult({
                text: `${text} [${options.targetLanguage}]`,
                sourceLanguage: options.sourceLanguage ?? 'en',
                targetLanguage: options.targetLanguage,
                provider: 'fake'
            })
        },
        settings: {
            defaultLanguage: 'en',
            minAlphaChars: 3,
            editSyncSeconds: 300,
            channelRateLimitCount: 30,
            channelRateLimitSeconds: 60,
            ...settingsOverrides
        },
        guildId: '100'
    });
    service.burstGraceSeconds = 0;
    service.typingHoldSeconds = 0;
    return service;
}

// Like discord.js, the author is a User without roles and the guild member carries them.
function fakeMessage({ id, content, authorId, channel, createdAtMs = Date.now(), roleIds = [], messageSnapshots = null }) {
    const message = {
        id,
        content,
        type: MessageType.Default,
        author: { id: authorId, bot: false },
        member: { id: authorId, roles: { cache: new Map(roleIds.map(roleId => [roleId, { id: roleId }])) } },
        messageSnapshots: messageSnapshots ?? new Collection(),
        guild: channel.guild,
        channel,
        webhookId: null,
        createdAt: new Date(createdAtMs),
        reply: async payload => {
            const sent = {
                id: `reply-${id}`,
                channel,
                author: { id: 'bot', bot: true },
                content: '',
                editedPayloads: [],
                deleted: false,
                edit: async editPayload => {
                    sent.editedPayloads.push(editPayload);
                    return sent;
                },
                delete: async () => {
                    sent.deleted = true;
                    return sent;
                }
            };
            channel.sentReplies.push({ message: sent, payload });
            channel.messages.cache.set(sent.id, sent);
            return sent;
        }
    };
    // discord.js caches every message it receives in its channel.
    channel.messages.cache.set(id, message);
    return message;
}

function fakeChannel(channelId = '500') {
    const guild = { id: '100', members: { cache: new Map() } };
    const channel = {
        id: channelId,
        guild,
        isTextBased: () => true,
        isThread: () => false,
        messages: {
            cache: new Map(),
            fetch: async () => new Map(),
            async edit(messageId, payload) {
                const target = this.cache.get(messageId);
                if (!target) throw Object.assign(new Error('Unknown Message'), { status: 404, code: 10008 });
                return target.edit(payload);
            },
            async delete(messageId) {
                const target = this.cache.get(messageId);
                if (!target) throw Object.assign(new Error('Unknown Message'), { status: 404, code: 10008 });
                this.cache.delete(messageId);
                return target.delete();
            }
        },
        sentReplies: [],
        notices: [],
        send: async payload => {
            channel.notices.push(payload);
            return { id: `notice-${channel.notices.length}`, channel };
        }
    };
    return channel;
}

test('a channel rule translates both directions around its target language', () => {
    const service = buildService([rule()]);
    const context = { channelRule: rule(), userRules: [], roleRules: [] };

    const fromSpanish = service.neededTargets({
        context, author: { id: '42', roles: [] }, cleanText: 'Hola, como estas?', channelId: '500'
    });
    assert.equal(fromSpanish.length, 1);
    assert.equal(fromSpanish[0].targetLanguage, 'en');
    assert.equal(fromSpanish[0].requiredSource, 'es');

    const fromEnglish = service.neededTargets({
        context, author: { id: '42', roles: [] }, cleanText: 'Hello, how are you doing today?', channelId: '500'
    });
    assert.equal(fromEnglish.length, 1);
    assert.equal(fromEnglish[0].targetLanguage, 'es');
});

test('every-channel member rules translate only the target member own messages', () => {
    const channelRule = rule({ target_type: 'user', target_id: '42', target_language: 'es' });
    const service = buildService([channelRule]);
    const context = { channelRule: null, userRules: [channelRule], roleRules: [] };

    const own = service.neededTargets({
        context, author: { id: '42', roles: [] }, cleanText: 'Hola, como estas?', channelId: '500'
    });
    assert.deepEqual(own.map(item => item.targetLanguage), ['en']);

    const ownInEnglish = service.neededTargets({
        context, author: { id: '42', roles: [] }, cleanText: 'Hello there, how are you?', channelId: '500'
    });
    assert.equal(ownInEnglish.length, 0);

    const other = service.neededTargets({
        context, author: { id: '99', roles: [] }, cleanText: 'Hello there, how are you?', channelId: '500'
    });
    assert.equal(other.length, 0);
});

test('channel-scoped member and role rules also translate everybody else', () => {
    const scopedUserRule = rule({ target_type: 'user', target_id: '42', channel_id: '500', target_language: 'es' });
    const scopedRoleRule = rule({
        rule_key: 'rule-2', target_type: 'role', target_id: '7', channel_id: '500', target_language: 'es'
    });
    const service = buildService([scopedUserRule, scopedRoleRule]);
    const context = { channelRule: null, userRules: [scopedUserRule], roleRules: [scopedRoleRule] };

    const other = service.neededTargets({
        context, author: { id: '99', roles: [] }, cleanText: 'Hello there, how are you?', channelId: '500'
    });
    assert.deepEqual(other.map(item => item.targetLanguage), ['es']);

    const roleHolder = service.neededTargets({
        context, author: { id: '99', roles: { cache: new Map([['7', {}]]) } },
        cleanText: 'Hola, como estas?', channelId: '500'
    });
    assert.deepEqual(roleHolder.map(item => item.targetLanguage), ['en']);
});

test('burst merging joins short fragments and keeps sentence lines apart', () => {
    assert.equal(combineBurstTexts(['hi', 'there', 'how are you?']), 'hi there how are you?');
    assert.equal(combineBurstTexts(['Hello everyone.', 'I need help']), 'Hello everyone.\nI need help');
    assert.equal(combineBurstTexts(['this is a longer sentence', 'next one']),
        'this is a longer sentence\nnext one');
    assert.equal(combineBurstTexts(['  ', 'ok', '']), 'ok');

    const entries = Array.from({ length: 11 }, (_, index) => [`message ${index}`, []]);
    assert.equal(mergedEmbedFits(entries), false);
});

test('sensitive notices keep the singular and plural wording', () => {
    assert.equal(
        englishSensitiveSentence(['password'], true),
        'A **password** was detected, so this message was not translated.'
    );
    assert.equal(
        englishSensitiveSentence(['email', 'password'], false),
        'A **password** and **email address** were detected and were not translated.'
    );
    assert.equal(
        englishSensitiveSentence(['pin', '2fa_code', 'spoiler'], true),
        'A **PIN / passcode**, **2FA / security code**, and **spoiler text** were detected, so this message was not translated.'
    );
});

test('embed builders label the direction and keep notices below the translation', () => {
    const embed = buildTranslationEmbed([{
        text: 'Hola', sourceLanguage: 'en', targetLanguage: 'es'
    }]).toJSON();
    assert.equal(embed.author.name, 'English (en) → Spanish (es)');
    assert.equal(embed.description, 'Hola');

    const withNotice = buildTranslationEmbed([{
        text: 'Hola', sourceLanguage: 'en', targetLanguage: 'es'
    }], { sensitiveNotice: '-# notice' }).toJSON();
    assert.equal(withNotice.description, 'Hola\n\n-# notice');

    const multi = buildTranslationEmbed([
        { text: 'Hola', sourceLanguage: 'en', targetLanguage: 'es' },
        { text: 'Hallo', sourceLanguage: 'en', targetLanguage: 'de' }
    ]).toJSON();
    assert.equal(multi.fields.length, 2);
    assert.equal(multi.fields[1].name, 'English (en) → German (de)');

    const notice = buildSensitiveNoticeEmbed('-# warning').toJSON();
    assert.equal(notice.description, '-# warning');
});

test('translations already in the target language are skipped with a reason', async () => {
    const service = buildService([], {
        translate: async (text, options) => new TranslationResult({
            text, sourceLanguage: 'es', targetLanguage: options.targetLanguage, provider: 'fake'
        })
    });
    const reasons = [];
    const result = await service.translateTextWithProtection('Hola, como estas?', {
        targetLanguage: 'es', skipReasons: reasons
    });
    assert.equal(result, null);
    assert.deepEqual(reasons, ['Spanish (es): the message was detected as Spanish (es) already']);
});

test('two quick messages from one member are merged into a single reply', async () => {
    const channel = fakeChannel();
    const service = buildService([rule()]);
    const first = fakeMessage({ id: '1', content: 'Hello everyone', authorId: '42', channel });
    const second = fakeMessage({ id: '2', content: 'how are you?', authorId: '42', channel });

    await Promise.all([service.handleMessage(first), service.handleMessage(second)]);

    assert.equal(channel.sentReplies.length, 1);
    const embed = channel.sentReplies[0].payload.embeds[0].toJSON();
    assert.match(embed.description, /Hello everyone/);
    assert.match(embed.description, /how are you\?/);
    assert.equal(embed.author.name, 'English (en) → Spanish (es)');
});

test('translation work only starts once a rule exists', () => {
    const channel = fakeChannel('777');
    const withRule = buildService([rule({ target_type: 'user', target_id: '42', channel_id: null })]);
    assert.equal(withRule.isEligibleChannel(channel), true);
    assert.equal(withRule.isTranslationChannel(channel), true);

    const empty = buildService([]);
    assert.equal(empty.isTranslationChannel(channel), false);

    const elsewhere = buildService([rule({ target_type: 'user', target_id: '42', channel_id: '500' })]);
    assert.equal(elsewhere.isTranslationChannel(fakeChannel('500')), true);
    assert.equal(elsewhere.isTranslationChannel(channel), false);

    const paused = buildService([rule({ target_id: '777', paused: true })]);
    assert.equal(paused.isTranslationChannel(channel), false);
});

test('a role rule recognises role holders through their guild member', async () => {
    const channel = fakeChannel();
    const roleRule = rule({ target_type: 'role', target_id: '7', channel_id: null });
    const service = buildService([roleRule]);

    await service.handleMessage(fakeMessage({ id: '1', content: 'Hola amigo, como estas hoy?', authorId: '42', channel,
        roleIds: ['7'] }));
    assert.equal(channel.sentReplies.length, 1);
    assert.match(channel.sentReplies[0].payload.embeds[0].toJSON().description, /\[en\]/u);

    await service.handleMessage(fakeMessage({ id: '2', content: 'Hola amigo, como estas hoy?', authorId: '43', channel }));
    assert.equal(channel.sentReplies.length, 1);
});

test('a forwarded message is translated from its snapshot', async () => {
    const channel = fakeChannel();
    const service = buildService([rule()]);
    const messageSnapshots = new Collection([['55', { content: 'Hello everyone, how are you today?' }]]);
    await service.handleMessage(fakeMessage({ id: '1', content: '', authorId: '42', channel, messageSnapshots }));
    assert.equal(channel.sentReplies.length, 1);
    assert.match(channel.sentReplies[0].payload.embeds[0].toJSON().description, /\[es\]/u);
});

test('editing a translated message updates its existing reply', async () => {
    const channel = fakeChannel();
    const service = buildService([rule()]);
    const original = fakeMessage({ id: '1', content: 'Hello everyone', authorId: '42', channel });
    await service.handleMessage(original);
    const sent = channel.sentReplies[0].message;

    const edited = fakeMessage({ id: '1', content: 'Hello everyone, updated', authorId: '42', channel });
    await service.handleMessageEdit(original, edited);

    assert.equal(sent.editedPayloads.length, 1);
    assert.match(sent.editedPayloads[0].embeds[0].toJSON().description, /updated/);
});

test('deleting a translated message removes its reply', async () => {
    const channel = fakeChannel();
    const service = buildService([rule()]);
    const original = fakeMessage({ id: '1', content: 'Hello everyone', authorId: '42', channel });
    await service.handleMessage(original);
    const sent = channel.sentReplies[0].message;

    await service.handleMessageDelete(original);

    assert.equal(sent.deleted, true);
});

test('credentials are masked before text reaches a translation provider', async () => {
    const channel = fakeChannel();
    const calls = [];
    const service = buildService([rule()], {
        translate: async (text, options) => {
            calls.push(text);
            return new TranslationResult({
                text: `${text} [${options.targetLanguage}]`,
                sourceLanguage: 'en',
                targetLanguage: options.targetLanguage,
                provider: 'fake'
            });
        }
    });
    const message = fakeMessage({ id: '1', content: 'My password is Secret123', authorId: '42', channel });
    await service.handleMessage(message);

    assert.equal(calls.length, 1);
    assert.doesNotMatch(calls[0], /Secret123/);
    assert.match(calls[0], /\[\[CC0\]\]/);
    assert.equal(channel.sentReplies.length, 1);
    const embed = channel.sentReplies[0].payload.embeds[0].toJSON();
    assert.match(embed.description, /password/i);
    assert.match(embed.description, /not translated/i);
});

test('a channel stops translating after its limit and posts one notice', async () => {
    const channel = fakeChannel();
    let calls = 0;
    const service = buildService([rule()], {
        translate: async (text, options) => {
            calls += 1;
            return new TranslationResult({
                text: `${text} [${options.targetLanguage}]`,
                sourceLanguage: 'en',
                targetLanguage: options.targetLanguage,
                provider: 'fake'
            });
        }
    }, { channelRateLimitCount: 1, channelRateLimitSeconds: 60 });
    const first = fakeMessage({ id: '1', content: 'Hello everyone, first message', authorId: '42', channel });
    const second = fakeMessage({ id: '2', content: 'Hello again, second message', authorId: '99', channel });

    await service.handleMessage(first);
    await service.handleMessage(second);

    assert.equal(calls, 1);
    assert.equal(channel.sentReplies.length, 1);
    assert.equal(channel.notices.length, 1);
});

test('deleting a channel removes its stored rules', async () => {
    const service = buildService([rule()]);
    const deleted = [];
    service.store.deleteChannelRules = async channelId => { deleted.push(channelId); };

    await service.handleChannelDelete('500');

    assert.deepEqual(deleted, ['500']);
});

test('pruning removes rules for channels deleted while the bot was offline', async () => {
    const service = buildService([rule()]);
    const deleted = [];
    service.client = {
        guilds: { cache: new Map([['100', { channels: { cache: new Map() } }]]) },
        channels: {
            fetch: async () => {
                const error = new Error('Unknown Channel');
                error.code = 10003;
                throw error;
            }
        }
    };
    service.store.trackedChannelIds = () => new Set(['500']);
    service.store.deleteChannelRules = async channelId => { deleted.push(channelId); };

    const removed = await service.pruneDeletedChannels();

    assert.equal(removed, 1);
    assert.deepEqual(deleted, ['500']);
});

test('restoring the feature hands languages saved in MySQL to the service', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-translation-'));
    const stateRows = [
        { state_key: 'learned:channel:500', channel_id: '500', state_value: '{"lang": "es"}' },
        { state_key: 'learned:speaker:111111111111111111', channel_id: null, state_value: { lang: 'hi' } }
    ];
    const connection = {
        query: async sql => [String(sql).includes('FROM cc_translation_state') && String(sql).startsWith('SELECT') ? stateRows : []],
        release() {}
    };
    const quiet = { log() {}, warn() {}, error() {} };
    const feature = createTranslationFeature({
        client: { guilds: { cache: new Map() }, channels: { fetch: async () => null } },
        db: { query: connection.query, getConnection: async () => connection },
        config: { guildId: '100' },
        rootPath: directory,
        storageMode: 'auto',
        processObject: { env: {} },
        consoleObject: quiet
    });
    try {
        assert.equal(feature.service.speakerLanguage('111111111111111111'), null);
        await feature.restore();
        assert.equal(feature.store.backendName(), 'mysql');
        assert.equal(feature.service.speakerLanguage('111111111111111111'), 'hi');
        assert.equal(feature.service.learnedChannelLanguages.get('500'), 'es');
    } finally {
        await feature.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('starting the feature prunes channels deleted while offline', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-translation-'));
    const logs = [];
    const logger = {
        log: (...args) => logs.push(args),
        warn: (...args) => logs.push(args),
        error: (...args) => logs.push(args)
    };
    const feature = createTranslationFeature({
        client: { guilds: { cache: new Map() }, channels: { fetch: async () => null } },
        db: null,
        config: { guildId: '100' },
        rootPath: directory,
        storageMode: 'json',
        processObject: { env: {} },
        consoleObject: logger
    });
    try {
        let pruned = false;
        feature.service.pruneDeletedChannels = async () => {
            pruned = true;
            return 0;
        };

        feature.start();
        await new Promise(resolve => setImmediate(resolve));

        assert.equal(pruned, true);
    } finally {
        await feature.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
