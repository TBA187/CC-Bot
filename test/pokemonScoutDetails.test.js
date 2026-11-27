// Cover Pokémon names, moves and items in written scout reports.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { matchSpeciesHeading, mergePreviewTeam, splitScoutText, teamFromPreview } = require('../features/pvp-scouting/PokemonTeamParser.js');
const { extractScoutData } = require('../features/pvp-scouting/PvpScoutParser.js');

test('repeated misspellings keep their own tolerance and never share a result object', () => {
    // Two wrong letters are repaired in a team preview only.
    const twoEdits = 'Gqrchimp';
    for (let attempt = 0; attempt < 2; attempt++) {
        assert.equal(matchSpeciesHeading(twoEdits, { allowTypo: true, preview: true })?.species, 'Garchomp');
        assert.equal(matchSpeciesHeading(twoEdits, { allowTypo: true }), null);
    }
    const first = matchSpeciesHeading('Tyranitsr', { allowTypo: true });
    assert.equal(first.species, 'Tyranitar');
    first.species = 'changed by a caller';
    assert.equal(matchSpeciesHeading('Tyranitsr', { allowTypo: true }).species, 'Tyranitar');
    assert.equal(matchSpeciesHeading('Tyranitsr, scarf', { allowTypo: true }), null);
});

test('Smogon nicknames name scouted Pokémon, while nicknames that are common names stay player names', () => {
    const parsed = splitScoutText('Opp: Mence, Quaza, Cune, Toise, P2, Tauros Blaze', 'Opp');
    assert.equal(parsed.teamText, ['- Salamence', '- Rayquaza', '- Suicune', '- Blastoise', '- Porygon2', '- Tauros-Paldea-Blaze'].join('\n'));
    for (const word of ['Lee', 'Snow', 'Top', 'Kiss']) assert.equal(matchSpeciesHeading(word, { allowBroadAlias: true }), null, word);
});

test('names with apostrophes or accents match with or without them', () => {
    for (const [text, species] of [["Farfetch'd", 'Farfetch’d'], ['Farfetchd', 'Farfetch’d'], ['Galarian Farfetchd', 'Farfetch’d-Galar'],
        ['Sirfetchd', 'Sirfetch’d'], ['Flabebe', 'Flabébé'], ['Flabébé', 'Flabébé']]) {
        assert.equal(matchSpeciesHeading(text)?.species, species, text);
    }
});

test('an item parenthesis joined to the species remains in its team entry', () => {
    const parsed = splitScoutText('Dragonite(Choice Band) Extreme Speed');
    assert.match(parsed.teamText, /^- Dragonite/);
    assert.match(parsed.teamText, /Choice Band/);
    assert.match(parsed.teamText, /Extreme Speed/);
    assert.equal(parsed.notes, null);
});

test('a reporter Pokemon mentioned in a parenthetical speed comparison is not a new opponent team entry', () => {
    const parsed = splitScoutText("Weavile (Choice Band) - Knock Off , Pursuit maybe? (Didn't atack before my 258speed Hoopa)");
    assert.match(parsed.teamText, /^- Weavile/);
    assert.equal(parsed.teamText.split('\n').filter(Boolean).length, 1);
    assert.match(parsed.teamText, /Hoopa/);
    assert.doesNotMatch(parsed.teamText, /^- Hoopa/m);
});

test('a colon after the opponent heading never becomes a Pokemon detail', () => {
    const parsed = splitScoutText('Ferocityy: Zapdos fast, Lopunny, Lando, Kyurem Z, Clod, Aegislash', 'Ferocityy');
    assert.equal(parsed.teamText.split('\n').length, 6);
    assert.doesNotMatch(parsed.teamText, /Ferocityy/u);
    assert.match(parsed.teamText, /^- Zapdos/u);
    const rated = splitScoutText('90skid (300): Mega Diancie (psyshock, moonblast, earth power), Ferrothorn (iron defense, body press)', '90skid');
    assert.match(rated.teamText, /^- Mega Diancie: Psyshock, Moonblast, Earth Power/u);
    assert.doesNotMatch(rated.teamText, /90skid|300/u);
});

test('sound-alike, doubled-letter and swapped-letter spellings name the intended Pokémon', () => {
    for (const [written, species] of [['dragaput', 'Dragapult'], ['anihilape', 'Annihilape'], ['loppuny', 'Lopunny'],
        ['lopuny', 'Lopunny'], ['pelliper', 'Pelipper'], ['brelom', 'Breloom'], ['samurrot', 'Samurott'], ['blisey', 'Blissey'],
        ['genagr', 'Gengar'], ['kuyrem', 'Kyurem'], ['ferrro', 'Ferrothorn'], ['volcaronac', 'Volcarona'],
        ['corvinite', 'Corviknight'], ['amongus', 'Amoonguss'], ['mawille', 'Mawile'], ['loppuny mega', 'Lopunny-Mega']]) {
        assert.equal(matchSpeciesHeading(written, { allowTypo: true })?.species, species, written);
    }
    // A one-letter change to a short everyday word is not a Pokémon.
    for (const word of ['steel', 'magma', 'shiny', 'little', 'tyrant', 'uknown', 'macho', 'throw', 'clang']) {
        assert.equal(matchSpeciesHeading(word, { allowTypo: true }), null, word);
    }
    assert.deepEqual(matchSpeciesHeading('mega lopu u turn', { allowTypo: true, allowBroadAlias: true }),
        { species: 'Lopunny-Mega', end: 9, kind: 'exact' }, 'a lone letter after a name starts the next detail');
});

