const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    GIVEAWAY_ACTIVE,
    GIVEAWAY_ENDED,
    buildGiveawayListEmbeds,
    createGiveawayStore,
    endGiveaway,
    giveawayEndedWithinRerollWindow,
    handleGiveawayButton,
    mergeGiveawaySyncState,
    parseGiveawayEndTime,
    startGiveawayLoop,
    wakeGiveawayLoop
} = require('../events/giveaways.js');
const Giveaways = require('../commands/giveaways.js');
const { ChannelType, DiscordAPIError, MessageFlags, embedLength } = require('discord.js');

function tempDataFile() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-giveaways-'));
    return path.join(directory, 'giveaways.json');
}

function giveaway(overrides = {}) {
    return {
        giveaway_id: 'giveaway-1',
        guild_id: 'guild-1',
        channel_id: 'channel-1',
        message_id: null,
        prize: 'Prize',
        winners_total: 1,
        status: GIVEAWAY_ACTIVE,
        starts_at: '2026-08-18T00:00:00.000Z',
        ends_at: '2026-08-18T01:00:00.000Z',
        ended_at: null,
        winner_user_ids: [],
        ...overrides
    };
}

// Every entrant is still in the server, whose channels cannot be reached.
function emptyClient() {
    return {
        guilds: { cache: { get: () => ({ roles: { cache: new Map() }, members: { fetch: async ({ user }) => ({ id: user }) } }) } },
        channels: {
            cache: { get: () => null },
            fetch: async () => null
        }
    };
}

function lifecycleStore(initialGiveaway, { entries = [], draws = [] } = {}) {
    let current = { ...initialGiveaway };
    const savedDraws = [...draws];
    return {
        savedDraws,
        // A JSON-only store claims locally, as GiveawayStore does without MySQL.
        async claimEnd() {
            return { shared: false, token: null };
        },
        async releaseEndClaim() {},
        async getGiveaway() {
            return { ...current };
        },
        async listEntries() {
            return entries.map(entry => ({ ...entry }));
        },
        async listDraws() {
            return savedDraws.map(draw => ({ ...draw }));
        },
        async saveDraw(_, draw) {
            savedDraws.push({ ...draw });
            return { ...draw };
        },
        async updateGiveaway(_, updates) {
            current = { ...current, ...updates };
            return { ...current };
        }
    };
}

test('concurrent end attempts create one draw and keep the same winners', async () => {
    const initial = giveaway();
    const store = lifecycleStore(initial, {
        entries: [
            { giveaway_id: initial.giveaway_id, user_id: 'user-1', joined_at: initial.starts_at, left_at: null },
            { giveaway_id: initial.giveaway_id, user_id: 'user-2', joined_at: initial.starts_at, left_at: null }
        ]
    });
    const config = { giveawayStore: store };

    const [first, second] = await Promise.all([
        endGiveaway(emptyClient(), config, initial, { drawType: 'end' }),
        endGiveaway(emptyClient(), config, initial, { drawType: 'end' })
    ]);

    assert.equal(store.savedDraws.length, 1);
    assert.equal(first[0].status, GIVEAWAY_ENDED);
    assert.equal(second[0].status, GIVEAWAY_ENDED);
    assert.deepEqual(first[1], second[1]);
});

test('an unfinished end draw is resumed instead of selecting a second winner', async () => {
    const initial = giveaway();
    const previousDraw = {
        draw_id: 'giveaway-1:end:previous',
        giveaway_id: initial.giveaway_id,
        draw_type: 'end',
        drawn_at: '2026-08-18T01:00:00.000Z',
        winner_user_ids: ['user-2']
    };
    const store = lifecycleStore(initial, { draws: [previousDraw] });

    const [ended, winnerIds] = await endGiveaway(emptyClient(), { giveawayStore: store }, initial, {
        drawType: 'end'
    });

    assert.equal(store.savedDraws.length, 1);
    assert.equal(ended.status, GIVEAWAY_ENDED);
    assert.deepEqual(winnerIds, ['user-2']);
});

test('a recovered end draw with 25 winners congratulates and pings them all in one message', async () => {
    const initial = giveaway({ message_id: null });
    const ids = Array.from({ length: 25 }, (_, index) => String(100000000000000000n + BigInt(index)));
    const saved = { giveaway_id: initial.giveaway_id, draw_id: `${initial.giveaway_id}:end`, draw_type: 'end',
        drawn_at: initial.ends_at, winner_user_ids: ids };
    const store = lifecycleStore(initial, { draws: [saved] });
    const delivered = [];
    const channel = { messages: { async fetch() { return null; } }, async send(payload) { delivered.push(payload); return { id: 'announcement' }; } };
    const client = { channels: { cache: { get: () => channel }, async fetch() { return channel; } } };
    const [ended, winners] = await endGiveaway(client, { giveawayStore: store }, initial, { drawType: 'end' });
    assert.equal(ended.end_announcement_pending, false);
    assert.deepEqual(winners, ids);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].content, /- \*\*Congratulations\*\* <@/);
    assert.deepEqual(delivered[0].allowedMentions, { parse: [], users: ids, roles: [], repliedUser: false });
});

