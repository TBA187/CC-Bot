// Checks shared scouting staff routing and report origin labels.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ScoutServerRegistry } = require('../features/pvp-scouting/ScoutServerRegistry.js');
const { buildScoutEmbed } = require('../commands/scout.js');
const ScoutReview = require('../commands/scout-review.js');
const ScoutSettings = require('../commands/scout-settings.js');

const crow = { guildId: '100000000000000001', pvpScoutingGoldChannelID: '100000000000000002',
    pvpScoutingSilverChannelID: '100000000000000003' };
const revenant = { guildId: '200000000000000001', pvpScoutingChannelID: '200000000000000002' };
const config = { ...crow, revenantScoutingChannelID: revenant.pvpScoutingChannelID };

test('Crow Control staff routes to Revenant storage without starting a second Discord listener or monitor', async () => {
    const calls = [];
    class Ingestor {
        constructor(options) { this.channelId = options.channelId; }
        async start() { calls.push(this.channelId); }
        async stop() {}
    }
    const queries = [];
    const db = { async query(sql, params) { queries.push({ sql, params }); return [[]]; } };
    const scouts = new ScoutServerRegistry({ config, db, Ingestor, handoffOcr: { async close() {} } });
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
    // Apart from its screenshot handoff table, Revenant's archive is only read here.
    await scouts.ocrHandoffReader.poll();
    assert.ok(queries.every(({ sql }) => /^\s*SELECT\b/u.test(sql) || /\bpvp_scout_ocr_handoffs\b/u.test(sql)));
    assert.ok(queries.filter(({ params }) => params).every(({ params }) => params.includes(revenant.pvpScoutingChannelID)
        && !params.includes(crow.pvpScoutingSilverChannelID)));
    await scouts.stop();
});

test('both Silver guilds appear in the shared read, with a guild label on each report', async () => {
    const fixtures = [
        { message_id: '1', root_message_id: '1', channel_id: crow.pvpScoutingSilverChannelID, guild_id: crow.guildId },
        { message_id: '2', root_message_id: '2', channel_id: revenant.pvpScoutingChannelID, guild_id: revenant.guildId }
    ].map(row => ({ ...row, server: 'silver', opponent_ign: 'Player', created_at: '2026-01-01T00:00:00Z' }));
    const db = { async query(sql, params) {
        assert.match(sql, /\bpvp_scout_messages\b/u);
        if (!params) return [[]];
        assert.match(sql, /root\.channel_id IN \(\?, \?\)/u);
        assert.deepEqual(params, [crow.pvpScoutingSilverChannelID, revenant.pvpScoutingChannelID, 'player']);
        return [fixtures];
    } };
    const scouts = new ScoutServerRegistry({ config, db });
    const silver = scouts.searchContexts().find(context => context.server === 'silver');
    const { roots, sources } = await silver.store.searchRootsAndSources('player');
    assert.deepEqual(roots.map(row => row.server), ['silver', 'silver']);
    assert.match(buildScoutEmbed(roots[0], [sources[0]], 0, 2).embed.toJSON().footer.text, /Crow Control/u);
    assert.match(buildScoutEmbed(roots[1], [sources[1]], 1, 2).embed.toJSON().footer.text, /Revenant/u);
    assert.throws(() => silver.store.db.query('UPDATE pvp_scout_messages SET is_deleted = 1'), /only be read/u);
});
