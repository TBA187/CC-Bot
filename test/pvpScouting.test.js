// Covers IGN extraction and the rules for joining follow-up posts into one scout report.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractRating, extractScoutData, isClearlyOffTopicText } = require('../features/pvp-scouting/PvpScoutParser.js');
const { buildGroupLinks } = require('../features/pvp-scouting/PvpScoutIngestor.js');

test('groups seven consecutive posts by the same author into one scouting record', () => {
    const start = Date.parse('2026-09-27T12:00:00Z');
    const rows = Array.from({ length: 7 }, (_, index) => ({
        message_id: String(1000 + index),
        author_id: 'scouter-1',
        created_at: new Date(start + index * 30_000),
        classification: index === 0 ? 'scout' : 'ignored',
        message_content: index === 0 ? 'Mavywavy' : 'Landorus: Earthquake',
        team_text: '- Landorus: Earthquake',
        ign_normalized: index === 0 ? 'mavywavy' : null,
        reply_to_id: null,
        review_status: 'not_required',
        is_deleted: false
    }));

    const result = buildGroupLinks(rows);

    assert.equal(result.links.length, 6);
    assert.ok(result.links.every(link => link.rootMessageId === '1000'));
});

test('groups a reply with its scouting root but keeps a conflicting opponent separate', () => {
    const root = {
        message_id: '1000', author_id: 'scouter-1', created_at: new Date('2026-09-27T12:00:00Z'),
        classification: 'scout', ign_normalized: '90skid', reply_to_id: null, is_deleted: false
    };
    const reply = {
        message_id: '1001', author_id: 'scouter-2', created_at: new Date('2026-09-27T12:01:00Z'),
        classification: 'ignored', ign_normalized: null, reply_to_id: '1000', is_deleted: false,
        message_content: 'Gliscor: Toxic, Protect', team_text: '- Gliscor: Toxic, Protect'
    };
    const conflictingReply = {
        ...reply, message_id: '1002', ign_normalized: 'financebro', reply_to_id: '1000'
    };

    const result = buildGroupLinks([root, reply, conflictingReply]);

    assert.deepEqual(result.links, [{ messageId: '1001', rootMessageId: '1000' }]);
});

test('keeps a one-line IGN attached to an image searchable and sends it for review', () => {
    const parsed = extractScoutData({
        content: 'Rachelgardner',
        attachments: [{ name: 'team.png', contentType: 'image/png' }]
    });

    assert.equal(parsed.ign, 'Rachelgardner');
    assert.equal(parsed.classification, 'scout');
    assert.equal(parsed.reviewStatus, 'pending');
});

test('archives obvious reaction-only messages without treating them as scout notes', () => {
    assert.equal(isClearlyOffTopicText('was crazy 😭'), true);
    assert.equal(isClearlyOffTopicText(':popcorn1:'), true);

    const parsed = extractScoutData({ content: 'was crazy 😭', attachments: [] });
    assert.equal(parsed.classification, 'ignored');
});
test('keeps separate images apart when the earlier opponent was missed', () => {
    const root = { message_id: '1357528992621789225', author_id: 'same',
        created_at: new Date('2025-04-04T12:00:00Z'), classification: 'review',
        attachments: [{contentType:'image/png'}], ign_normalized: null };
    const next = { ...root, message_id:'1357532622343110787',
        created_at: new Date('2025-04-04T12:14:00Z'), ign_normalized:'gesb' };
    assert.deepEqual(buildGroupLinks([root,next]).links, []);
});

test('groups a screenshot and same-author text posted 28 seconds later', () => {
    const root = { message_id:'1', author_id:'same', created_at:new Date('2025-03-14T12:00:00Z'),
        classification:'review', attachments:[{contentType:'image/png'}], ign_normalized:null };
    const text = { message_id:'2', author_id:'same', created_at:new Date('2025-03-14T12:00:28Z'),
        classification:'review', team_text:'- Tornadus: Hidden Power Ice\n- Diggersby: Fire Punch',
        message_content:'Tornadus hp ice - digg fire punch', ign_normalized:null };
    assert.deepEqual(buildGroupLinks([root,text]).links,[{messageId:'2',rootMessageId:'1'}]);
});