test('a stale Join button cannot add an entry after the giveaway has ended', async () => {
    const ended = giveaway({
        status: GIVEAWAY_ENDED,
        ended_at: '2026-08-18T01:00:00.000Z',
        winner_user_ids: ['user-1']
    });
    let savedEntries = 0;
    const store = {
        async getByMessageId() {
            // Discord can still deliver a click from the old, visible button.
            return [ended.giveaway_id, { ...giveaway(), message_id: 'message-1' }];
        },
        async getGiveaway() {
            return { ...ended };
        },
        async saveEntry() {
            savedEntries += 1;
        }
    };
    const replies = [];
    const interaction = {
        customId: 'ww_giveaway:join_leave',
        user: { id: 'user-2', bot: false },
        message: { id: 'message-1' },
        member: { id: 'user-2', roles: { cache: { some: () => false } } },
        deferReply: async () => {},
        editReply: async content => replies.push(content)
    };

    await handleGiveawayButton(interaction, { giveawayStore: store });

    assert.equal(savedEntries, 0);
    assert.deepEqual(replies, ['This giveaway is no longer active.']);
});

test('a Join button completes its deferred ephemeral reply without a follow-up', async () => {
    const active = giveaway({ ends_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() });
    let savedEntry;
    const store = {
        async getByMessageId() { return [active.giveaway_id, active]; },
        async getGiveaway() { return active; },
        async getEntry() { return null; },
        async saveEntry(_giveawayId, _userId, entry) { savedEntry = entry; }
    };
    const replies = [];
    const interaction = {
        customId: 'cc_giveaway:join_leave',
        user: { id: 'user-2', bot: false },
        message: { id: 'message-1' },
        member: { id: 'user-2', roles: { cache: { some: () => false } } },
        client: emptyClient(),
        deferReply: async () => {},
        editReply: async payload => replies.push(payload),
        followUp: async () => assert.fail('deferred reply must be edited')
    };

    await handleGiveawayButton(interaction, { giveawayStore: store });

    assert.equal(savedEntry.user_id, 'user-2');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].embeds.length, 1);
});

test('a stale active JSON fallback cannot reopen an ended MySQL giveaway', () => {
    const local = giveaway({ status: GIVEAWAY_ACTIVE });
    const remote = giveaway({
        status: GIVEAWAY_ENDED,
        ended_at: '2026-08-18T01:00:00.000Z',
        winner_user_ids: ['user-1']
    });

    assert.deepEqual(mergeGiveawaySyncState(local, remote), remote);
});

test('a terminal fallback update can still close an active MySQL giveaway', () => {
    const local = giveaway({
        status: GIVEAWAY_ENDED,
        ended_at: '2026-08-18T01:00:00.000Z',
        winner_user_ids: ['user-2']
    });
    const remote = giveaway({ status: GIVEAWAY_ACTIVE });

    assert.deepEqual(mergeGiveawaySyncState(local, remote), local);
});

class MirrorDb {
    constructor(records) {
        this.records = records;
        this.fail = false;
    }

    async query(sql, params = []) {
        if (this.fail) throw Object.assign(new Error('database unavailable'), { code: 'ECONNRESET' });
        const normalized = String(sql).replace(/\s+/g, ' ').trim().toLowerCase();
        if (normalized.startsWith('select giveaway_json from giveaways')) {
            return [this.records.giveaways.map(record => ({ giveaway_json: JSON.stringify(record) }))];
        }
        if (normalized.startsWith('select entry_json from giveaway_entries')) {
            const giveawayId = String(params[0]);
            return [(this.records.entries[giveawayId] || []).map(record => ({ entry_json: JSON.stringify(record) }))];
        }
        if (normalized.startsWith('select draw_json from giveaway_draws')) {
            const giveawayId = String(params[0]);
            return [(this.records.draws[giveawayId] || []).map(record => ({ draw_json: JSON.stringify(record) }))];
        }
        throw new Error(`Unexpected SQL: ${normalized}`);
    }
}

