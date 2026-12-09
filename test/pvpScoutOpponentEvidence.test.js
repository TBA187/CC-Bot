// Check opponent selection against screenshot evidence and the guild roster.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { candidateFromOcr, extractRating, extractScoutData, nameFromResultLine, ocrMisreadOf, opponentFromBattleBanner }
    = require('../features/pvp-scouting/PvpScoutParser.js');
const { reviewPatternKey } = require('../features/pvp-scouting/ScoutReviewLearning.js');

const image = { id: 'image-1', name: 'scout.png', contentType: 'image/png', width: 900, height: 500 };

test('a nameless six-Pokémon preview cannot make its last Pokémon the opponent IGN', () => {
    const text = 'Volcarona, Dragapult, Landorus, Keldeo-Resolute, Toxapex,\nDiancie';
    for (const lines of [[], text.split('\n'), text.split('\n').map(text => ({ text }))]) {
        assert.equal(candidateFromOcr(text, lines, { width: 383, height: 42 }), null);
        const parsed = extractScoutData({ content: '', attachments: [{ ...image, width: 383, height: 42 }] }, {
            ocrResults: [{ attachmentId: image.id, text, lines }]
        });
        assert.equal(parsed.ign, null);
        assert.equal(parsed.classification, 'review');
        assert.equal(parsed.reviewStatus, 'pending');
        assert.match(parsed.reviewReason, /Could not identify the opponent IGN/u);
        assert.equal(parsed.ocrText, text);
    }
});

test('unlabelled result-card OCR ignores species names and retains real opponent candidates', () => {
    for (const name of ['Diancie', 'Zapdos', 'Keldeo-Resolute']) {
        assert.equal(candidateFromOcr(`Rating: +15\n${name}`), null);
        assert.equal(candidateFromOcr(`Rating: +15\n${name}`, [
            { text: name, bbox: { x0: 10, x1: 120, y0: 450, y1: 470 } }
        ], { width: 900, height: 500 }), null);
    }
    // A known opponent takes the spelling the game shows (IGN_DISPLAY_NAMES).
    assert.equal(candidateFromOcr('Rating: +15\nGDarch').ign, 'Gdarch');
    assert.equal(candidateFromOcr('Dianciefan', ['Dianciefan']).ign, 'Dianciefan');
});

test('a result card names the opponent on its result line, not a battle-history row below it', () => {
    const lines = [
        { text: '— Scoutname ¥ Rating: +13', bbox: { x0: 0, y0: 0, x1: 344, y1: 24 } },
        { text: 'Que 100 Fgre100 100 W100 W100 100', bbox: { x0: 54, y0: 106, x1: 339, y1: 119 } },
        { text: 'Il Rivalname K.O.', bbox: { x0: 40, y0: 130, x1: 344, y1: 144 } },
        { text: ': on Fis Rivalname Win Pv, Rant', bbox: { x0: 0, y0: 148, x1: 353, y1: 172 } },
        { text: ': otherbattle', bbox: { x0: 0, y0: 170, x1: 87, y1: 180 } }
    ];
    const text = lines.map(line => line.text).join('\n');
    const info = { width: 353, height: 180, cardRect: { left: 0, top: 7, width: 353, height: 180 } };
    assert.deepEqual(candidateFromOcr(text, lines, info), { ign: 'Rivalname', confidence: 0.86, source: 'result_card_ocr' });
    assert.equal(candidateFromOcr(text).ign, 'Rivalname');
    assert.equal(nameFromResultLine('Il Rivalname K.O.'), 'Rivalname');
    const parsed = extractScoutData({ content: '', attachments: [{ ...image, width: 462, height: 187 }] }, {
        ocrResults: [{ attachmentId: image.id, text, lines, ocrWidth: 353, ocrHeight: 180, cardRect: info.cardRect }]
    });
    assert.equal(parsed.ign, 'Rivalname');
});

test('species-named players remain valid in explicit fields, focused reads and stored-name validation', () => {
    for (const text of ['Opponent IGN: Diancie', 'Inspect: Diancie\nName: Diancie', 'Reporter VS Diancie']) {
        assert.equal(candidateFromOcr(text).ign, 'Diancie');
    }
    assert.equal(candidateFromOcr('Diancie', [], { focusedIgn: 'Diancie', focusedConfidence: 0.95 }).ign, 'Diancie');
    assert.equal(nameFromResultLine('Diancie'), 'Diancie');
});

test('a framed focused opponent stays accepted when its score is 88 percent', () => {
    const parsed = extractScoutData({ content: '', attachments: [image] }, {
        ocrResults: [{ attachmentId: image.id, text: 'Beboo1 Rating: -8\nMiltos7',
            focusedIgn: 'Miltos7', focusedConfidence: 0.88, focusedSource: 'result_card_ocr',
            focusedScanAttempted: true, cardRect: { left: 10, top: 10, width: 800, height: 460 } }],
        memberContext: { authorNames: ['Beboo1'], memberNames: ['Beboo1'] }
    });
    assert.equal(parsed.ign, 'Miltos7');
    assert.equal(parsed.reviewStatus, 'not_required');
    assert.equal(parsed.ignConfidence, 0.88);
});