test('does not attach another author solely for sharing the same Pokémon', () => {
    const team = '- Landorus\n- Clefable\n- Tornadus\n- Keldeo\n- Heatran\n- Ferrothorn';
    const root = {message_id:'1',author_id:'one',created_at:new Date('2025-04-04T12:00:00Z'),
        classification:'scout',ign_normalized:'opponent',team_text:team};
    const other = {...root,message_id:'2',author_id:'two',ign_normalized:null,
        created_at:new Date('2025-04-04T12:01:00Z')};
    assert.deepEqual(buildGroupLinks([root,other]).links,[]);
});

test('keeps filler replies and he/for outside a genuine scout', () => {
    const root = {message_id:'1',author_id:'one',created_at:new Date('2025-04-04T12:00:00Z'),
        classification:'scout',ign_normalized:'90skid'};
    const filler = {message_id:'2',author_id:'two',created_at:new Date('2025-04-04T12:01:00Z'),
        classification:'ignored',message_content:'lol',reply_to_id:'1'};
    assert.deepEqual(buildGroupLinks([root,filler]).links,[]);
    for (const content of ['he has Gliscor and Clefable','for Landorus use earthquake', 'lol that Clefable was crazy']) {
        const parsed = extractScoutData({content,attachments:[]});
        assert.notEqual(parsed.classification,'scout');
        const conversation = {message_id:'3',author_id:'one',created_at:new Date('2025-04-04T12:00:30Z'),
            message_content:content, classification:parsed.classification, team_text:parsed.teamText};
        assert.deepEqual(buildGroupLinks([root,conversation]).links,[]);
    }
});

test('live grouping and paged rebuild use the same continuation rules', async () => {
    const {PvpScoutIngestor} = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const rows = [
        {message_id:'1',author_id:'one',classification:'review',created_at:new Date('2025-04-04T12:00:00Z'),
            attachments:[{contentType:'image/png'}],ign_normalized:null,root_message_id:'1'},
        {message_id:'2',author_id:'one',classification:'review',created_at:new Date('2025-04-04T12:00:28Z'),
            message_content:'Tornadus: Hidden Power Ice',team_text:'- Tornadus: Hidden Power Ice',root_message_id:'2'}
    ];
    const links = [];
    const store = {
        listMessagesAfter:async cursor=>cursor?[]:rows,
        setRootLinks:async value=>links.push(...value), promoteRootIgn:async()=>{},
        getMessage:async id=>rows.find(row=>row.message_id===id),
        getPreviousMessage:async()=>rows[0]
    };
    const ingestor = new PvpScoutIngestor({store,ocr:{}});
    await ingestor.rebuildGroups();
    assert.deepEqual(links,buildGroupLinks(rows).links);
    links.length=0;
    await ingestor.assignLiveGroup(rows[1]);
    assert.deepEqual(links,buildGroupLinks(rows).links);
});

test('a screenshot posted after a reply to another member\'s report joins that report with the reply', async () => {
    const {PvpScoutIngestor} = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const team = '- Pelipper\n- Zapdos\n- Mega Swampert\n- Tyranitar\n- Ferrothorn\n- Azumarill';
    const image = [{contentType:'image/png'}];
    const at = seconds => new Date(Date.parse('2026-11-05T18:05:00Z') + seconds * 1000);
    const report = {message_id:'1000',author_id:'one',channel_id:'9',classification:'scout',ign_normalized:'rogue005',
        team_text:team,attachments:image,created_at:new Date('2026-11-03T19:46:54Z'),root_message_id:'1000'};
    const reply = {message_id:'1001',author_id:'two',channel_id:'9',classification:'scout',ign_normalized:'rogue005',
        team_text:team,message_content:`**Rpgue005**\n${team}`,attachments:[],reply_to_id:'1000',created_at:at(11),root_message_id:'1000'};
    const screenshot = {message_id:'1002',author_id:'two',channel_id:'9',classification:'scout',ign_normalized:'rogue005',
        message_content:'',attachments:image,created_at:at(28),root_message_id:'1002'};
    const another = {...screenshot,message_id:'1003',created_at:at(50),root_message_id:'1003'};
    const rows = [report, reply, screenshot, another];
    const grouped = buildGroupLinks(rows).messageRoots;
    assert.deepEqual(rows.map(row => grouped.get(row.message_id)), ['1000','1000','1000','1003'],
        'a second screenshot from the same member is another battle');
    assert.deepEqual(buildGroupLinks([{...report,attachments:[]}, reply, screenshot, another]).messageRoots.get('1003'), '1003');
    const links = [];
    const store = {
        setRootLinks:async value=>links.push(...value), promoteRootIgn:async()=>{},
        getMessage:async id=>rows.find(row=>row.message_id===id),
        getPreviousMessage:async id=>rows[rows.findIndex(row=>row.message_id===id)-1],
        sourcesForRoots:async ([rootId])=>rows.filter(row=>row.root_message_id===rootId)
    };
    const ingestor = new PvpScoutIngestor({store,ocr:{},channelId:'9'});
    await ingestor.assignLiveGroup(screenshot);
    assert.deepEqual(links,[{messageId:'1002',rootMessageId:'1000'}]);
    screenshot.root_message_id = '1000'; links.length = 0;
    await ingestor.assignLiveGroup(another);
    assert.deepEqual(links,[]);
});

