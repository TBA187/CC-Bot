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

test('a report whose name came in a later message stays one report when its messages are grouped again', () => {
    const row = (id, seconds, content, patch) => ({ message_id: id, root_message_id: '1000', author_id: 'scouter',
        created_at: new Date(Date.parse('2026-11-12T10:00:00Z') + seconds * 1000), classification: 'scout', review_status: 'not_required',
        message_content: content, team_text: content.split('\n').filter(line => line.includes(':')).join('\n'),
        opponent_ign: 'Blackus', ign_normalized: 'blackus', is_deleted: false, ...patch });
    const later = row('1001', 40, 'Blackus\nVolcarona: Quiver Dance\nHeatran: Magma Storm');
    const rootOf = first => buildGroupLinks([row('1000', 0, first), later]).messageRoots.get('1001');
    assert.equal(rootOf('Garchomp: Earthquake\nZapdos: Roost'), '1000');
    // A first message that names the opponent too makes the later one another report.
    assert.equal(rootOf('Blackus\nGarchomp: Earthquake\nZapdos: Roost'), '1001');
});

test('the other messages of a deleted report wait with it for the officers’ decision', async () => {
    const { PvpScoutIngestor } = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const row = (id, seconds, content, patch) => ({ message_id: id, root_message_id: '1000', author_id: 'scouter',
        created_at: new Date(Date.parse('2026-11-12T10:00:00Z') + seconds * 1000), classification: 'scout', review_status: 'not_required',
        message_content: content, team_text: `- ${content}`, ign_normalized: null, is_deleted: false, ...patch });
    const regroup = async (undecided, last) => {
        const rows = [row('1000', 0, 'Gliscor: Toxic', { is_deleted: true, ign_normalized: 'blackus' }), row('1001', 20, 'Garchomp: Earthquake'), last];
        const links = [];
        const ingestor = new PvpScoutIngestor({ ocr: {}, channelId: '9', store: { listMessagesAfter: async cursor => cursor ? [] : rows,
            setRootLinks: async value => links.push(...value), promoteRootIgn: async () => {} } });
        ingestor.deletions.store.undecidedIds = async () => new Set(undecided);
        await ingestor.rebuildGroups();
        return links.map(link => [link.messageId, link.rootMessageId]);
    };
    const nameless = row('1002', 40, 'Zapdos: Roost');
    assert.deepEqual(await regroup(['1000'], nameless), []);
    assert.deepEqual(await regroup([], nameless), [['1001', '1001'], ['1002', '1001']]);
    // Messages that name the opponent themselves are a report of their own and stay in /scout.
    assert.deepEqual(await regroup(['1000'], { ...nameless, ign_normalized: 'blackus' }), [['1001', '1001'], ['1002', '1001']]);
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
    const rows = new Map(), links = [], promotions = [], ocrHints = [], observed = [], flagged = [];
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
        async promoteRootIgn(rootId, sourceId) { promotions.push([rootId, sourceId]); },
        async promoteNameHeader(rootId, ign, note) {
            const row = rows.get(String(rootId));
            if (!row || row.ign_normalized || row.classification !== 'ignored' || row.review_status !== 'not_required') return false;
            Object.assign(row, { classification: 'scout', opponent_ign: ign, ign_normalized: ign.toLowerCase(),
                ign_source: 'name_header', notes: note });
            return true;
        },
        async markUnidentifiedPokemon(rootId, written) {
            flagged.push([String(rootId), written]);
            const row = rows.get(String(rootId));
            if (!row || row.review_status !== 'not_required') return false;
            row.review_status = 'pending';
            return true;
        }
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
    const { Collection } = require('discord.js');
    const files = image => new Collection(image ? [['shot', { id: 'shot', name: 'battle.png', contentType: 'image/png', size: 1000,
        width: 750, height: 512, url: 'https://cdn.discordapp.com/attachments/1/2/battle.png' }]] : []);
    // A forward carries the original message's text and files in a snapshot and references that message.
    const post = (id, seconds, content, { image = false, author = 'member', forwarded = null } = {}) => ingestor.handleCreate({
        id, channelId, guildId: 'guild', content, author: { id: author, username: author, bot: false },
        createdAt: at(seconds), createdTimestamp: at(seconds).getTime(),
        reference: forwarded ? { type: 1, messageId: '1500000000000000000' } : null,
        messageSnapshots: forwarded ? new Collection([['1500000000000000000',
            { content: forwarded.content || '', attachments: files(forwarded.image), embeds: [] }]]) : undefined,
        url: `https://discord.com/channels/guild/${channelId}/${id}`,
        attachments: files(image)
    });
    return { rows, links, promotions, ocrHints, observed, flagged, post };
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

    assert.equal(parsed.ign, 'Magikarpsh');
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

test('the archive refresh retries every storage failure, reports each cause once and stops once stopped', async t => {
    const { PvpScoutIngestor } = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const { shutdownError } = require('../utils/abortable.js');
    const warnings = t.mock.method(console, 'warn', () => {});
    const logs = t.mock.method(console, 'log', () => {});
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const outage = () => Object.assign(new Error('MySQL is temporarily unavailable.'), { code: 'DATABASE_UNAVAILABLE' });
    const failures = [new Error('unknown column'), new Error('unknown column'), outage(), outage(), shutdownError()];
    let attempts = 0;
    const ingestor = new PvpScoutIngestor({ ocr: {}, channelId: '9', store: { ensureSchema: async () => {
        attempts++;
        if (!failures.length) ingestor.stopped = true;
        throw failures.shift() || shutdownError();
    } } });
    const started = ingestor.start();
    for (let step = 0; step < 8; step++) {
        await new Promise(setImmediate);
        t.mock.timers.tick(5000);
    }
    await started;
    assert.equal(attempts, 6);
    assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]),
        ['[CC LOG] [PvP Scout] Gold: Storage unavailable (unknown column); retrying automatically.'],
        'a failure that repeats is reported once');
    assert.deepEqual(logs.mock.calls.map(call => call.arguments[0]),
        ['[CC LOG] [PvP Scout] Gold: Storage unavailable (MySQL is temporarily unavailable.); retrying automatically.'],
        'a database outage raises no alert of its own');
});

