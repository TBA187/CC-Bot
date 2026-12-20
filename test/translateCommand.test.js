// Checks the /translate subcommands and the rules panel against a real store, router and service.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const TranslateCommand = require('../commands/translate.js');
const { loadTranslationSettings } = require('../features/translation/settings.js');
const { TranslationStore } = require('../features/translation/store.js');
const { createTranslationRouter } = require('../features/translation/providers.js');
const { TranslationService } = require('../features/translation/service.js');

const STAFF_ROLE = '900';

function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-translate-command-'));
    const settings = loadTranslationSettings({}, dir);
    const store = new TranslationStore({ db: null, filePath: path.join(dir, 'translation.json'), storageMode: 'json',
        logger: { log() {}, warn() {} } });
    const router = createTranslationRouter({ settings, store, alerts: null });
    const service = new TranslationService({
        client: { guilds: { cache: new Map() }, channels: { fetch: async () => null } },
        store, router, settings, guildId: '100'
    });
    const command = new TranslateCommand({ guildId: '100', adminRoleID: STAFF_ROLE, translation: { service, store } });
    t.after(() => {
        command.stop();
        router.close();
        store.stopSyncLoop();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return { command, store };
}

function interaction({ subcommand = null, options = {}, staff = true } = {}) {
    const guild = { id: '100', members: { cache: new Map() }, roles: { cache: new Map() }, channels: { cache: new Map() } };
    const channel = { id: '500', guild, toString: () => '<#500>' };
    const calls = [];
    const target = {
        guildId: '100',
        guild,
        channel,
        channelId: '500',
        user: { id: '1', username: 'tester', globalName: null },
        member: { displayName: 'Tester', roles: { cache: new Map(staff ? [[STAFF_ROLE, {}]] : []) } },
        deferred: false,
        replied: false,
        isMessageContextMenuCommand: () => false,
        isChatInputCommand: () => true,
        options: {
            getSubcommand: () => subcommand,
            getString: name => options[name] ?? null,
            getBoolean: name => options[name] ?? null,
            getInteger: name => options[name] ?? null,
            getMentionable: name => options[name] ?? null,
            getChannel: name => options[name] ?? null
        },
        async deferReply(payload) { target.deferred = true; calls.push(['deferReply', payload]); },
        async deferUpdate() { target.deferred = true; calls.push(['deferUpdate']); },
        async editReply(payload) { calls.push(['editReply', payload]); return { id: 'panel' }; },
        async reply(payload) { target.replied = true; calls.push(['reply', payload]); },
        async followUp(payload) { calls.push(['followUp', payload]); }
    };
    return { interaction: target, calls };
}

test('commands refuse members without a staff role', async t => {
    const { command } = setup(t);
    for (const subcommand of ['enable', 'disable', 'usage']) {
        const { interaction: denied, calls } = interaction({ subcommand, options: { language: 'es' }, staff: false });
        await command.execute(denied);
        assert.equal(calls[0][0], 'reply');
        assert.equal(calls[0][1].content, 'You don\'t have permission.');
    }
    const { interaction: rules, calls } = interaction({ subcommand: 'rules', staff: false });
    await command.execute(rules);
    assert.equal(calls[0][1].content, 'Only the guild leader, Admins, or Officers can view translation rules.');
});

test('usage lists every provider with its status and counters', async t => {
    const { command } = setup(t);
    const { interaction: usage, calls } = interaction({ subcommand: 'usage' });
    await command.execute(usage);
    const [kind, payload] = calls.at(-1);
    assert.equal(kind, 'editReply');
    const embed = payload.embeds[0].toJSON();
    assert.equal(embed.title, 'Translation API Usage & Quotas (UTC)');
    assert.deepEqual(embed.fields.map(field => field.name), [
        '1. Azure AI Translator (Resets monthly)',
        '2. Google Apps Script (Resets daily)',
        '3. MyMemory (Resets daily)',
        '4. DeepL (One-time pool, no reset)'
    ]);
    assert.match(embed.fields[0].value, /\*\*Status:\*\* Not configured/u);
    assert.equal(embed.footer.text, 'Crow Control • Translation API Usage');
});

test('enable and disable store and remove a member rule', async t => {
    const { command, store } = setup(t);
    const member = { id: '42', user: { bot: false }, toString: () => '<@42>' };
    const { interaction: enable, calls } = interaction({ subcommand: 'enable', options: { language: 'es', target: member } });
    await command.execute(enable);
    const rule = store.getRule('user', '42');
    assert.equal(rule.target_language, 'es');
    assert.equal(rule.counterpart_language, 'en');
    assert.equal(rule.channel_id, null);
    const embed = calls.at(-1)[1].embeds[0].toJSON();
    assert.equal(embed.title, 'Auto-Translation Enabled');
    assert.match(embed.description, /\*\*Where:\*\* Every channel this member writes in\./u);
    assert.match(embed.description, /limited to one channel/u);

    const { interaction: disable, calls: disableCalls } = interaction({ subcommand: 'disable', options: { target: member } });
    await command.execute(disable);
    assert.equal(store.getRule('user', '42'), null);
    assert.equal(disableCalls.at(-1)[1].embeds[0].toJSON().title, 'Auto-Translation Disabled');
});

test('a member rule without a channel must stay bidirectional', async t => {
    const { command, store } = setup(t);
    const member = { id: '42', user: { bot: false }, toString: () => '<@42>' };
    const { interaction: enable, calls } = interaction({ subcommand: 'enable',
        options: { language: 'es', target: member, bidirectional: false } });
    await command.execute(enable);
    assert.equal(calls[0][0], 'reply');
    assert.match(calls[0][1].content, /needs bidirectional translation/u);
    assert.equal(store.getRule('user', '42'), null);

    const channel = { id: '500', toString: () => '<#500>' };
    const { interaction: scoped } = interaction({ subcommand: 'enable',
        options: { language: 'es', target: member, bidirectional: false, channel } });
    await command.execute(scoped);
    assert.equal(store.getRule('user', '42', '500').bidirectional, false);
});

test('the rules panel marks the selected rule and disables its controls when it expires', async t => {
    const { command, store } = setup(t);
    await store.upsertRule({ targetType: 'channel', targetId: '500', targetLanguage: 'es' });
    await store.upsertRule({ targetType: 'user', targetId: '42', targetLanguage: 'de' });
    const { interaction: rules, calls } = interaction({ subcommand: 'rules' });
    await command.execute(rules);
    const panel = calls.at(-1)[1];
    const select = panel.components[0].toJSON().components[0];
    const selected = select.options.filter(option => option.default);
    assert.deepEqual(selected.map(option => option.value), ['channel:500']);

    const [session] = command.ruleSessions.values();
    command.expireSession(command.ruleSessions, session);
    const [kind, expiry] = calls.at(-1);
    assert.equal(kind, 'editReply');
    assert.ok(expiry.components.length > 0);
    assert.ok(expiry.components.every(row => row.components.every(component => component.disabled === true)));
    assert.equal(command.ruleSessions.size, 0);
});

test('Translate Message uses Secure when a Secure rule covers the channel or the author', () => {
    const { secureRuleCovers } = require('../commands/translate.js');
    const message = { channelId: '555', author: { id: '42' }, member: { roles: { cache: new Map([['7', {}]]) } } };
    const secure = { provider_mode: 'secure', target_language: 'es' };
    for (const [rules, expected] of [
        [[], false],
        [[{ ...secure, target_type: 'channel', target_id: '555' }], true],
        [[{ ...secure, target_type: 'channel', target_id: '556' }], false],
        [[{ ...secure, target_type: 'user', target_id: '99', channel_id: '555' }], true],
        [[{ ...secure, target_type: 'user', target_id: '99', channel_id: '556' }], false],
        [[{ ...secure, target_type: 'user', target_id: '42' }], true],
        [[{ ...secure, target_type: 'role', target_id: '7' }], true],
        [[{ ...secure, target_type: 'role', target_id: '8' }], false],
        [[{ ...secure, target_type: 'user', target_id: '42', paused: true }], false],
        [[{ provider_mode: 'cheap', target_type: 'channel', target_id: '555' }], false]
    ]) {
        assert.equal(secureRuleCovers(rules, message), expected, JSON.stringify(rules));
    }
    assert.equal(secureRuleCovers([{ ...secure, target_type: 'user', target_id: '42' }], { content: 'Bye' }), false);
});

test('enable keeps every filter off by default, stores the ones given and rejects bad lists', async t => {
    const { command, store } = setup(t);
    const member = { id: '42', user: { id: '42', bot: false }, toString: () => '<@42>' };
    const fields = rule => [rule.min_letters, rule.short_check_letters, rule.ignored_languages, rule.skip_words];
    const { interaction: plain, calls: plainCalls } = interaction({ subcommand: 'enable',
        options: { language: 'es', target: member, sensitivity: 'less_chatter' } });
    await command.execute(plain);
    assert.deepEqual(fields(store.getRule('user', '42')), [0, 0, [], []]);
    assert.equal(store.getRule('user', '42').profanity_filter, false);
    assert.equal(store.getRule('user', '42').typo_tolerance, false);
    const plainText = plainCalls.at(-1)[1].embeds[0].toJSON().description;
    for (const label of ['**Minimum letters:**', '**Short message check:**', '**Ignored languages:**', '**Skip words:**',
        '**Profanity filter:**', '**Typo tolerance:**']) {
        assert.equal(plainText.includes(label), false, label);
    }

    for (const [extra, error] of [
        [{ ignore_languages: 'Javanese, Klingon' }, 'Unknown ignored language: `Klingon`.'],
        [{ ignore_languages: 'Javanese, Spanish' }, 'Remove Spanish (es) from the ignored languages, because the rule translates it.'],
        [{ skip_words: 'pog, !!!' }, 'Skip words need letters or numbers: `!!!`.'],
        [{ skip_words: 'x'.repeat(51) }, 'Each skip word or phrase can have up to 50 characters.']
    ]) {
        const { interaction: refused, calls } = interaction({ subcommand: 'enable',
            options: { language: 'es', target: member, ...extra } });
        await command.execute(refused);
        assert.ok(calls.at(-1)[1].content.includes(error), error);
    }

    const { interaction: enable, calls } = interaction({ subcommand: 'enable', options: {
        language: 'es', target: member, sensitivity: 'less_chatter', min_letters: 12, short_check: 8,
        ignore_languages: 'Javanese, jw; Sundanese', skip_words: 'pog, Good  Game', profanity_filter: true,
        typo_tolerance: true
    } });
    await command.execute(enable);
    assert.deepEqual(fields(store.getRule('user', '42')), [12, 8, ['jv', 'su'], ['pog', 'Good Game']]);
    assert.equal(store.getRule('user', '42').profanity_filter, true);
    assert.equal(store.getRule('user', '42').typo_tolerance, true);
    const confirmation = calls.at(-1)[1].embeds[0].toJSON().description;
    assert.ok(confirmation.includes('**Minimum letters:** 12'));
    assert.ok(confirmation.includes('**Short message check:** Below 8 letters'));
    assert.ok(confirmation.includes('**Ignored languages:** Javanese (jv), Sundanese (su)'));
    assert.ok(confirmation.includes('**Skip words:** pog, Good Game'));
    assert.ok(confirmation.includes('**Profanity filter:** On'));
    assert.ok(confirmation.includes('**Typo tolerance:** On'));

    const options = command.data[0].toJSON().options.find(option => option.name === 'enable').options;
    for (const name of ['min_letters', 'short_check']) {
        const option = options.find(entry => entry.name === name);
        assert.deepEqual([option.min_value, option.max_value, option.required ?? false], [0, 50, false]);
    }
    assert.ok(options.every(option => option.description.length <= 100));
});

test('the rules panel shows the filters and the Filter Options form edits them', async t => {
    const { command, store } = setup(t);
    await store.upsertRule({ targetType: 'channel', targetId: '500', targetLanguage: 'auto' });
    const { interaction: rules, calls: rulesCalls } = interaction({ subcommand: 'rules' });
    await command.execute(rules);
    const details = rulesCalls.at(-1)[1].embeds[0].toJSON().description;
    for (const [label, value] of [['Translation sensitivity', 'Standard'], ['Minimum letters', 'Off'],
        ['Short message check', 'Off'], ['Ignored languages', 'None'], ['Skip words', 'None'], ['Profanity filter', 'Off'],
        ['Typo tolerance', 'Off']]) {
        assert.ok(details.includes(`**${label}:** ${value}`), label);
    }
    const [session] = command.ruleSessions.values();
    const press = async action => {
        const { interaction: button, calls: buttonCalls } = interaction();
        button.showModal = async modal => buttonCalls.push(['showModal', modal]);
        await command.handleRulesButton(button, action, session.id);
        return buttonCalls;
    };
    await press('edit');
    const editorRow = session.components.at(-1).toJSON().components.map(component => component.label);
    assert.deepEqual(editorRow, ['Rule Options', 'Filter Options', 'Pause Rule', 'Save', 'Cancel']);

    const optionsForm = (await press('edit_options')).at(-1)[1].toJSON();
    assert.ok(optionsForm.components.every(item => item.component?.custom_id !== 'sensitivity'));
    const form = (await press('edit_filters')).at(-1)[1].toJSON();
    assert.deepEqual(form.components.map(item => item.label),
        ['Translation sensitivity', 'Minimum letters', 'Short message check', 'Ignored languages', 'Skip words']);
    assert.ok(form.components.every(item => item.description.length <= 100));
    assert.deepEqual([form.components[1].component.value, form.components[2].component.value], ['0', '0']);
    assert.deepEqual(form.components[0].component.options.map(option => [option.value, option.default ?? false]),
        [['standard', true], ['standard+typos', false], ['less_chatter', false], ['less_chatter+typos', false]]);

    const submit = async values => {
        const { interaction: modal, calls: modalCalls } = interaction();
        modal.fields = {
            getStringSelectValues: () => ['less_chatter+typos'],
            getTextInputValue: id => values[id] ?? ''
        };
        await command.handleRulesFiltersModal(modal, session.id);
        return modalCalls;
    };
    for (const [values, error] of [
        [{ min_letters: 'abc', short_check_letters: '0' }, 'Enter a whole number from 0 to 50 for minimum letters.'],
        [{ min_letters: '51', short_check_letters: '0' }, 'Enter a whole number from 0 to 50 for minimum letters.'],
        [{ min_letters: '12', short_check_letters: 'x' }, 'Enter a whole number from 0 to 50 for the short message check.'],
        [{ min_letters: '12', short_check_letters: '8', ignored_languages: 'Javanese, Klingon' },
            'Unknown ignored language: `Klingon`.'],
        [{ min_letters: '12', short_check_letters: '8', skip_words: 'pog, ???' }, 'Skip words need letters or numbers: `???`.']
    ]) {
        const refused = await submit(values);
        assert.ok(refused.at(-1)[1].content.includes(error), error);
    }
    await press('edit_filters');
    const accepted = await submit({ min_letters: '12', short_check_letters: '8',
        ignored_languages: 'Javanese, Sundanese', skip_words: 'pog,\nsheesh; good game' });
    const preview = accepted.at(-1)[1].embeds[0].toJSON().description;
    assert.ok(preview.includes('**Translation sensitivity:** Less Chatter'));
    assert.ok(preview.includes('**Typo tolerance:** On'));
    assert.ok(preview.includes('**Minimum letters:** 12'));
    assert.ok(preview.includes('**Short message check:** Below 8 letters'));
    assert.ok(preview.includes('**Ignored languages:** Javanese (jv), Sundanese (su)'));
    assert.ok(preview.includes('**Skip words:** pog, sheesh, good game'));
    const reopened = (await press('edit_filters')).at(-1)[1].toJSON();
    assert.deepEqual(reopened.components.slice(1).map(item => item.component.value),
        ['12', '8', 'Javanese, Sundanese', 'pog, sheesh, good game']);

    await press('save_edit');
    const saved = store.getRule('channel', '500');
    assert.deepEqual([saved.sensitivity, saved.min_letters, saved.short_check_letters, saved.ignored_languages, saved.skip_words],
        ['less_chatter', 12, 8, ['jv', 'su'], ['pog', 'sheesh', 'good game']]);
    assert.equal(saved.typo_tolerance, true);

    await press('edit');
    const ruleOptions = (await press('edit_options')).at(-1)[1].toJSON();
    const profanityField = ruleOptions.components.find(item => item.component?.custom_id === 'profanity_filter');
    assert.deepEqual([profanityField?.label, profanityField?.component.options.find(option => option.default)?.value],
        ['Profanity filter', 'off']);
    assert.ok(ruleOptions.components.length <= 5);
    const { interaction: optionsModal } = interaction();
    const choices = { bidirectional: ['on'], provider_mode: ['auto'], profanity_filter: ['on'] };
    optionsModal.fields = { getStringSelectValues: id => choices[id] ?? null };
    await command.handleRulesOptionsModal(optionsModal, session.id);
    await press('save_edit');
    assert.equal(store.getRule('channel', '500').profanity_filter, true);

    await press('edit');
    await press('edit_filters');
    await submit({ min_letters: '12', short_check_letters: '8', ignored_languages: 'Javanese, English' });
    const { interaction: save, calls: saveCalls } = interaction();
    await command.handleRulesButton(save, 'save_edit', session.id);
    assert.ok(saveCalls.some(([, payload]) => String(payload?.content ?? '').includes(
        'Remove English (en) from the ignored languages, because the rule translates it.')));
    assert.deepEqual(store.getRule('channel', '500').ignored_languages, ['jv', 'su']);
});