test('the recovery mirror keeps active and recent giveaway entries and draws available during an outage', async () => {
    const active = giveaway({ giveaway_id: 'active' });
    const recent = giveaway({
        giveaway_id: 'recent',
        status: GIVEAWAY_ENDED,
        ended_at: new Date().toISOString(),
        winner_user_ids: ['user-2']
    });
    const old = giveaway({
        giveaway_id: 'old',
        status: GIVEAWAY_ENDED,
        ended_at: '2026-08-01T00:00:00.000Z',
        winner_user_ids: ['user-3']
    });
    const db = new MirrorDb({
        giveaways: [active, recent, old],
        entries: {
            active: [{ giveaway_id: 'active', user_id: 'user-1', joined_at: active.starts_at, left_at: null }],
            recent: [{ giveaway_id: 'recent', user_id: 'user-2', joined_at: recent.starts_at, left_at: null }],
            old: [{ giveaway_id: 'old', user_id: 'user-3', joined_at: old.starts_at, left_at: null }]
        },
        draws: {
            active: [],
            recent: [{ draw_id: 'recent:end', giveaway_id: 'recent', draw_type: 'end', drawn_at: recent.ended_at, winner_user_ids: ['user-2'] }],
            old: [{ draw_id: 'old:end', giveaway_id: 'old', draw_type: 'end', drawn_at: old.ended_at, winner_user_ids: ['user-3'] }]
        }
    });
    const file = tempDataFile();
    const savedEnvironment = {
        DB_HOST: process.env.DB_HOST,
        DB_USER: process.env.DB_USER,
        DB_NAME: process.env.DB_NAME
    };
    process.env.DB_HOST = 'localhost';
    process.env.DB_USER = 'bot';
    process.env.DB_NAME = 'cc_bot';

    try {
        const store = createGiveawayStore({ db, dataFile: file });
        await store.restore();

        const mirror = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.deepEqual(Object.keys(mirror.giveaways).sort(), ['active', 'old', 'recent']);
        assert.deepEqual(Object.keys(mirror.entries).sort(), ['active', 'recent']);
        assert.deepEqual(Object.keys(mirror.draws).sort(), ['recent:end']);

        db.fail = true;
        assert.deepEqual((await store.listEntries('active', { activeOnly: true })).map(entry => entry.user_id), ['user-1']);
        assert.deepEqual((await store.listDraws('recent')).map(draw => draw.draw_id), ['recent:end']);
    } finally {
        for (const [key, value] of Object.entries(savedEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});

test('rerolls are allowed for exactly 7 days after a giveaway ended', () => {
    const now = new Date('2026-08-18T01:00:00.000Z');
    for (const [endedAt, allowed] of [
        ['2026-08-15T00:00:00.000Z', true],
        ['2026-08-11T01:00:00.000Z', true],
        ['2026-08-11T00:59:59.999Z', false]
    ]) {
        assert.equal(giveawayEndedWithinRerollWindow(giveaway({ status: GIVEAWAY_ENDED, ended_at: endedAt }), now), allowed, endedAt);
    }
});

test('reroll access remains compatible with legacy timestamps and hides pending initial announcements', () => {
    const now = new Date('2026-11-01T12:00:00Z');
    const ended = giveaway({ status: GIVEAWAY_ENDED, ended_at: '2026-10-31T12:00:00Z' });
    assert.equal(giveawayEndedWithinRerollWindow(ended, now), true);
    assert.equal(giveawayEndedWithinRerollWindow({ ...ended, ended_at: null, ends_at: ended.ended_at }, now), true);
    assert.equal(giveawayEndedWithinRerollWindow({ ...ended, end_announced_at: 'invalid' }, now), true);
    assert.equal(giveawayEndedWithinRerollWindow({ ...ended, end_announcement_pending: true }, now), false);
    assert.equal(giveawayEndedWithinRerollWindow({ ...ended, status: GIVEAWAY_ACTIVE }, now), false);
});

test('expired giveaway clicks stop before changing entries and log briefly', async () => {
    let reads = 0;
    const originalInfo = console.info;
    const logs = [];
    console.info = message => logs.push(message);
    try {
        await handleGiveawayButton({
            customId: 'cc_giveaway:join_leave',
            user: { bot: false },
            message: { id: 'message-1' },
            deferReply: async () => { throw Object.assign(new Error('Unknown interaction'), { code: 10062 }); }
        }, { giveawayStore: { async getByMessageId() { reads++; } } });
    } finally {
        console.info = originalInfo;
    }
    assert.equal(reads, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /expired/i);
});

test('pin option is between thumbnail and ping_roles and defaults to No in create', () => {
    const command = new Giveaways({ giveawayStore: {} });
    const create = command.data.toJSON().options.find(option => option.name === 'create');
    const names = create.options.map(option => option.name);
    assert.deepEqual(names.slice(names.indexOf('thumbnail'), names.indexOf('ping_roles') + 1),
        ['thumbnail', 'pin_giveaway', 'ping_roles']);
    const pin = create.options.find(option => option.name === 'pin_giveaway');
    assert.deepEqual(pin.choices.map(choice => [choice.name, choice.value]), [['Yes', 'yes'], ['No', 'no']]);
    assert.equal(pin.required, false);
});

test('create pins only when Yes is selected and reports a pin permission failure', async () => {
    for (const choice of [null, 'yes']) {
        let record;
        let pinCalls = 0;
        const followUps = [];
        const store = {
            async createGiveaway(value) { record = { ...value }; return record; },
            async updateGiveaway(_id, changes) { record = { ...record, ...changes }; return record; },
            async listEntries() { return []; }
        };
        const command = new Giveaways({ giveawayStore: store });
        const message = {
            id: 'message-1', url: 'https://discord.com/channels/1/2/3',
            async pin() { pinCalls++; throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); }
        };
        const interaction = {
            client: {},
            channelId: 'channel-1', guildId: 'guild-1',
            channel: { type: ChannelType.GuildText, send() {} },
            user: { id: 'user-1', username: 'Host', toString: () => '<@user-1>' },
            deferred: false, replied: false,
            options: {
                getInteger: () => 1,
                getString: name => ({ duration: '1h', prize: 'Prize', pin_giveaway: choice })[name] ?? null,
                getAttachment: () => null
            },
            async deferReply() { this.deferred = true; },
            async editReply() {},
            async fetchReply() { return message; },
            async followUp(payload) { followUps.push(payload); }
        };
        const originalWarn = console.warn;
        console.warn = () => {};
        try { await command.create(interaction); }
        finally { console.warn = originalWarn; }
        assert.equal(record.pin_giveaway, choice === 'yes');
        assert.equal(pinCalls, choice === 'yes' ? 1 : 0);
        assert.equal(followUps.length, 1);
        assert.equal(/could not be pinned\. Check that the bot has the Pin Messages permission/.test(followUps[0].content), choice === 'yes');
        assert.doesNotMatch(followUps[0].content, /Manage Messages|\bI\b/);
    }
});

test('a shared MySQL end claim is atomic and released only with its token', async () => {
    let owner = null;
    const db = {
        async query(sql, params, retries) {
            const normalized = String(sql).replace(/\s+/g, ' ').trim().toUpperCase();
            if (normalized.startsWith('UPDATE GIVEAWAYS SET END_LEASE_TOKEN = NULL')) {
                assert.equal(retries, 1);
                if (owner === params[1]) { owner = null; return [{ affectedRows: 1 }]; }
                return [{ affectedRows: 0 }];
            }
            if (normalized.startsWith('UPDATE GIVEAWAYS SET END_LEASE_TOKEN = ?')) {
                assert.equal(retries, 0);
                assert.match(normalized, /END_LEASE_EXPIRES_AT IS NULL OR END_LEASE_EXPIRES_AT <= UTC_TIMESTAMP/);
                if (owner) return [{ affectedRows: 0 }];
                owner = params[0];
                return [{ affectedRows: 1 }];
            }
            throw new Error(`Unexpected SQL: ${normalized}`);
        }
    };
    const makeStore = () => {
        const store = createGiveawayStore({ db, storageMode: 'mysql', dataFile: tempDataFile() });
        store.canUseMysql = () => true;
        return store;
    };
    const first = makeStore();
    const second = makeStore();
    const firstClaim = await first.claimEnd('giveaway-1');
    assert.ok(firstClaim?.shared);
    assert.equal(await second.claimEnd('giveaway-1'), null);
    await second.releaseEndClaim('giveaway-1', { shared: true, token: 'wrong-token' });
    assert.equal(await second.claimEnd('giveaway-1'), null);
    await first.releaseEndClaim('giveaway-1', firstClaim);
    assert.ok((await second.claimEnd('giveaway-1'))?.shared);
});

test('an uncertain end draw keeps its shared claim until expiry', async () => {
    let releases = 0;
    let strictWrite = false;
    const initial = giveaway();
    const store = {
        async claimEnd() { return { shared: true, token: 'claimed' }; },
        async renewEndClaim() { return true; },
        async releaseEndClaim() { releases++; },
        async getGiveaway() { return initial; },
        async listDraws() { return []; },
        async listEntries() { return []; },
        async saveDraw(_id, _draw, options) {
            strictWrite = options.requireMysql;
            throw Object.assign(new Error('connection lost while saving draw'), { code: 'ECONNRESET' });
        }
    };
    await assert.rejects(endGiveaway(emptyClient(), { giveawayStore: store }, initial, { drawType: 'end' }),
        { code: 'ECONNRESET' });
    assert.equal(strictWrite, true);
    assert.equal(releases, 0);
});

test('a failed read releases the shared claim because no draw write was attempted', async () => {
    let releases = 0;
    const initial = giveaway();
    const store = {
        async claimEnd() { return { shared: true, token: 'claimed' }; },
        async releaseEndClaim() { releases++; },
        async getGiveaway(_id, options) {
            assert.equal(options.requireMysql, true);
            throw Object.assign(new Error('connection lost while reading'), { code: 'ECONNRESET' });
        }
    };
    await assert.rejects(endGiveaway(emptyClient(), { giveawayStore: store }, initial, { drawType: 'end' }),
        { code: 'ECONNRESET' });
    assert.equal(releases, 1);
});

test('a shared end does not announce a draw without a saved giveaway state', async () => {
    let releases = 0;
    const initial = giveaway();
    const store = {
        async claimEnd() { return { shared: true, token: 'claimed' }; },
        async renewEndClaim() { return true; },
        async releaseEndClaim() { releases++; },
        async getGiveaway() { return initial; },
        async listDraws() { return []; },
        async listEntries() { return []; },
        async saveDraw(_id, draw) { return draw; },
        async updateGiveaway() { return null; }
    };
    await assert.rejects(endGiveaway(emptyClient(), { giveawayStore: store }, initial, { drawType: 'end' }),
        /disappeared before its end was saved/);
    assert.equal(releases, 0);
});

test('a shared end refuses cached giveaway, entry, and draw reads after MySQL fails', async () => {
    const db = {
        async query() { throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }); }
    };
    const store = createGiveawayStore({ db, storageMode: 'mysql', dataFile: tempDataFile() });
    store.canUseMysql = () => true;
    store.cacheGiveaway(giveaway());
    store.cacheEntry({ giveaway_id: 'giveaway-1', user_id: 'user-1', joined_at: giveaway().starts_at, left_at: null });
    store.cacheDraw({ draw_id: 'draw-1', giveaway_id: 'giveaway-1', draw_type: 'end' });
    await assert.rejects(store.getGiveaway('giveaway-1', { requireMysql: true }), { code: 'ECONNRESET' });
    await assert.rejects(store.listEntries('giveaway-1', { activeOnly: true, requireMysql: true }), { code: 'ECONNRESET' });
    await assert.rejects(store.listDraws('giveaway-1', { requireMysql: true }), { code: 'ECONNRESET' });
});