test('a single unframed and unsupported focused name remains in review', () => {
    const parsed = extractScoutData({ content: '', attachments: [image] }, {
        ocrResults: [{ attachmentId: image.id, text: 'Rating: +15\nUnknownName',
            focusedIgn: 'UnknownName', focusedConfidence: 0.86, focusedSource: 'result_card_ocr' }]
    });
    assert.equal(parsed.ign, 'UnknownName');
    assert.equal(parsed.reviewStatus, 'pending');
});

test('saved battle OCR selects the nonmember side even when another member posted the screenshot', () => {
    const parsed = extractScoutData({ content: '', attachments: [image] }, {
        ocrResults: [{ attachmentId: image.id, text: 'Miltos7 VS. Beboo1', battlePairAmbiguous: true }],
        memberContext: { authorNames: ['Spectator'], memberNames: ['Spectator', 'Beboo1'] }
    });
    assert.equal(parsed.ign, 'Miltos7');
    assert.equal(parsed.reviewStatus, 'not_required');
});

test('a banner containing two roster members stays ambiguous without the author side', () => {
    const read = opponentFromBattleBanner('Beboo1 VS. Vangogsan', {
        authorNames: ['Spectator'], memberNames: ['Beboo1', 'Vangogsan', 'Spectator']
    });
    assert.equal(read.ign, null);
    assert.equal(read.ambiguous, true);
});

test('a labelled actual guild-member opponent is accepted and the reporter is excluded', () => {
    const parsed = extractScoutData({ content: '', attachments: [image] }, {
        ocrResults: [{ attachmentId: image.id,
            text: 'System: Ranked Opponent Found: Charank358 (350)\nSystem: Teampreview vs Charank358\nZapdos, Keldeo, Ditto' }],
        memberContext: { authorNames: ['Beboo1'], memberNames: ['Beboo1', 'Charank358'] }
    });
    assert.equal(parsed.ign, 'Charank358');
    assert.equal(parsed.rating, 350);
    assert.equal(parsed.reviewStatus, 'not_required');
});

test('the reporting member cannot become their own opponent even on a labelled OCR line', () => {
    const parsed = extractScoutData({ content: '', attachments: [image] }, {
        ocrResults: [{ attachmentId: image.id, text: 'System: Ranked Opponent Found: Beboo1 (350)' }],
        memberContext: { authorNames: ['Beboo1'], memberNames: ['Beboo1'] }
    });
    assert.equal(parsed.ign, null);
    assert.equal(parsed.reviewStatus, 'pending');
});

test('roster membership does not change validation for clear typed or screenshot opponents', () => {
    for (const ign of ['Twinsoul', 'Charank358']) {
        const fixtures = [
            { message: { content: `${ign}\nHeatran: Taunt\nClefable: Moonblast`, attachments: [] } },
            { message: { content: `Opponent IGN: ${ign}\nHeatran: Taunt`, attachments: [] } },
            { message: { content: '', attachments: [image] }, ocrResults: [{ attachmentId: image.id,
                text: `Inspect: ${ign}\nName: ${ign}\nPvP\nRating: 383\nWins: 317\nLosses: 169` }] },
            { message: { content: ign, attachments: [image] }, ocrResults: [{ attachmentId: image.id,
                text: `Opponent IGN: ${ign}\nZapdos, Keldeo, Ditto` }] }
        ];
        for (const { message, ocrResults = [] } of fixtures) {
            const baseline = extractScoutData(message, { ocrResults });
            const parsed = extractScoutData(message, { ocrResults,
                memberContext: { authorNames: ['Reporter'], memberNames: ['Reporter', ign] } });
            assert.equal(parsed.ign, ign);
            assert.equal(parsed.reviewStatus, 'not_required');
            assert.deepEqual(parsed, baseline);
        }
    }
});

test('guild-member opponents still need review when names conflict or evidence is weak', () => {
    const memberContext = { authorNames: ['Reporter'], memberNames: ['Reporter', 'Twinsoul'] };
    const conflict = extractScoutData({ content: 'Opponent IGN: Twinsoul', attachments: [image] }, {
        memberContext, ocrResults: [{ attachmentId: image.id, text: 'Opponent IGN: Miltos7' }]
    });
    assert.equal(conflict.reviewStatus, 'pending');
    assert.match(conflict.reviewReason, /different opponents/u);
    const weak = extractScoutData({ content: 'Twinsoul', attachments: [image] }, { memberContext });
    assert.equal(weak.reviewStatus, 'pending');
    assert.match(weak.reviewReason, /unlabeled line/u);
});