const rogueTeam = ['Pelipper', 'Zapdos', 'Swampert', 'Tyranitar', 'Ferrothorn', 'Azumarill'];
const teamText = species => species.map(name => `- ${name}`).join('\n');
const rogueAt = seconds => new Date(Date.parse('2026-11-20T18:00:00Z') + seconds * 1000);
const rogueReport = (patch = {}) => ({ message_id: '1000', author_id: 'one', channel_id: '9', classification: 'scout',
    ign_normalized: 'rogue005', team_text: teamText(rogueTeam), attachments: [{ contentType: 'image/png' }],
    created_at: rogueAt(0), root_message_id: '1000', ...patch });
const rogueReply = (patch = {}) => ({ message_id: '1001', author_id: 'two', channel_id: '9', classification: 'scout',
    ign_normalized: 'rogue005', team_text: teamText(rogueTeam), message_content: `Rogue005\n${teamText(rogueTeam)}`,
    attachments: [{ contentType: 'image/png' }], reply_to_id: '1000', created_at: rogueAt(600), root_message_id: '1001', ...patch });

test('a named reply with its own screenshot and a team that cannot be the report\'s six Pokémon is its own report', () => {
    const swapped = teamText([...rogueTeam.slice(0, 5), 'Clefable']);
    const rootOf = (report, reply) => buildGroupLinks([report, reply]).messageRoots.get('1001');
    assert.equal(rootOf(rogueReport(), rogueReply()), '1000', 'the same six Pokémon from another battle add to the report');
    assert.equal(rootOf(rogueReport(), rogueReply({ team_text: swapped })), '1001');
    assert.equal(rootOf(rogueReport(), rogueReply({ team_text: swapped, ign_normalized: null })), '1000', 'an unnamed reply adds to the report');
    assert.equal(rootOf(rogueReport(), rogueReply({ team_text: swapped, attachments: [] })), '1000', 'text alone adds to the report');
    assert.equal(rootOf(rogueReport({ team_text: teamText(['Pelipper', 'Zapdos']) }), rogueReply()), '1000',
        'a partly listed team can still be the same six Pokémon');
    // A saved link that no officer reviewed is moved out as well.
    assert.equal(rootOf(rogueReport(), rogueReply({ team_text: swapped, root_message_id: '1000' })), '1001');
});

