// Checks that /scout hides reports about this guild's current Guild Members.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Scout = require('../commands/scout.js');
const { ScoutRosterStore } = require('../features/pvp-scouting/ScoutRosterStore.js');

const GUILD = '100000000000000001';

function report(id, ign) {
    return { message_id: id, root_message_id: id, channel_id: 'gold-channel', server: 'gold',
        created_at: new Date('2026-11-01T12:00:00Z'), author_id: 'reporter', author_username: 'Reporter',
        opponent_ign: ign, classification: 'scout', review_status: 'confirmed',
        team_text: '- Charizard: Roost', attachments: [], ocrResults: [] };
}

function fixture(hidden = ['poppachav']) {
    const rows = [report('1', 'Poppachav'), report('2', 'Opponent')];
    const searches = [];
    const store = { dataRevision: 0, channelId: 'gold-channel',
        async searchRootsAndSources(ign) {
            searches.push(ign);
            const roots = rows.filter(row => ign === null || row.opponent_ign.toLowerCase() === ign);
            return { roots, sources: roots };
        },
        async publicReportCount(ign) { return rows.filter(row => row.opponent_ign.toLowerCase() === ign).length; },
        cachedAutocomplete: () => rows.map(row => row.opponent_ign),
        async autocomplete(term) { return rows.map(row => row.opponent_ign).filter(name => name.toLowerCase().startsWith(term.toLowerCase())); }
    };
    const keys = new Set(hidden);
    const rosterStore = { async currentMemberIgns(guildId) { assert.equal(guildId, GUILD); return keys; },
        cachedCurrentMemberIgns: guildId => guildId === GUILD ? keys : null };
    return { searches, command: new Scout({ pvpScoutStore: store, scoutServer: 'gold', guildId: GUILD, scoutRosterStore: rosterStore }) };
}

test('the current member list holds current members only, with their IGN aliases', async () => {
    const store = new ScoutRosterStore({ guildId: GUILD, db: { async query(sql, params) {
        assert.match(sql, /FROM guild_members/u);
        assert.deepEqual(params, [GUILD]);
        return [[
            { discord_id: '1', username: 'popp', global_name: null, server_nickname: 'Poppachav (Lord)', status: 'current' },
            { discord_id: '2', username: 'pair', global_name: 'First / Second', server_nickname: null, status: 'current' },
            { discord_id: '3', username: 'former', global_name: null, server_nickname: 'LeftGuild', status: 'former' }
        ]];
    } } });
    store.schemaReady = true;
    assert.equal(store.cachedCurrentMemberIgns(GUILD), null);
    const keys = await store.currentMemberIgns(GUILD);
    for (const name of ['poppachav', 'first', 'second']) assert.ok(keys.has(name), name);
    assert.ok(!keys.has('leftguild'));
    assert.equal(await store.currentMemberIgns(GUILD), keys);
    assert.equal(store.cachedCurrentMemberIgns(GUILD), keys);
    assert.equal(store.cachedCurrentMemberIgns('200000000000000001'), null);
});

test('a lookup of a current member shows no reports and explains why', async () => {
    const { command, searches } = fixture();
    assert.deepEqual(await command.loadResults('Poppachav'), []);
    assert.deepEqual(searches, []);
    assert.deepEqual(await command.reportCounts('Poppachav'), { gold: 0, silver: 0 });
    const embed = (await command.teamsPayload('Poppachav', 'owner')).embeds[0].toJSON();
    assert.match(embed.description, /^\*\*Poppachav\*\* is a current Crow Control member\. Scout reports about current members are not shown in this server\.$/u);
});

test('searches across all opponents leave out current members', async () => {
    const { command } = fixture();
    assert.deepEqual((await command.loadResults(null)).map(item => item.root.opponent_ign), ['Opponent']);
    assert.equal((await command.loadResults('Opponent')).length, 1);
});

test('suggestions and shortened IGNs never point to a current member', async () => {
    const { command } = fixture();
    assert.deepEqual(command.cachedSuggestions('gold').map(choice => choice.name), ['Opponent']);
    assert.equal(await command.resolveSearchIgn('Popp'), 'Popp');
    assert.equal(await command.resolveSearchIgn('Opp'), 'Opponent');
});

test('a failed member list read uses the last loaded list', async t => {
    t.mock.method(console, 'warn', () => {});
    assert.equal((await fixture([]).command.loadResults('Poppachav')).length, 1);
    const { command } = fixture();
    const cached = command.rosterStore.cachedCurrentMemberIgns;
    command.rosterStore = { async currentMemberIgns() { throw new Error('Database unavailable'); }, cachedCurrentMemberIgns: cached };
    assert.deepEqual(await command.loadResults('Poppachav'), []);
    command.rosterStore.cachedCurrentMemberIgns = () => null;
    assert.equal((await command.loadResults('Poppachav')).length, 1);
    assert.equal(console.warn.mock.callCount(), 2);
});
