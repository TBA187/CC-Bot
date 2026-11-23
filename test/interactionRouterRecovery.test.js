// Check how the router answers a command whose first response failed with a connection error.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const { createInteractionHandler } = require('../app/interactionRouter.js');

const lost = () => Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(error, { command = true, canAcknowledge = true, privateReply = async () => {} } = {}) {
    const calls = [];
    const interaction = {
        id: '1', commandName: 'forlorn', deferred: false, replied: false,
        isAutocomplete: () => false, isButton: () => !command, isStringSelectMenu: () => false, isUserSelectMenu: () => false,
        isChannelSelectMenu: () => false, isModalSubmit: () => false, isMessageContextMenuCommand: () => false,
        isChatInputCommand: () => command, isCommand: () => command,
        customId: command ? undefined : 'dgn:run:room1',
        async reply(payload) { calls.push(['reply', payload]); return privateReply(payload); },
        webhook: { async editMessage(message, payload) { calls.push(['edit', message, payload]); } }
    };
    const failing = { async execute() { throw error; }, async handleButton() { throw error; } };
    const handler = createInteractionHandler({
        lifecycle: { stopping: false }, commandMap: new Map([['forlorn', failing]]), botDiagnostics: { secrets: [] },
        interactionDiagnostics: { track() {}, describe: () => 'failed', errorReason: () => 'expired', canAcknowledge: () => canAcknowledge },
        consoleObject: { error() {}, warn() {} }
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
