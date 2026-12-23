// Check how the router answers and logs a failed command or control, including a first response that failed with a connection error.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DiscordAPIError, HTTPError, MessageFlags } = require('discord.js');
const { createInteractionHandler } = require('../app/interactionRouter.js');
const { DiscordDiagnosticLogger } = require('../utils/discordDiagnostics.js');
const { InteractionDiagnostics } = require('../utils/interactionDiagnostics.js');

const lost = () => Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(error, { command = true, canAcknowledge = true, privateReply = async () => {},
    consoleObject = { error() {}, warn() {}, log() {} } } = {}) {
    const calls = [];
    const interaction = {
        id: '1', commandName: 'forlorn', deferred: false, replied: false,
        isAutocomplete: () => false, isButton: () => !command, isStringSelectMenu: () => false, isUserSelectMenu: () => false,
        isChannelSelectMenu: () => false, isRoleSelectMenu: () => false, isModalSubmit: () => false, isMessageContextMenuCommand: () => false,
        isChatInputCommand: () => command, isCommand: () => command,
        customId: command ? undefined : 'dgn:run:room1',
        async reply(payload) { calls.push(['reply', payload]); return privateReply(payload); },
        webhook: { async editMessage(message, payload) { calls.push(['edit', message, payload]); } }
    };
    const failing = { async execute() { throw error; }, async handleButton() { throw error; } };
    const handler = createInteractionHandler({
        lifecycle: { stopping: false }, commandMap: new Map([['forlorn', failing]]), botDiagnostics: { secrets: [] },
        appConfig: {}, forumFeedbackButton: async () => false,
        interactionDiagnostics: { track() {}, errorReason: () => 'expired', canAcknowledge: () => canAcknowledge,
            describe: (target, reason) => `[CC LOG] Discord interaction ${reason}: ${target.customId || target.commandName}.` },
        consoleObject
    });
    return { calls, interaction, run: async () => { await handler(interaction); await settle(); } };
}

test('a first response that Discord accepted before the connection failed is replaced with the error', async () => {
    const acknowledged = async () => { throw Object.assign(new Error('Interaction has already been acknowledged.'), { code: 40060 }); };
    for (const error of [lost(), Object.assign(new Error('aborted'), { name: 'AbortError' }), Object.assign(new Error('Bad Gateway'), { status: 502 })]) {
        const f = fixture(error, { privateReply: acknowledged });
        await f.run();
        assert.deepEqual(f.calls.map(call => call[0]), ['reply', 'edit']);
        assert.equal(f.calls[1][1], '@original');
        assert.match(f.calls[1][2].content, /Something went wrong/u);
        assert.deepEqual([f.calls[1][2].embeds, f.calls[1][2].components, f.calls[1][2].attachments], [[], [], []]);
        assert.deepEqual(f.calls[1][2].allowedMentions, { parse: [] });
    }
});

test('a control without a handler explains itself, unless a collector answers it or is about to', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const click = async (answer = () => {}, command = { handleButton: async () => false }) => {
        const calls = [], interaction = { id: '1', customId: 'pvp_lb_next', deferred: false, replied: false, isButton: () => true, isAutocomplete: () => false,
            isStringSelectMenu: () => false, isUserSelectMenu: () => false, isChannelSelectMenu: () => false, isRoleSelectMenu: () => false,
            isModalSubmit: () => false, isMessageContextMenuCommand: () => false, isChatInputCommand: () => false,
            reply: async payload => { calls.push(payload); interaction.replied = true; },
            update: async pending => { calls.push('update'); await pending; interaction.replied = true; } };
        const handler = createInteractionHandler({ lifecycle: { stopping: false }, commandMap: new Map([['pvp_leaderboard', command]]), botDiagnostics: { secrets: [] },
            appConfig: {}, forumFeedbackButton: async () => false, interactionDiagnostics: new InteractionDiagnostics(), consoleObject: { log() {}, warn() {}, error: assert.fail } });
        const handled = handler(interaction);
        answer(interaction);
        await settle();
        t.mock.timers.tick(1000);
        await handled;
        return calls;
    };
    const [hint, ...rest] = await click();
    assert.match(hint.content, /has expired or belongs to another member/u);
    assert.deepEqual([hint.flags, rest], [MessageFlags.Ephemeral, []]);
    assert.deepEqual(await click(interaction => interaction.update()), ['update']);
    assert.deepEqual(await click(interaction => { void interaction.update(new Promise(() => {})); }), ['update'], 'an answer on its way counts');
    assert.deepEqual(await click(undefined, { handleButton: async interaction => { await interaction.update(); } }), ['update'], 'a handler may return nothing');
});

test('a first response that never reached Discord gets the private error only', async () => {
    const f = fixture(lost());
    await f.run();
    assert.deepEqual(f.calls, [['reply', { content: '⚠️ Something went wrong!', flags: MessageFlags.Ephemeral }]]);
});

test('after the deadline a possibly accepted first response is still replaced', async () => {
    const f = fixture(lost(), { canAcknowledge: false });
    await f.run();
    assert.deepEqual(f.calls.map(call => call[0]), ['edit']);
});