for (const [source, content] of [
    ['named_report', 'Miltos7 -> Heatran: Taunt\nClefable: Moonblast'],
    ['leading_ign_team', 'Miltos7\nHeatran: Taunt\nClefable: Moonblast'],
    ['first_line', '> Miltos7\nHeatran: Taunt\nClefable: Moonblast'],
    ['numbered_team_heading', '> Miltos7\n1. Heatran: Taunt\n2. Clefable: Moonblast\n3. Keldeo: Scald\n4. Zapdos: Roost']
]) test(`populated ${source} review history accepts clear opponents with or without a roster match`, () => {
    for (const hasImage of [false, true]) for (const isMember of [false, true]) {
        const message = { content, attachments: hasImage ? [image] : [] };
        const baseline = extractScoutData(message);
        assert.equal(baseline.ignSource, source);
        const sourceStats = new Map([[reviewPatternKey(source, hasImage, 'none'),
            { confirmed: 4, changedIgn: 3, rejected: 0 }]]);
        const parsed = extractScoutData(message, { reviewLearning: { sourceStats },
            memberContext: { authorNames: ['Reporter'], memberNames: isMember ? ['Reporter', 'Miltos7'] : ['Reporter'] } });
        assert.equal(parsed.ign, 'Miltos7');
        assert.equal(parsed.reviewStatus, 'not_required');
        assert.deepEqual(parsed, baseline);
    }
});

test('off-topic generic names remain ignored', () => {
    for (const content of ['he has a Gliscor lol', 'for me Clefable is annoying']) {
        const parsed = extractScoutData({ content, attachments: [] });
        assert.equal(parsed.classification, 'ignored');
        assert.equal(parsed.ign, null);
    }
});

test('a species joined to a move is team detail rather than an inferred opponent name', () => {
    const content = 'Gliscor-protectq substitute, toxic and eq, Tornadus - rocky helmet, defog, u-turn, mega latias- ice beam, calm mind, roost, psyshock, lando- choice scarf- eq, azumarill- choice band';
    const parsed = extractScoutData({ content, attachments: [] });
    assert.equal(parsed.ign, null);
    assert.match(parsed.teamText, /Gliscor: Protect, Substitute, Toxic, Earthquake/u);
    const named = extractScoutData({ content: 'Charizardfan\nHeatran: Taunt\nClefable: Moonblast', attachments: [] });
    assert.equal(named.ign, 'Charizardfan');
});

test('opponent rating survives screenshot line wraps and belongs to the selected opponent', () => {
    assert.equal(extractRating('System: Ranked Opponent Found: Ferocityy (309)', 'Ferocityy', { fromOcr: true }), 309);
    assert.equal(extractRating('System: Ranked Opponent Found: Ferocityy\n(241)', 'Ferocityy', { fromOcr: true }), 241);
    assert.equal(extractRating('System: Ranked Opponent Found: OtherPlayer (309)', 'Ferocityy', { fromOcr: true }), null);
    assert.equal(extractRating('Beboo1 Rating: +17\nFerocityy', 'Ferocityy', { fromOcr: true }), null);
    assert.equal(extractRating('Beboo1 Rating: -8\nFerocityy', 'Ferocityy', { fromOcr: true }), null);
    assert.equal(extractRating('Ferocityy ( 400rt )\nZapdos: Roost', 'Ferocityy'), 400);
});

test('an inspect-profile rating belongs to the selected name and excludes result deltas', () => {
    const profile = 'Inspect: Goias\nName: Goias\nPvP\nRating: 383\nWins: 317\nLosses: 169';
    assert.equal(extractRating(profile, 'Goias', { fromOcr: true }), 383);
    assert.equal(extractRating(profile, 'OtherPlayer', { fromOcr: true }), null);
    assert.equal(extractRating('Goias Rating: +17\nWins: 317\nLosses: 169', 'Goias', { fromOcr: true }), null);
    assert.equal(extractRating('Inspect: Goias\nRating: -8\nWins: 317\nLosses: 169', 'Goias', { fromOcr: true }), null);
});

const twoScouts = ign => ({ ign, authorIds: ['scout-a', 'scout-b'] });
const card = { left: 0, top: 0, width: 900, height: 500 };
const teamBelow = '\nhoopa choice band\ngardevoir timid\nlando scarf u-turn';

