// Checks how /scout explains screenshots it could not attach: deleted from Discord or temporarily unavailable.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Scout = require('../commands/scout.js');

const FRESH = 'ex=ffffffff';
const STALE = 'ex=1';

// Each file id selects the download result: ok, deleted (404) or busy (500).
function source(messageId, files, query = FRESH) {
    return { message_id: String(messageId), channel_id: '900', created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, Number(messageId) % 60)).toISOString(),
        attachments: files.map(file => ({ id: `${messageId}${file}`, name: `${file}.png`, contentType: 'image/png',
            url: `https://cdn.discordapp.com/attachments/900/${messageId}${file}/${file}.png?${query}` })) };
}

async function screenshots(t, sources) {
    t.mock.method(console, 'warn', () => {});
    t.mock.method(globalThis, 'fetch', async url => {
        const file = new URL(url).pathname.split('/').at(-1);
        if (file.startsWith('deleted')) return new Response('This content is no longer available.', { status: 404 });
        if (file.startsWith('busy')) return new Response('Unavailable', { status: 500 });
        return new Response(Buffer.from([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
    });
    return new Scout({ pvpScoutStore: {} }).screenshotPayload('Player', sources, 1024 * 1024);
}

test('one deleted screenshot is explained as removed with its message', async t => {
    const payload = await screenshots(t, [source(1, ['deleted'])]);
    assert.equal(payload.content, 'This screenshot can no longer be shown because its original Discord message was deleted.');
    assert.equal(payload.files, undefined);
});

test('several deleted screenshots name one message or several messages', async t => {
    assert.equal((await screenshots(t, [source(2, ['deleted-a', 'deleted-b'])])).content,
        'These screenshots can no longer be shown because their original Discord message was deleted.');
    assert.equal((await screenshots(t, [source(3, ['deleted-a']), source(4, ['deleted-b'])])).content,
        'These screenshots can no longer be shown because their original Discord messages were deleted.');
});

test('attached screenshots list how many were deleted and how many can be retried', async t => {
    const payload = await screenshots(t, [source(10, ['ok']), source(11, ['deleted-a']), source(12, ['deleted-b']), source(13, ['busy'])]);
    assert.equal(payload.files.length, 1);
    assert.equal(payload.content, '### Latest Reported Screenshot — Player'
        + '\n-# 2 screenshots can no longer be shown because their original Discord messages were deleted.'
        + '\n-# 1 screenshot could not be attached. Please try again later.');
    assert.equal((await screenshots(t, [source(14, ['ok-a', 'ok-b', 'deleted'])])).content, '### Last 2 Reported Screenshots — Player'
        + '\n-# 1 screenshot can no longer be shown because its original Discord message was deleted.');
});

test('temporary failures keep the retry wording, also beside deleted screenshots', async t => {
    assert.equal((await screenshots(t, [source(20, ['busy-a', 'busy-b'])])).content,
        'Could not attach these screenshots right now. Please try again.');
    assert.equal((await screenshots(t, [source(21, ['deleted']), source(22, ['busy'])])).content,
        '1 screenshot can no longer be shown because its original Discord message was deleted.'
        + '\n1 screenshot could not be attached. Please try again later.');
});

test('a missing file behind an expired link is not reported as deleted', async t => {
    const payload = await screenshots(t, [source(30, ['deleted'], STALE)]);
    assert.equal(payload.content, 'Could not attach these screenshots right now. Please try again.');
});
