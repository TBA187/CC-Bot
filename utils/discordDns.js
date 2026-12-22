// Answers lookups of Discord's addresses from memory while the host's DNS service fails or does not answer, which would
// otherwise use up every attempt to reconnect.
'use strict';

const dns = require('node:dns');
const { formatDuration } = require('./logFormat.js');

const LOG_PREFIX = '[CC LOG]';
const DISCORD_HOST = /(?:^|\.)discord\.(?:com|gg)$/iu;
const CACHE_MS = 15 * 60_000;
const ANSWER_TIMEOUT_MS = 2_000;
// Unanswered lookups occupy the few threads that Node also needs for files and other names.
const RETRY_MS = 60_000;

// Sockets, fetch and WebSockets all resolve names through dns.lookup.
function installDiscordDnsCache({ dnsModule = dns, now = Date.now, consoleObject = console, cacheMs = CACHE_MS,
    answerTimeoutMs = ANSWER_TIMEOUT_MS } = {}) {
    const { lookup } = dnsModule;
    const answers = new Map();
    const failing = new Set();

    function cachedLookup(hostname, options, callback) {
        if (typeof options === 'function') [options, callback] = [{}, options];
        if (!DISCORD_HOST.test(hostname)) return lookup(hostname, options, callback);
        const key = JSON.stringify([hostname, options]);
        const known = answers.get(key);
        if (known && now() < known.freshUntil) {
            process.nextTick(callback, null, ...structuredClone(known.result));
            return {};
        }
        let answered = false;
        const answer = (error, result) => {
            if (answered) return;
            answered = true;
            clearTimeout(timer);
            callback(error, ...result);
        };
        const reuseKnown = () => {
            known.freshUntil = now() + RETRY_MS;
            if (!answered && !failing.has(hostname)) {
                failing.add(hostname);
                consoleObject.log(`${LOG_PREFIX} DNS lookup of ${hostname} failed; using its address from ${formatDuration(now() - known.at)} ago.`);
            }
            answer(null, structuredClone(known.result));
        };
        const timer = known && setTimeout(reuseKnown, answerTimeoutMs);
        return lookup(hostname, options, (error, ...result) => {
            if (error) return known ? reuseKnown() : answer(error, result);
            answers.set(key, { at: now(), freshUntil: now() + cacheMs, result: structuredClone(result) });
            if (failing.delete(hostname)) consoleObject.log(`${LOG_PREFIX} DNS lookup of ${hostname} works again.`);
            answer(null, result);
        });
    }
    // Keeps the metadata that util.promisify() reads.
    dnsModule.lookup = Object.defineProperties(cachedLookup, Object.getOwnPropertyDescriptors(lookup));
    return () => { dnsModule.lookup = lookup; };
}

module.exports = { installDiscordDnsCache };
