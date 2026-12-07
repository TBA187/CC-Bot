// Keeps scout statistics accurate and valid within Discord embed limits.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ButtonStyle } = require('discord.js');
const ScoutStats = require('../commands/scout-stats.js');
const { SERVERS } = require('../features/pvp-scouting/ScoutServerSettings.js');

function baseArchive(server, rows = [], contributors = []) {
    return { server, rows, contributors };
}

test('/scout-stats aggregates ratings, opponent overlap, and each archive\'s latest report', () => {
    const command = new ScoutStats({ botTimezone: 'UTC' });
    const now = Date.now();
    const stats = command.aggregate([
        baseArchive('gold', [
            { message_id: '1000000000000000001', ign_normalized: 'Opponent', opponent_ign: 'Opponent',
                rating: 321, created_at: new Date(now - 1000), screenshot_count: 2, has_team: true }
        ]),
        baseArchive('silver', [
            { message_id: '1000000000000000002', ign_normalized: 'opponent', opponent_ign: 'Opponent',
                rating: 300, created_at: new Date(now), screenshot_count: 1, has_team: true }
        ])
    ]);

    assert.equal(stats.totalReports, 2);
    assert.equal(stats.totalOpponents, 1);
    assert.equal(stats.opponentsInBoth, 1);
    assert.deepEqual(stats.ratings, { count: 2, sum: 621, min: 300, max: 321 });
    assert.equal(stats.byServer.gold.ratings.count, 1);
    assert.equal(stats.byServer.silver.ratings.count, 1);
    assert.equal(stats.latestReportsByServer.gold.message_id, '1000000000000000001');
    assert.equal(stats.latestReportsByServer.silver.message_id, '1000000000000000002');
    assert.equal(stats.byServer.gold.reportsWithTeamText, 1);
    assert.equal(Object.hasOwn(stats, 'latestReport'), false);
    assert.equal(Object.hasOwn(stats, 'reports'), false);
    assert.equal(Object.hasOwn(stats, 'allRatings'), false);
});

function contributorFixture(count) {
    return Array.from({ length: count }, (_, index) => ({
        author_id: String(482354850110373898n + BigInt(index)),
        author_username: `Contributor${index + 1}`,
        scout_count: 191 - index
    }));
}

function rankedNumbers(text) {
    return [...text.matchAll(/^\*\*(\d+)\.\*\*/gmu)].map(match => Number(match[1]));
}

const TOTAL = { kind: 'stats', scope: 'all' };
const contributorsView = (scope = 'all', page = 1) => ({ kind: 'contributors', scope, page });
const rowsOf = payload => payload.components.map(row => row.toJSON().components);

