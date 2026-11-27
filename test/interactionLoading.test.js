// Checks loading responses and control restoration during scout navigation.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withButtonLoading } = require('../utils/interactionLoading.js');

test('modal interactions can show a loading status before the final result', async () => {
    const calls = [];
    const interaction = {
        async deferReply(options) { calls.push(['defer', options]); },
        async editReply(payload) { calls.push(['edit', payload]); }
    };

    await withButtonLoading(interaction, async () => {
        calls.push(['work']);
        return { content: 'Search results', embeds: [], components: [] };
    }, { loadingContent: 'Searching scouts…' });

    assert.deepEqual(calls.map(([kind]) => kind), ['defer', 'edit', 'work', 'edit']);
    assert.equal(calls[1][1].content, 'Searching scouts…');
    assert.equal(calls[3][1].content, 'Search results');
});

test('expected refusals are explained privately without a staff warning, unlike real failures', async t => {
    const warnings = t.mock.method(console, 'warn', () => {});
    const logs = t.mock.method(console, 'log', () => {});
    const stale = () => Object.assign(new Error('This scout review is no longer pending. Reopen /scout-review before acting.'),
        { code: 'SCOUT_REVIEW_STALE' });
    const options = { expectedError: error => error.code === 'SCOUT_REVIEW_STALE', errorMessage: error => `❌ ${error.message}` };
    const calls = [];
    const button = { customId: 'scout-review:confirm', message: { id: 'panel', components: [] },
        async deferUpdate() {}, async editReply(payload) { calls.push(payload); }, async followUp(payload) { calls.push(payload); } };
    const modal = { async deferReply() {}, async editReply(payload) { calls.push(payload); } };
    for (const interaction of [button, modal]) {
        await withButtonLoading(interaction, async () => { throw stale(); }, options);
        assert.match(calls.at(-1).content, /^❌ This scout review is no longer pending/u);
    }
    assert.deepEqual([warnings.mock.callCount(), logs.mock.callCount()], [0, 2]);
    await withButtonLoading(button, async () => { throw new Error('Database unavailable'); }, options);
    assert.equal(warnings.mock.callCount(), 1);
});