// Rows as the archive saves them: a name posted alone, then one parsed message per Pokémon.
function headerRows(header, lines, { author = 'scout-a', start = Date.parse('2025-09-09T14:58:00Z'), step = 40_000 } = {}) {
    const row = (index, content) => {
        const parsed = extractScoutData({ content, attachments: [] });
        return { message_id: String(5000 + index), channel_id: 'c', author_id: author, created_at: new Date(start + index * step),
            message_content: content, attachments: [], classification: parsed.classification, review_status: parsed.reviewStatus,
            review_reason: parsed.reviewReason, opponent_ign: parsed.ign, ign_normalized: parsed.ignNormalized,
            team_text: parsed.teamText, notes: parsed.notes, reply_to_id: null, is_deleted: false };
    };
    return [row(0, header), ...lines.map((line, index) => row(index + 1, line))];
}

test('a name posted alone heads the Pokémon messages its author posts right after it', () => {
    const rows = headerRows('-YKHTSU', ['1.Ninetales alola freze dry encore aurora', '2.Volcarona timid leftovers subs quiver dance',
        '3. Annihilape careful leftovers taunt rage fist bulk up']);
    assert.equal(rows[0].classification, 'ignored');
    const result = buildGroupLinks(rows);
    assert.deepEqual(result.headers, [{ rootMessageId: '5000', ign: 'Ykhtsu', note: null }]);
    assert.deepEqual(result.links.map(link => link.rootMessageId), ['5000', '5000', '5000']);

    const spanish = headerRows('bagadzilla', ['clodsire toxic rocas terremoto recover', 'latios specs trick luster draco']);
    assert.equal(spanish[1].classification, 'ignored');
    assert.deepEqual(buildGroupLinks(spanish).headers.map(header => header.ign), ['Bagadzilla']);
});

test('a team number after a name posted alone becomes the note "Team 2"', () => {
    for (const header of ['-SHINYCHANSEY TEAM 2', 'SHINYCHANSEY team 2', '**SHINYCHANSEY T2**', 'SHINYCHANSEY (team 2)']) {
        const result = buildGroupLinks(headerRows(header, ['1. Latias scarf psiquic healing wish', '2. Rotom z hydro thunder wave defog']));
        assert.deepEqual(result.headers, [{ rootMessageId: '5000', ign: 'Shinychansey', note: 'Team 2' }], header);
    }
});