test('a reply and the follow-up posted after it move together into their own report, live and on rebuild', async () => {
    const {PvpScoutIngestor} = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const swapped = teamText([...rogueTeam.slice(0, 5), 'Clefable']);
    const screenshot = { message_id: '1002', author_id: 'two', channel_id: '9', classification: 'scout', ign_normalized: 'rogue005',
        message_content: '', attachments: [{ contentType: 'image/png' }], created_at: rogueAt(620), root_message_id: '1002' };
    const cases = {
        'team, then screenshot': [rogueReply({ team_text: swapped, attachments: [], root_message_id: '1000' }), screenshot],
        'screenshot, then team': [rogueReply({ team_text: null, message_content: '', root_message_id: '1000' }),
            { ...screenshot, attachments: [], team_text: swapped, message_content: 'Rogue005\n' + swapped }]
    };
    for (const [label, [reply, followUp]] of Object.entries(cases)) {
        const rows = [rogueReport(), reply, followUp];
        assert.deepEqual(rows.map(row => buildGroupLinks(rows).messageRoots.get(row.message_id)), ['1000', '1001', '1001'], label);
        const writes = [];
        const store = {
            listMessagesAfter: async cursor => cursor ? [] : rows,
            setRootLinks: async value => writes.push(...value.map(({ messageId, rootMessageId }) => [messageId, rootMessageId])),
            promoteRootIgn: async () => {},
            getMessage: async id => rows.find(row => row.message_id === id),
            getPreviousMessage: async id => rows[rows.findIndex(row => row.message_id === id) - 1],
            sourcesForRoots: async ([rootId]) => rows.filter(row => row.root_message_id === rootId)
        };
        const ingestor = new PvpScoutIngestor({ store, ocr: {}, channelId: '9' });
        await ingestor.rebuildGroups();
        assert.deepEqual(writes, [['1001', '1001'], ['1002', '1001']], label);
        writes.length = 0;
        await ingestor.assignLiveGroup(followUp);
        assert.deepEqual(writes, [['1001', '1001'], ['1002', '1001']], label);
    }
});

test('a rebuild moves a reply and its screenshot on different pages without a temporary link', async () => {
    const {PvpScoutIngestor} = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const id = index => String(20000 + index);
    const swapped = teamText([...rogueTeam.slice(0, 5), 'Clefable']);
    const build = (replyRoot, screenshotRoot) => {
        const rows = Array.from({ length: 510 }, (_, index) => ({ message_id: id(index), author_id: `member-${index}`, channel_id: '9',
            classification: 'ignored', message_content: 'gg', attachments: [], created_at: rogueAt(index), root_message_id: id(index) }));
        rows[0] = rogueReport({ message_id: id(0), root_message_id: id(0) });
        rows[499] = rogueReply({ message_id: id(499), reply_to_id: id(0), team_text: swapped, attachments: [],
            created_at: rogueAt(499), root_message_id: replyRoot });
        rows[500] = { message_id: id(500), author_id: 'two', channel_id: '9', classification: 'scout', ign_normalized: 'rogue005',
            message_content: '', attachments: [{ contentType: 'image/png' }], created_at: rogueAt(510), root_message_id: screenshotRoot };
        return rows;
    };
    for (const [replyRoot, screenshotRoot, expected] of [
        [id(0), id(500), [[id(499), id(499)], [id(500), id(499)]]],
        [id(499), id(499), []]
    ]) {
        const rows = build(replyRoot, screenshotRoot);
        const writes = [];
        const store = {
            listMessagesAfter: async (cursor, limit) => rows.filter(row => !cursor || row.message_id > cursor).slice(0, limit),
            setRootLinks: async value => writes.push(...value.map(({ messageId, rootMessageId }) => [messageId, rootMessageId])),
            promoteRootIgn: async () => {}
        };
        await new PvpScoutIngestor({ store, ocr: {}, channelId: '9' }).rebuildGroups();
        assert.deepEqual(writes, expected);
    }
});