test('giveaway scheduler wakes at the next end and on explicit changes', async () => {
    const client = {};
    const calls = [];
    let resolveSecond;
    const second = new Promise(resolve => { resolveSecond = resolve; });
    const store = {
        async syncPending() {},
        async listDueGiveaways() {
            calls.push(Date.now());
            if (calls.length === 2) resolveSecond();
            return [];
        },
        async nextDueAt() {
            return calls.length === 1 ? new Date(calls[0] + 80) : null;
        }
    };
    try {
        startGiveawayLoop(client, { giveawayStore: store });
        await Promise.race([second, new Promise((_, reject) => setTimeout(() => reject(new Error('scheduler did not wake')), 1000))]);
        assert.ok(calls[1] - calls[0] < 500);
        wakeGiveawayLoop(client);
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.ok(calls.length >= 3);
    } finally {
        client.giveawayLoop?.stop();
    }
});

test('a giveaway ends on time although the clock of MySQL is slightly behind', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 24) });
    const client = {};
    t.after(() => client.giveawayLoop?.stop());
    const endsAt = Date.now() + 10_000;
    const sweeps = [];
    const store = {
        async syncPending() {},
        // MySQL reaches the end 0.1 seconds after the bot does.
        async listDueGiveaways() { sweeps.push(Date.now() - endsAt); return []; },
        async nextDueAt() { return Date.now() - endsAt < 100 ? new Date(endsAt) : null; }
    };
    startGiveawayLoop(client, { giveawayStore: store });
    for (let second = 0; second < 15; second += 1) {
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(1000);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sweeps.map(late => Math.round(late / 1000)), [-10, 0, 2]);
});

