// Checks shared scouting grants, staff routing, and report origin labels.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ScoutServerRegistry } = require('../features/pvp-scouting/ScoutServerRegistry.js');
const { archiveTables } = require('../features/pvp-scouting/ScoutDatabase.js');
const { provisioningSql } = require('../scripts/provision_revenant_scouting.js');
const { buildScoutEmbed } = require('../commands/scout.js');
const ScoutReview = require('../commands/scout-review.js');
const ScoutSettings = require('../commands/scout-settings.js');

const crow = { guildId: '100000000000000001', pvpScoutingGoldChannelID: '100000000000000002',
    pvpScoutingSilverChannelID: '100000000000000003' };
const revenant = { guildId: '200000000000000001', pvpScoutingChannelID: '200000000000000002' };
const config = { ...crow, revenantScoutingChannelID: revenant.pvpScoutingChannelID };

test('provisioning grants Revenant only published reads and access to its own archive', () => {
    const sql = provisioningSql({ database: 'crow', mysqlHost: 'host.example', crow, revenant });
    const grants = sql.split('\n').filter(line => line.startsWith('GRANT'));
    assert.deepEqual(grants, ["GRANT SELECT ON `crow`.`pvp_scout_shared_messages` TO 'revenant_scout'@'host.example';",
        ...archiveTables.map(table => `GRANT SELECT, INSERT, UPDATE, DELETE ON \`crow\`.\`revenant_${table}\` TO 'revenant_scout'@'host.example';`)]);
    assert.match(sql, /SQL SECURITY DEFINER VIEW.*[\s\S]*'crow_control' AS guild_origin[\s\S]*UNION ALL[\s\S]*'revenant' AS guild_origin/u);
    assert.match(sql, /root\.review_status <> 'not_scout'/u);
    assert.match(sql, /s\.guild_id = '200000000000000001'/u);
    assert.throws(() => provisioningSql({ database: 'crow', mysqlHost: '%', crow, revenant: crow }), /distinct Discord/u);
});

test('Crow Control staff routes to Revenant storage without starting a second Discord listener or monitor', async () => {
    const calls = [];
    class Ingestor {
        constructor(options) { this.channelId = options.channelId; }
        async start() { calls.push(this.channelId); }
        async stop() {}
    }
    const queries = [];
    const db = { async query(sql, params) { queries.push({ sql, params }); return [[]]; } };
    const scouts = new ScoutServerRegistry({ config, db, Ingestor });
    const external = scouts.get('revenant');
    assert.equal(scouts.forChannel(revenant.pvpScoutingChannelID), null);
    assert.equal(external.store.server, 'silver');
    assert.equal(external.ingestor.refreshMessageFeedback, undefined);
    await scouts.start();
    assert.deepEqual(calls, [crow.pvpScoutingGoldChannelID, crow.pvpScoutingSilverChannelID]);

    const commandConfig = { ...config, scoutServers: scouts };
    const review = new ScoutReview(commandConfig);
    const settings = new ScoutSettings(commandConfig);
    for (const command of [review, settings]) assert.ok(command.data.toJSON().options.find(option => option.name === 'server')
        .choices.some(choice => choice.value === 'revenant'));
    const payload = await review.scoped.get('revenant').queuePayload(0, 'staff');
    assert.match(payload.content, /Revenant Silver/u);
    assert.ok(payload.components[0].toJSON().components.some(button => button.custom_id.endsWith(':revenant')));
    assert.strictEqual(settings.reportManager.forServer('revenant').admin.store, external.store);
    assert.ok(queries.every(({ sql }) => /\brevenant_pvp_scout_/u.test(sql)));
    await scouts.stop();
});

test('both Silver guilds appear in the shared read, with a guild label on each report', async () => {
    const fixtures = [
        { message_id: '1', root_message_id: '1', channel_id: crow.pvpScoutingSilverChannelID, guild_origin: 'crow_control' },
        { message_id: '2', root_message_id: '2', channel_id: revenant.pvpScoutingChannelID, guild_origin: 'revenant' }
    ].map(row => ({ ...row, server: 'silver', opponent_ign: 'Player', created_at: '2026-01-01T00:00:00Z' }));
    const db = { async query(sql, params) {
        assert.match(sql, /\bpvp_scout_shared_messages\b/u);
        if (!params) return [[]];
        assert.deepEqual(params, ['silver', 'player']);
        return [fixtures];
    } };
    const scouts = new ScoutServerRegistry({ config, db });
    const silver = scouts.searchContexts().find(context => context.server === 'silver');
    const { roots, sources } = await silver.store.searchRootsAndSources('player');
    assert.deepEqual(roots.map(row => row.server), ['silver', 'silver']);
    assert.match(buildScoutEmbed(roots[0], [sources[0]], 0, 2).embed.toJSON().footer.text, /Crow Control/u);
    assert.match(buildScoutEmbed(roots[1], [sources[1]], 1, 2).embed.toJSON().footer.text, /Revenant/u);
});