// A Discord channel in memory: messages go through the real ingestor, parser and grouping with a fake OCR result.
function liveScoutChannel(server, channelId) {
    const { PvpScoutIngestor } = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const rows = new Map(), links = [], promotions = [], ocrHints = [], observed = [];
    const ordered = () => [...rows.values()].sort((a, b) => (BigInt(a.message_id) < BigInt(b.message_id) ? -1 : 1));
    const store = {
        async knownIgnEvidence() { return []; },
        async staffReviewLearning() { return null; },
        async saveMessage(record) {
            const row = { message_id: record.messageId, channel_id: record.channelId, server: record.server,
                author_id: record.authorId, created_at: new Date(record.createdAt), message_content: record.content,
                reply_to_id: record.replyToId, attachments: record.attachments, ocrResults: record.ocrResults,
                classification: record.classification, opponent_ign: record.ign, ign_normalized: record.ignNormalized,
                ign_confidence: record.ignConfidence, ign_source: record.ignSource, rating: record.rating,
                team_text: record.teamText, notes: record.notes, review_status: record.reviewStatus,
                review_reason: record.reviewReason, root_message_id: record.messageId, is_deleted: false };
            rows.set(row.message_id, row);
            return row;
        },
        async getMessage(id) { return rows.get(String(id)) || null; },
        async getPreviousMessage(id) {
            const list = ordered();
            return list[list.findIndex(row => row.message_id === String(id)) - 1] || null;
        },
        async sourcesForRoots(ids) { return ordered().filter(row => ids.includes(row.root_message_id)); },
        async setRootLinks(values) {
            for (const link of values) {
                links.push(link);
                rows.get(link.messageId).root_message_id = link.rootMessageId;
            }
        },
        async promoteRootIgn(rootId, sourceId) { promotions.push([rootId, sourceId]); }
    };
    const ocr = { async analyzeAttachment(attachment, _messageId, typedIgn) {
        ocrHints.push(typedIgn);
        return { attachmentId: attachment.id, name: attachment.name, url: attachment.url, text: 'Selmonbhai VS. Mavywavy\nMavywavy surrendered.',
            lines: [], width: 750, height: 512, cardRect: { left: 0, top: 0, width: 750, height: 512 }, focusedIgn: 'Mavywavy',
            focusedConfidence: 0.94, focusedSource: 'result_card_ocr', focusedScanAttempted: true, teamLayoutStatus: 'uncertain' };
    } };
    const feedback = { async observeMessage(message) { observed.push(message.id); } };
    const ingestor = new PvpScoutIngestor({ client: { user: { id: 'bot' } }, store, ocr, feedback, channelId, server, guildId: 'guild' });
    const at = seconds => new Date(Date.parse('2026-11-22T15:02:37Z') + seconds * 1000);
    const post = (id, seconds, content, { image = false, author = 'member' } = {}) => ingestor.handleCreate({
        id, channelId, guildId: 'guild', content, author: { id: author, username: author, bot: false },
        createdAt: at(seconds), createdTimestamp: at(seconds).getTime(), reference: null,
        url: `https://discord.com/channels/guild/${channelId}/${id}`,
        attachments: new Map(image ? [['shot', { id: 'shot', name: 'battle.png', contentType: 'image/png', size: 1000,
            width: 750, height: 512, url: 'https://cdn.discordapp.com/attachments/1/2/battle.png' }]] : [])
    });
    return { rows, links, promotions, ocrHints, observed, post };
}

const followUpTeam = 'dragaput u-turn, will-o-wisp, dragon dart, hoopa choice band, gardevoir timid spd 31,';

test('a screenshot and the team the same member posts below it are one report on Gold and Silver', async () => {
    for (const [server, channelId] of [['gold', '1180559470435246132'], ['silver', '1553366937654788236']]) {
        const channel = liveScoutChannel(server, channelId);
        await channel.post('1574092751882944562', 0, '', { image: true });
        await channel.post('1574092974806016031', 53, followUpTeam);
        const [screenshot, team] = ['1574092751882944562', '1574092974806016031'].map(id => channel.rows.get(id));
        assert.deepEqual([screenshot.opponent_ign, screenshot.review_status, screenshot.server], ['Mavywavy', 'not_required', server]);
        assert.deepEqual([team.opponent_ign, team.root_message_id], [null, screenshot.message_id], server);
        assert.match(team.team_text, /^- Dragapult: U-turn, Will-O-Wisp, Dragon Darts$/mu);
        assert.deepEqual(channel.links, [{ messageId: team.message_id, rootMessageId: screenshot.message_id }]);
        assert.deepEqual(channel.ocrHints, [null], 'the screenshot is read without a typed opponent');
        assert.deepEqual(channel.observed, [screenshot.message_id, team.message_id]);
    }
});

test('a team posted before its screenshot joins it, while late or other members\' teams stay separate', async () => {
    const channelId = '1180559470435246132';
    const first = liveScoutChannel('gold', channelId);
    await first.post('1574092751882944562', 0, followUpTeam);
    await first.post('1574092974806016031', 40, '', { image: true });
    assert.deepEqual(first.links, [{ messageId: '1574092974806016031', rootMessageId: '1574092751882944562' }]);
    assert.deepEqual(first.promotions, [['1574092751882944562', '1574092974806016031']], 'the report takes the screenshot opponent');
    const late = liveScoutChannel('gold', channelId);
    await late.post('1574092751882944562', 0, '', { image: true });
    await late.post('1574092974806016031', 16 * 60, followUpTeam);
    assert.deepEqual(late.links, []);
    const other = liveScoutChannel('gold', channelId);
    await other.post('1574092751882944562', 0, '', { image: true });
    await other.post('1574092974806016031', 30, followUpTeam, { author: 'another-member' });
    assert.deepEqual(other.links, []);
});