test('the scheduler logs a deferred finalization once and clears it after another host delivers', async t => {
    const warnings = [], logs = [];
    t.mock.method(console, 'warn', message => warnings.push(message));
    t.mock.method(console, 'log', message => logs.push(message));
    let current = giveaway({ giveaway_id: 'deferred-delivery', status: GIVEAWAY_ENDED,
        ended_at: '2026-08-18T01:00:00.000Z', end_announcement_pending: true });
    let sweepDone;
    const store = {
        async syncPending() {},
        async listDueGiveaways() { return current.end_announcement_pending ? [{ ...current }] : []; },
        async getGiveaway() { return { ...current }; },
        canUseMysql() { return true; },
        // Another host holds the end claim for the whole first sweep.
        async claimEnd() { return null; },
        async nextDueAt() { sweepDone(); return null; }
    };
    const sweep = () => new Promise(resolve => { sweepDone = resolve; });
    const client = {};
    t.after(() => client.giveawayLoop?.stop());
    let finished = sweep();
    startGiveawayLoop(client, { giveawayStore: store });
    await finished;
    finished = sweep();
    wakeGiveawayLoop(client);
    await finished;
    assert.deepEqual(warnings, ['[CC LOG] Giveaway deferred-delivery winner announcement is pending '
        + '(Another host is finishing this giveaway). Delivery will retry automatically.']);
    current = { ...current, end_announcement_pending: false, end_announced_at: '2026-08-18T01:01:00.000Z' };
    finished = sweep();
    wakeGiveawayLoop(client);
    await finished;
    assert.deepEqual(logs, ['[CC LOG] Giveaway deferred-delivery winner announcement delivered.']);
    assert.equal(warnings.length, 1);
});