test('/scout-stats keeps the top 5 on the frontpage and lists 20 contributors per page in groups of 10', () => {
    const contributors = contributorFixture(30);
    contributors[29].author_id = null;
    contributors[29].author_username = 'A'.repeat(128);
    const command = new ScoutStats({ botTimezone: 'UTC' });
    const stats = command.aggregateScopes([baseArchive('gold', [], contributors), baseArchive('silver')]);

    const frontpage = command.render(stats, TOTAL, 'owner', 'test-token');
    const frontEmbed = frontpage.embeds[0].toJSON();
    const topContributors = frontEmbed.fields.find(field => field.name.includes('Top 5 Contributors'));
    assert.deepEqual(rankedNumbers(topContributors.value), [1, 2, 3, 4, 5]);
    assert.ok(topContributors.value.includes(`**<@${contributors[0].author_id}> (CC):**`));
    assert.ok(topContributors.value.includes(`${SERVERS.gold.markup} \x60191\x60`));
    assert.ok(topContributors.value.includes(`${SERVERS.silver.markup} \x600\x60`));
    assert.doesNotMatch(frontEmbed.description, /continued/iu);
    const contributorsTab = rowsOf(frontpage)[0][3];
    assert.equal(contributorsTab.label, 'Contributors');
    assert.equal(contributorsTab.emoji.id, '1186287184106496112');

    const contributorPage1 = command.render(stats, contributorsView(), 'owner', 'test-token');
    const page1Embed = contributorPage1.embeds[0].toJSON();
    assert.deepEqual(rankedNumbers(page1Embed.description), Array.from({ length: 10 }, (_, i) => i + 1));
    assert.deepEqual(rankedNumbers(contributorPage1.embeds[1].toJSON().description), Array.from({ length: 10 }, (_, i) => i + 11));
    assert.equal(page1Embed.footer, undefined);
    assert.equal(page1Embed.timestamp, undefined);
    assert.equal(contributorPage1.embeds[1].toJSON().title, undefined);
    assert.equal(contributorPage1.embeds[1].toJSON().footer.text, 'Crow Control + Revenant  •  Scout Statistics  •  Page 1/2');
    assert.ok(page1Embed.description.length <= 4096);
    const page1Buttons = rowsOf(contributorPage1)[2];
    assert.deepEqual(page1Buttons.map(button => button.label), ['Previous Page', 'Next Page']);
    assert.deepEqual(page1Buttons.map(button => button.emoji.name), ['⬅️', '➡️']);
    assert.ok(page1Buttons.every(button => button.style === ButtonStyle.Secondary));
    assert.equal(page1Buttons[0].disabled, true);
    assert.equal(page1Buttons[1].disabled, false);

    const contributorPage2 = command.render(stats, contributorsView('all', 2), 'owner', 'test-token');
    const page2Embed = contributorPage2.embeds[0].toJSON();
    assert.deepEqual(rankedNumbers(page2Embed.description), Array.from({ length: 10 }, (_, i) => i + 21));
    assert.equal(contributorPage2.embeds.length, 1);
    assert.equal(page2Embed.footer.text, 'Crow Control + Revenant  •  Scout Statistics  •  Page 2/2');
    const page2Buttons = rowsOf(contributorPage2)[2];
    assert.equal(page2Buttons[0].disabled, false);
    assert.equal(page2Buttons[1].disabled, true);
    const ids = rowsOf(contributorPage2).flat().map(component => component.custom_id);
    assert.equal(new Set(ids).size, ids.length);
});

function guildArchives() {
    const now = Date.now();
    const row = (id, origin, ign, rating) => ({ message_id: id, ign_normalized: ign.toLowerCase(), opponent_ign: ign,
        rating, created_at: new Date(now - Number(id) * 1000), screenshot_count: 1, has_team: true, origin });
    const contributor = (id, name, origin, count) => ({ author_id: id, author_username: name, origin, scout_count: count });
    return [
        baseArchive('gold', [row('1', 'crow_control', 'GoldFoe', 400)], [contributor('300', 'Ragequit027', 'crow_control', 1)]),
        baseArchive('silver', [row('2', 'revenant', 'SilverFoe', 300), row('3', 'crow_control', 'SilverFoe', 320)], [
            contributor('100', 'Chaosknight', 'revenant', 1),
            contributor('200', 'BothGuilds', 'revenant', 1),
            contributor('200', 'BothGuilds', 'crow_control', 1)
        ])
    ];
}

test('/scout-stats shows totals for both guilds and separate Crow Control and Revenant pages', () => {
    const command = new ScoutStats({});
    const stats = command.aggregateScopes(guildArchives());
    assert.equal(stats.all.totalReports, 3);
    assert.equal(stats.cc.totalReports, 2);
    assert.equal(stats.rvnt.totalReports, 1);
    assert.equal(stats.cc.byServer.gold.reports, 1);
    assert.equal(stats.rvnt.byServer.gold.reports, 0);
    assert.deepEqual(stats.rvnt.ratings, { count: 1, sum: 300, min: 300, max: 300 });

    const pages = [
        [TOTAL, '<:crow_control:1579297976562618388>\u2002Crow Control + Revenant  •  Scout Statistics', 'Crow Control + Revenant  •  Scout Statistics', 'Total'],
        [{ kind: 'stats', scope: 'cc' }, '<:crow_control:1579297976562618388>\u2002Crow Control  •  Scout Statistics', 'Crow Control  •  Scout Statistics', 'Crow Control'],
        [{ kind: 'stats', scope: 'rvnt' }, '<:revenant:1579285269704740964>\u2002Revenant  •  Scout Statistics', 'Revenant  •  Scout Statistics', 'Revenant']
    ];
    for (const [view, title, footer, active] of pages) {
        const payload = command.render(stats, view, 'owner', 'test-token');
        const embed = payload.embeds[0].toJSON();
        assert.equal(embed.title, title);
        assert.equal(embed.footer.text, footer);
        assert.equal(payload.components.length, 1);
        const tabs = rowsOf(payload)[0];
        assert.deepEqual(tabs.map(button => button.label), ['Total', 'Crow Control', 'Revenant', 'Contributors']);
        assert.deepEqual(tabs.map(button => button.emoji.id || button.emoji.name),
            ['📊', '1579297976562618388', '1579285269704740964', '1186287184106496112']);
        assert.deepEqual(tabs.map(button => button.style),
            tabs.map(button => button.label === active ? ButtonStyle.Success : ButtonStyle.Primary));
    }
    const ccPage = command.render(stats, { kind: 'stats', scope: 'cc' }, 'owner', 'test-token').embeds[0].toJSON();
    const ccContributors = ccPage.fields.find(field => field.name.includes('Top 5 Contributors')).value;
    assert.match(ccContributors, /<@200>:\*\*/u);
    assert.doesNotMatch(ccContributors, /<@100>|\(CC\)/u);
});

