// Private feedback for commands that acknowledged publicly.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const { privateFeedback } = require('../utils/interactionFeedback.js');

const serverError = () => Object.assign(new Error('Service Unavailable'), { status: 503 });
const unknownMessage = () => Object.assign(new Error('Unknown Message'), { code: 10008, status: 404 });

function interaction(state = {}) {
    const calls = [];
    return { calls, ...state,
        async reply(payload) { calls.push(['reply', payload]); },
        async deleteReply() { calls.push(['deleteReply']); if (state.deleteError) throw state.deleteError(); },
        async editReply(payload) { calls.push(['editReply', payload]); if (state.editError) throw state.editError(); },
        async followUp(payload) { calls.push(['followUp', payload]); } };
}

const privately = content => ['followUp', { content, allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral }];

test('feedback before any acknowledgement is an ephemeral reply', async () => {
    const target = interaction();
    await privateFeedback(target, 'Not found.');
    assert.deepEqual(target.calls, [['reply', { content: 'Not found.', allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral }]]);
});

test('a public placeholder is deleted before the ephemeral follow-up, so the follow-up cannot fill it', async () => {
    const target = interaction({ deferred: true });
    await privateFeedback(target, { content: 'Failed.' });
    assert.deepEqual(target.calls, [['deleteReply'],
        ['followUp', { content: 'Failed.', allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral }]]);
});

test('a placeholder that cannot be deleted shows the feedback without embeds, controls, files or mentions', async () => {
    const target = interaction({ deferred: true, deleteError: serverError });
    await privateFeedback(target, 'Failed.');
    assert.deepEqual(target.calls, [['deleteReply'],
        ['editReply', { embeds: [], components: [], attachments: [], content: 'Failed.', allowedMentions: { parse: [] } }]]);
});

test('a placeholder that is already gone gets the ephemeral follow-up instead of an edit', async () => {
    const gone = interaction({ deferred: true, deleteError: unknownMessage });
    await privateFeedback(gone, 'Failed.');
    assert.deepEqual(gone.calls, [['deleteReply'], privately('Failed.')]);

    // A deletion reported as failed can still have gone through; the edit then finds no reply.
    const deletedAnyway = interaction({ deferred: true, deleteError: serverError, editError: unknownMessage });
    await privateFeedback(deletedAnyway, 'Failed.');
    assert.deepEqual(deletedAnyway.calls.map(call => call[0]), ['deleteReply', 'editReply', 'followUp']);
    assert.deepEqual(deletedAnyway.calls[2], privately('Failed.'));
});

test('feedback that can be neither deleted nor edited rejects without a follow-up', async () => {
    const target = interaction({ deferred: true, deleteError: serverError, editError: serverError });
    await assert.rejects(privateFeedback(target, 'Failed.'), { status: 503 });
    assert.deepEqual(target.calls.map(call => call[0]), ['deleteReply', 'editReply']);
});