test('a giveaway whose posted reply cannot be read back is deleted and loses its Enter button', async t => {
    t.mock.method(console, 'error', () => {});
    let record;
    const edits = [];
    const store = {
        async createGiveaway(value) { record = { ...value }; return record; },
        async updateGiveaway(_id, changes) { record = { ...record, ...changes }; return record; },
        async listEntries() { return []; }
    };
    const command = new Giveaways({ giveawayStore: store });
    await command.create({
        client: {}, channelId: 'channel-1', guildId: 'guild-1',
        channel: { type: ChannelType.GuildText, send() {} },
        user: { id: 'user-1', username: 'Host', toString: () => '<@user-1>' },
        deferred: false, replied: false,
        options: {
            getInteger: () => 1,
            getString: name => ({ duration: '1h', prize: 'Prize' })[name] ?? null,
            getAttachment: () => null
        },
        async deferReply() { this.deferred = true; },
        async editReply(payload) { edits.push(payload); },
        async fetchReply() { throw new DiscordAPIError({ code: 10008, message: 'Unknown Message' }, 10008, 404, 'GET', 'https://discord.com/api/v10/webhooks/1/token/messages/@original', {}); },
        async deleteReply() { edits.push('deleted'); },
        async followUp(payload) { edits.push(payload); }
    });
    assert.equal(record.status, 'deleted');
    assert.ok(record.deleted_at);
    assert.equal(edits.length, 3);
    assert.equal(edits[0].components[0].toJSON().components[0].custom_id, 'cc_giveaway:join_leave');
    assert.equal(edits[1], 'deleted', 'the giveaway reply, which pinged nobody, is removed');
    assert.deepEqual(edits[2], { content: 'Discord returned an error while creating the giveaway.',
        flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
});

test('safe giveaway SQL retries once, while end claims do not', async () => {
    const attempts = new Map();
    const db = {
        async query(sql, _params, retries = 2) {
            const key = String(sql).trim().split(/\s+/).slice(0, 3).join(' ').toUpperCase();
            for (let attempt = 0; attempt <= retries; attempt++) {
                attempts.set(key, (attempts.get(key) || 0) + 1);
                if (attempt === 0) {
                    const err = Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
                    if (retries === 0) throw err;
                    continue;
                }
                if (key === 'SELECT DRAW_JSON FROM') return [[{ draw_json: JSON.stringify({
                    draw_id: 'giveaway-1:end', giveaway_id: 'giveaway-1', draw_type: 'end', winner_user_ids: []
                }) }]];
                if (key.startsWith('SELECT')) return [[{ giveaway_json: JSON.stringify(giveaway()) }]];
                return [{ affectedRows: 1 }];
            }
        }
    };
    const store = createGiveawayStore({ db, storageMode: 'mysql', dataFile: tempDataFile() });
    store.canUseMysql = () => true;
    assert.equal((await store.mysqlGetGiveaway('giveaway-1')).giveaway_id, 'giveaway-1');
    await store.mysqlSaveGiveaway('giveaway-1', giveaway());
    await store.mysqlSaveEntry('giveaway-1', 'user-1', { joined_at: giveaway().starts_at });
    await store.mysqlSaveDraw('draw-1', { giveaway_id: 'giveaway-1', draw_type: 'reroll', drawn_at: giveaway().ends_at });
    await store.releaseEndClaim('giveaway-1', { shared: true, token: 'exact-token' });
    assert.equal(attempts.get('SELECT GIVEAWAY_JSON FROM'), 4);
    assert.equal(attempts.get('INSERT INTO GIVEAWAYS'), 2);
    assert.equal(attempts.get('INSERT INTO GIVEAWAY_ENTRIES'), 2);
    assert.equal(attempts.get('INSERT INTO GIVEAWAY_DRAWS'), 2);
    assert.equal(attempts.get('UPDATE GIVEAWAYS SET'), 2);
    await assert.rejects(store.claimEnd('giveaway-1'), { code: 'ECONNRESET' });
    assert.equal(attempts.get('UPDATE GIVEAWAYS SET'), 3);
});

test('the scheduler reports a recurring giveaway failure once and logs its recovery', async t => {
    const errors = [], logs = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));
    t.mock.method(console, 'log', (...args) => logs.push(args));
    let current = giveaway({ giveaway_id: 'broken-giveaway' });
    let sweepDone;
    const store = {
        async syncPending() {},
        async listDueGiveaways() { return [{ ...current }]; },
        async getGiveaway() { return { ...current }; },
        async claimEnd() { throw new TypeError('Cannot read properties of undefined'); },
        async nextDueAt() { sweepDone(); return null; }
    };
    const sweep = () => new Promise(resolve => { sweepDone = resolve; });
    const client = {};
    t.after(() => client.giveawayLoop?.stop());
    let finished = sweep();
    startGiveawayLoop(client, { giveawayStore: store });
    await finished;
    for (let run = 0; run < 2; run++) {
        finished = sweep();
        wakeGiveawayLoop(client);
        await finished;
    }
    assert.deepEqual(errors.map(args => args[0]), ['[CC LOG] Could not end giveaway broken-giveaway:']);
    // The next run completes: the claim is gone and the end call reads the giveaway as already finished.
    const ended = { ...current, status: GIVEAWAY_ENDED, ended_at: '2026-08-18T01:00:00.000Z', end_announcement_pending: false };
    let reads = 0;
    store.getGiveaway = async () => (++reads === 1 ? { ...current } : { ...ended });
    store.claimEnd = async () => null;
    store.canUseMysql = () => false;
    finished = sweep();
    wakeGiveawayLoop(client);
    await finished;
    assert.deepEqual(logs, [['[CC LOG] Giveaway broken-giveaway processing recovered after 3 failed attempt(s).']]);
});