test('/scout-stats counts differently capitalized IGNs as one opponent and shows one spelling on every page', () => {
    const command = new ScoutStats({});
    const now = Date.now();
    const row = (id, origin, ign) => ({ message_id: id, ign_normalized: ign.toLowerCase(), opponent_ign: ign,
        rating: null, created_at: new Date(now - Number(id) * 1000), screenshot_count: 0, has_team: false, origin });
    const stats = command.aggregateScopes([
        baseArchive('gold', [row('1', 'crow_control', 'Gdarch')]),
        baseArchive('silver', [row('2', 'crow_control', 'Gdarch'), row('3', 'revenant', 'GDarch'),
            row('4', 'revenant', 'GDarch'), row('5', 'revenant', 'GDarch')])
    ]);
    assert.deepEqual([stats.all, stats.cc, stats.rvnt].map(scoped => scoped.opponents.map(item => [item.name, item.reports])),
        [[['GDarch', 5]], [['GDarch', 2]], [['GDarch', 3]]]);
    assert.equal(stats.cc.latestReportsByServer.gold.opponent_ign, 'GDarch');
    const total = command.render(stats, TOTAL, 'owner', 'test-token').embeds[0].toJSON();
    assert.match(total.fields.find(field => field.name.includes('Most-Reported')).value, /^\*\*1\.\*\* \*\*GDarch:\*\*\u2002\*\*`5`\*\*/u);
});

test('/scout-stats contributor pages filter by guild and tag each contributor in the combined list', () => {
    const command = new ScoutStats({});
    const stats = command.aggregateScopes(guildArchives());
    const all = command.render(stats, contributorsView(), 'owner', 'test-token');
    const allText = all.embeds[0].toJSON().description;
    assert.match(allText, /<@200> \(CC \+ RVNT\):\*\*\u2002\*\*`2`\*\*/u);
    assert.match(allText, /<@100> \(RVNT\):/u);
    assert.match(allText, /<@300> \(CC\):/u);
    const [select, tabs, pages] = rowsOf(all);
    assert.deepEqual(select[0].options.map(option => [option.label, option.value, Boolean(option.default)]), [
        ['All Contributors', 'all', true], ['Crow Control Contributors', 'cc', false], ['Revenant Contributors', 'rvnt', false]
    ]);
    assert.deepEqual(tabs.map(button => button.style), [ButtonStyle.Primary, ButtonStyle.Primary, ButtonStyle.Primary, ButtonStyle.Success]);
    assert.deepEqual(pages.map(button => button.label), ['Previous Page', 'Next Page']);
    assert.ok(!rowsOf(all).flat().some(component => component.label === 'Back to frontpage'));

    for (const [scope, label, present, absent] of [['cc', 'Crow Control', ['300', '200'], '100'], ['rvnt', 'Revenant', ['100', '200'], '300']]) {
        const payload = command.render(stats, contributorsView(scope), 'owner', 'test-token');
        const embed = payload.embeds[0].toJSON();
        assert.match(embed.title, new RegExp(`\u2002${label}  •  Scout Statistics$`, 'u'));
        assert.equal(embed.footer.text, `${label}  •  Scout Statistics  •  Page 1/1`);
        for (const id of present) assert.match(embed.description, new RegExp(`<@${id}>:`, 'u'));
        assert.doesNotMatch(embed.description, new RegExp(`<@${absent}>|\\((?:CC|RVNT)`, 'u'));
        assert.equal(rowsOf(payload)[0][0].options.find(option => option.default).value, scope);
    }
});

