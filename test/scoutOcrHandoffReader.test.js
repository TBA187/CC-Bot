// Checks CC-Bot's side of the screenshot handoff: reading the screenshots Revenant hands over, the status message and cleanup.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_ATTEMPTS, ScoutOcrHandoffQueue, ScoutOcrHandoffReader, handoffStatusPayload }
    = require('../features/pvp-scouting/ScoutOcrHandoffReader.js');

const CHANNEL = '2';
const image = { id: 'a', name: 'battle.png', contentType: 'image/png', size: 1000,
    url: 'https://cdn.discordapp.com/attachments/1/2/battle.png' };
const read = attachment => ({ attachmentId: attachment.id, name: attachment.name, url: attachment.url, text: 'Mavywavy surrendered.',
    lines: [], teamLayoutStatus: 'uncertain', focusedIgn: 'Mavywavy', error: null });
const failed = (attachment, error) => ({ attachmentId: attachment.id, name: attachment.name, url: attachment.url, text: null,
    lines: [], teamLayoutStatus: 'uncertain', error });

function fakeStore(job) {
    const calls = [];
    return { calls, job,
        async claimNext() { if (!this.job || this.claimed) return null; this.claimed = true; this.job.attempts++; this.job.status = 'reading'; return { ...this.job }; },
        async complete(item, result) { calls.push(['complete', result.focusedIgn]); },
        async fail(item, error, { final }) { calls.push(['fail', error, final]); },
        async setAlert(item, id, final) { calls.push(['alert', id, final]); },
        async removeFinished() { calls.push(['cleanup']); return 0; },
        async appliedWithOpenAlerts() { return []; } };
}

function fakeLogger() {
    const posts = [];
    return { posts, async upsert(build, messageId) { posts.push({ messageId, payload: build() }); return messageId || 'alert-1'; } };
}

const job = (fields = {}) => ({ message_id: '3', channel_id: CHANNEL, attachment_id: 'a', attachment_name: 'battle.png',
    image_url: image.url, source_url: 'https://discord.com/channels/1/2/3', requester_error: 'OCR helper exited (SIGKILL).',
    request_json: JSON.stringify({ opponentIgn: null, memberContext: { memberNames: ['vango'], authorNames: [] } }),
    status: 'pending', attempts: 0, alert_message_id: null, ...fields });

const statusOf = post => post.payload.embeds[0].toJSON().fields.find(field => field.name === 'Status').value;

test('CC-Bot reads a screenshot Revenant handed over and keeps one status message up to date', async t => {
    t.mock.method(console, 'log', () => {});
    const store = fakeStore(job());
    const logger = fakeLogger();
    const contexts = [];
    const ocr = { async analyzeAttachment(attachment, messageId, ign, context) { contexts.push([attachment.url, messageId, context]); return read(attachment); } };
    const worker = new ScoutOcrHandoffReader({ store, ocr, auditLogger: logger });
    await worker.poll();
    assert.deepEqual(contexts, [[image.url, '3', { memberNames: ['vango'], authorNames: [] }]]);
    assert.deepEqual(store.calls.filter(call => call[0] === 'complete'), [['complete', 'Mavywavy']]);
    assert.equal(logger.posts.length, 2);
    assert.equal(logger.posts[0].messageId, null);
    assert.equal(logger.posts[1].messageId, 'alert-1');
    assert.match(statusOf(logger.posts[0]), /Reading the screenshot \(attempt 1 of 3\)/u);
    assert.match(statusOf(logger.posts[1]), /Read\. Waiting for Revenant to update the report\./u);
    const embed = logger.posts[1].payload.embeds[0].toJSON();
    assert.equal(embed.fields.find(field => field.name === 'Opponent read from the screenshot').value, 'Mavywavy');
    assert.deepEqual(logger.posts[1].payload.allowedMentions, { parse: [] });
});