// Runs the real scheduler against a fake store. sweep() waits for a pass that reaches nextDueAt;
// failedSweep() waits for a pass that fails before it.
function schedulerHarness(t, store) {
    const errors = [], logs = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));
    t.mock.method(console, 'log', (...args) => logs.push(args));
    let sweepDone = () => {};
    store.nextDueAt = async () => { sweepDone(); return null; };
    const client = {};
    t.after(() => client.giveawayLoop?.stop());
    const settle = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)); };
    const run = () => {
        if (client.giveawayLoop) wakeGiveawayLoop(client);
        else startGiveawayLoop(client, { giveawayStore: store });
    };
    const sweep = async () => {
        const done = new Promise(resolve => { sweepDone = resolve; });
        run();
        await done;
        await settle();
    };
    // Each pass starts with syncPending; wait until the woken pass has started, then let it fail.
    let passes = 0;
    const syncPending = store.syncPending;
    store.syncPending = async () => { passes++; return syncPending(); };
    const failedSweep = async () => {
        const before = passes;
        run();
        for (let tries = 0; passes === before && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 1));
        await settle();
    };
    return { errors, logs, sweep, failedSweep };
}

test('a MySQL outage while queued giveaway changes sync stays in the console and the next sweep logs recovery', async t => {
    let failure = Object.assign(new Error('Connection lost: The server closed the connection.'), { code: 'PROTOCOL_CONNECTION_LOST' });
    const store = {
        db: { isDatabaseUnavailableError: error => error?.code === 'PROTOCOL_CONNECTION_LOST' },
        async syncPending() { if (failure) throw failure; },
        async listDueGiveaways() { return []; }
    };
    const f = schedulerHarness(t, store);
    await f.failedSweep();
    await f.failedSweep();
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.logs, [['[CC LOG] Giveaway scheduler failed:', 'PROTOCOL_CONNECTION_LOST']]);
    failure = null;
    await f.sweep();
    assert.deepEqual(f.logs.at(-1), ['[CC LOG] Giveaway scheduler recovered after 2 failed attempt(s).']);
});

for (const [name, failure] of [
    ['an unexpected', new TypeError('Cannot read properties of undefined')],
    ['a deferred', new (require('../events/giveaways.js').GiveawayFinalizationDeferred)('Queued reroll synchronization could not be confirmed.')]
]) {
    test(`${name} synchronization failure alerts once per streak and logs its recovery`, async t => {
        let failing = true;
        const store = {
            db: { isDatabaseUnavailableError: () => false },
            async syncPending() { if (failing) throw failure; },
            async listDueGiveaways() { return []; }
        };
        const f = schedulerHarness(t, store);
        await f.failedSweep();
        await f.failedSweep();
        assert.deepEqual(f.errors, [['[CC LOG] Giveaway scheduler failed:', failure]]);
        failing = false;
        await f.sweep();
        assert.deepEqual(f.logs.at(-1), ['[CC LOG] Giveaway scheduler recovered after 2 failed attempt(s).']);
    });
}

test('a giveaway that is deleted or no longer due drops its failure streak without a false recovery', async t => {
    const { resolveGiveawayDeliveryAlert } = require('../events/giveaways.js');
    const current = giveaway({ giveaway_id: 'streak-giveaway' });
    let due = true;
    const store = {
        async syncPending() {},
        async listDueGiveaways() { return due ? [{ ...current }] : []; },
        async getGiveaway() { return { ...current }; },
        async claimEnd() { throw new TypeError('Cannot read properties of undefined'); }
    };
    const f = schedulerHarness(t, store);
    await f.sweep();
    await f.sweep();
    assert.equal(f.errors.length, 1);
    due = false;
    await f.sweep();
    due = true;
    await f.sweep();
    assert.equal(f.errors.length, 2, 'finishing it elsewhere ended the earlier streak');
    resolveGiveawayDeliveryAlert('streak-giveaway', { deleted: true });
    await f.sweep();
    assert.equal(f.errors.length, 3, 'deleting it ended the earlier streak');
    assert.ok(f.logs.every(args => !String(args[0]).includes('processing recovered')));
});