test('comma-separated notes keep each move with the Pokémon written before it', () => {
    const parsed = splitScoutText('dragaput u-turn, will-o-wisp, dragon dart, hoopa choice band, gardevoir timid spd 31,');
    assert.equal(parsed.teamText, ['- Dragapult: U-turn, Will-O-Wisp, Dragon Darts', '- Hoopa (Item: Choice Band)',
        '- Gardevoir timid spd 31'].join('\n'));
    assert.equal(parsed.notes, null);
    assert.equal(splitScoutText('loppuny fake out, u-turn, pelliper scald').teamText,
        '- Lopunny: Fake Out, U-turn\n- Pelipper: Scald');
    // A Pokémon may follow some of its details.
    assert.equal(splitScoutText('Swords dance land, rock helmet trick room cress, mega maw, keldeo scarf with flip turn').teamText,
        ['- Landorus: Swords Dance', '- Cresselia (Item: Rocky Helmet): Trick Room', '- Mega Mawile',
            '- Keldeo (Item: Choice Scarf): Flip Turn'].join('\n'));
    assert.match(splitScoutText('leftovers rotom defog, hoopa band').teamText, /^- Rotom \(Item: Leftovers\): Defog$/mu);
});

test('comma and slash rosters keep unclear text and its details out of other Pokémon', () => {
    const parsed = splitScoutText('m.scizor / glorp life orb, psycho cut, sacred sword, leaf blade / zapdos z-fly / heatran scaf eruption');
    assert.doesNotMatch(parsed.teamText, /Psycho Cut|Sacred Sword/u, 'moves of an unrecognised Pokémon stay with it');
    assert.match(parsed.notes, /glorp life orb, psycho cut, sacred sword, leaf blade/u);
    assert.match(parsed.teamText, /^- Heatran/mu);
    assert.match(parsed.teamText, /^- Zapdos \(z-fly\)$/mu, '"z-fly" may name the move Fly, so it stays as written');
    const sentence = splitScoutText('Gastrodon, Lando, Scizor, Keldeo, Heatran, Tornadus  ... never got to battle, he disconnected');
    assert.match(sentence.teamText, /^- Tornadus$/mu);
    assert.match(sentence.notes, /never got to battle/u);
    // A Pokémon whose details name another Pokémon is not merged into one row, and two Pokémon joined by "and"
    // share the details after them.
    const mixed = splitScoutText('norex -> anihilape and victini both scarf with final gambit. gyara z move. '
        + 'diancie stealth rock naive, blace scarf', 'norex');
    assert.deepEqual(mixed.teamText.split('\n').map(row => row.split(/[ :(]/u)[1]),
        ['Annihilape', 'Victini', 'Gyarados', 'Diancie', 'Blacephalon']);
    assert.match(mixed.teamText, /^- Annihilape \(Item: Choice Scarf\): Final Gambit$/mu);
    assert.match(mixed.teamText, /^- Victini \(Item: Choice Scarf\): Final Gambit$/mu);
    assert.equal(splitScoutText('steel wing, magma storm').teamText, null);
});

test('plus bullets, misspelt list rows, regional adjectives and Stealth Rock shorthand are read', () => {
    assert.equal(splitScoutText('+ anihilape ( final gambit )\n+ magnezone iron def body press').teamText.split('\n')[0],
        '- Annihilape: Final Gambit');
    const list = splitScoutText('Mega lopuny no ice punch\nZapdos timid z move\nSamurot hs scarf ( suker punch )');
    assert.match(list.teamText, /^- Samurott/mu);
    assert.equal(list.notes, null);
    assert.equal(splitScoutText('Ninetailes-Alolan, Zoroark Hisuian').teamText, '- Ninetales-Alola\n- Zoroark-Hisui');
    assert.equal(splitScoutText('chansey s rock, seismic toss').teamText, '- Chansey: Stealth Rock, Seismic Toss');
});

test('Vest resolves to Assault Vest before or after a Pokémon name', () => {
    for (const text of ['Tyranitar Vest: Flamethower', 'Tyranitar vest: Flamethrower', 'Vest Tyranitar: Flamethrower',
        'Tyranitar AV: Flamethrower', 'Tyranitar Assault Vest: Flamethrower']) {
        assert.equal(splitScoutText(text, 'Rogue005').teamText, '- Tyranitar (Item: Assault Vest): Flamethrower');
    }
    for (const text of ['Tyranitar maybe vest: Flamethrower', 'Tyranitar no vest: Flamethrower']) {
        const parsed = splitScoutText(text, 'Rogue005');
        assert.match(parsed.teamText, /(?:maybe|no) vest/u);
        assert.doesNotMatch(parsed.teamText, /Item: Assault Vest/u);
    }
});

test('shorthand and misspellings from the scouting channels name the intended Pokémon', () => {
    for (const [written, species] of [['Hydegon', 'Hydreigon'], ['ninetail', 'Ninetales'], ['Ninetails', 'Ninetales'],
        ['torkal', 'Torkoal'], ['Hetterne', 'Hatterene'], ['Alotails', 'Ninetales-Alola'], ['BabyXD', 'Lugia-Shadow'],
        ['tyran', 'Tyranitar'], ['clefa', 'Clefable'], ['konmo', 'Kommo-o'], ['Weavle', 'Weavile'], ['cressila', 'Cresselia'],
        ['anhilape', 'Annihilape'], ['toxapad', 'Toxapex'], ['alo-ninetails', 'Ninetales-Alola'],
        ['galar slowbro', 'Slowbro-Galar'], ['hisuian samurott', 'Samurott-Hisui']]) {
        assert.equal(matchSpeciesHeading(written, { allowTypo: true })?.species, species, written);
    }
    // "Alo" alone is Alomomola, and a region word needs a Pokémon after it.
    assert.equal(splitScoutText('Alo (flip turn)').teamText, '- Alomomola: Flip Turn');
    assert.equal(matchSpeciesHeading('alo flip turn', { allowTypo: true, allowBroadAlias: true })?.species, 'Alomomola');
});

test('a lone M after a Pokémon with a Mega form reads as Mega', () => {
    const parsed = splitScoutText('**Jonaleen**\n> 2. Diancie M: Moonblast\n> 6. Loppuny M - ADAMANT: Fake out, Return, High jump kick\n'
        + 'Latios M -  Luster Purge\nManectric M - Volt Switch , Flamethrower', 'Jonaleen');
    assert.equal(parsed.teamText, ['- Mega Diancie: Moonblast', '- Mega Lopunny (Nature: Adamant): Fake Out, Return, High Jump Kick',
        '- Mega Latios: Luster Purge', '- Mega Manectric: Volt Switch, Flamethrower'].join('\n'));
    // A word starting with M is a detail, and a Pokémon without a Mega form keeps its name.
    const rows = splitScoutText('Lopunny - Mach Punch\nKyurem M: Freeze-Dry').teamText.split('\n');
    assert.equal(rows[0], '- Lopunny: Mach Punch');
    assert.match(rows[1], /^- Kyurem\b/u);
    assert.doesNotMatch(rows[1], /Mega/u);
});

test('period bullets, lone misspelt rows and shorthand moves and items are read inside a team list', () => {
    const bullets = splitScoutText(' . uxie ( focus sash ) : stealth rock - trick room\n . mawille : play rough - sword dance');
    assert.equal(bullets.teamText, '- Uxie (Item: Focus Sash): Stealth Rock, Trick Room\n- Mawile: Play Rough, Swords Dance');
    const list = splitScoutText('N0che\nvictini v create\ncressela ?\ntorkal ?', 'N0che');
    assert.deepEqual(list.teamText.split('\n'), ['- Victini: V-create', '- Cresselia ?', '- Torkoal ?']);
    assert.equal(splitScoutText('Rotom (wilowisp, defog, hydro, volt), aegislash (subs, king shield)').teamText,
        '- Rotom: Will-O-Wisp, Defog, Hydro Pump, Volt Switch\n- Aegislash: Substitute, King\'s Shield');
    assert.equal(splitScoutText('Gliscor - toxic spike, SR, defog\nSkarmory: spike, whirwind').teamText,
        '- Gliscor: Toxic Spikes, Stealth Rock, Defog\n- Skarmory: Spikes, Whirlwind');
    assert.equal(splitScoutText('Slowking Heavy bouts: Scald, Future sight, Chilling').teamText,
        '- Slowking (Item: Heavy-Duty Boots): Scald, Future Sight, Chilly Reception');
    assert.equal(splitScoutText('Corviknight rocky (iron defense, body press, roost)').teamText,
        '- Corviknight (Item: Rocky Helmet): Iron Defense, Body Press, Roost');
    // A lone word inside a team list must still be close to a Pokémon name.
    assert.equal(splitScoutText('Zapdos: roost\nThanks').notes, 'Thanks');
});

test('move lines under a Pokémon join its row, while a colon or bracket starts another Pokémon', () => {
    const listed = splitScoutText('**Clodsire**: (Careful) [Black Sludge]\n-Stealth Rock\n-Toxic\n**Zapdos**: (Bold) [Leftovers]\n-Roost\n-Volt Switch');
    assert.equal(listed.teamText, '- Clodsire (Item: Black Sludge; Nature: Careful): Stealth Rock, Toxic\n'
        + '- Zapdos (Item: Leftovers; Nature: Bold): Roost, Volt Switch');
    const indented = splitScoutText('jirachi - light clay \n Encore\n Light screen + reflect\nKyurem black - choice scarf\n Outrage ...');
    assert.equal(indented.teamText, '- Jirachi (Item: Light Clay): Encore, Light Screen, Reflect\n- Kyurem-Black (Item: Choice Scarf): Outrage');
    assert.equal(indented.notes, null);
    const another = splitScoutText('Cloyster: Explosion\nThunder(z fighting) : nastyplot, focus blast\nTogekiss: hp ice\nmagnet (airballoon) - mirror coat');
    assert.match(another.teamText, /^- Cloyster: Explosion$/mu);
    assert.match(another.notes, /^Thunder\(z fighting\)/mu);
    assert.match(another.notes, /^magnet \(airballoon\)/mu);
    // A remark keeps the author's wording, and a line with other words stays as written.
    const kept = splitScoutText('Scizor not sure what item\nBullet Punch, U-Turn\nZapdos: roost\nDefog probably');
    assert.equal(kept.teamText, '- Scizor (not sure what item)\n- Zapdos: Roost');
    assert.equal(kept.notes, 'Bullet Punch, U-Turn\nDefog probably');
});

test('Mega shorthand, region initials, attached bullets and punctuation between moves are read', () => {
    for (const [written, species] of [['Mega Char Y', 'Charizard-Mega-Y'], ['mega zard y', 'Charizard-Mega-Y'],
        ['mega char x', 'Charizard-Mega-X'], ['Mega Charizard Y', 'Charizard-Mega-Y']]) {
        assert.equal(matchSpeciesHeading(written, { allowTypo: true, allowBroadAlias: true })?.species, species, written);
    }
    assert.equal(splitScoutText('[Samurot-H]: Ceaseless Edge\nMuk-A: knock off\nSlowbro-G: future sight').teamText,
        '- Samurott-Hisui: Ceaseless Edge\n- Muk-Alola: Knock Off\n- Slowbro-Galar: Future Sight');
    assert.equal(splitScoutText('•Mega Diancie: \n Endeavor - protect - moonblash').teamText, '- Mega Diancie: Endeavor, Protect, Moonblast');
    assert.equal(splitScoutText('Hoopa: Knock Of, U Turn').teamText, '- Hoopa: Knock Off, U-turn');
    assert.equal(splitScoutText('Hoopa: Hyperspace Fury, Gunk Shot, Zen Headbut').teamText,
        '- Hoopa: Hyperspace Fury, Gunk Shot, Zen Headbutt');
    assert.equal(splitScoutText('Dragapult - wisp hex draco meteor (z dragon)').teamText,
        '- Dragapult (Item: Dragonium Z): Will-O-Wisp, Hex, Draco Meteor');
    // Separate moves are never joined into a lookalike name: "Toxic, Roost" is not Toxic Boost.
    assert.equal(splitScoutText('Skarmory (Rocky Helmet): Toxic, Roost').teamText, '- Skarmory (Item: Rocky Helmet): Toxic, Roost');
    assert.equal(splitScoutText('Kyurem z-move dragon/ice').teamText, '- Kyurem z-move dragon/ice');
});

test('moves named like Pokémon, nicknames inside moves and the scout\'s own Pokémon never add opponent Pokémon', () => {
    const report = splitScoutText('Opponent IGN : magikarpsh\n . corviknight : uturn-body press - roost - defog\n'
        + ' . haunter : destiny bond - hypno -  hex - toxic\n . toxapex : banker - toxic spikes - haze - scald', 'magikarpsh');
    assert.equal(report.teamText, '- Corviknight: U-turn, Body Press, Roost, Defog\n- Haunter: Destiny Bond, Hypnosis, Hex, Toxic\n'
        + '- Toxapex: Baneful Bunker, Toxic Spikes, Haze, Scald');
    assert.equal(splitScoutText('Hypno: hypnosis, psychic').teamText, '- Hypno: Hypnosis, Psychic');
    // "final gambit" is not Kingambit and "moon blast" is not Roaring Moon.
    assert.equal(splitScoutText('anni scarf final gambit').teamText, '- Annihilape (Item: Choice Scarf): Final Gambit');
    assert.equal(splitScoutText('3 final gambit in one team, annihilape, staraptor, victini').teamText,
        '- Annihilape\n- Staraptor\n- Victini');
    assert.equal(splitScoutText('clefable , moon blast').teamText, '- Clefable: Moonblast');
    // "my landorus" and "my diance and latios" are the scout's own Pokémon.
    const own = splitScoutText('charizard mega X ⚠️ BULKY, my landorus jolly was faster\ngarchomp and latios, my landorus and zapdos outspeed them');
    assert.deepEqual(own.teamText.split('\n').map(row => row.split(/[ :(]/u).slice(1, 3).join(' ')),
        ['Mega Charizard', 'Garchomp', 'Latios']);
    assert.match(own.notes, /my landorus and zapdos outspeed them/u);
    assert.doesNotMatch(own.teamText, /^- Landorus|^- Zapdos/mu);
});

test('a line after a full team that does not start with a Pokémon is a note', () => {
    const team = ['samurott: taunt', 'dragapult: hex', 'dragonite: dragon dance', 'breloom: spore', 'jirachi: iron head', 'diancee: moonblast'];
    const parsed = splitScoutText(`${team.join('\n')}\n-des fois jonaleen change a cinderace (sword dance - pyro ball)`);
    assert.equal(parsed.teamText.split('\n').length, 6);
    assert.match(parsed.notes, /des fois jonaleen change a cinderace/u);
    // A seventh line that starts with a Pokémon still becomes a row, so the report gets its source-review notice.
    assert.equal(splitScoutText(`${team.join('\n')}\ncinderace: pyro ball`).teamText.split('\n').length, 7);
});

test('two Pokémon joined by "and", a rating heading without a space and Black Kyurem are read', () => {
    const shared = splitScoutText('lamola(229): anni and staraptor choice scalf final gambit, mega galie return', 'lamola');
    assert.equal(shared.teamText, '- Annihilape (Item: Choice Scarf): Final Gambit\n- Staraptor (Item: Choice Scarf): Final Gambit\n'
        + '- Mega Glalie: Return');
    assert.equal(splitScoutText('* Black Kyurem: Fusion bolt.').teamText, '- Kyurem-Black: Fusion Bolt');
    assert.equal(splitScoutText('Landorus rocky helmet: earthqueke u -turn steath rock').teamText,
        '- Landorus (Item: Rocky Helmet): Earthquake, U-turn, Stealth Rock');
});

test('the shared nickname "star" is decided by moves only Staraptor or only Starmie learns', () => {
    const species = text => matchSpeciesHeading(text, { allowTypo: true, allowBroadAlias: true })?.species ?? null;
    assert.equal(species('star final gambit seem band ig'), 'Staraptor');
    assert.equal(species('Star (choice band) close combat, brave bird'), 'Staraptor');
    assert.equal(species('star: rapid spin, scald'), 'Starmie');
    // Without a deciding move, or with moves of both, the text stays as written.
    for (const text of ['star choice band', 'star brave bird, rapid spin', 'star']) assert.equal(species(text), null, text);
    assert.equal(splitScoutText('Zapdos: roost\nstar choice band').notes, 'star choice band');
});

test('a remark about a Pokémon follows its details in parentheses, as written', () => {
    const team = text => splitScoutText(text).teamText;
    assert.equal(team('charizard mega X ⚠️ BULKY, my landorus jolly was faster'),
        '- Mega Charizard X (⚠️ BULKY, my landorus jolly was faster)');
    assert.equal(team('zapdos hurricane Z. Felt timid.'), '- Zapdos (Z-Move): Hurricane (Felt timid)');
    assert.equal(team('ferrothorn DEFENSIVE BULK : protect leechseed spikes'), '- Ferrothorn: Protect, Leech Seed, Spikes (DEFENSIVE BULK)');
    assert.equal(team('Landorus-Therian u-turn. (i believe choice scarf)'), '- Landorus-Therian: U-turn (i believe choice scarf)');
    assert.equal(team('clodsire( black sludge ) unknown ability , stealth rock , toxic , poison jap'),
        '- Clodsire (Item: Black Sludge): Stealth Rock, Toxic, Poison Jab (unknown ability)');
    assert.equal(team('Heatran (-259 spd): Toxic, Magma storm'), '- Heatran: Toxic, Magma Storm (-259 spd)');
    assert.equal(team('Tangrowth, Volcanion. very fast'), '- Tangrowth\n- Volcanion (very fast)');
    // A hedge or a choice keeps the details it is about inside the remark.
    assert.equal(team('Porygon2 (tri-attack, HP ghost or ground or fire unsure, recover)'),
        '- Porygon2: Tri Attack, Recover (HP ghost or ground or fire unsure)');
    assert.equal(team('Dragapult [life orb] : Dragon Darts, WoW, (probably Hex and Steel Wing)'),
        '- Dragapult (Item: Life Orb): Dragon Darts, Will-O-Wisp (probably Hex and Steel Wing)');
    assert.equal(team('Mimikyu z move ig ghost'), '- Mimikyu (z move ig ghost)');
});

test('a row whose words may be a misspelt detail or a choice stays as written', () => {
    for (const written of ['Scizor - sd,roost, u-turn, bp', 'Annihilape [Chesto Berry] Bulk Up, Rest, Drain Punch, Rage First',
        'Clefable magic gaurd / unaware - with wish i think', 'Weavile - normal banded']) {
        assert.equal(splitScoutText(written).teamText, `- ${written}`, written);
    }
    assert.equal(splitScoutText('Aegislash Sub set').teamText, '- Aegislash: Substitute');
});

test('a remark about the battle rather than one Pokémon is a note', () => {
    const gengar = splitScoutText('Gh0st2602:  Shuckle (final gambit), Thundurus, Scizor (superpower), Manaphy, Gengar    (I won 🥇 )', 'Gh0st2602');
    assert.match(gengar.teamText, /^- Gengar$/mu);
    assert.equal(gengar.notes, 'I won 🥇');
    const read = text => { const parsed = splitScoutText(text); return [parsed.teamText, parsed.notes]; };
    assert.deepEqual(read('Dragonite  ( <:KEkL:1180768618561142794> he rage quit on me)'),
        ['- Dragonite', '<:KEkL:1180768618561142794> he rage quit on me']);
    assert.deepEqual(read('Hawlucha (unsure on sets, he disconnected)'), ['- Hawlucha (unsure on sets)', 'he disconnected']);
    assert.deepEqual(read('Volcanion I won 🥇'), ['- Volcanion', 'I won 🥇']);
    assert.deepEqual(read('Volcanion.  I won 🥇'), ['- Volcanion', 'I won 🥇']);
});

test('scout nicknames, misspellings, form letters and "basic" Pokémon are read', () => {
    const team = text => splitScoutText(text).teamText;
    assert.equal(team('band tytar pursuit'), '- Tyranitar (Item: Choice Band): Pursuit');
    assert.equal(team('wish fish (leftover) wish , toxic , scald'), '- Alomomola (Item: Leftovers): Wish, Toxic, Scald');
    assert.equal(team('marro (flare blitz), skarm'), '- Marowak: Flare Blitz\n- Skarmory');
    assert.equal(team('zapdos : volt switch - roost\n - toxpax  : knock off - toxic -  scald - haze\n - lopoppuny (mega) : return - high jump kick'),
        '- Zapdos: Volt Switch, Roost\n- Toxapex: Knock Off, Toxic, Scald, Haze\n- Mega Lopunny: Return, High Jump Kick');
    assert.equal(team('Charuzard X - sd, flame charge , dragon claw'), '- Mega Charizard X: Swords Dance, Flame Charge, Dragon Claw');
    assert.equal(team('Indedee F: Healling wish, Trick room'), '- Indeedee-F: Healing Wish, Trick Room');
    assert.equal(team('- serp: leaf storm giga Drain.\n- basic diancie'), '- Serperior: Leaf Storm, Giga Drain\n- Basic Diancie');
    assert.equal(team('Z Keldeo, Tornadus'), '- Keldeo (Z-Move)\n- Tornadus');
    // A misspelt name at the start of a line in a team list is that Pokémon.
    assert.equal(team('zapdos: roost\nannhilape normal set'), '- Zapdos: Roost\n- Annihilape (normal set)');
    assert.equal(team('gliscord sub - eq - toxic'), '- Gliscor: Substitute, Earthquake, Toxic');
});

test('a Pokémon line whose name cannot be read keeps its own row for spelling review', () => {
    const parsed = splitScoutText('zapdos : volt switch - roost\n - zzlorp : knock off - toxic - scald - haze');
    assert.equal(parsed.teamText, '- Zapdos: Volt Switch, Roost\n- zzlorp : knock off - toxic - scald - haze');
    assert.deepEqual(parsed.uncertainNames, ['zzlorp']);
});

test('a team preview ignores marks beside the names and never pushes a written team past six', () => {
    const preview = teamFromPreview('[17:11:53] System: Teampreview vs NOche |\nBronzong, Volcanion, Marowak-Alolan, Cresselia, Mawile, |\n'
        + 'Porygon2 |\n[17:12:07] System: You are no longer AFK! |');
    assert.equal(preview.teamText, '- Bronzong\n- Volcanion\n- Marowak-Alola\n- Cresselia\n- Mawile\n- Porygon2');
    assert.deepEqual(preview.uncertainNames, []);
    // The scout wrote "Porygon" for the Porygon2 on screen: the written team stays and the extra name is returned.
    assert.deepEqual(mergePreviewTeam('- Bronzong\n- Volcanion\n- Marowak-Alola\n- Cresselia\n- Mawile\n- Porygon', preview.teamText),
        { teamText: '- Bronzong\n- Volcanion\n- Marowak-Alola\n- Cresselia\n- Mawile\n- Porygon', leftOut: ['- Porygon2'] });
    assert.deepEqual(mergePreviewTeam('- Bronzong\n- Volcanion', preview.teamText),
        { teamText: preview.teamText, leftOut: [] });
});

test('"mega" after a name is the Mega form unless it starts a move, and a label is no unread Pokémon', () => {
    const species = text => matchSpeciesHeading(text, { allowTypo: true })?.species;
    assert.equal(species('lop mega'), 'Lopunny-Mega');
    assert.equal(species('loppuny mega'), 'Lopunny-Mega');
    assert.equal(species('Garchomp mega punch'), 'Garchomp');
    assert.equal(splitScoutText('venusaur mega drain, sludge bomb').teamText, '- Venusaur: Mega Drain, Sludge Bomb');
    const update = splitScoutText('zapdos: roost\nupdate: change Gliscor to Tornadus u-turn, knock off, heat wave');
    assert.equal(update.teamText, '- Zapdos: Roost');
    assert.deepEqual(update.uncertainNames, []);
});

test('a question or a cut-off word after the details keeps them as written', () => {
    assert.equal(splitScoutText("Charizard: Does he use the frozen's set with swords dance and flame charge?").teamText,
        "- Charizard (Does he use the frozen's set with swords dance and flame charge?)");
    assert.equal(splitScoutText('Mega metagross ice punch - zen - bullet - ...?... meteo').teamText,
        '- Mega Metagross ice punch - zen - bullet - ...?... meteo');
});

test('a written Z-Crystal is the held item, and a Z-Move type before a Pokémon names its Z-Move', () => {
    const team = text => splitScoutText(text).teamText;
    assert.equal(team('Azumarill (Normal Z) Belly Drum, Aqua Jet , Knock Off'),
        '- Azumarill (Item: Normalium Z): Belly Drum, Aqua Jet, Knock Off');
    assert.equal(team('Garchomp - dragonz no stealth rock... Eq + outrage + substitute+ swords dance'),
        '- Garchomp (Item: Dragonium Z): Earthquake, Outrage, Substitute, Swords Dance (no stealth rock)');
    assert.equal(team('zapdos: roost\nz ground heatran, magma storm'), '- Zapdos: Roost\n- Heatran (Item: Groundium Z): Magma Storm');
    assert.equal(team('Charizard mega Y, fire blast , solar'), '- Mega Charizard Y fire blast , solar');
});

test('a lone Z marks the Z-Move without a label, a typed Z-Crystal is the item, and a Z that may name a move stays as written', () => {
    const team = text => splitScoutText(text).teamText;
    assert.equal(team('Kyurem Z'), '- Kyurem (Z-Move)');
    assert.equal(team('kyurem black Z common set'), '- Kyurem-Black (Z-Move) (common set)');
    assert.equal(team('Kyurem (zmove) (slower then 199): freeze dry - freeze shock'), '- Kyurem (Z-Move): Freeze-Dry, Freeze Shock (slower then 199)');
    assert.equal(team('Keldeo - 31 spd water z'), '- Keldeo (Item: Waterium Z) (31 spd)');
    assert.equal(team('Manaphy (Z move water): Rain Dance, Tail Glow, Surf'), '- Manaphy (Item: Waterium Z): Rain Dance, Tail Glow, Surf');
    // Fly and Psychic are moves as well as types.
    assert.equal(team('Tornadus (move z fly): Taunt, bleakwind storm.'), '- Tornadus: Taunt, Bleakwind Storm (move z fly)');
    assert.equal(team('Tornadus T ( Fly z )- Bleakwind Storm , Heat wave, U-turn'),
        '- Tornadus-Therian: Bleakwind Storm, Heat Wave, U-turn (Fly z)');
    assert.equal(team('Kommo-o z crystal clanging scales'), '- Kommo-o: Clanging Scales (z crystal)');
    // When the rest cannot be read, the whole detail stays as written.
    assert.equal(team('Tinkaton h.a Z steel | knock off SD'), '- Tinkaton h.a Z steel | knock off SD');
});

test('details, a description or a Z before a Pokémon, and a Pokémon named after its moves, are read', () => {
    const row = text => splitScoutText(`zapdos: roost\n${text}`).teamText.split('\n').slice(1).join('\n');
    assert.equal(row('careful gliscor, stealthrock earthquake protect'), '- Gliscor (Nature: Careful): Stealth Rock, Earthquake, Protect');
    assert.equal(row('eviolite bisharp - sd, knock, sucker'), '- Bisharp (Item: Eviolite): Swords Dance, Knock Off, Sucker Punch');
    assert.equal(row('very fast gliscor, sandtomb protect toxic taunt'), '- Gliscor: Sand Tomb, Protect, Toxic, Taunt (very fast)');
    assert.equal(row('(likely boots) kyurem-b - ice beam, fusion bolt, outrage'),
        '- Kyurem-Black: Ice Beam, Fusion Bolt, Outrage (likely boots)');
    assert.equal(row('z-azu - drum, knock, jet'), '- Azumarill (Z-Move): Belly Drum, Knock Off, Aqua Jet');
    assert.equal(row('M - Scizor - Roost , Bullet Punch, U-Turn'), '- Mega Scizor: Roost, Bullet Punch, U-turn');
    assert.equal(row('1. M. Garde: Hyper voice, Mystical fire'), '- Mega Gardevoir: Hyper Voice, Mystical Fire');
    assert.equal(row('Power whip , leech seed, protect and spikse  ferro'), '- Ferrothorn: Power Whip, Leech Seed, Protect, Spikes');
    assert.equal(row('toxi (specs/scarf) overdrive'), '- Toxtricity (specs/scarf) overdrive', 'two items are a choice kept as written');
});

test('numbered rows chained to their details, ability initials and nicknames that describe the set are read', () => {
    const parsed = splitScoutText('1.jolly-M. Loppunny:fake out / HJ.K/ \n3.timid-zapdos:hurricane/volt swith/?   item:hdb\n'
        + '4.m.g-clefable:protect/?  item:lefovers\n5.f.f-timid-heatran:lava plume/protect/? item: lefovers\n6.ferrohorn:protect/? item:lefovers');
    assert.equal(parsed.teamText, ['- Mega Lopunny (Nature: Jolly): Fake Out, High Jump Kick',
        '- Zapdos (Item: Heavy-Duty Boots; Nature: Timid): Hurricane, Volt Switch',
        '- Clefable (Item: Leftovers; Ability: Magic Guard): Protect',
        '- Heatran (Item: Leftovers; Ability: Flash Fire; Nature: Timid): Lava Plume, Protect',
        '- Ferrothorn (Item: Leftovers): Protect'].join('\n'));
    const team = text => splitScoutText(text).teamText;
    assert.equal(team('Cle magic ( calm mind )'), '- Clefable (Ability: Magic Guard): Calm Mind');
    assert.equal(team('Clefable magic coat, moonblast'), '- Clefable: Magic Coat, Moonblast');
    assert.equal(team('tankchomp stealthrock earthquake'), '- Garchomp: Stealth Rock, Earthquake (tankchomp)');
    assert.equal(team('Ferrothorn\nLandorus\nClefable\nGreninja\nSlowking\nGard'), '- Ferrothorn\n- Landorus\n- Clefable\n- Greninja\n- Slowking\n- Gardevoir');
    assert.equal(team('Zapdos ?\nswam ?'), '- Zapdos ?\n- Swampert ?');
    assert.equal(team('Slowbro ( tele - scald )'), '- Slowbro: Teleport, Scald');
    assert.equal(team('Greninja protean scarf: u-turm, dark pulse, icea beam'),
        '- Greninja (Item: Choice Scarf; Ability: Protean): U-turn, Dark Pulse, Ice Beam');
    assert.equal(team('Mega Gyarados - dd, temple flare, waterfall'), '- Mega Gyarados: Dragon Dance, Temper Flare, Waterfall');
    assert.equal(team('Volcarona bold - hdb - qd, fairy dance, roost, bug buzz'),
        '- Volcarona (Item: Heavy-Duty Boots; Nature: Bold): Quiver Dance, Fiery Dance, Roost, Bug Buzz');
    assert.equal(team('Landorus - impish - stelt rock, u-turn, toxic , defog'), '- Landorus (Nature: Impish): Stealth Rock, U-turn, Toxic, Defog');
    assert.equal(team('Serperior, basic diancie, zapdos'), '- Serperior\n- Basic Diancie\n- Zapdos');
});

test('a long run of spaces separates lines like a line break, and "mys fire" is Mystical Fire', () => {
    const pad = ' '.repeat(80);
    const parsed = extractScoutData({ content: `Ruokz${pad}- Gardevoir Scarf : Moonblast / Healing Wish.${pad}`
        + `Mega Gyarados: Dragon Dance / Waterfall.${pad}Serperior ???${pad}Blacephalon Scarf or Specs.` });
    assert.equal(parsed.ign, 'Ruokz');
    assert.equal(parsed.teamText, ['- Gardevoir (Item: Choice Scarf): Moonblast, Healing Wish', '- Mega Gyarados: Dragon Dance, Waterfall',
        '- Serperior ???', '- Blacephalon Scarf or Specs.'].join('\n'));
    const team = text => splitScoutText(text).teamText;
    assert.equal(team('Zapdos: Hurricane,         Roost'), '- Zapdos: Hurricane, Roost');
    assert.equal(team('Gardevoir(scarf) : moonblast, mys fire, healing wish'),
        '- Gardevoir (Item: Choice Scarf): Moonblast, Mystical Fire, Healing Wish');
});

test('dance shorthand names its move, and the details inside "as usual … set" keep the set as a remark', () => {
    const team = text => splitScoutText(text).teamText;
    assert.equal(team('tyranitar mega, icepunch ddance earthquake stoneedge'),
        '- Mega Tyranitar: Ice Punch, Dragon Dance, Earthquake, Stone Edge');
    assert.equal(team('garchomp sdance eq'), '- Garchomp: Swords Dance, Earthquake');
    assert.equal(team('volcarona qdance bug buzz'), '- Volcarona: Quiver Dance, Bug Buzz');
    assert.equal(team('gallade : psycho cut - shadow sneak - swor dance'), '- Gallade: Psycho Cut, Shadow Sneak, Swords Dance');
    assert.equal(team('Ursaluna asusual headlong rush set'), '- Ursaluna: Headlong Rush (usual set)');
    assert.equal(team('Garchomp standard sd set'), '- Garchomp: Swords Dance (standard set)');
});