test('a misspelt Pokémon at the start of a team is never read as the opponent', () => {
    const followUp = extractScoutData({ content: 'dragaput u-turn, will-o-wisp, dragon dart, hoopa choice band, gardevoir timid spd 31,',
        attachments: [] });
    assert.deepEqual([followUp.ign, followUp.classification, followUp.reviewStatus], [null, 'review', 'pending']);
    assert.match(followUp.reviewReason, /opponent IGN is unclear/u);
    assert.match(followUp.teamText, /^- Dragapult: U-turn, Will-O-Wisp, Dragon Darts$/mu);
    for (const content of ['dragaput: u-turn, will-o-wisp, hoopa band', `dragaput${teamBelow}`,
        '+ anihilape ( final gambit ) \n+ magnezone iron def body press\n+ Tinkaton h.a Z steel']) {
        assert.equal(extractScoutData({ content, attachments: [] }).ign, null, content);
    }
});

test('opponent names that resemble a Pokémon stay names when the text treats them as one', () => {
    // Two letters from Magikarp and followed by a team rather than Magikarp's own moves.
    assert.equal(extractScoutData({ content: 'Magikarpsh dragapult, hoopa, gardevoir, landorus', attachments: [] }).ign, 'Magikarpsh');
    // One letter from Gengar: a name several scouts reported is kept, an unknown one waits for review.
    const content = `Gengarr${teamBelow}`;
    assert.equal(extractScoutData({ content, attachments: [] }, { knownIgnEvidence: [twoScouts('Gengarr')] }).ign, 'Gengarr');
    assert.equal(extractScoutData({ content, attachments: [] }).ign, null);
});

test('an image caption that misspells a Pokémon leaves the opponent to the screenshot', () => {
    const parsed = extractScoutData({ content: 'dragaput', attachments: [image] }, { ocrResults: [{ attachmentId: image.id,
        text: 'Mavywavy surrendered.', focusedIgn: 'Mavywavy', focusedConfidence: 0.94, focusedSource: 'result_card_ocr', cardRect: card }] });
    assert.deepEqual([parsed.ign, parsed.reviewStatus], ['Mavywavy', 'not_required']);
});

test('OCR lookalike misreadings are told apart from other spelling differences', () => {
    // Typed spellings that officers kept over the screenshot reading.
    for (const [typed, read] of [['Normalthing', 'Normailthing'], ['Normalthing', 'Normatlthing'], ['Hoangle1', 'Hoanglel'],
        ['Davel1ngo', 'Davelingo'], ['nottanyaa', 'Nottamyaa'], ['jimmyspan7', 'Jimmyspan'], ['Mvtson', 'Mutson'],
        ['Justbillionare', 'Justhillionare'], ['c1qiqbtw', 'C1qigibtw'], ['Goldenp1kachu', 'Go1denPikachu'], ['Temi88', 'Temi8s'],
        // Reads seen in archived screenshots: an edge letter lost, a letter pair merged or split, 4 read as d.
        ['Lvapokemon', 'vapokemon'], ['Xsamuel07', 'samuel0'], ['Financebro', 'Fmancebro'], ['Justbillionare', 'Justbhillionare'],
        ['Mavywavy', 'Mawvywavy'], ['Lasthope4', 'Lasthoped']]) {
        assert.equal(ocrMisreadOf(typed, read), true, `${typed} / ${read}`);
    }
    // A letter the member added or left out, unrelated letters, identical and short names are not misreadings.
    for (const [typed, read] of [['Jacktermac', 'Jackstermac'], ['Lysandfre', 'Lysandre'], ['madhavxdark', 'Madhavxzdark'],
        ['Normalthing', 'Mosmalthine'], ['Normalthing', 'Normalshing'], ['Normalthing', 'normalthing'], ['lev1', 'levl']]) {
        assert.equal(ocrMisreadOf(typed, read), false, `${typed} / ${read}`);
    }
});

test('a typed name wins over a screenshot that misreads its lookalike letters', () => {
    const parsed = extractScoutData({ content: 'Mvtson\nMega manectric - volt switch\nTornadus - u-turn', attachments: [image] },
        { ocrResults: [{ attachmentId: image.id, text: 'Mutson K.O.', focusedIgn: 'Mutson', focusedConfidence: 0.91,
            focusedSource: 'result_card_ocr', cardRect: card }] });
    assert.deepEqual([parsed.ign, parsed.reviewStatus, parsed.reviewReason], ['Mvtson', 'not_required', null]);
});

test('a screenshot-only read with lookalike letters becomes the name other scouts reported', () => {
    const read = (name, knownIgnEvidence = [twoScouts('Gal1leo')]) => extractScoutData({ content: '', attachments: [image] }, {
        knownIgnEvidence, ocrResults: [{ attachmentId: image.id, text: `Rating: -12\n${name} K.O.`, focusedIgn: name,
            focusedConfidence: 0.89, focusedSource: 'result_card_ocr', cardRect: card }] });
    const mapped = read('Gallleo');
    assert.deepEqual([mapped.ign, mapped.reviewStatus], ['Gal1leo', 'not_required']);
    assert.equal(read('Gallleo', []).ign, 'Gallleo');
    assert.equal(read('Galileo2').ign, 'Galileo2', 'a different trailing character is another name');
});