test('a startup refresh that joins messages into a report settles that report\'s reactions only', async t => {
    const { PvpScoutIngestor } = require('../features/pvp-scouting/PvpScoutIngestor.js');
    t.mock.method(console, 'log', () => {});
    const at = seconds => new Date(Date.parse('2026-11-22T15:02:37Z') + seconds * 1000);
    const screenshot = { message_id: '1574092751882944562', root_message_id: '1574092751882944562', author_id: 'member',
        channel_id: '9', created_at: at(0), classification: 'scout', ign_normalized: 'mavywavy', review_status: 'not_required',
        attachments: [{ contentType: 'image/png' }], message_content: '' };
    const team = { message_id: '1574092974806016031', root_message_id: '1574092974806016031', author_id: 'member', channel_id: '9',
        created_at: at(53), classification: 'review', ign_normalized: null, review_status: 'pending', attachments: [],
        review_reason: 'Message looks like scouting information but the opponent IGN is unclear.',
        message_content: 'dragaput u-turn, will-o-wisp, dragon dart, hoopa choice band',
        team_text: '- Dragapult: U-turn, Will-O-Wisp, Dragon Darts\n- Hoopa (Item: Choice Band)' };
    const startWith = async rows => {
        const settled = [];
        const store = { ensureSchema: async () => {}, autocomplete: async () => [], refreshAutomaticRecords: async () => 0,
            listMessagesAfter: async cursor => cursor ? [] : rows, promoteRootIgn: async () => {},
            setRootLinks: async links => { for (const link of links) rows.find(row => row.message_id === link.messageId).root_message_id = link.rootMessageId; } };
        const ingestor = new PvpScoutIngestor({ store, ocr: {}, channelId: '9', feedback: { settleRuns: async id => { settled.push(id); } } });
        ingestor.startCatchup = () => {};
        await ingestor.start();
        await new Promise(setImmediate);
        return settled;
    };
    const rows = [{ ...screenshot }, { ...team }];
    assert.deepEqual(await startWith(rows), [screenshot.message_id]);
    assert.equal(rows[1].root_message_id, screenshot.message_id);
    assert.deepEqual(await startWith(rows), [], 'a restart without regrouping leaves reactions alone');
});

test('short parsed item and ability continuations retain all four original Machao sources', () => {
    const created = offset => new Date(Date.UTC(2025, 2, 20, 1, 41, 14) + offset * 1000);
    const root = { message_id: '1352109704586989587', author_id: 'reporter',
        classification: 'scout', ign_normalized: 'machao754', created_at: created(0),
        message_content: 'Machao754 is in queue' };
    const details = { message_id: '1352109860224892949', author_id: 'reporter',
        classification: 'review', created_at: created(37),
        message_content: 'Swords dance land, rock helmet trick room cress, mega maw, keldeo scarf with flip turn',
        team_text: '- Landorus: Swords Dance\n- Cresselia (Item: Rocky Helmet): Trick Room\n- Mega Mawile\n- Keldeo (Item: Choice Scarf): Flip Turn' };
    const ability = { message_id: '1352109955729195129', author_id: 'reporter',
        classification: 'ignored', created_at: created(60), message_content: 'Z moves blace beast boost + speed',
        team_text: '- Blacephalon (Ability: Beast Boost; Other: Z-Move, +Speed)' };
    const item = { message_id: '1352110022124896306', author_id: 'reporter',
        classification: 'ignored', created_at: created(76), message_content: 'Bisharp evio',
        team_text: '- Bisharp (Item: Eviolite)' };
    const filler = { message_id: '1352115708812853248', author_id: 'someone-else',
        classification: 'ignored', created_at: created(1400), message_content: 'Z-hynosis',
        reply_to_id: ability.message_id };
    assert.deepEqual(buildGroupLinks([root, details, ability, item, filler]).links,
        [details, ability, item].map(row => ({ messageId: row.message_id, rootMessageId: root.message_id })));
});

