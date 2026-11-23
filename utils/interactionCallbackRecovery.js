// Completes a first interaction response whose connection failed before Discord's answer arrived.
'use strict';

const { performance } = require('node:perf_hooks');
const { isTransientDiscordError } = require('./networkErrors.js');

const CALLBACK_URL = /\/interactions\/(\d+)\/[^/?]+\/callback(?:\?|$)/u;
const WITH_RESPONSE = /[?&]with_response=true(?:&|$)/u;
const ALREADY_ACKNOWLEDGED = 40060;
// Discord rejects a first response once the interaction is three seconds old.
const RESEND_WINDOW_MS = 2500;
const MAX_UNANSWERED = 100;

// Discord accepts one first response per interaction, so sending the same response again cannot duplicate it.
// When Discord then reports the interaction as acknowledged, the attempt that got no answer was the accepted one.
function createCallbackRecovery(makeRequest, { clock = () => performance.now() } = {}) {
    // The response body of each interaction whose last attempt got no answer.
    const unanswered = new Map();

    function remember(interactionId, body) {
        unanswered.delete(interactionId);
        unanswered.set(interactionId, body);
        if (unanswered.size > MAX_UNANSWERED) unanswered.delete(unanswered.keys().next().value);
    }

    async function settle(url, init, interactionId, response) {
        // A server error can also follow an accepted response; discord.js sends that request again.
        if (response.status >= 500) {
            remember(interactionId, init.body);
            return response;
        }
        const repeated = unanswered.has(interactionId) && unanswered.get(interactionId) === init.body;
        unanswered.delete(interactionId);
        // A caller that asked for the message needs Discord's answer, which a repeated response does not have.
        if (!repeated || response.status !== 400 || WITH_RESPONSE.test(url)) return response;
        const text = await response.text();
        let code = null;
        try { code = JSON.parse(text).code; } catch { }
        return code === ALREADY_ACKNOWLEDGED ? new Response(null, { status: 204 })
            : new Response(text, { status: response.status, statusText: response.statusText, headers: [...response.headers] });
    }

    return async function request(url, init) {
        const interactionId = String(init?.method).toUpperCase() === 'POST' ? CALLBACK_URL.exec(url)?.[1] : null;
        if (!interactionId) return makeRequest(url, init);
        const startedAt = clock();
        let response;
        try {
            response = await makeRequest(url, init);
        } catch (error) {
            const connectionFailed = isTransientDiscordError(error);
            if (connectionFailed || error?.name === 'AbortError') remember(interactionId, init.body);
            if (!connectionFailed || init.signal?.aborted || clock() - startedAt >= RESEND_WINDOW_MS) throw error;
            response = await makeRequest(url, init);
        }
        return settle(url, init, interactionId, response);
    };
}

module.exports = { createCallbackRecovery };