test('a typed name copied with lookalike letters becomes the name other scouts reported', () => {
    const parsed = extractScoutData({ content: `Go1denPikachu${teamBelow}`, attachments: [] },
        { knownIgnEvidence: [twoScouts('Goldenp1kachu')], authorId: 'reporter' });
    assert.deepEqual([parsed.ign, parsed.ignSource, parsed.reviewStatus], ['Goldenp1kachu', 'known_scouts', 'not_required']);
});

test('a known opponent typed with a space above the team is joined back together', () => {
    const content = '90s kid\nGliscor: rocks, earthquake, protect, toxic\nClefable (unaware): cosmic power, moonblast';
    const parsed = extractScoutData({ content, attachments: [] }, { knownIgnEvidence: [twoScouts('90skid')] });
    assert.deepEqual([parsed.ign, parsed.reviewStatus, parsed.notes], ['90skid', 'not_required', null]);
    assert.equal(extractScoutData({ content, attachments: [] }).ign, null, 'an unknown spaced name is not guessed');
    assert.equal(extractScoutData({ content: 'Rain team\nPelipper: scald\nKingdra: rain dance', attachments: [] },
        { knownIgnEvidence: [twoScouts('90skid')] }).ign, null);
});

test('a rating is found beside an OCR lookalike spelling of the opponent', () => {
    assert.equal(extractRating('System: Ranked Opponent Found: NOche (376)', 'N0che', { fromOcr: true }), 376);
    assert.equal(extractRating('Go1denPikachu (300)\nZapdos: Roost', 'Goldenp1kachu'), 300);
    assert.equal(extractRating('System: Ranked Opponent Found: Nacho (376)', 'N0che', { fromOcr: true }), null);
});

test('screenshots that read one name with lookalike letters do not name different opponents', () => {
    const second = { ...image, id: 'image-2' };
    const read = (id, name) => ({ attachmentId: id, text: `${name} surrendered.`, focusedIgn: name, focusedConfidence: 0.94,
        focusedSource: 'result_card_ocr', cardRect: card });
    const message = { content: 'Normalthing\nSkarmory: Spikes, Roost\nChansey: Seismic Toss', attachments: [image, second] };
    const same = extractScoutData(message, { ocrResults: [read(image.id, 'Normalthing'), read(second.id, 'Normailthing')] });
    assert.deepEqual([same.ign, same.reviewStatus], ['Normalthing', 'not_required']);
    const different = extractScoutData(message, { ocrResults: [read(image.id, 'Normalthing'), read(second.id, 'Mavywavy')] });
    assert.match(different.reviewReason, /Screenshots identify different opponents/u);
});

test('close-up reads that differ from the typed name only by lookalike letters confirm it', async () => {
    const sharp = require('sharp');
    const { PvpScoutOcr } = require('../features/pvp-scouting/PvpScoutOcr.js');
    // A dark result panel with six red team circles and no blue frame.
    const circles = Array.from({ length: 6 }, (_, index) => `<circle cx="${75 + index * 150}" cy="110" r="40" fill="#c0392b"/>`).join('');
    const panel = await sharp(Buffer.from(`<svg width="900" height="300" xmlns="http://www.w3.org/2000/svg">`
        + `<rect width="100%" height="100%" fill="#101820"/>${circles}</svg>`)).png().toBuffer();
    const analyze = async (typedIgn, closeUps) => {
        let next = 0;
        const workerPool = { run: task => task(), async recognize(_image, options = {}) {
            if (options.tessedit_char_whitelist) return { data: { text: closeUps[next++ % closeUps.length], confidence: 72 } };
            // The whole panel is read without options; battle banners are read with a page mode only.
            return { data: { text: Object.keys(options).length ? '' : 'Lv100 Lv100 Lv100\nSurrendered', confidence: 80, blocks: [] } };
        } };
        const ocr = new PvpScoutOcr({ workerPool, fetch: async () => new Response(panel, { headers: { 'content-type': 'image/png' } }) });
        return ocr.analyzeAttachment({ id: 'card', name: 'card.png', url: 'https://cdn.discordapp.com/attachments/1/2/card.png' },
            'message', typedIgn);
    };
    const misreads = ['Normailthing', 'Normatlthing', 'Normalthinq', 'Normaithing'];
    const confirmed = await analyze('Normalthing', misreads);
    assert.equal(confirmed.error, null);
    assert.deepEqual([confirmed.focusedIgn, confirmed.focusedConfidence, confirmed.focusedSource], ['Normalthing', 0.9, 'result_card_ocr']);
    assert.equal((await analyze(null, misreads)).focusedIgn, null, 'without a typed name no single reading wins');
    assert.equal((await analyze('Normalthing', ['Mavywavy', 'Kirby123', 'Zzzzzz', 'Abcdefg'])).focusedIgn, null);
});