test('a lone word heads nothing without a Pokémon message from the same member right after it', () => {
    // Chat, a battle score, or a Pokémon or move name is never a name header.
    for (const header of ['Woah', '6x0', 'gg', 'clodsire', 'Protect', '<:samusz:719370013412294677>']) {
        const rows = headerRows(header, ['Same team as mcnutt']);
        assert.deepEqual(buildGroupLinks(rows).headers, [], header);
    }
    for (const header of ['6x0', 'clodsire', 'Protect']) {
        assert.deepEqual(buildGroupLinks(headerRows(header, ['latios scarf trick luster draco'])).headers, [], header);
    }
    const otherAuthor = headerRows('Nikolo13', ['1. Diancie mega diamon protect earth power moonblast']);
    otherAuthor[1].author_id = 'scout-b';
    assert.deepEqual(buildGroupLinks(otherAuthor).headers, []);
    const late = headerRows('Nikolo13', ['1. Diancie mega diamon protect earth power moonblast'], { step: 6 * 60_000 });
    assert.deepEqual(buildGroupLinks(late).headers, []);
    const screenshot = headerRows('Nikolo13', ['1. Diancie mega diamon protect earth power moonblast']);
    screenshot[0].attachments = [{ contentType: 'image/png', url: 'https://cdn.discordapp.com/a.png' }];
    assert.deepEqual(buildGroupLinks(screenshot).headers, []);
    const reviewed = headerRows('Nikolo13', ['1. Diancie mega diamon protect earth power moonblast']);
    reviewed[0].reviewed_by_id = 'officer';
    assert.deepEqual(buildGroupLinks(reviewed).headers, []);
});

test('a heading with a team number names the opponent and keeps "Team 2" as the note', () => {
    const team = '> 1. Metagross M: Power up punch, Meteor Smash, Bullet\n> 2. Azumarill JOLLY Sitrus: Belly drum, Aqua jet\n'
        + '> 3. Bisharp EVIOLITE\n> 4. Garchomp IMPISH, Rocky Helmet: Toxic';
    for (const heading of ['**Giini T2**', '**Giini** Team 2', 'Giini team 2', 'Giini (Team 2)', '**Giini (2)**', '**Giini [2]**']) {
        const parsed = extractScoutData({ content: `${heading}\n${team}`, attachments: [] });
        assert.equal(parsed.ign, 'Giini', heading);
        assert.equal(parsed.notes, 'Team 2', heading);
        assert.equal(parsed.rating, null, heading);
        assert.equal(parsed.reviewStatus, 'not_required', heading);
    }
    // A rating has more than one digit, in round or square brackets.
    for (const heading of ['**Giini (280)**', 'Giini [280]']) {
        const parsed = extractScoutData({ content: `${heading}\n${team}`, attachments: [] });
        assert.deepEqual([parsed.ign, parsed.rating, parsed.notes], ['Giini', 280, null], heading);
    }
});

test('a message with several numbered teams saves each team as its own report with its team number as the note', () => {
    const team = '> 1. Magnezone (Choice Scarf): Volt Switch, Flash Cannon\n> 2. Tornadus: Bleakwind Storm, Taunt, U-turn\n> 3. Slowking: Scald';
    const named = extractScoutData({ content: `**Vantienhero200**\n${team}\n\n**1Vall1an T2**\n${team}\n\n**Wyloria T3**\n${team}`, attachments: [] });
    assert.equal(named.ign, 'Vantienhero200');
    assert.deepEqual(named.extraSections.map(section => [section.ign, section.notes]), [['1Vall1an', 'Team 2'], ['Wyloria', 'Team 3']]);
    const second = extractScoutData({ content: `**Lordnaitikus47**\n${team}\n\n**2nd team**\n\n> 1. Ferrothorn: Spikes\n> 2. Hatterene: Calm mind`, attachments: [] });
    assert.equal(second.ign, 'Lordnaitikus47');
    assert.deepEqual(second.extraSections.map(section => [section.ign, section.notes, section.teamText]),
        [['Lordnaitikus47', 'Team 2', '- Ferrothorn: Spikes\n- Hatterene: Calm Mind']]);
});