test('/scout-stats buttons and the contributor menu switch pages for the member who opened them', async () => {
    const command = new ScoutStats({ guildId: 'guild', guildMemberRoleID: 'member', botTimezone: 'UTC' });
    const stats = command.aggregateScopes(guildArchives());
    command.sessions.set('test-token', { ownerId: 'owner', stats, expiresAt: Date.now() + 60_000 });
    const interaction = { user: { id: 'owner' }, guildId: 'guild', inGuild: () => true, member: { roles: ['member'] }, calls: [],
        message: { attachments: [{ name: 'cc_logo.webp', url: 'https://cdn.discordapp.com/logo.webp' }] },
        async deferUpdate() {}, async editReply(payload) { this.calls.push(payload); },
        async reply(payload) { this.calls.push(payload); } };

    interaction.customId = rowsOf(command.render(stats, TOTAL, 'owner', 'test-token'))[0][3].custom_id;
    assert.equal(await command.handleButton(interaction), true);
    assert.match(interaction.calls[0].embeds[0].toJSON().description, /Contributors 1–3 of 3/u);
    assert.equal(interaction.calls[0].files, undefined);

    interaction.customId = rowsOf(interaction.calls[0])[0][0].custom_id;
    interaction.values = ['cc'];
    assert.equal(await command.handleSelect(interaction), true);
    assert.equal(interaction.calls[1].embeds[0].toJSON().footer.text, 'Crow Control  •  Scout Statistics  •  Page 1/1');

    interaction.customId = rowsOf(interaction.calls[1])[1][2].custom_id;
    await command.handleButton(interaction);
    const revenant = interaction.calls[2].embeds[0].toJSON();
    assert.equal(revenant.footer.text, 'Revenant  •  Scout Statistics');
    assert.ok(revenant.fields.length > 0);

    interaction.user = { id: 'someone-else' };
    await command.handleButton(interaction);
    assert.match(interaction.calls[3].content, /belongs to another member/u);
    assert.equal(await command.handleSelect({ customId: 'other:select' }), false);
});

test('/scout-stats reads each report\'s guild from its archive and counts contributors per guild', async () => {
    const root = { message_id: '1', root_message_id: '1', channel_id: 'partner-channel', opponent_ign: 'Opponent',
        ign_normalized: 'opponent', created_at: new Date(), author_id: 'author', author_username: 'Author',
        review_status: 'approved', message_content: 'Opponent', team_text: null, attachments_json: '[]' };
    const own = { ...root, message_id: '2', root_message_id: '2', channel_id: 'own-channel' };
    const queries = [];
    const store = { async ensureSchema() {},
        lookupScope: (channelId, alias) => ({ sql: `${alias}.server = ?`, params: ['silver'] }),
        reportOrigin: row => row.channel_id === 'own-channel' ? 'revenant' : 'crow_control',
        db: { async query(sql, params) { queries.push({ sql, params }); return [[root, own]]; } } };
    const archive = await new ScoutStats({}).readArchive({ server: 'silver', channelId: 'own-channel', store });
    assert.match(queries[0].sql, /WHERE root\.server = \?/u);
    assert.deepEqual(queries[0].params, ['silver']);
    assert.deepEqual(archive.rows.map(row => [row.message_id, row.origin]), [['1', 'crow_control'], ['2', 'revenant']]);
    assert.deepEqual(archive.contributors.map(row => [row.author_id, row.origin, row.scout_count]),
        [['author', 'crow_control', 1], ['author', 'revenant', 1]]);
});

test('/scout-stats shares a concurrent refresh and reuses the short-lived stats cache', async () => {
    const command = new ScoutStats({ scoutArchiveRegistry: { contexts: () => [{ server: 'gold' }] } });
    let reads = 0;
    command.readArchive = async () => {
        reads++;
        await new Promise(resolve => setTimeout(resolve, 5));
        return baseArchive('gold');
    };

    const [first, concurrent] = await Promise.all([command.loadStats(), command.loadStats()]);
    assert.equal(first, concurrent);
    assert.equal(reads, 1);
    assert.equal(await command.loadStats(), first);
    assert.equal(reads, 1);
});