test('junk names from the last screenshot line become Not detected unless scouts reported them', () => {
    const read = (name, knownIgnEvidence = []) => extractScoutData({ content: '', attachments: [image] },
        { knownIgnEvidence, ocrResults: [{ attachmentId: image.id, text: `Rating: +15\n${name}` }] });
    for (const junk of ['gm', '5A', 'pen', 'FHI.', 'ERE.']) {
        const parsed = read(junk);
        assert.deepEqual([parsed.ign, parsed.reviewStatus], [null, 'pending'], junk);
        assert.match(parsed.reviewReason, /Could not identify the opponent IGN/u);
    }
    assert.equal(read('venuus').ign, 'Venuus', 'an ordinary name still reaches review');
    assert.equal(read('GDarch').ign, 'Gdarch');
    assert.equal(read('Ren', [{ ign: 'Ren', authorIds: ['scout-a'] }]).ign, 'Ren', 'a short name a scout reported stays');
});

test('a typed typo of a name that the author and another scout reported becomes that name', () => {
    const content = 'Opponent IGN : shadowngon\n . uxie ( focus sash ) : stealth rock - trick room - yawn\n'
        + ' . hatterene ( focus sash) : trick room - healing wish\n . porygon : trick room - teleport';
    const known = authorIds => [{ ign: 'shadowgon', authorIds,
        teamTexts: ['- Slowbro: Future Sight\n- Hatterene: Healing Wish\n- Porygon: Trick Room'] }];
    const parsed = extractScoutData({ content, attachments: [] }, { knownIgnEvidence: known(['reporter', 'scout-b']), authorId: 'reporter' });
    assert.deepEqual([parsed.ign, parsed.ignSource, parsed.reviewStatus], ['shadowgon', 'known_scouts', 'not_required']);
    // The author's own reports alone never establish a spelling.
    const alone = extractScoutData({ content, attachments: [] }, { knownIgnEvidence: known(['reporter']), authorId: 'reporter' });
    assert.equal(alone.ign, 'shadowngon');
});

test('a report saved under a known spelling keeps the rating written beside the typed name', () => {
    const parsed = extractScoutData({ content: 'Osquiir93 (265):  Rotom (wilowisp, defog, hydro, volt), tornadus (uturn, knock off), '
        + 'aegislash (sub, king shield,toxic), ferrothorn, garchomp, alakazam', attachments: [] },
    { knownIgnEvidence: [{ ign: 'Osqiir93', authorIds: ['scout-a', 'scout-b'],
        teamTexts: ['- Ferrothorn: Spikes\n- Garchomp: Earthquake\n- Latios: Recover'] }], authorId: 'reporter' });
    assert.deepEqual([parsed.ign, parsed.rating, parsed.reviewStatus], ['Osqiir93', 265, 'not_required']);
    assert.equal(extractRating('Osquiir93 (265): Rotom', ['Osqiir93', 'Osquiir93']), 265);
});

test('an aside in parentheses before the opponent heading is kept as a note', () => {
    const parsed = extractScoutData({ content: '(Mavuika) Anhklopper123 (331):  Keldeo specs? (flip turn, secret sword), '
        + 'Metagross (zen), garchomp (z dragon, earthquake), Corviknight rocky (iron defense, body press, roost)', attachments: [] });
    assert.deepEqual([parsed.ign, parsed.rating, parsed.reviewStatus, parsed.notes], ['Anhklopper123', 331, 'not_required', '(Mavuika)']);
    assert.match(parsed.teamText, /^- Metagross: Zen Headbutt$/mu);
    assert.doesNotMatch(parsed.teamText, /Mavuika|Anhklopper123/u);
    // A number in parentheses is not an aside, and an aside needs a readable heading after it.
    assert.equal(extractScoutData({ content: '(331) Keldeo specs, Metagross zen', attachments: [] }).notes?.includes('(331)') ?? false, false);
    assert.equal(extractScoutData({ content: '(unsure) maybe scarf', attachments: [] }).ign, null);
});