test('a "name :" field names the opponent and divider rows are not scout details', () => {
    const parsed = extractScoutData({ content: [
        'name  : magikarpsh', ' ',
        ' - samurott (focus sash) : sword dance- aqua cutter - ceseasser - sucker punch',
        ' -  rillaboom (choice scarf) : wood - knock off - grass move - ?',
        ' -  gliscor :  taunt - sand tomb - protect - toxic',
        ' -  corviknight : iron head - uturn - roost - iron defense', '',
        '---------------------------------------------------------------------------------',
        '---------------------------------------------------------------------------------'
    ].join('\n'), attachments: [] });

    assert.equal(parsed.ign, 'magikarpsh');
    assert.equal(parsed.ignSource, 'labelled_text');
    assert.equal(parsed.classification, 'scout');
    assert.equal(parsed.reviewStatus, 'not_required');
    assert.equal(parsed.notes, null);
    assert.doesNotMatch(parsed.teamText, /--/u);
    // "Sand Tomb" is a move, so the line stays one Pokémon instead of adding Spiritomb.
    assert.deepEqual(parsed.teamText.split('\n').map(line => line.split(/[ :]/u)[1]),
        ['Samurott', 'Rillaboom', 'Gliscor', 'Corviknight']);
    assert.match(parsed.teamText, /Gliscor: Taunt, Sand Tomb, Protect, Toxic/u);
});

test('name field variants are recognised only as a line label, and the label is never the IGN', () => {
    const team = '\n- Garchomp: Earthquake, Outrage\n- Zapdos: Roost, Defog';
    for (const heading of ['name: Foobar12', 'Name - Foobar12', '**Name:** Foobar12', 'player name : Foobar12',
        'opponent name = Foobar12', '> - nickname: Foobar12', 'IGN: Foobar12', 'Opponent IGN: Foobar12']) {
        const parsed = extractScoutData({ content: heading + team, attachments: [] });
        assert.equal(parsed.ign, 'Foobar12', heading);
        assert.equal(parsed.notes, null, heading);
        assert.equal(parsed.teamText.split('\n').length, 2, heading);
    }
    // Text after the name is kept; a hyphenated IGN is not split at its dash.
    assert.equal(extractScoutData({ content: `name: Foobar12 (300) rain team${team}`, attachments: [] }).notes, 'rain team');
    assert.equal(extractScoutData({ content: `Player-123${team}`, attachments: [] }).ign, 'Player-123');
    for (const heading of ['name : unknown', 'name', 'i forgot his name: he had', 'name: name']) {
        const parsed = extractScoutData({ content: heading + team, attachments: [] });
        assert.equal(parsed.ign, null, heading);
        assert.equal(parsed.reviewStatus, 'pending', heading);
    }
});

test('several name fields in one message are separate reports, and a profile "Name:" row in OCR is unchanged', () => {
    const { candidateFromOcr } = require('../features/pvp-scouting/PvpScoutParser.js');
    const parsed = extractScoutData({ content: 'name : aaa111\n- Garchomp: Earthquake\n- Zapdos: Roost\n------\nname : bbb222\n- Scizor: Roost\n- Rotom: Volt Switch',
        attachments: [] });
    assert.deepEqual([parsed.ign, parsed.reviewStatus, parsed.teamText.split('\n').length], ['aaa111', 'not_required', 2]);
    assert.deepEqual(parsed.extraSections.map(section => [section.ign, section.reviewStatus]), [['bbb222', 'not_required']]);
    assert.equal(extractScoutData({ content: 'name: Foobar12 Garchomp, Zapdos, Scizor, Rotom', attachments: [] }).ign, 'Foobar12');
    assert.equal(candidateFromOcr('Name: Foobar12\nSome text\nmore'), null);
});