test('a name posted alone names the report its Pokémon messages were already saved under', () => {
    const rows = headerRows('karvelas', ['zapdos timid z', 'hoopa banded', 'lando impish rocky']);
    for (const row of rows.slice(1)) row.root_message_id = '5000';
    const result = buildGroupLinks(rows);
    assert.deepEqual(result.headers, [{ rootMessageId: '5000', ign: 'Karvelas', note: null }]);
    assert.deepEqual([...result.messageRoots.values()], ['5000', '5000', '5000', '5000']);
});

test('a forwarded screenshot and text are read as the member\'s own message, never as a reply', async () => {
    const channel = liveScoutChannel('silver', '1553366937654788236');
    await channel.post('1574092751882944562', 0, '', { forwarded: { content: 'zapdos bold, heat wave', image: true } });
    const row = channel.rows.get('1574092751882944562');
    assert.equal(row.reply_to_id, null);
    assert.equal(row.opponent_ign, 'Mavywavy');
    assert.match(row.message_content, /zapdos bold/u);
    assert.equal(row.attachments.length, 1);
});

test('a new message that names a Pokémon the bot cannot identify sends its report to an officer', async () => {
    const ids = ['1574092751882944562', '1574092974806016031', '1574093195000000000', '1574093402000000000', '1574093600000000000'];
    const channel = liveScoutChannel('silver', '1553366937654788236');
    await channel.post(ids[0], 0, 'Rivalname');
    await channel.post(ids[1], 20, 'mangezone / sub thunder');
    await channel.post(ids[2], 40, 'chango chaos mismo set');
    await channel.post(ids[3], 60, 'cincerrede / u turn');
    await channel.post(ids[4], 80, 'gg');
    assert.deepEqual(ids.slice(1, 4).map(id => channel.rows.get(id).root_message_id), [ids[0], ids[0], ids[0]]);
    assert.equal(channel.rows.get(ids[4]).root_message_id, ids[4], 'chat is not part of the report');
    assert.deepEqual(channel.flagged, [[ids[0], 'chango chaos mismo set']]);
    assert.equal(channel.rows.get(ids[0]).review_status, 'pending');
    // The startup regroup joins the same messages, without flagging archived ones.
    const saved = ids.map(id => ({ ...channel.rows.get(id), root_message_id: id }));
    Object.assign(saved[0], { classification: 'ignored', opponent_ign: null, ign_normalized: null, ign_source: null, notes: null,
        review_status: 'not_required' });
    const regrouped = buildGroupLinks(saved);
    assert.deepEqual(ids.map(id => regrouped.messageRoots.get(id)), [ids[0], ids[0], ids[0], ids[0], ids[4]]);
});

test('a name posted alone heads the Pokémon messages posted after it live, as the startup regroup does', async () => {
    const ids = ['1574092751882944562', '1574092974806016031', '1574093195000000000', '1574093402000000000'];
    const lines = ['1.Ninetales alola freze dry encore aurora', '2.Volcarona timid leftovers subs quiver dance',
        '3. Annihilape careful leftovers taunt rage fist bulk up'];
    const channel = liveScoutChannel('silver', '1553366937654788236');
    await channel.post(ids[0], 0, '-YKHTSU team 2');
    for (const [index, line] of lines.entries()) await channel.post(ids[index + 1], 40 * (index + 1), line);
    const header = channel.rows.get(ids[0]);
    assert.deepEqual([header.classification, header.opponent_ign, header.notes, header.ign_source, header.review_status],
        ['scout', 'Ykhtsu', 'Team 2', 'name_header', 'not_required']);
    assert.deepEqual(ids.slice(1).map(id => channel.rows.get(id).root_message_id), [ids[0], ids[0], ids[0]]);
    assert.deepEqual(channel.observed, ids);
    const saved = ids.map(id => ({ ...channel.rows.get(id), root_message_id: id }));
    Object.assign(saved[0], { classification: 'ignored', opponent_ign: null, ign_normalized: null, ign_source: null, notes: null });
    const regrouped = buildGroupLinks(saved);
    assert.deepEqual(ids.map(id => regrouped.messageRoots.get(id)), ids.map(() => ids[0]));
    assert.deepEqual(regrouped.headers, [{ rootMessageId: ids[0], ign: 'Ykhtsu', note: 'Team 2' }]);

    const late = liveScoutChannel('silver', '1553366937654788236');
    await late.post(ids[0], 0, '-YKHTSU');
    await late.post(ids[1], 6 * 60, lines[0]);
    assert.deepEqual([late.rows.get(ids[0]).classification, late.rows.get(ids[1]).root_message_id], ['ignored', ids[1]]);
    const other = liveScoutChannel('silver', '1553366937654788236');
    await other.post(ids[0], 0, '-YKHTSU');
    await other.post(ids[1], 40, lines[0], { author: 'another-member' });
    assert.deepEqual([other.rows.get(ids[0]).classification, other.links], ['ignored', []]);
});

