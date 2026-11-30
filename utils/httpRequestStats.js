'use strict';

// Counts outgoing HTTP requests by host for the runtime report. discord.js REST
// and Node's fetch both publish undici's request channel.
const diagnostics = require('node:diagnostics_channel');

const MAX_HOSTS = 20;

function createHttpRequestStats({ channel = diagnostics.channel('undici:request:create') } = {}) {
    let counts = new Map(), total = 0, subscribed = false;
    const listener = message => {
        try {
            let host = 'other';
            try { host = new URL(String(message?.request?.origin)).host || 'other'; } catch { /* Unknown origin. */ }
            if (!counts.has(host) && counts.size >= MAX_HOSTS) host = 'other';
            counts.set(host, (counts.get(host) || 0) + 1);
            total++;
        } catch { /* A diagnostic subscriber must never break a request. */ }
    };
    return {
        start() {
            if (subscribed) return;
            channel.subscribe(listener);
            subscribed = true;
        },
        stop() {
            if (!subscribed) return;
            channel.unsubscribe(listener);
            subscribed = false;
        },
        // Returns the counts since the previous call, busiest host first.
        take() {
            const result = { total, hosts: [...counts].sort((first, second) => second[1] - first[1]) };
            counts = new Map(); total = 0;
            return result;
        }
    };
}

module.exports = { createHttpRequestStats };
