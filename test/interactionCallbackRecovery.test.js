// Check that a first interaction response lost to a connection failure is completed once, and other requests are unchanged.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { REST } = require('discord.js');
const { createCallbackRecovery } = require('../utils/interactionCallbackRecovery.js');
const { createDiscordTransport } = require('../utils/discordTransport.js');

const CALLBACK = 'https://discord.com/api/v10/interactions/123/fake-private-token/callback?with_response=false';
const lost = (code = 'UND_ERR_SOCKET') => Object.assign(new Error('other side closed'), { code });
const answer = (status, body = null) => new Response(body && JSON.stringify(body), { status,
    headers: { 'Content-Type': 'application/json' } });
const acknowledged = () => answer(400, { code: 40060, message: 'Interaction has already been acknowledged.' });

function fixture(...outcomes) {
    const calls = [];
    const state = { now: 0, calls };
    state.request = createCallbackRecovery(async (url, init) => {
        calls.push({ url, init });
        const outcome = outcomes.shift();
        state.now += outcome.takes ?? 0;
        if (outcome.error) throw outcome.error;
        return outcome.response;
    }, { clock: () => state.now });
    state.send = (init = {}, url = CALLBACK) => state.request(url, { method: 'POST', body: '{"type":4}', ...init });
    return state;
}

test('a response that Discord accepted before the connection failed counts as accepted', async () => {
    const f = fixture({ error: lost() }, { response: acknowledged() });
    const response = await f.send();
    assert.equal(response.status, 204);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].init.body, f.calls[0].init.body);
});

test('a response that never reached Discord is sent again', async () => {
    for (const code of ['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', 'ENOTFOUND']) {
        const f = fixture({ error: lost(code) }, { response: answer(204) });
        assert.equal((await f.send()).status, 204);
        assert.equal(f.calls.length, 2);
    }
});

test('an interaction that something else acknowledged stays an error', async () => {
    const first = fixture({ response: acknowledged() });
    assert.equal((await first.send()).status, 400);
    assert.equal(first.calls.length, 1);

    // Another response to an interaction whose earlier response was lost is not the one Discord accepted.
    const other = fixture({ error: lost() }, { error: lost() }, { response: acknowledged() });
    await assert.rejects(other.send(), { code: 'UND_ERR_SOCKET' });
    const rejected = await other.send({ body: '{"type":4,"data":{"content":"error"}}' });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).code, 40060);
});

test('other rejections of a repeated response are returned with their body', async () => {
    const f = fixture({ error: lost() }, { response: answer(404, { code: 10062, message: 'Unknown interaction' }) });
    const response = await f.send();
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, 10062);
    const invalid = fixture({ error: lost() }, { response: answer(400, { code: 50035, message: 'Invalid Form Body' }) });
    const body = await invalid.send();
    assert.equal(body.status, 400);
    assert.equal(body.headers.get('Content-Type'), 'application/json');
    assert.equal((await body.json()).code, 50035);
});

test('a response is not sent again after a shutdown, an abort, the deadline or an error that is not a connection failure', async () => {
    const aborted = new AbortController();
    aborted.abort();
    for (const [outcome, init] of [
        [{ error: Object.assign(new Error('stopped'), { code: 'DISCORD_TRANSPORT_STOPPED' }) }, {}],
        [{ error: new TypeError('invalid body') }, {}],
        [{ error: lost(), takes: 2500 }, {}],
        [{ error: lost() }, { signal: aborted.signal }]
    ]) {
        const f = fixture(outcome, { response: answer(204) });
        await assert.rejects(f.send(init), error => error === outcome.error);
        assert.equal(f.calls.length, 1);
    }
});

test('a retry by discord.js after a timeout or server error completes a response that Discord had accepted', async () => {
    const timeout = fixture({ error: Object.assign(new Error('aborted'), { name: 'AbortError' }) }, { response: acknowledged() });
    await assert.rejects(timeout.send(), { name: 'AbortError' });
    assert.equal((await timeout.send()).status, 204);

    const server = fixture({ response: answer(502) }, { response: acknowledged() });
    assert.equal((await server.send()).status, 502);
    assert.equal((await server.send()).status, 204);
});

test('a caller that needs the created message still receives the rejection', async () => {
    const f = fixture({ error: lost() }, { response: acknowledged() });
    assert.equal((await f.send({}, CALLBACK.replace('false', 'true'))).status, 400);
});

test('requests other than first responses are sent once and unchanged', async () => {
    for (const [url, method] of [['https://discord.com/api/v10/channels/123/messages', 'POST'],
        ['https://discord.com/api/v10/webhooks/123/fake-private-token/messages/@original', 'PATCH'],
        [CALLBACK, 'GET']]) {
        const f = fixture({ error: lost() });
        await assert.rejects(f.send({ method }, url), { code: 'UND_ERR_SOCKET' });
        assert.equal(f.calls.length, 1);
    }
});

test('remembered responses are bounded', async () => {
    const outcomes = Array.from({ length: 202 }, () => ({ error: lost() }));
    const f = fixture(...outcomes, { response: acknowledged() });
    for (let id = 1; id <= 101; id++) await assert.rejects(f.send({}, CALLBACK.replace('123', String(id))));
    assert.equal((await f.send({}, CALLBACK.replace('123', '1'))).status, 400);
});

test('the installed REST client completes a reply whose connection closed after Discord accepted it', async () => {
    for (const accepted of [true, false]) {
        const bodies = [];
        const server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                if (req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
                bodies.push(Buffer.concat(chunks).toString());
                if (bodies.length === 1) return req.socket.destroy();
                if (!accepted) return res.writeHead(204).end();
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ code: 40060, message: 'Interaction has already been acknowledged.' }));
            });
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const origin = `http://127.0.0.1:${server.address().port}`;
        const transport = createDiscordTransport({ origin, warmupIntervalMs: 0, consoleObject: { log() {}, warn() {} } });
        const rest = new REST({ api: `${origin}/api`, makeRequest: createCallbackRecovery(transport.makeRequest) });
        try {
            await rest.post('/interactions/123/fake-private-token/callback', { auth: false, body: { type: 4, data: { content: 'Hello' } } });
            assert.equal(bodies.length, 2);
            assert.equal(bodies[0], bodies[1]);
        } finally {
            rest.clearHashSweeper();
            rest.clearHandlerSweeper();
            await transport.stop();
            await new Promise(resolve => server.close(resolve));
        }
    }
});