test('a catch-up applies edits that no event reported, but not those that are already saved or decided', async t => {
    const { PvpScoutIngestor } = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const { contentHash } = require('../features/pvp-scouting/PvpScoutStore.js');
    const lines = [];
    for (const level of ['log', 'warn']) t.mock.method(console, level, line => lines.push(line));
    const postedAt = Date.parse('2026-12-18T08:00:00Z'), editedAt = postedAt + 60 * 60_000;
    const posted = (id, content, { edited = true, author = 'member' } = {}) => ({ id, channelId: '9', content, attachments: new Map(), embeds: [],
        author: { id: author }, createdAt: new Date(postedAt), createdTimestamp: postedAt, editedTimestamp: edited ? editedAt : null });
    const messages = [posted('101', 'new text'), posted('102', 'known edit'), posted('103', 'same text'), posted('104', 'waiting'),
        posted('105', 'removed'), posted('106', 'original', { edited: false }), posted('107', 'broken'), posted('108', 'not archived')];
    const row = (content, extra = {}) => ({ content_hash: contentHash({ content, attachments: [] }), edited_at: null, is_deleted: 0, ...extra });
    const rows = new Map([['101', row('old text')], ['102', row('older text', { edited_at: new Date(editedAt - 400) })], ['103', row('same text')],
        ['104', row('old text')], ['105', row('old text', { is_deleted: 1 })], ['106', row('imported with other rules')], ['107', row('old text')]]);
    const reviews = new Map([['104', { status: 'rejected', after: { contentHash: contentHash({ content: 'waiting', attachments: [] }) } }]]);
    const cursors = [];
    const ingestor = new PvpScoutIngestor({ client: {}, ocr: {}, channelId: '9', feedback: {}, store: {
        getCatchupCursor: async () => '200', saveCatchupCursor: async id => { cursors.push(id); },
        getMessage: async id => rows.get(id) || null, getEditReview: async id => reviews.get(id) || null } });
    ingestor.getChannel = async () => ({ messages: { fetch: async () => new Map(messages.map(message => [message.id, message])) } });
    const applied = [];
    ingestor.handleUpdate = async message => {
        if (message.id === '107') throw new Error('unreadable message');
        applied.push(message.id);
    };
    await ingestor.catchUpMessages();
    assert.deepEqual(applied, ['101']);
    assert.deepEqual(cursors, ['108']);
    assert.match(lines[0], /Missed edit of 107 could not be applied: unreadable message$/u);
    assert.match(lines[1], /Catch-up complete: 8 checked, 0 new, 1 edited, 1 page /u);

    ingestor.handleUpdate = async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); };
    await assert.rejects(ingestor.catchUpMessages(), { code: 'ECONNRESET' });
    assert.equal(cursors.length, 1, 'the whole catch-up is repeated after a connection failure');
});