test('giveaway durations read full unit names, weeks, calendar months and a leading "in"', () => {
    const now = new Date('2026-01-31T12:00:00.000Z');
    const cases = [['2 days', '2026-02-02T12:00:00.000Z'], ['30 minutes', '2026-01-31T12:30:00.000Z'],
        ['5 hours', '2026-01-31T17:00:00.000Z'], ['1 min', '2026-01-31T12:01:00.000Z'], ['in 2 weeks', '2026-02-14T12:00:00.000Z'],
        ['1mo', '2026-02-28T12:00:00.000Z'], ['1d 5h 30m', '2026-02-01T17:30:00.000Z'], ['2 months and 3 days', '2026-04-03T12:00:00.000Z']];
    for (const [input, expected] of cases) assert.equal(parseGiveawayEndTime(input, { now }).toISOString(), expected, input);
    assert.throws(() => parseGiveawayEndTime('0h', { now }), { message: 'The duration must be more than zero.' });
    assert.throws(() => parseGiveawayEndTime('0.5mo', { now }), /whole months/u);
    assert.throws(() => parseGiveawayEndTime('9000y', { now }), /supported date range/u);
    assert.throws(() => parseGiveawayEndTime('', { now }), { message: 'Duration is required.' });
});

test('giveaway datetimes without an offset are UTC whatever the host timezone is, and other text is refused', () => {
    const previous = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
    try {
        assert.equal(new Date(2026, 6, 1).getTimezoneOffset(), -540, 'the check runs in a non-UTC zone');
        const now = new Date('2026-01-31T12:00:00.000Z');
        for (const [input, expected] of [['2026-07-01 18:30', '2026-07-01T18:30:00.000Z'],
            ['2026-07-01T18:30', '2026-07-01T18:30:00.000Z'], ['2026-07-01 18:30 UTC', '2026-07-01T18:30:00.000Z'],
            ['2026-07-01 18:30utc', '2026-07-01T18:30:00.000Z'], ['2026-07-01T18:30:00Z', '2026-07-01T18:30:00.000Z'],
            ['2026-07-01 20:30+02:00', '2026-07-01T18:30:00.000Z'], ['2026-07-01 13:30-0500', '2026-07-01T18:30:00.000Z'],
            ['2026-07-01 18:30:15.5', '2026-07-01T18:30:15.500Z'], ['2026-07-01', '2026-07-01T00:00:00.000Z']]) {
            assert.equal(parseGiveawayEndTime(input, { now }).toISOString(), expected, input);
        }
        const formatError = { message: 'Use a relative time like `5h 30m`, `2w` or `1mo`, or a datetime like `2026-07-01 18:30`.' };
        for (const input of ['May 5', 'tomorrow', '07/01/2026 18:30', '2026-02-30 10:00', '2026-07-01 24:00',
            '2026-07-01 18:60', '2026-07-01 18:30 PST', '2026-07-01 18:30+24:00', 'July 1, 2026 18:30', '2026-7-1 18:30']) {
            assert.throws(() => parseGiveawayEndTime(input, { now }), formatError, input);
        }
        assert.throws(() => parseGiveawayEndTime('2025-12-31 23:59', { now }), { message: 'Giveaway end time must be in the future.' });
    } finally {
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
    }
});

test('giveaway duration options list the accepted formats within the description limit', () => {
    const command = new Giveaways({ giveawayStore: {} });
    const options = command.data.toJSON().options;
    const duration = name => options.find(option => option.name === name).options.find(option => option.name === 'duration');
    assert.equal(duration('create').description, "Enter a relative time ('24h', '1d 5h 30m', '2w', '1mo') or a UTC datetime (2026-07-01 18:30).");
    assert.equal(duration('edit').description, "New duration: relative time ('24h', '1d 5h 30m', '2w', '1mo') or a UTC datetime (2026-07-01 18:30).");
    for (const name of ['create', 'edit']) assert.ok(duration(name).description.length <= 100);
});

test('a page of the giveaway list fits into one embed, also with the longest prizes', () => {
    const list = prize => buildGiveawayListEmbeds(Array.from({ length: 12 }, (_, index) => giveaway({ giveaway_id: `g${index}`, prize,
        guild_id: '1180559473501290688', channel_id: '1180559473501290688', message_id: '1180559473501290688', host_text: 'A host name of forty characters or so...' })), GIVEAWAY_ACTIVE);
    for (const length of [10, 60, 130, 512]) {
        const prize = 'P'.repeat(length), pages = list(prize).map(embed => embed.toJSON());
        assert.deepEqual(pages.map(page => page.fields.length), [10, 2]);
        for (const page of pages) assert.ok(embedLength(page) <= 6000, `${length}: ${embedLength(page)}`);
        assert.equal(pages[0].fields[0].value.includes(prize), length <= 60, 'a prize is only shortened when the page would be too long');
        assert.match(pages[0].fields[0].value, /\*\*Prize:\*\* P{10}/u);
    }
    // An emoji has two halves, and Discord knows no half ones.
    for (const start of ['', 'P']) {
        for (const page of list(start + '🎁'.repeat(250)).map(embed => embed.toJSON())) {
            for (const field of page.fields) assert.ok(field.name.isWellFormed() && field.value.isWellFormed(), field.name);
        }
    }
});
