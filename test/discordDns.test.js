// Checks that Discord's addresses stay available while DNS lookups fail or hang, without touching other names.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { promisify } = require('node:util');
const dns = require('node:dns');
const { installDiscordDnsCache } = require('../utils/discordDns.js');

const MINUTE = 60_000;

function createDns() {
    const state = { now: 0, lookups: [], logs: [], answer: callback => callback(null, [{ address: '192.0.2.1', family: 4 }]) };
    const dnsModule = { lookup(hostname, options, callback) { state.lookups.push(hostname); state.answer(callback); } };
    installDiscordDnsCache({ dnsModule, now: () => state.now, consoleObject: { log: line => state.logs.push(line) }, answerTimeoutMs: 20 });
    state.lookup = (hostname, options = { all: true }) => new Promise((resolve, reject) => {
        dnsModule.lookup(hostname, options, (error, result) => (error ? reject(error) : resolve(result)));
    });
    return state;
}

test('a known Discord address is reused for 15 minutes and kept while lookups fail', async () => {
    const state = createDns();
    const [first] = await state.lookup('gateway.discord.gg');
    first.address = 'changed by the caller';
    state.now = 14 * MINUTE;
    assert.deepEqual(await state.lookup('gateway.discord.gg'), [{ address: '192.0.2.1', family: 4 }]);
    assert.equal(state.lookups.length, 1);

    state.now = 40 * MINUTE;
    state.answer = callback => callback(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
    for (let request = 0; request < 3; request++) {
        assert.deepEqual(await state.lookup('gateway.discord.gg'), [{ address: '192.0.2.1', family: 4 }]);
    }
    assert.equal(state.lookups.length, 2, 'a failed lookup is not repeated for a minute');
    state.now += 2 * MINUTE;
    await state.lookup('gateway.discord.gg');
    assert.equal(state.lookups.length, 3);

    state.now += 2 * MINUTE;
    state.answer = callback => callback(null, [{ address: '192.0.2.2', family: 4 }]);
    assert.deepEqual(await state.lookup('gateway.discord.gg'), [{ address: '192.0.2.2', family: 4 }]);
    assert.deepEqual(state.logs, ['[CC LOG] DNS lookup of gateway.discord.gg failed; using its address from 40m ago.',
        '[CC LOG] DNS lookup of gateway.discord.gg works again.']);
});

test('a lookup that hangs is answered from memory, and its late answer is still remembered', async () => {
    const state = createDns();
    await state.lookup('discord.com');
    state.now = 20 * MINUTE;
    let late;
    state.answer = callback => { late = callback; };
    assert.deepEqual(await state.lookup('discord.com'), [{ address: '192.0.2.1', family: 4 }]);
    late(null, [{ address: '192.0.2.3', family: 4 }]);
    assert.deepEqual(await state.lookup('discord.com'), [{ address: '192.0.2.3', family: 4 }]);
    assert.equal(state.lookups.length, 2);
});

test('other names, unknown addresses and different options are looked up every time', async () => {
    const state = createDns();
    for (const hostname of ['db0.example.org', 'notdiscord.com', 'discord.com.example.org']) {
        await state.lookup(hostname);
        await state.lookup(hostname);
    }
    assert.equal(state.lookups.length, 6);
    await state.lookup('discord.com');
    await state.lookup('discord.com', { family: 4 });
    assert.equal(state.lookups.length, 8);
    state.answer = callback => callback(new Error('getaddrinfo ENOTFOUND'));
    await assert.rejects(state.lookup('cdn.discord.com'), /ENOTFOUND/u);
});

test('Node keeps using the replaced lookup for its own connections', async t => {
    const { lookup } = dns;
    t.after(installDiscordDnsCache());
    assert.notEqual(dns.lookup, lookup);
    assert.deepEqual(await promisify(dns.lookup)('127.0.0.1'), { address: '127.0.0.1', family: 4 });
    const [address] = await new Promise((resolve, reject) => {
        dns.lookup('127.0.0.1', { all: true }, (error, result) => (error ? reject(error) : resolve(result)));
    });
    assert.equal(address.address, '127.0.0.1');
});
