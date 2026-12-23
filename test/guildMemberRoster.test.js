'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { Client, Collection, Events, GatewayIntentBits, GuildMember } = require('discord.js');
const { fetchGuildMemberRoster, rosterUserPrimaryGuild } = require('../utils/guildMemberRoster.js');
const { ServerTagRoleManager } = require('../utils/serverTagRoleManager.js');
const { ScoutRosterStore } = require('../features/pvp-scouting/ScoutRosterStore.js');
const exits = require('../events/memberExit.js');
const { catchUpMembers } = require('../features/missed-events/members.js');
const { SavedQueue } = require('../features/missed-events/queue.js');

function deferred() {
    let resolve, reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

function page(start, count) {
    return Array.from({ length: count }, (_, index) => ({ user: { id: String(start + index) } }));
}

// A guild whose member pages come from the raw REST route, as discord.js serves them.
function restGuild(load, extra = {}) {
    const guild = { id: 'guild', ...extra };
    guild.client = { rest: { get: (route, { query }) => {
        assert.equal(route, '/guilds/guild/members');
        return load({ limit: Number(query.get('limit')), after: query.get('after') ?? undefined });
    } } };
    guild.members = { _add: data => ({ id: data.user.id }), fetch: () => assert.fail('Must not send gateway opcode 8'),
        ...extra.members };
    return guild;
}

test('concurrent features share one REST member list and do not retain a completed snapshot', async () => {
    const pending = deferred(), options = [];
    const guild = restGuild(input => { options.push(input); return pending.promise; });
    const tasks = Array.from({ length: 3 }, () => fetchGuildMemberRoster(guild));
    await nextTurn();
    assert.deepEqual(options, [{ limit: 1000, after: undefined }]);
    pending.resolve(page(1, 3));
    const [first, second, third] = await Promise.all(tasks);
    assert.equal(first, second); assert.equal(second, third);
    assert.deepEqual([...first.keys()], ['1', '2', '3']);
    await fetchGuildMemberRoster(guild);
    assert.equal(options.length, 2);
});

test('members are cached through the guild member manager, as GuildMemberManager#list does', async () => {
    const added = [];
    const guild = restGuild(async () => page(1, 2), { members: { _add: (data, cache) => {
        added.push([data.user.id, cache]); return { id: data.user.id, cached: cache };
    } } });
    const members = await fetchGuildMemberRoster(guild);
    assert.deepEqual(added, [['1', true], ['2', true]]);
    assert.equal(members.get('2').cached, true);
});

test('the raw primary_guild field is kept so an omitted field stays distinguishable from null', async () => {
    const tag = { identity_guild_id: 'guild', identity_enabled: true, tag: 'CC', badge: 'badge' };
    const guild = restGuild(async () => [
        { user: { id: '1', primary_guild: tag } },
        { user: { id: '2', primary_guild: null } },
        { user: { id: '3' } }
    ]);
    const members = await fetchGuildMemberRoster(guild);
    assert.deepEqual(rosterUserPrimaryGuild(members, '1'), { primary_guild: tag });
    assert.deepEqual(rosterUserPrimaryGuild(members, '2'), { primary_guild: null });
    assert.deepEqual(rosterUserPrimaryGuild(members, '3'), {});
    assert.equal(rosterUserPrimaryGuild(members, '4'), undefined);
    assert.equal(rosterUserPrimaryGuild(new Collection(), '1'), undefined);
});

test('real discord.js members are built and cached from the raw page, which alone shows an omitted primary_guild', async t => {
    const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
    t.after(() => client.destroy());
    const guildId = '111111111111111111', tagged = '222222222222222222', omitted = '333333333333333333';
    const guild = client.guilds._add({ id: guildId, name: 'Roster test', unavailable: false, roles: [], channels: [] });
    const routes = [];
    client.rest.get = async (route, { query }) => {
        routes.push(`${route}?${query}`);
        return [
            { user: { id: tagged, username: 'tagged', discriminator: '0', primary_guild:
                { identity_guild_id: guildId, identity_enabled: true, tag: 'CC', badge: 'badge' } }, roles: [], joined_at: '2026-01-01T00:00:00.000Z' },
            { user: { id: omitted, username: 'omitted', discriminator: '0' }, roles: [], joined_at: '2026-01-01T00:00:00.000Z' }
        ];
    };
    const members = await fetchGuildMemberRoster(guild);
    assert.deepEqual(routes, [`/guilds/${guildId}/members?limit=1000`]);
    assert.ok(members.get(tagged) instanceof GuildMember);
    assert.equal(guild.members.cache.get(tagged), members.get(tagged));
    assert.equal(members.get(tagged).user.primaryGuild.identityGuildId, guildId);
    // discord.js stores the omitted field as null, the same as "no tag"; only the raw page tells them apart.
    assert.equal(members.get(omitted).user.primaryGuild, null);
    assert.deepEqual(rosterUserPrimaryGuild(members, omitted), {});
});

test('REST pagination uses the highest snowflake and includes the final partial page', async () => {
    const calls = [], first = page(1, 1000);
    // Do not depend on response order when selecting the REST cursor.
    first.push(first.shift());
    const guild = restGuild(async options => {
        calls.push(options);
        return options.after ? page(1001, 37) : first;
    });
    const members = await fetchGuildMemberRoster(guild);
    assert.equal(members.size, 1037);
    assert.equal(calls[1].after, '1000');
    assert.equal(members.has('1037'), true);
});

test('an exact full page requires a final empty page before declaring the roster complete', async () => {
    const calls = [];
    const guild = restGuild(async options => {
        calls.push(options.after); return options.after ? [] : page(1, 1000);
    });
    assert.equal((await fetchGuildMemberRoster(guild)).size, 1000);
    assert.deepEqual(calls, [undefined, '1000']);
});

test('a response that is not a member list fails instead of returning an empty roster', async () => {
    const guild = restGuild(async () => ({ message: 'unexpected' }));
    await assert.rejects(fetchGuildMemberRoster(guild), /was not a list/);
});

test('a later page failure rejects every caller instead of returning a partial roster, and allows retry', async () => {
    let fail = true, calls = 0;
    const guild = restGuild(async ({ after }) => {
        calls++;
        if (fail && after) throw new Error('REST unavailable');
        return after ? page(1001, 1) : page(1, 1000);
    });
    const results = await Promise.allSettled([fetchGuildMemberRoster(guild), fetchGuildMemberRoster(guild)]);
    assert.ok(results.every(result => result.status === 'rejected' && result.reason.message === 'REST unavailable'));
    assert.equal(calls, 2);
    fail = false;
    assert.equal((await fetchGuildMemberRoster(guild)).size, 1001);
    assert.equal(calls, 4);
});

test('a full page that does not advance the cursor fails instead of looping', async () => {
    let calls = 0;
    const guild = restGuild(async () => { calls++; return page(1, 1000); });
    await assert.rejects(fetchGuildMemberRoster(guild), /pagination did not advance/);
    assert.equal(calls, 2);
});

test('different guilds load independently', async () => {
    const waiting = deferred();
    const first = fetchGuildMemberRoster(restGuild(() => waiting.promise));
    const second = await fetchGuildMemberRoster(restGuild(async () => page(2, 1)));
    assert.equal(second.has('2'), true);
    waiting.resolve(page(1, 1)); await first;
});

test('an already canceled caller does not start any member requests', async () => {
    const controller = new AbortController(); controller.abort();
    const guild = restGuild(() => assert.fail('Canceled request'));
    await assert.rejects(fetchGuildMemberRoster(guild, { signal: controller.signal }), { code: 'BOT_SHUTTING_DOWN' });
});

test('canceling one feature does not cancel the roster needed by another', async () => {
    const pending = deferred(), controller = new AbortController(); let calls = 0;
    const guild = restGuild(() => { calls++; return pending.promise; });
    const cancelled = fetchGuildMemberRoster(guild, { signal: controller.signal });
    const active = fetchGuildMemberRoster(guild);
    await nextTurn(); controller.abort();
    await assert.rejects(cancelled, { code: 'BOT_SHUTTING_DOWN' });
    pending.resolve(page(1, 1));
    assert.equal((await active).size, 1); assert.equal(calls, 1);
});

test('canceling all consumers stops pagination and a later caller starts a fresh load', async () => {
    const pending = deferred(), controller = new AbortController(); let calls = 0;
    let load = () => { calls++; return pending.promise; };
    const guild = restGuild(options => load(options));
    const loading = fetchGuildMemberRoster(guild, { signal: controller.signal });
    await nextTurn(); controller.abort();
    await assert.rejects(loading, { code: 'BOT_SHUTTING_DOWN' });
    pending.resolve(page(1, 1000)); await nextTurn();
    assert.equal(calls, 1);
    load = async () => { calls++; return page(1, 1); };
    assert.equal((await fetchGuildMemberRoster(guild)).size, 1); assert.equal(calls, 2);
});

test('timeout recovery, CC tag startup, and the real scout seed share REST instead of competing gateway fetches', async t => {
    const controller = new AbortController(); t.after(() => controller.abort());
    const pending = deferred(), client = new EventEmitter(); let lists = 0, seeded = 0, lookups = 0;
    const guild = { id: 'guild', available: true, client, roles: { cache: new Collection([
        ['cc-role', { id: 'cc-role', editable: true, managed: false }]
    ]) } };
    const member = { id: '1', guild, user: { id: '1', username: 'example', bot: false },
        nickname: null, roles: { cache: new Collection() }, communicationDisabledUntilTimestamp: null };
    guild.members = { cache: new Collection([['1', member]]), me: { permissions: { has: () => true } },
        _add: () => member, fetch: () => assert.fail('Unexpected gateway member fetch') };
    client.guilds = { cache: new Collection([['guild', guild]]) };
    client.rest = { get: async route => {
        if (route === '/guilds/guild/members') { lists++; return pending.promise; }
        lookups++; return { primary_guild: null };
    } };
    const policy = new ServerTagRoleManager({ client, guildId: 'guild', roleId: 'cc-role', signal: controller.signal, spacingMs: 0 });
    exits.initializeTimeoutTracking(client, { guildId: 'guild', shutdownSignal: controller.signal });
    const memberHistory = { seedMembers: members => { seeded++; assert.equal(members.has('1'), true); return { joined: [], left: [] }; } };
    const state = { get: () => null, set() {} };
    const store = new ScoutRosterStore({ db: { query: async sql => {
        assert.match(sql.trim(), /^SELECT/); return [[]];
    } } });
    store.schemaReady = true; store.hasSeededGuild = async () => true;
    const tasks = [client.listeners(Events.ClientReady)[0](), catchUpMembers(guild, { memberHistory }, { joined: new SavedQueue(state, 'joined'), left: new SavedQueue(state, 'left') }), policy.sweep({ startup: true }),
        store.seedCurrentGuildMembers(guild, 'guild-role', { signal: controller.signal })];
    await nextTurn(); assert.equal(lists, 1);
    pending.resolve([{ user: { id: '1', primary_guild: null } }]);
    await Promise.all(tasks);
    assert.equal(lists, 1); assert.equal(seeded, 1); assert.equal(policy.states.get('1').enabled, false);
    // The roster page already said "no tag", so no per-user lookup was needed.
    assert.equal(lookups, 0);
});