test('other errors, expired interactions and failed buttons never replace a message', async () => {
    const acknowledged = async () => { throw Object.assign(new Error('acknowledged'), { code: 40060 }); };
    for (const [error, options] of [
        [new Error('database unavailable'), { privateReply: acknowledged }],
        [new Error('database unavailable'), { canAcknowledge: false }],
        [Object.assign(new Error('Unknown interaction'), { code: 10062 }), {}],
        [Object.assign(new Error('acknowledged'), { code: 40060 }), {}],
        [lost(), { command: false, privateReply: acknowledged }],
        [lost(), { command: false, canAcknowledge: false }]
    ]) {
        const f = fixture(error, options);
        await f.run();
        assert.ok(f.calls.every(call => call[0] !== 'edit'), String(error.code || error.message));
    }
});

test('a failed replacement does not raise', async () => {
    const unhandled = [];
    const listener = reason => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
        const failing = fixture(lost(), { canAcknowledge: false });
        failing.interaction.webhook.editMessage = async () => { throw Object.assign(new Error('Unknown Webhook'), { code: 10015 }); };
        await failing.run();
    } finally { process.off('unhandledRejection', listener); }
    assert.deepEqual(unhandled, []);
});

test('a failed command replaces its unfilled public placeholder privately, while a private one is edited as before', async () => {
    for (const ephemeral of [false, true]) {
        const f = fixture(new Error('database unavailable'));
        Object.assign(f.interaction, { deferred: true, ephemeral,
            async deleteReply() { f.calls.push(['delete']); },
            async editReply(payload) { f.calls.push(['editReply', payload]); },
            async followUp(payload) { f.calls.push(['followUp', payload]); } });
        await f.run();
        assert.deepEqual(f.calls, ephemeral ? [['editReply', { content: '⚠️ Something went wrong!' }]]
            : [['delete'], ['followUp', { content: '⚠️ Something went wrong!', allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral }]]);
    }
});

test('a failed command whose public reply already shows content keeps it and shows the error there', async () => {
    const f = fixture(new Error('database unavailable'));
    Object.assign(f.interaction, { deferred: true, replied: true, ephemeral: false,
        async deleteReply() { f.calls.push(['delete']); },
        async editReply(payload) { f.calls.push(['editReply', payload]); } });
    await f.run();
    assert.deepEqual(f.calls, [['editReply', { content: '⚠️ Something went wrong!' }]]);
});

// Records the staff alerts that DiscordDiagnosticLogger would post for the router's console output.
function staffAlerts() {
    const sent = [], printed = [];
    const consoleObject = Object.fromEntries(['log', 'warn', 'error'].map(level => [level, (...args) => printed.push([level, ...args])]));
    const logger = new DiscordDiagnosticLogger({ consoleObject, send: event => { sent.push(event); } });
    logger.install(); logger.start();
    return { consoleObject, sent, printed, stop: () => logger.stop() };
}

test('a temporary connection failure in a command or control is logged without a staff alert and still answers the member', async () => {
    const alerts = staffAlerts();
    try {
        const withToken = () => Object.assign(new Error('POST /interactions/1/secret-interaction-token/callback failed'),
            { code: 'ECONNRESET' });
        const cases = [
            [withToken(), true, 'ECONNRESET'],
            [withToken(), false, 'ECONNRESET'],
            [new HTTPError(503, 'Service Unavailable', 'PATCH', 'https://discord.com/api/v10/webhooks/1/secret-interaction-token', {}), false, 'HTTP 503'],
            [Object.assign(new Error('You are being rate limited.'), { status: 429 }), true, 'HTTP 429'],
            [Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }), false, 'AbortError']
        ];
        for (const [error, command, label] of cases) {
            alerts.printed.length = 0;
            const f = fixture(error, { command, consoleObject: alerts.consoleObject });
            await f.run();
            assert.deepEqual(f.calls, [['reply', { content: '⚠️ Something went wrong!', flags: MessageFlags.Ephemeral }]]);
            assert.deepEqual(alerts.printed, [['log', `[CC LOG] Discord interaction failed because of a temporary connection problem (${label}): `
                + `${command ? 'forlorn' : 'dgn:run:room1'}.`]]);
        }
        assert.deepEqual(alerts.sent, []);
    } finally { alerts.stop(); }
});

test('other interaction failures still alert staff', async () => {
    const alerts = staffAlerts();
    try {
        const missing = new DiscordAPIError({ code: 50013, message: 'Missing Permissions' }, 50013, 403, 'POST',
            'https://discord.com/api/v10/channels/1/messages', {});
        for (const [error, command] of [[new Error('database unavailable'), true], [missing, false]]) {
            const f = fixture(error, { command, consoleObject: alerts.consoleObject });
            await f.run();
            assert.deepEqual(f.calls, [['reply', { content: '⚠️ Something went wrong!', flags: MessageFlags.Ephemeral }]]);
        }
        assert.deepEqual(alerts.sent.map(event => [event.level, event.message.split('\n')[0]]), [
            ['error', 'Discord interaction failed: forlorn.'],
            ['error', 'Discord interaction failed: dgn:run:room1.']
        ]);
    } finally { alerts.stop(); }
});