test('/scout-stats uses one metadata query per archive and shares public report visibility', async () => {
    const queries = [];
    const store = {
        async ensureSchema() {},
        db: { async query(sql, params) {
            queries.push({ sql, params });
            return [[], []];
        } }
    };
    const command = new ScoutStats({});
    await command.readArchive({ server: 'gold', channelId: 'archive-channel', store });

    assert.equal(queries.length, 1);
    assert.deepEqual(queries[0].params, ['archive-channel']);
    assert.match(queries[0].sql, /WHERE root\.channel_id = \?/u);
    assert.match(queries[0].sql, /root\.opponent_ign IS NOT NULL AND root\.ign_normalized IS NOT NULL/u);
    assert.match(queries[0].sql, /source\.review_status <> 'not_scout'/u);
    assert.doesNotMatch(queries[0].sql, /ocr_json|ORDER BY|SUM\(JSON_LENGTH/u);
});

test('/scout-stats counts grouped follow-up teams and staff-selected screenshots once', async () => {
    const image = { id: 'image', name: 'team.png', url: 'https://example.com/team.png', contentType: 'image/png' };
    const root = { message_id: '1', root_message_id: '1', channel_id: 'gold-channel', opponent_ign: 'Opponent',
        ign_normalized: 'opponent', created_at: new Date(), author_id: 'author', author_username: 'Author',
        review_status: 'approved', message_content: 'Opponent', team_text: null,
        attachments_json: JSON.stringify([image]), staff_overrides_json: JSON.stringify({ attachments: [] }) };
    const followUp = { ...root, message_id: '2', opponent_ign: null, message_content: 'Kommo-o z',
        team_text: 'Kommo-o (Other: Z-Move)', staff_overrides_json: null,
        attachments_json: JSON.stringify([image, image, { id: 'file', name: 'notes.txt', url: 'https://example.com/notes.txt' }]) };
    const reply = { ...followUp, message_id: '3', author_id: 'other-author', reply_to_id: '1',
        message_content: 'Kommo-o: Close Combat', team_text: 'Kommo-o: Close Combat', attachments_json: '[]' };
    const filler = { ...reply, message_id: '4', author_id: 'filler', message_content: 'nice', team_text: null };
    const command = new ScoutStats({});
    const archive = await command.readArchive({ server: 'gold', channelId: 'gold-channel', store: {
        async ensureSchema() {}, db: { async query() { return [[root, followUp, reply, filler]]; } }
    } });
    assert.equal(archive.rows.length, 1);
    assert.equal(archive.rows[0].screenshot_count, 1);
    assert.equal(archive.rows[0].has_team, true);
    assert.deepEqual(archive.contributors.map(row => [row.author_id, row.scout_count]), [['author', 1], ['other-author', 1]]);
    const stats = command.aggregate([archive]);
    assert.equal(stats.byServer.gold.reportsWithTeamText, 1);
    assert.equal(stats.byServer.gold.screenshots, 1);
});

test('/scout-stats invalidates its cache when either archive changes and does not cache an older in-flight read', async () => {
    const contexts = ['gold', 'silver'].map(server => ({ server, store: { dataRevision: 0 } }));
    const command = new ScoutStats({ scoutArchiveRegistry: { contexts: () => contexts } });
    let reads = 0;
    let finish;
    command.readArchive = async context => { reads++; return baseArchive(context.server); };
    await command.loadStats();
    contexts[1].store.dataRevision++;
    await command.loadStats();
    assert.equal(reads, 4);
    contexts[0].store.dataRevision++;
    command.readArchive = context => new Promise(resolve => { if (context.server === 'gold') finish = () => resolve(baseArchive('gold'));
        else resolve(baseArchive('silver')); });
    const pending = command.loadStats();
    contexts[0].store.dataRevision++;
    finish(); await pending;
    assert.notEqual(command.statsSnapshot.revision, command.archiveRevision());
    command.readArchive = async context => { reads++; return baseArchive(context.server); };
    await command.loadStats();
    assert.equal(reads, 6);
});