test('similar known names list typo and lookalike spellings that more scouts reported, most reported first', () => {
    const { similarKnownNames } = require('../features/pvp-scouting/PvpScoutParser.js');
    const evidence = [{ ign: 'osqiir93', authorIds: ['a', 'b'] }, { ign: 'Osqiir94', authorIds: ['c'] },
        { ign: 'Normalthing', authorIds: ['a', 'b', 'c'] }, { ign: 'Gengar', authorIds: ['a'] },
        { ign: 'Blackbird', authorIds: ['a', 'b', 'c'] }, { ign: 'Blackbirb', authorIds: ['d', 'e'] }];
    assert.deepEqual(similarKnownNames('Osquiir93', evidence), [{ ign: 'osqiir93', scouts: 2 }]);
    assert.deepEqual(similarKnownNames('Blackbir', evidence), [{ ign: 'Blackbird', scouts: 3 }, { ign: 'Blackbirb', scouts: 2 }]);
    assert.deepEqual(similarKnownNames('Normatlthing', evidence), [{ ign: 'Normalthing', scouts: 3 }]);
    // A name is never pointed at a spelling that fewer scouts reported, nor at another numbered account.
    assert.deepEqual(similarKnownNames('Blackbirb', evidence), [{ ign: 'Blackbird', scouts: 3 }]);
    assert.deepEqual(similarKnownNames('Blackbird', evidence), []);
    assert.deepEqual(similarKnownNames('Osqiir94', evidence), []);
    assert.deepEqual(similarKnownNames('Pikachu', evidence), []);
    assert.deepEqual(similarKnownNames('Osquiir93', null), []);
});

test('numbered accounts such as Norex and Norex2 are different opponents, never a typo or misread', () => {
    const { closeIgnSpelling, obviousIgnTypo, similarKnownNames } = require('../features/pvp-scouting/PvpScoutParser.js');
    for (const [left, right] of [['Norex', 'Norex2'], ['Norex2', 'Norex3'], ['Norex', 'Norex1'], ['Kevin1234', 'kevin4123'],
        ['Shadowgon', 'Shadowgon2'], ['Player_1', 'Player_2']]) {
        for (const [a, b] of [[left, right], [right, left]]) {
            assert.equal(closeIgnSpelling(a, b), false, `${a}/${b} spelling`);
            assert.equal(obviousIgnTypo(a, b), false, `${a}/${b} typo`);
        }
    }
    // A read with a number the name lacks, or another number, is another account. OCR can still lose the last digit
    // at the card's edge, and lookalike letters inside or before the number are still misreads.
    for (const [name, read] of [['Norex', 'Norex1'], ['Norex2', 'Norex3'], ['Player_1', 'Player_2']]) {
        assert.equal(ocrMisreadOf(name, read), false, `${name}/${read}`);
    }
    assert.equal(ocrMisreadOf('jimmyspan7', 'Jimmyspan'), true);
    // A long number is part of the name, so one mistyped digit is still a spelling slip.
    assert.equal(closeIgnSpelling('Jatin08989', 'Jatin00989'), true);
    assert.equal(ocrMisreadOf('Temi88', 'Temi8s'), true);
    assert.equal(ocrMisreadOf('Lasthope4', 'Lasthoped'), true);
    const evidence = [{ ign: 'Norex', authorIds: ['a', 'b', 'c'] }, { ign: 'jimmyspan7', authorIds: ['a', 'b'] },
        { ign: 'Shadowgon', authorIds: ['a', 'b'], teamTexts: ['- Hatterene: Healing Wish\n- Porygon: Trick Room\n- Uxie: Yawn'] }];
    assert.deepEqual(similarKnownNames('Norex2', evidence), []);
    const alt = extractScoutData({ content: 'Opponent IGN: Shadowgon2\n- Hatterene: healing wish\n- Porygon: trick room\n- Uxie: yawn',
        attachments: [] }, { knownIgnEvidence: evidence, authorId: 'reporter' });
    assert.deepEqual([alt.ign, alt.reviewStatus], ['Shadowgon2', 'not_required']);
    // The main account is never mapped to a known numbered account, typed or read from a screenshot.
    const typedMain = extractScoutData({ content: `Jimmyspan${teamBelow}`, attachments: [] },
        { knownIgnEvidence: evidence, authorId: 'reporter' });
    assert.equal(typedMain.ign, 'Jimmyspan');
    const readMain = extractScoutData({ content: '', attachments: [image] }, { knownIgnEvidence: evidence,
        ocrResults: [{ attachmentId: image.id, text: 'Rating: -12\nJimmyspan K.O.', focusedIgn: 'Jimmyspan',
            focusedConfidence: 0.89, focusedSource: 'result_card_ocr', cardRect: card }] });
    assert.equal(readMain.ign, 'Jimmyspan');
    // The typed numbered name wins over a screenshot that lost its last digit.
    const typedAlt = extractScoutData({ content: `jimmyspan7${teamBelow}`, attachments: [image] },
        { ocrResults: [{ attachmentId: image.id, text: 'Jimmyspan K.O.', focusedIgn: 'Jimmyspan', focusedConfidence: 0.91,
            focusedSource: 'result_card_ocr', cardRect: card }] });
    assert.deepEqual([typedAlt.ign, typedAlt.reviewStatus], ['jimmyspan7', 'not_required']);
    // A typed main account and a screenshot of a numbered account disagree, so an officer checks them.
    const mixed = extractScoutData({ content: 'Norex\nLandorus: stealth rock\nSerperior: leaf storm', attachments: [image] },
        { ocrResults: [{ attachmentId: image.id, text: 'Norex1 K.O.', focusedIgn: 'Norex1', focusedConfidence: 0.91,
            focusedSource: 'result_card_ocr', cardRect: card }] });
    assert.equal(mixed.reviewStatus, 'pending');
});