test('a team preview naming a Pokémon the full written team lacks keeps the written six and asks officers to check', () => {
    const content = 'Noche\n\n[Bronzong] Stealth Rock, Explosion\n[Marowak Alolan] Shadow Bone\n[Mega Mawile] Play Rough\n'
        + '[Porygon] Ice Beam, Tri Attack, Recover\n[Cresselia] Moonlight\n[Volcanion] Steam Eruption';
    const ocrText = '[17:11:53] System: Ranked Opponent Found: NOche (376)\n[17:11:53] System: Teampreview vs NOche |\n'
        + 'Bronzong, Volcanion, Marowak-Alolan, Cresselia, Mawile, |\nPorygon2 |\n[17:12:07] System: You are no longer AFK!';
    const parsed = extractScoutData({ content, attachments: [{ name: 'team.png', contentType: 'image/png' }] },
        { ocrResults: [{ text: ocrText }] });

    assert.equal(parsed.teamText.split('\n').length, 6);
    assert.match(parsed.teamText, /^- Porygon: Ice Beam, Tri Attack, Recover$/mu);
    assert.doesNotMatch(parsed.teamText, /Porygon2/u);
    assert.equal(parsed.reviewStatus, 'pending');
    assert.match(parsed.reviewReason, /team preview also shows Porygon2, which would make more than six Pokémon/u);
});

test('a numbered list line is never read as the opponent IGN', () => {
    const parsed = extractScoutData({ content: '1.jolly-M. Loppunny:fake out / HJ.K/\n2.jolly-Gliscor:protect/?\n3.timid-zapdos:hurricane/volt swith/?' });
    assert.equal(parsed.ign, null);
});

test('PvP ratings are read in the many ways scouts write them, and numbers that are no rating are left alone', () => {
    for (const [text, ign, rating] of [['Thêjester32 (241rt)', 'Thejester32', 241], ['vennus(341)\nlando', 'Venuus', 341],
        ['Charank (275 rt now)', ['Charank358', 'Charank'], 275], ['Minglil - 260 rank', 'Minglil', 260], ['Name [241]\nlando', 'Name', 241],
        ['Name - 241\nlando', 'Name', 241], ['Name: 241 rt', 'Name', 241], ['Name rt 241', 'Name', 241], ['Name\nrt: 241', 'Name', 241],
        ['Name\n241 rating', 'Name', 241], ['Name\nelo 241', 'Name', 241], ['Name\npvp: 241', 'Name', 241],
        ['Name (241 pvp rating)', 'Name', 241]]) {
        assert.equal(extractRating(text, ign), rating, text);
    }
    for (const text of ['Name\nlando - 252 speed', 'Name - 2 lando', 'Name\nkeldeo 31 spd', 'Name 241\nlando', 'Name\nheart 25']) {
        assert.equal(extractRating(text, 'Name'), null, text);
    }
});

test('a shutdown is not logged as a failed scout ingestion, while other failures still are', async t => {
    const { PvpScoutIngestor } = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const { shutdownError } = require('../utils/abortable.js');
    const errors = t.mock.method(console, 'error', () => {});
    const ingestor = new PvpScoutIngestor({ store: {}, ocr: {}, channelId: '9' });
    await assert.rejects(ingestor.enqueue(async () => { throw shutdownError(); }), { code: 'BOT_SHUTTING_DOWN' });
    await ingestor.queue;
    assert.equal(errors.mock.callCount(), 0);
    await assert.rejects(ingestor.enqueue(async () => { throw new Error('parse failed'); }), /parse failed/);
    await ingestor.queue;
    assert.equal(errors.mock.callCount(), 1);
    assert.match(errors.mock.calls[0].arguments[0], /Gold: Ingestion failed:$/);
});

test('the archive refresh retries a storage failure with a warning, a shutdown silently, and stops once stopped', async t => {
    const { PvpScoutIngestor } = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const { shutdownError } = require('../utils/abortable.js');
    const warnings = t.mock.method(console, 'warn', () => {});
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const failures = [new Error('connection lost'), shutdownError()];
    let attempts = 0;
    const ingestor = new PvpScoutIngestor({ ocr: {}, channelId: '9', store: { ensureSchema: async () => {
        attempts++;
        if (!failures.length) ingestor.stopped = true;
        throw failures.shift() || shutdownError();
    } } });
    const started = ingestor.start();
    for (let step = 0; step < 5; step++) {
        await new Promise(setImmediate);
        t.mock.timers.tick(5000);
    }
    await started;
    assert.equal(attempts, 3);
    assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]),
        ['[CC LOG] [PvP Scout] Gold: Storage unavailable (connection lost); retrying in 1s.']);
});