test('a failed catch-up runs again with growing waits until it succeeds, and raises one alert per cause', async t => {
    const EventEmitter = require('node:events');
    const { PvpScoutIngestor } = require('../features/pvp-scouting/PvpScoutIngestor.js');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const warnings = [];
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', line => warnings.push(line));
    const store = { ensureSchema: async () => {}, autocomplete: async () => [], refreshAutomaticRecords: async () => 0,
        listMessagesAfter: async () => [], promoteRootIgn: async () => {}, setRootLinks: async () => {} };
    const client = Object.assign(new EventEmitter(), { guilds: { cache: new Map() } });
    const ingestor = new PvpScoutIngestor({ client, store, ocr: {}, channelId: '9',
        feedback: { restorePending: async () => {}, stop: async () => {} } });
    const failures = [Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }), new Error('Unknown column'), new Error('Unknown column')];
    let runs = 0;
    ingestor.catchUpMessages = async () => {
        const failure = failures[runs++];
        if (failure) throw failure;
        ingestor.catchupReady = true;
    };
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

    await ingestor.start();
    await settle();
    for (const [minutes, expectedRuns] of [[1, 2], [2, 3], [4, 4]]) {
        t.mock.timers.tick(minutes * 60_000 - 1);
        await settle();
        assert.equal(runs, expectedRuns - 1, `waits ${minutes} minute(s)`);
        t.mock.timers.tick(1);
        await settle();
        assert.equal(runs, expectedRuns);
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Catch-up paused: Unknown column; retrying automatically\.$/u);
    t.mock.timers.tick(24 * 60 * 60_000);
    await settle();
    assert.equal(runs, 4, 'a completed catch-up does not repeat');

    // A live message that could not be archived leaves a gap for the next catch-up.
    ingestor.saveMessage = async () => { throw new Error('MySQL is temporarily unavailable'); };
    await assert.rejects(ingestor.handleCreate({ id: '10', attachments: new Map(), embeds: [] }), /temporarily unavailable/u);
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(runs, 5);
    ingestor.catchupReady = false;
    ingestor.retryCatchup();
    await ingestor.stop();
    t.mock.timers.tick(24 * 60 * 60_000);
    await settle();
    assert.equal(runs, 5, 'no catch-up starts after stop()');
});

test('PvpScoutIngestor runs non-overlapping catch-up after missing events, ignores ShardResume and removes listeners on stop', async t => {
    const EventEmitter = require('node:events');
    const { Events } = require('discord.js');
    const { PvpScoutIngestor } = require('../features/pvp-scouting/PvpScoutIngestor.js');
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', () => {});

    const client = Object.assign(new EventEmitter(), { guilds: { cache: new Map() } });
    const store = {
        ensureSchema: async () => {},
        autocomplete: async () => [],
        refreshAutomaticRecords: async () => 0,
        listMessagesAfter: async () => [],
        promoteRootIgn: async () => {},
        setRootLinks: async () => {}
    };
    const ingestor = new PvpScoutIngestor({
        client,
        store,
        ocr: {},
        channelId: '9',
        feedback: { restorePending: async () => {}, stop: async () => {} }
    });
    let catchupCalls = 0;
    let maxConcurrent = 0;
    let active = 0;
    let releaseFirst = null;
    ingestor.catchUpMessages = async () => {
        catchupCalls++;
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        if (catchupCalls === 1) {
            await new Promise(resolve => { releaseFirst = resolve; });
        }
        active--;
    };

    await ingestor.start();
    assert.equal(catchupCalls, 1);
    assert.equal(client.listenerCount(Events.ShardReady), 1);

    client.emit(Events.ShardResume, 0, 1);
    await new Promise(setImmediate);
    assert.equal(catchupCalls, 1, 'ShardResume must not trigger history catch-up');

    client.emit(Events.ShardReady, 0);
    client.emit(Events.ShardReady, 0);
    await new Promise(setImmediate);
    assert.equal(catchupCalls, 1, 'overlapping ShardReady events must not start concurrent catch-ups');

    releaseFirst();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(catchupCalls, 2, 'multiple overlapping ShardReady events coalesce into one follow-up catch-up');
    assert.equal(maxConcurrent, 1);

    client.emit(Events.GuildUnavailable, {});
    await new Promise(setImmediate);
    assert.equal(catchupCalls, 2);
    client.emit(Events.GuildAvailable, {});
    await new Promise(setImmediate);
    assert.equal(catchupCalls, 3, 'the end of a server outage without a new session is caught up too');

    await ingestor.stop();
    for (const event of [Events.ShardReady, Events.GuildUnavailable, Events.GuildAvailable]) assert.equal(client.listenerCount(event), 0);
    client.emit(Events.ShardReady, 0);
    await new Promise(setImmediate);
    assert.equal(catchupCalls, 3);
});