test('a typed name without the number of a known account goes to an officer with that account suggested', () => {
    const { similarKnownNames } = require('../features/pvp-scouting/PvpScoutParser.js');
    const content = 'Vegeta: mega mancentric hp ice 31 speed, quagsire(Scald + eq)/clodsire (poison jab + eq), skarmory';
    const read = evidence => extractScoutData({ content, attachments: [] }, { knownIgnEvidence: evidence, authorId: 'reporter' });
    const shortened = read([{ ign: 'Vegeta111', authorIds: ['a', 'b'] }]);
    assert.deepEqual([shortened.ign, shortened.reviewStatus], ['Vegeta', 'pending']);
    assert.match(shortened.reviewReason, /Plain text IGN: Vegeta\n- Existing IGN: Vegeta111/u);
    assert.deepEqual(similarKnownNames('Vegeta', [{ ign: 'Vegeta111', authorIds: ['a', 'b'] }]), [{ ign: 'Vegeta111', scouts: 2 }]);
    // Two numbered accounts leave the choice open, and a main account that scouts reported stays as typed.
    const two = read([{ ign: 'Vegeta111', authorIds: ['a', 'b'] }, { ign: 'Vegeta222', authorIds: ['a', 'b'] }]);
    assert.deepEqual([two.ign, two.reviewStatus], ['Vegeta', 'pending']);
    assert.doesNotMatch(two.reviewReason, /Existing IGN/u);
    const main = read([{ ign: 'Vegeta111', authorIds: ['a', 'b'] }, { ign: 'Vegeta', authorIds: ['a', 'b'] }]);
    assert.deepEqual([main.ign, main.reviewStatus], ['Vegeta', 'not_required']);
    // One scout's report is not enough to question the typed name.
    assert.equal(read([{ ign: 'Vegeta111', authorIds: ['a'] }]).reviewStatus, 'not_required');
});

test('a screenshot that cannot be read is logged with its message and cause, and the message is still saved', async t => {
    const { Collection } = require('discord.js');
    const { PvpScoutIngestor } = require('../features/pvp-scouting/PvpScoutIngestor.js');
    const warnings = t.mock.method(console, 'warn', () => {});
    let error = 'OCR helper exited (SIGKILL).';
    const store = { async knownIgnEvidence() { return []; }, async staffReviewLearning() { return null; } };
    const ocr = { async analyzeAttachment(attachment) {
        return { attachmentId: attachment.id, name: attachment.name, url: attachment.url, text: null, lines: [],
            teamLayoutStatus: 'uncertain', error };
    } };
    const alerts = [];
    const ingestor = new PvpScoutIngestor({ client: { user: { id: 'bot' } }, store, ocr, channelId: '2', server: 'silver', guildId: '1',
        failureAlert: event => alerts.push(event) });
    const message = { id: '3', channelId: '2', guildId: '1', content: 'Garchomp: Earthquake',
        author: { id: 'member', username: 'member', bot: false }, createdAt: new Date('2026-12-09T00:00:00Z'),
        attachments: new Collection([['a', { id: 'a', name: 'battle.png', contentType: 'image/png', size: 1000,
            url: 'https://cdn.discordapp.com/attachments/1/2/battle.png' }]]) };

    const record = await ingestor.buildRecord(message);
    assert.equal(record.ocrResults[0].error, 'OCR helper exited (SIGKILL).');
    assert.equal(warnings.mock.callCount(), 1);
    assert.match(warnings.mock.calls[0].arguments[0], /^\[\w+ LOG\] \[PvP Scout\] Silver: Could not read screenshot "battle\.png" of scout message 3 /u);
    assert.match(warnings.mock.calls[0].arguments[0], /\(https:\/\/discord\.com\/channels\/1\/2\/3\): OCR helper exited \(SIGKILL\)\. SIGKILL usually means the host ran out of memory\./u);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].messageId, '3');
    assert.equal(alerts[0].component, 'PvP scouting');
    assert.match(alerts[0].message, /^\[PvP Scout\] Silver: Could not read screenshot "battle\.png" of scout message 3 /u);

    error = 'Image exceeds the processing size limit.';
    await ingestor.buildRecord(message);
    assert.doesNotMatch(warnings.mock.calls[1].arguments[0], /SIGKILL/u);
    error = null;
    await ingestor.buildRecord(message);
    ingestor.stopped = true;
    error = 'OCR helper was stopped.';
    await ingestor.buildRecord(message);
    assert.equal(warnings.mock.callCount(), 2);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(alerts.length, 2);
});