test('CC-Bot retries a failed read and warns once it gives up', async t => {
    const logs = t.mock.method(console, 'log', () => {});
    const warnings = t.mock.method(console, 'warn', () => {});
    const ocr = { async analyzeAttachment(attachment) { return failed(attachment, 'Image download failed with HTTP 403.'); } };
    const logger = fakeLogger();
    const retry = fakeStore(job());
    await new ScoutOcrHandoffReader({ store: retry, ocr, auditLogger: logger }).poll();
    assert.deepEqual(retry.calls.find(call => call[0] === 'fail'), ['fail', 'Image download failed with HTTP 403.', false]);
    assert.match(statusOf(logger.posts.at(-1)), /Could not read it \(attempt 1 of 3\): Image download failed with HTTP 403\. It will try again\./u);
    assert.equal(warnings.mock.callCount(), 0);
    assert.ok(logs.mock.calls.some(call => /It will try again\./u.test(call.arguments[0])));

    const last = fakeStore(job({ attempts: MAX_ATTEMPTS - 1, alert_message_id: 'alert-7' }));
    await new ScoutOcrHandoffReader({ store: last, ocr, auditLogger: logger }).poll();
    assert.deepEqual(last.calls.find(call => call[0] === 'fail'), ['fail', 'Image download failed with HTTP 403.', true]);
    assert.deepEqual(last.calls.filter(call => call[0] === 'alert').at(-1), ['alert', 'alert-7', true]);
    assert.match(statusOf(logger.posts.at(-1)), /CC-Bot could not read it either \(attempt 3 of 3\)/u);
    assert.equal(warnings.mock.callCount(), 1);
    assert.match(warnings.mock.calls[0].arguments[0], /CC-Bot could not read screenshot "battle\.png" of scout message 3 for Revenant either/u);
});

test('finished handoffs are cleaned up after reading, at most every six hours, and a cleanup failure is only logged', async t => {
    const logs = t.mock.method(console, 'log', () => {});
    const warnings = t.mock.method(console, 'warn', () => {});
    let now = 0;
    const store = fakeStore(job());
    let removed = 2;
    store.removeFinished = async () => { store.calls.push(['cleanup']); if (removed === 'fail') throw new Error('Lock wait timeout'); return removed; };
    const ocr = { async analyzeAttachment(attachment) { return read(attachment); } };
    const worker = new ScoutOcrHandoffReader({ store, ocr, now: () => now });
    await worker.poll();
    assert.deepEqual(store.calls.map(call => call[0]), ['complete', 'cleanup']);
    assert.ok(logs.mock.calls.some(call => /Removed 2 finished screenshot handoff\(s\) older than 30 days\./u.test(call.arguments[0])));
    now += 5 * 60 * 60_000;
    await worker.poll();
    assert.equal(store.calls.filter(call => call[0] === 'cleanup').length, 1);
    now += 60 * 60_000;
    removed = 'fail';
    store.claimed = false;
    store.job = job({ attachment_id: 'b' });
    await worker.poll();
    assert.equal(store.calls.filter(call => call[0] === 'cleanup').length, 2);
    assert.equal(store.calls.filter(call => call[0] === 'complete').length, 2, 'a cleanup failure never blocks reading');
    assert.match(warnings.mock.calls[0].arguments[0], /Could not check handed-over screenshots: Lock wait timeout/u);
});

test('status messages name every outcome of a handed-over screenshot', () => {
    const status = fields => handoffStatusPayload(job(fields)).embeds[0].toJSON().fields.find(field => field.name === 'Status').value;
    assert.match(status({ status: 'done', apply_status: 'applied' }), /Revenant updated the report/u);
    assert.match(status({ status: 'done', apply_status: 'message_deleted' }), /message was deleted/u);
    assert.match(status({ status: 'failed', attempts: 3, error: 'Boom' }), /could not read it either \(attempt 3 of 3\): Boom/u);
    assert.match(status({ status: 'done' }), /Waiting for Revenant/u);
});

test('the cleanup deletes only rows both bots are finished with, once they are 30 days old', async () => {
    const queries = [];
    const db = { async query(sql, params) { queries.push({ sql, params }); return [{ affectedRows: 0 }]; } };
    await new ScoutOcrHandoffQueue({ db, channelId: CHANNEL }).removeFinished();
    assert.match(queries[0].sql, /^\s*DELETE FROM pvp_scout_ocr_handoffs\s+WHERE channel_id = \? AND status IN \('done','failed'\) AND applied_at IS NOT NULL AND alert_final = 1\s+AND applied_at < UTC_TIMESTAMP\(3\) - INTERVAL 30 DAY\s+LIMIT \?\s*$/u);
    assert.deepEqual(queries[0].params, [CHANNEL, 500]);
});
