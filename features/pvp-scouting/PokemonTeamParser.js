// Finds Pokémon team entries in scouting notes while leaving the original message intact.
'use strict';

const speciesNames = require('./PokemonSpecies.js');
const vocabulary = require('./PokemonVocabulary.js');
const spanishVocabulary = require('./PokemonVocabularySpanish.js');
const LEARNSETS = require('./PokemonLearnsets.js');

function nameKey(value) {
    return String(value || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/♀/g, 'f').replace(/♂/g, 'm')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
}

// One bit for each letter in a name key, and one shared bit for digits.
function letterMask(key) {
    let mask = 0;
    for (let index = 0; index < key.length; index++) {
        const code = key.charCodeAt(index);
        mask |= 1 << (code >= 97 ? code - 97 : 26);
    }
    return mask;
}

// Each edit removes at most one letter, so more missing letters than the limit rules out a match
// without comparing the spellings.
function lettersWithin(left, right, limit) {
    let missing = left & ~right;
    for (let count = 0; missing; count++) {
        if (count >= limit) return false;
        missing &= missing - 1;
    }
    return true;
}

const knownSpecies = new Set(speciesNames);
const namesByKey = new Map();
const fuzzyNamesByLength = new Map();

function addName(phrase, species) {
    const key = nameKey(phrase);
    if (!key || !knownSpecies.has(species)) return;
    if (!namesByKey.has(key)) namesByKey.set(key, new Set());
    namesByKey.get(key).add(species);
}

for (const species of speciesNames) {
    addName(species, species);
    addName(species.replace(/-/g, ' '), species);
    const speciesKey = nameKey(species);
    if (!fuzzyNamesByLength.has(speciesKey.length)) fuzzyNamesByLength.set(speciesKey.length, []);
    fuzzyNamesByLength.get(speciesKey.length).push({ key: speciesKey, letters: letterMask(speciesKey), species });
    const mega = species.match(/^(.+)-Mega(?:-(X|Y))?$/u);
    if (mega) {
        const suffix = mega[2] ? ` ${mega[2]}` : '';
        addName(`Mega ${mega[1]}${suffix}`, species);
        addName(`${mega[1]} Mega${suffix}`, species);
        addName(`M ${mega[1]}${suffix}`, species);
        if (mega[2]) addName(`${mega[1]} ${mega[2]}`, species);
    }
    const regional = species.match(/^(.+)-(Alola|Galar|Hisui|Paldea)$/u);
    if (regional) {
        const adjective = { Alola: 'Alolan', Galar: 'Galarian', Hisui: 'Hisuian', Paldea: 'Paldean' }[regional[2]];
        addName(`${regional[2]} ${regional[1]}`, species);
        addName(`${adjective} ${regional[1]}`, species);
        addName(`${regional[1]} ${adjective}`, species);
        addName(`${regional[1]} ${regional[2]}`, species);
    }
    const therian = species.match(/^(.+)-(Therian|Incarnate)$/u);
    if (therian) addName(`${therian[1]} ${therian[2][0]}`, species);
    const kyurem = species.match(/^Kyurem-(Black|White)$/u);
    if (kyurem) {
        addName(`Kyurem ${kyurem[1][0]}`, species);
        addName(`${kyurem[1]} Kyurem`, species);
    }
}

// Spanish form names: "Rotom Lavado", "Landorus Tótem", "Kyurem Negro", "Hoopa Desatado", "Ninetales de Alola".
for (const species of speciesNames) {
    const regional = species.match(/^(.+)-(Alola|Galar|Hisui|Paldea)$/u);
    if (regional) addName(`${regional[1]} de ${regional[2]}`, species);
    const therian = species.match(/^(.+)-(Therian|Incarnate)$/u);
    if (therian) {
        const form = therian[2] === 'Therian' ? 'Tótem' : 'Avatar';
        addName(`${therian[1]} ${form}`, species);
        addName(`${therian[1]} Forma ${form}`, species);
    }
}
for (const [phrase, species] of Object.entries({
    'Kyurem Negro': 'Kyurem-Black', 'Kyurem Blanco': 'Kyurem-White', 'Rotom Lavado': 'Rotom-Wash', 'Rotom Calor': 'Rotom-Heat',
    'Rotom Corte': 'Rotom-Mow', 'Rotom Frío': 'Rotom-Frost', 'Rotom Ventilador': 'Rotom-Fan', 'Hoopa Desatado': 'Hoopa-Unbound',
    'Giratina Origen': 'Giratina-Origin', 'Shaymin Cielo': 'Shaymin-Sky', 'Deoxys Ataque': 'Deoxys-Attack',
    'Deoxys Defensa': 'Deoxys-Defense', 'Deoxys Velocidad': 'Deoxys-Speed', 'Keldeo Brío': 'Keldeo-Resolute',
    'Meloetta Danza': 'Meloetta-Pirouette', 'Lycanroc Nocturno': 'Lycanroc-Midnight', 'Lycanroc Crepuscular': 'Lycanroc-Dusk',
    'Necrozma Melena Crepuscular': 'Necrozma-Dusk-Mane', 'Necrozma Alas del Alba': 'Necrozma-Dawn-Wings',
    'Urshifu Fluido': 'Urshifu-Rapid-Strike', 'Calyrex Jinete Glacial': 'Calyrex-Ice', 'Calyrex Jinete Espectral': 'Calyrex-Shadow',
    // "Hoopa -un", "Hoopa Unb" and "Hoopa UB" are Hoopa Unbound. "Hoopa u" is left to the aliases, because the "u" in
    // "hoopa u turn" belongs to U-turn (see matchSpeciesHeading).
    'Hoopa Un': 'Hoopa-Unbound', 'Hoopa Unb': 'Hoopa-Unbound', 'Hoopa Ub': 'Hoopa-Unbound', 'Hoopa Unbounded': 'Hoopa-Unbound',
    'Unbound Hoopa': 'Hoopa-Unbound'
})) addName(phrase, species);

// Many Showdown aliases are also ordinary words ("hands", "moon", "ray").
// Use these only in a strong team slot, not while scanning arbitrary prose.
const broadSpeciesAliases = new Map();
for (const [alias, target] of Object.entries(vocabulary.aliases)) {
    const key = nameKey(alias);
    if (key.length < 3 || !knownSpecies.has(target)) continue;
    if (broadSpeciesAliases.has(key) && broadSpeciesAliases.get(key) !== target) {
        broadSpeciesAliases.set(key, null);
    } else if (!broadSpeciesAliases.has(key)) {
        broadSpeciesAliases.set(key, target);
    }
}
broadSpeciesAliases.set('land', 'Landorus');
// Scouts write "moon" for Moonblast ("diamond, moon"), never for Roaring Moon.
broadSpeciesAliases.delete('moon');
// Common player abbreviations missing from Showdown's alias table, including nicknames
// from Smogon's Pokémon dictionaries. These stay contextual: a bare word in chat is not
// enough to establish a team member. IGNs pass through this matcher too, so nicknames that
// are everyday words or common names (Lee, Snow, Top) are left out.
for (const [alias, species] of Object.entries({
    zap: 'Zapdos', zappy: 'Zapdos', tork: 'Torkoal', thund: 'Thundurus',
    thundy: 'Thundurus', loom: 'Breloom', tina: 'Giratina', hoop: 'Hoopa',
    garch: 'Garchomp', lax: 'Snorlax', slowb: 'Slowbro', slowk: 'Slowking',
    muka: 'Muk-Alola', metag: 'Metagross', glis: 'Gliscor',
    peli: 'Pelipper', clod: 'Clodsire', hatt: 'Hatterene', meta: 'Metagross',
    gambit: 'Kingambit', dondo: 'Dondozo', latia: 'Latias', latio: 'Latios',
    alaka: 'Alakazam', ambi: 'Ambipom', cress: 'Cresselia', cressy: 'Cresselia', cune: 'Suicune',
    deoa: 'Deoxys-Attack', deod: 'Deoxys-Defense', deos: 'Deoxys-Speed', dxa: 'Deoxys-Attack',
    dxd: 'Deoxys-Defense', dxs: 'Deoxys-Speed', duggy: 'Dugtrio', eggy: 'Exeggutor', eleki: 'Regieleki',
    empy: 'Empoleon', espy: 'Espeon', evire: 'Electivire', forry: 'Forretress', gardy: 'Gardevoir',
    gatr: 'Feraligatr', girao: 'Giratina-Origin', herra: 'Heracross', jask: 'Ninjask', jelli: 'Jellicent',
    m2: 'Mewtwo', mence: 'Salamence', mew2: 'Mewtwo', mosa: 'Pheromosa', obamasnow: 'Abomasnow',
    p2: 'Porygon2', pert: 'Swampert', pz: 'Porygon-Z', quaza: 'Rayquaza', resh: 'Reshiram', reuni: 'Reuniclus',
    taurosaqua: 'Tauros-Paldea-Aqua', taurosblaze: 'Tauros-Paldea-Blaze', tauroscombat: 'Tauros-Paldea-Combat',
    taurosfight: 'Tauros-Paldea-Combat', taurosfire: 'Tauros-Paldea-Blaze', tauroswater: 'Tauros-Paldea-Aqua', cle: 'Clefable',
    tenta: 'Tentacruel', tinao: 'Giratina-Origin', tini: 'Victini', toise: 'Blastoise', trode: 'Electrode',
    umby: 'Umbreon', vappy: 'Vaporeon', volca: 'Volcarona', wobby: 'Wobbuffet'
})) {
    if (knownSpecies.has(species)) broadSpeciesAliases.set(alias, species);
}

// Guild shorthand is small. Add an alias only when its meaning is clear here.
for (const [alias, species] of Object.entries({
    xd001: 'Lugia-Shadow',
    shadowlugia: 'Lugia-Shadow',
    lugiaxd001: 'Lugia-Shadow',
    char: 'Charizard',
    chari: 'Charizard',
    zard: 'Charizard',
    charx: 'Charizard-Mega-X',
    charix: 'Charizard-Mega-X',
    zardx: 'Charizard-Mega-X',
    chary: 'Charizard',
    chariy: 'Charizard-Mega-Y',
    zardy: 'Charizard-Mega-Y',
    ttar: 'Tyranitar',
    chomp: 'Garchomp',
    pult: 'Dragapult',
    ferro: 'Ferrothorn',
    tran: 'Heatran',
    lando: 'Landorus',
    corvi: 'Corviknight',
    exca: 'Excadrill',
    gyara: 'Gyarados',
    serp: 'Serperior',
    volc: 'Volcarona',
    aegi: 'Aegislash',
    aegish: 'Aegislash',
    megalop: 'Lopunny-Mega',
    azu: 'Azumarill',
    aero: 'Aerodactyl',
    cloy: 'Cloyster',
    blacepha: 'Blacephalon',
    megabunny: 'Lopunny-Mega',
    clef: 'Clefable',
    pex: 'Toxapex',
    landot: 'Landorus-Therian',
    torna: 'Tornadus',
    tornt: 'Tornadus-Therian',
    kommo: 'Kommo-o',
    conke: 'Conkeldurr',
    conk: 'Conkeldurr',
    alomola: 'Alomomola',
    alomuk: 'Muk-Alola',
    diance: 'Diancie',
    shukle: 'Shuckle',
    sammorut: 'Samurott',
    // Misspellings scouts wrote that are too far from the name for the typo rules.
    ninetail: 'Ninetales',
    ninetails: 'Ninetales',
    alotails: 'Ninetales-Alola',
    alotales: 'Ninetales-Alola',
    hydegon: 'Hydreigon',
    torkal: 'Torkoal',
    hetterne: 'Hatterene',
    babyxd: 'Lugia-Shadow',
    babyxd001: 'Lugia-Shadow',
    tyran: 'Tyranitar',
    tinka: 'Tinkaton',
    tangrow: 'Tangrowth',
    clefa: 'Clefable',
    konmo: 'Kommo-o',
    konmmo: 'Kommo-o',
    komoo: 'Kommo-o',
    weavle: 'Weavile',
    coffa: 'Cofagrigus',
    cofi: 'Cofagrigus',
    cressila: 'Cresselia',
    hattene: 'Hatterene',
    anhilape: 'Annihilape',
    toxapad: 'Toxapex',
    anni: 'Annihilape',
    snearsel: 'Sneasler',
    marro: 'Marowak',
    skarm: 'Skarmory',
    tytar: 'Tyranitar',
    wishfish: 'Alomomola',
    toxpax: 'Toxapex',
    lopoppuny: 'Lopunny',
    mancentric: 'Manectric',
    annhil: 'Annihilape',
    digg: 'Diggersby',
    lopp: 'Lopunny',
    hattr: 'Hatterene',
    skar: 'Skarmory',
    klevlar: 'Kleavor',
    azlef: 'Azelf',
    reun: 'Reuniclus',
    lop: 'Lopunny',
    loppuny: 'Lopunny',
    hattery: 'Hatterene',
    serpe: 'Serperior',
    vic: 'Victini',
    tyra: 'Tyranitar',
    tankchomp: 'Garchomp',
    ninealola: 'Ninetales-Alola',
    swam: 'Swampert',
    gard: 'Gardevoir',
    cin: 'Cinderace',
    '9tales': 'Ninetales',
    alonine: 'Ninetales-Alola',
    samu: 'Samurott',
    corvik: 'Corviknight',
    hyd: 'Hydreigon',
    wea: 'Weavile',
    usulana: 'Ursaluna',
    azum: 'Azumarill',
    cres: 'Cresselia',
    pelli: 'Pelipper',
    cofa: 'Cofagrigus',
    gall: 'Gallade',
    alomo: 'Alomomola',
    kommo0: 'Kommo-o',
    kyublack: 'Kyurem-Black',
    kyureb: 'Kyurem-Black',
    kyuremb: 'Kyurem-Black',
    amongoos: 'Amoonguss',
    gardervoi: 'Gardevoir',
    lopu: 'Lopunny',
    loppunny: 'Lopunny',
    diggs: 'Diggersby',
    zap: 'Zapdos',
    dnite: 'Dragonite',
    // Nicknames and misspellings from the scouting channels.
    toxa: 'Toxapex', toxapest: 'Toxapex', toxapes: 'Toxapex', hoppa: 'Hoopa', volcas: 'Volcarona', ursaputa: 'Ursaluna',
    azuputamarill: 'Azumarill', haterena: 'Hatterene', haterenna: 'Hatterene', mindibuz: 'Mandibuzz', mawil: 'Mawile',
    sableshe: 'Sableye', mamos: 'Mamoswine', cincerrede: 'Cinderace', eelktros: 'Eelektross', cloaside: 'Clodsire',
    heatan: 'Heatran', metragoss: 'Metagross', snea: 'Sneasler', garcho: 'Garchomp', togeki: 'Togekiss', kuyrem: 'Kyurem',
    kommooh: 'Kommo-o',
    // Scyther has no Mega form; scouts mean its evolution.
    megascyther: 'Scizor-Mega'
})) addName(alias, species);
addName('Hoopa Unbond', 'Hoopa-Unbound');

// Two rows reused by every comparison: the typo search runs many thousands of comparisons per archive refresh.
let distanceRows = [new Int32Array(64), new Int32Array(64)];

function editDistanceWithin(a, b, limit) {
    if (Math.abs(a.length - b.length) > limit) return limit + 1;
    if (distanceRows[0].length <= b.length) distanceRows = [new Int32Array(b.length * 2 + 2), new Int32Array(b.length * 2 + 2)];
    let [previous, current] = distanceRows;
    for (let column = 0; column <= b.length; column++) previous[column] = column;
    for (let row = 1; row <= a.length; row++) {
        current[0] = row;
        let rowBest = row;
        const letter = a.charCodeAt(row - 1);
        for (let column = 1; column <= b.length; column++) {
            const value = Math.min(previous[column] + 1, current[column - 1] + 1,
                previous[column - 1] + (letter === b.charCodeAt(column - 1) ? 0 : 1));
            current[column] = value;
            if (value < rowBest) rowBest = value;
        }
        if (rowBest > limit) return limit + 1;
        [previous, current] = [current, previous];
    }
    return previous[b.length];
}

// How often each letter and digit occurs in a name key. One edit changes these counts by at most two in total, so a
// name whose counts differ by more than twice the allowed edits cannot be that close and needs no full comparison.
function letterCounts(key) {
    const counts = new Uint8Array(36);
    for (let index = 0; index < key.length; index++) {
        const code = key.charCodeAt(index);
        if (code >= 97 && code <= 122) counts[code - 97] += 1;
        else if (code >= 48 && code <= 57) counts[code - 22] += 1;
    }
    return counts;
}

function countsWithin(a, b, limit) {
    let difference = 0;
    for (let index = 0; index < 36; index++) {
        difference += Math.abs(a[index] - b[index]);
        if (difference > limit) return false;
    }
    return true;
}

function adjacentSwap(a, b) {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index++) {
        if (a[index] === b[index]) continue;
        return a[index] === b[index + 1] && a[index + 1] === b[index]
            && a.slice(index + 2) === b.slice(index + 2);
    }
    return false;
}

// Spellings that sound alike share a key, so "Onyx", "Lukario", "Snorlacks", "Dragonight" and "Loppuny" find Onix,
// Lucario, Snorlax, Dragonite and Lopunny. A silent final "e" is left out.
function soundKey(key) {
    return key.replace(/ph/g, 'f').replace(/igh/g, 'i').replace(/ck|c|q/g, 'k').replace(/x/g, 'ks').replace(/y/g, 'i')
        .replace(/z/g, 's').replace(/(.)\1+/g, '$1').replace(/([^aeiou])e$/, '$1');
}

// Sound keys of every accepted name, including forms and guild shorthand such as "ferro". A species' own name
// owns its sound key, so a phrase that collapses to it, such as "M Mawile" for Mega Mawile, does not compete.
const soundNamesByLength = new Map();
const soundOwners = new Map();
for (const species of speciesNames) {
    const sound = soundKey(nameKey(species));
    if (!soundOwners.has(sound)) soundOwners.set(sound, new Set());
    soundOwners.get(sound).add(species);
}
for (const [key, names] of namesByKey) {
    const sound = soundKey(key);
    if (!soundNamesByLength.has(sound.length)) soundNamesByLength.set(sound.length, []);
    for (const species of names) {
        if (soundOwners.get(sound)?.has(species) === false) continue;
        soundNamesByLength.get(sound.length).push({ key: sound, species });
    }
}

const closeSpeciesCache = new Map();
const CLOSE_SPECIES_CACHE_SIZE = 8192;

// The species nearest to key within limit edits. A spelling that sounds like a name counts as one edit, and longer
// keys allow one further slip on top of the sound. A short key accepts only a sound-alike spelling or two swapped
// letters, because a one-letter change turns common words such as "steel" and "magma" into Seel and Magmar.
function closestSpecies(key, limit, shortKey = false) {
    const cacheKey = `${limit}:${shortKey ? 'short' : ''}:${key}`;
    if (closeSpeciesCache.has(cacheKey)) {
        const cached = closeSpeciesCache.get(cacheKey);
        closeSpeciesCache.delete(cacheKey);
        closeSpeciesCache.set(cacheKey, cached);
        return cached;
    }
    const letters = letterMask(key);
    let best = null;
    const consider = (species, distance) => {
        if (distance > limit) return;
        if (!best || distance < best.distance) best = { species, distance, tied: false };
        else if (distance === best.distance && species !== best.species) best.tied = true;
    };
    for (let length = key.length - limit; length <= key.length + limit; length++) {
        for (const entry of fuzzyNamesByLength.get(length) || []) {
            if (adjacentSwap(key, entry.key)) consider(entry.species, 1);
            else if (!shortKey && lettersWithin(letters, entry.letters, limit) && lettersWithin(entry.letters, letters, limit)) {
                consider(entry.species, editDistanceWithin(key, entry.key, limit));
            }
        }
    }
    const sound = soundKey(key);
    for (let length = sound.length - (limit - 1); length <= sound.length + (limit - 1); length++) {
        for (const entry of soundNamesByLength.get(length) || []) {
            if (entry.key === sound) consider(entry.species, 1);
            else if (limit > 1) consider(entry.species, 1 + editDistanceWithin(sound, entry.key, limit - 1));
        }
    }
    closeSpeciesCache.set(cacheKey, best);
    while (closeSpeciesCache.size > CLOSE_SPECIES_CACHE_SIZE) closeSpeciesCache.delete(closeSpeciesCache.keys().next().value);
    return best;
}

// A nickname that two Pokémon share is decided by moves only one of them learns (`learnsetFit`). Without such a move,
// or with moves of both, the text stays as the scout wrote it.
const MOVE_DECIDED_NICKNAMES = new Map([['star', ['Staraptor', 'Starmie']], ['toxi', ['Toxtricity', 'Toxapex']],
    ['conejo', ['Cinderace', 'Lopunny']], ['mono', ['Annihilape', 'Rillaboom']], ['chango', ['Annihilape', 'Rillaboom']],
    ['cango', ['Annihilape', 'Rillaboom']], ['pinguino', ['Eiscue', 'Empoleon']], ['buzz', ['Mandibuzz', 'Buzzwole']]]);

// Nicknames that are also ordinary words or names name a Pokémon only among the team: "venus leech seed" is Venusaur,
// while "Venus" or "Venuus" posted alone above the team is the opponent's IGN (kind "nickname"). Spanish scouts call
// Clodsire "sapo" ("sapo negro"), the toad, and "nido", the Spanish word for nest, is Nidoking.
const TEAM_NICKNAMES = new Map([['venus', 'Venusaur'], ['nine', 'Ninetales'], ['drago', 'Dragonite'], ['draga', 'Dragapult'],
    ['dito', 'Ditto'], ['zad', 'Zapdos'], ['magne', 'Magnezone'], ['hatte', 'Hatterene'], ['grimms', 'Grimmsnarl'],
    ['sapo', 'Clodsire'], ['saponegro', 'Clodsire'], ['nido', 'Nidoking']]);

// Short Spanish words that spell a nickname when read together: "me lo comí" is not Meloetta, nor "para su" Paras.
const SPANISH_LINKING_WORD = /^(?:me|te|se|le|lo|la|el|al|o|y|que|q|en|para|por|con|su|mi|tu|ni|de|es|un|una|los|las|les)$/u;

function matchSpeciesHeading(value, { allowTypo = false, preview = false, allowBroadAlias = false } = {}) {
    const input = String(value || '').trim();
    // Parentheses and a colon begin item/move details even when the author omits a space:
    // "Dragonite(Choice Band)" is a Dragonite heading followed by its item, "ferrohorn:protect" one with a move.
    const headingInput = input.split(/[([\]:]/u, 1)[0];
    const words = [...headingInput.matchAll(/\S+/gu)].slice(0, 5);
    let exact = null;
    for (let count = 1; count <= words.length; count++) {
        const word = words[count - 1][0].replace(/[:;–-]+$/u, '');
        if (!nameKey(word)) break;
        if (count > 1 && nameKey(word) === 'mega' && /^(?:punch|kick|drain)(?![\p{L}\p{N}])/iu.test(words[count]?.[0] || '')) break;
        const end = words[count - 1].index + word.length;
        const key = nameKey(input.slice(0, end));
        const names = namesByKey.get(key);
        if (names) exact = { species: names.size === 1 ? [...names][0] : null, end, ambiguous: names.size > 1, kind: 'exact' };
        // "hoopa u turn" is Hoopa with U-turn: an alias's last word that starts a move with the next word belongs to it.
        else if (allowBroadAlias && broadSpeciesAliases.get(key)
            && (count === 1 || !words.slice(0, count).every(item => SPANISH_LINKING_WORD.test(nameKey(item[0]))))
            && !(count > 1 && words[count] && termsByKey.has(nameKey(`${words[count - 1][0]}${words[count][0]}`)))) {
            exact = { species: broadSpeciesAliases.get(key), end, kind: 'alias' };
        } else if (allowBroadAlias && TEAM_NICKNAMES.has(key)) {
            exact = { species: TEAM_NICKNAMES.get(key), end, kind: 'nickname' };
        }
    }
    // A nickname followed by the rest of a move or item name is that term: "Bolt Strike" is Victini's move, not Raging
    // Bolt.
    if (exact?.species && ['alias', 'nickname'].includes(exact.kind)) {
        const aliasWords = words.filter(word => word.index < exact.end).length;
        for (let count = Math.min(4, words.length); count > aliasWords; count--) {
            if (termsByKey.has(nameKey(words.slice(0, count).map(word => word[0]).join('')))) return null;
        }
    }
    if (exact?.species) {
        // "loppuny mega" names the Mega form after the name; "mega punch", "mega kick" and "mega drain" are moves.
        const after = input.slice(exact.end).match(/^\s+mega(?:\s+([XY]))?(?![\p{L}\p{N}])(?!\s+(?:punch|kick|drain)(?![\p{L}\p{N}]))/iu);
        const form = after && `${exact.species}-Mega${after[1] ? `-${after[1].toUpperCase()}` : ''}`;
        return form && knownSpecies.has(form) ? { ...exact, species: form, end: exact.end + after[0].length } : exact;
    }
    const shared = allowBroadAlias && !exact && words[0] && MOVE_DECIDED_NICKNAMES.get(nameKey(words[0][0]));
    if (shared) {
        const end = words[0].index + words[0][0].replace(/[:;–-]+$/u, '').length;
        const moves = recognizedTerms(input.slice(end), { allowTypo: true, species: null }).found
            .filter(term => term.kind === 'move').flatMap(term => term.name.split(' or '));
        const fit = learnsetFit(shared, moves);
        if (fit) return { species: fit, end, kind: 'alias' };
    }
    // "Mega garde", "M. Garde" and "M - Scizor" name the Mega form.
    const megaPrefix = input.match(/^(?:mega\s*[-.]?|m\s*[-.]|m(?=\s))\s*(?=\p{L})/iu);
    // A repeated prefix names no Pokémon. Reading on after each one would take minutes for a long row of them.
    if (megaPrefix && !/^(?:mega|m)(?![\p{L}\p{N}])/iu.test(input.slice(megaPrefix[0].length))) {
        const rest = input.slice(megaPrefix[0].length);
        const base = matchSpeciesHeading(rest, { preview, allowBroadAlias: true });
        const megaSpecies = base?.species && `${base.species}-Mega`;
        const end = base && megaPrefix[0].length + base.end;
        // Shorthand can already name the form, as "zard y" does in "mega zard y".
        if (/-Mega(?:-[XY])?$/u.test(base?.species || '')) return { ...base, end };
        const suffix = base && input.slice(end).match(/^\s+([XY])(?=$|\W)/iu);
        // "Char Y" also reads as "chary", a nickname of Charizard, so the letter can be inside the match.
        const letter = suffix?.[1] || base && rest.slice(0, base.end).match(/\s([XY])$/iu)?.[1];
        const form = letter && `${megaSpecies}-${letter.toUpperCase()}`;
        // Charizard has X/Y forms but no generic Mega species in the dictionary.
        if (form && knownSpecies.has(form)) {
            return { species: form, end: end + (suffix?.[0].length || 0), kind: 'exact' };
        }
        if (knownSpecies.has(megaSpecies)) {
            return { species: megaSpecies, end, kind: 'exact' };
        }
    }
    // "Basic Diancie" names Diancie without its Mega form.
    const plainForm = /^(?:basic|normal|regular|non-?mega)$/iu;
    if (plainForm.test(words[0]?.[0] || '') && words[1] && !plainForm.test(words[1][0])) {
        const base = matchSpeciesHeading(input.slice(words[1].index), { preview, allowBroadAlias: true });
        if (base?.species && !base.species.includes('-Mega')) return { ...base, end: words[1].index + base.end };
    }
    if (exact) return exact;
    // "alo-ninetails" and "galar slowbro" name the region first.
    const regional = input.match(/^(alo(?:la|lan)?|galar(?:ian)?|hisui(?:an)?|paldean?)(?:\s*-\s*|\s+)(?=\p{L})/iu);
    if (regional) {
        const base = matchSpeciesHeading(input.slice(regional[0].length), { allowTypo, preview });
        const region = { alo: 'Alola', gal: 'Galar', his: 'Hisui', pal: 'Paldea' }[regional[1].slice(0, 3).toLowerCase()];
        if (base?.species && knownSpecies.has(`${base.species}-${region}`)) {
            return { ...base, species: `${base.species}-${region}`, end: regional[0].length + base.end };
        }
    }
    const joinedDetail = words[0]?.[0].match(/^([\p{L}\p{N}_.]{3,25})-(?=[\p{L}])/u);
    if (joinedDetail) {
        // "Hydreigon-choice scarf" names the Pokémon before the item detail.
        // Complete form names such as "Landorus-Therian" matched above.
        const prefix = matchSpeciesHeading(joinedDetail[1], { allowTypo, preview });
        if (prefix?.species && prefix.end === joinedDetail[1].length) return prefix;
    }
    const zModifier = words[0]?.[0].match(/^(.+)-z$/iu);
    if (zModifier) {
        const names = namesByKey.get(nameKey(zModifier[1]));
        if (names?.size === 1) return { species: [...names][0], end: zModifier[1].length, kind: 'exact' };
    }
    if (!allowTypo) return null;

    let best = null;
    let tied = false;
    for (let count = 1; count <= Math.min(3, words.length); count++) {
        const word = words[count - 1][0].replace(/[:;–-]+$/u, '');
        if (!nameKey(word)) break;
        // A lone letter after a name starts the next detail, as "u" in "mega lopu u turn", unless it is a form letter.
        if (count > 1 && nameKey(word).length === 1 && !/^[xy]$/iu.test(word)) break;
        // A small word before a name is not part of a misspelling: "my landorus" is the scout's own Landorus.
        if (count > 1 && /^(?:my|our|his|her|its|the|a|an|no|not|and|or|vs|with|your|their)$/iu.test(words[0][0])) break;
        const end = words[count - 1].index + word.length;
        const key = nameKey(input.slice(0, end));
        if (key.length < (preview ? 5 : 6)) continue;
        if (/[,;:!?]/u.test(input.slice(0, end))) continue;
        // A move or item spelled like a Pokémon is that move: "X Scizor" is X-Scissor, not a misspelt Scizor.
        if (termsByKey.has(key)) continue;
        // Preview rows already identify a roster, so short OCR slips are safer to repair there.
        const limit = key.length >= (preview ? 7 : 9) ? 2 : 1;
        const close = closestSpecies(key, limit, !preview && key.length < 7);
        if (!close) continue;
        // "loppuny mega" reads as Lopunny after one word and as Mega Lopunny after two; the longer form wins.
        const longerForm = best && !tied && !close.tied && close.distance === best.distance
            && close.species.startsWith(`${best.species}-`);
        if (!best || close.distance < best.distance || longerForm) {
            best = { species: close.species, end, distance: close.distance, kind: 'typo' };
            tied = close.tied;
        } else if (close.distance === best.distance && (close.tied || close.species !== best.species)) {
            tied = true;
        }
    }
    return best && !tied ? best : null;
}

function displaySpecies(species) {
    if (species === 'Lugia-Shadow') return 'XD001';
    const mega = species.match(/^(.+)-Mega(?:-(X|Y))?$/u);
    return mega ? `Mega ${mega[1]}${mega[2] ? ` ${mega[2]}` : ''}` : species;
}

const termsByKey = new Map();
const termNames = new Map();
const fuzzyTermsByLength = new Map();
for (const [kind, names] of Object.entries({ move: vocabulary.moves, item: vocabulary.items,
    ability: vocabulary.abilities, nature: vocabulary.natures })) {
    termNames.set(kind, new Set(names));
    for (const name of names) {
        const key = nameKey(name);
        if (!termsByKey.has(key)) termsByKey.set(key, []);
        termsByKey.get(key).push({ kind, name, language: 'en' });
        if (key.length >= 7) {
            if (!fuzzyTermsByLength.has(key.length)) fuzzyTermsByLength.set(key.length, []);
            fuzzyTermsByLength.get(key.length).push({ key, kind, name, language: 'en', counts: letterCounts(key) });
        }
    }
}
// A five- or six-letter name is repaired only for two swapped neighbouring letters, the commonest slip in a short word:
// "ssasy" is Sassy and "tuant" Taunt. Words that are such a swap of a name ("quite" of Quiet, "roots" of Roost) stay
// words.
const SHORT_SWAP_WORDS = new Set(['quite', 'roots']);
const swappedShortTerms = new Map();
for (const [key, terms] of termsByKey) {
    if (key.length < 5 || key.length > 6) continue;
    for (const term of terms) {
        for (let index = 0; index < key.length - 1; index++) {
            if (key[index] === key[index + 1]) continue;
            const swapped = `${key.slice(0, index)}${key[index + 1]}${key[index]}${key.slice(index + 2)}`;
            if (termsByKey.has(swapped) || SHORT_SWAP_WORDS.has(swapped)) continue;
            if (!swappedShortTerms.has(swapped)) swappedShortTerms.set(swapped, []);
            swappedShortTerms.get(swapped).push({ key, ...term, distance: 1 });
        }
    }
}
const MAGIC_GUARD_SPECIES = new Set(['Cleffa', 'Clefairy', 'Clefable', 'Abra', 'Kadabra', 'Alakazam', 'Sigilyph', 'Solosis',
    'Duosion', 'Reuniclus']);
const FLASH_FIRE_SPECIES = new Set(['Heatran', 'Arcanine', 'Arcanine-Hisui', 'Ninetales', 'Houndoom', 'Chandelure', 'Flareon',
    'Rapidash', 'Centiskorch', 'Heatmor']);
// A nickname that describes the set as well as the Pokémon stays as a remark on its row: "tankchomp" is a bulky Garchomp.
const REMARK_NICKNAMES = new Map([['tankchomp', 'Garchomp']]);
// A Z written with a type names its Z-Crystal: "water z", "z ground" and "dragonz" are Waterium Z, Groundium Z and
// Dragonium Z. Fly and Psychic are also moves, so "move z fly" stays as written in the remark. A Z on its own marks
// the Z-Move.
// Spanish type names count too: "z agua" is Waterium Z and "z hielo" Icium Z. "Psíquico" is also the move Psychic.
const Z_TYPE = '(?:normal|fire|water|grass|electric|ice|fighting|fight|poison|ground|flying|fly|psychic|psy|bug|rock|ghost|dragon|dark|steel|fairy'
    + '|fuego|agua|planta|el[eé]ctrico|hielo|lucha|veneno|tierra|volador|ps[ií]quico|bicho|roca|fantasma|drag[oó]n|siniestro|acero|hada)';
const Z_CRYSTALS = { normal: 'Normalium Z', fire: 'Firium Z', water: 'Waterium Z', grass: 'Grassium Z', electric: 'Electrium Z',
    ice: 'Icium Z', fighting: 'Fightinium Z', fight: 'Fightinium Z', poison: 'Poisonium Z', ground: 'Groundium Z',
    flying: 'Flyinium Z', bug: 'Buginium Z', rock: 'Rockium Z', ghost: 'Ghostium Z', dragon: 'Dragonium Z', dark: 'Darkinium Z',
    steel: 'Steelium Z', fairy: 'Fairium Z', fuego: 'Firium Z', agua: 'Waterium Z', planta: 'Grassium Z',
    electrico: 'Electrium Z', 'eléctrico': 'Electrium Z', hielo: 'Icium Z', lucha: 'Fightinium Z', veneno: 'Poisonium Z',
    tierra: 'Groundium Z', volador: 'Flyinium Z', bicho: 'Buginium Z',
    roca: 'Rockium Z', fantasma: 'Ghostium Z', 'dragón': 'Dragonium Z', siniestro: 'Darkinium Z', acero: 'Steelium Z',
    hada: 'Fairium Z' };
// A hedge or negation, in English or Spanish, that changes the meaning of the detail it is in.
const UNCERTAIN_DETAIL = /(?<![\p{L}\p{N}])(?:not|no|without|maybe|might|probably|possibly|likely|seems|unsure|unknown|don't\s+know|ni|sin|creo|creer[ií]a|supongo|quiz[aá]s?|posible(?:mente)?|probable(?:mente)?|seguramente|parece|tal\s+vez)(?![\p{L}\p{N}])/iu;
// Spanish words that join or label details without adding any: "zapdos bold con botas", "Heatran tiene Flash Cannon",
// "Intimidate hab" (habilidad).
const SPANISH_FILLER = 'con|y|de|del|el|la|los|las|su|sus|tiene|lleva|usa|un|una|al|en|hab|habilidad|objeto|naturaleza';
// "ha", "H.A" and "hidden ability" mark a Pokémon's hidden ability.
const HIDDEN_ABILITY = /(?<![\p{L}\p{N}])(?:h\.?\s?a\.?|hidden\s+ability)(?![\p{L}\p{N}])/giu;
// "Z move" is also written "Z mov", "zmove" or "z moove".
const Z_MOVE_WORD = 'm(?:o{1,2})v(?:es?|s)?';
const Z_MOVE = new RegExp(`\\bz\\s*[- ]?${Z_MOVE_WORD}\\b`, 'iu');
const Z_MOVES = new RegExp(Z_MOVE.source, 'giu');
const TYPED_Z = new RegExp(`(?:\\bmoves?\\s+)?\\bz[\\s-]*(?:${Z_MOVE_WORD}\\s+)?(?:crystals?\\s+)?${Z_TYPE}(?:\\s+(?:type|move|crystal))?(?![\\p{L}\\p{N}])`
    + `|\\b${Z_TYPE}[\\s-]*z(?:[\\s-]*(?:crystals?|${Z_MOVE_WORD}))?(?![\\p{L}\\p{N}])|\\bz[\\s-]*crystals?(?![\\p{L}\\p{N}])`, 'giu');
const TYPED_Z_TEST = new RegExp(TYPED_Z.source, 'iu');
const safeShortTermAliases = new Set(['av', 'cb', 'cc', 'cm', 'dd', 'eq', 'lo', 'np', 'qd',
    'sd', 'se', 'sr', 'tr', 'tw', 'wp']);
const ambiguousTermAliases = new Set(['imp', 'bb', 'bp', 'cs', 'fc']);
for (const [alias, target] of Object.entries(vocabulary.aliases)) {
    if (ambiguousTermAliases.has(alias) || alias.length < 3 && !safeShortTermAliases.has(alias)) continue;
    // "z ground" names the Groundium Z crystal (see TYPED_Z), not a Z-Move.
    if (new RegExp(`^z${Z_TYPE}$`, 'u').test(alias)) continue;
    for (const [kind, names] of termNames) {
        if (!names.has(target)) continue;
        if (!termsByKey.has(nameKey(alias))) termsByKey.set(nameKey(alias), []);
        termsByKey.get(nameKey(alias)).push({ kind, name: target, language: 'en' });
    }
}
const TERM_ALIASES = { en: { rockhelmet: 'Rocky Helmet', rockyhelm: 'Rocky Helmet', scarfed: 'Choice Scarf', vest: 'Assault Vest',
    rocks: 'Stealth Rock', srock: 'Stealth Rock', srocks: 'Stealth Rock', strock: 'Stealth Rock',
    banded: 'Choice Band', sitrus: 'Sitrus Berry',
    adam: 'Adamant', mod: 'Modest', tim: 'Timid', joll: 'Jolly', care: 'Careful',
    // Shorthand and misspellings from the scouting channels. Longer phrases such as "flame body", "bullet seed" or
    // "toxic spikes" match first, so a single word stands for the move scouts mean by it.
    rocky: 'Rocky Helmet', scaf: 'Choice Scarf', heavyduty: 'Heavy-Duty Boots', heavyboots: 'Heavy-Duty Boots',
    heavybouts: 'Heavy-Duty Boots', heavydutyboot: 'Heavy-Duty Boots',
    chilly: 'Chilly Reception', chilling: 'Chilly Reception', draco: 'Draco Meteor', dratail: 'Dragon Tail',
    hydro: 'Hydro Pump', volt: 'Volt Switch', leech: 'Leech Seed', zen: 'Zen Headbutt', flip: 'Flip Turn',
    flame: 'Flamethrower', flare: 'Flare Blitz', bullet: 'Bullet Punch', subs: 'Substitute', spike: 'Spikes', spiks: 'Spikes',
    spikse: 'Spikes', toxicspike: 'Toxic Spikes', earthquick: 'Earthquake', retun: 'Return', hypno: 'Hypnosis',
    irondef: 'Iron Defense', irondefence: 'Iron Defense', moon: 'Moonblast',
    bunker: 'Baneful Bunker', banker: 'Baneful Bunker', scraff: 'Choice Scarf', magma: 'Magma Storm',
    tele: 'Teleport', tp: 'Teleport', uturm: 'U-turn', steltrock: 'Stealth Rock', templeflare: 'Temper Flare',
    fairydance: 'Fiery Dance', drum: 'Belly Drum', jet: 'Aqua Jet', mysfire: 'Mystical Fire',
    ddance: 'Dragon Dance', sdance: 'Swords Dance', swordance: 'Swords Dance', qdance: 'Quiver Dance',
    swdance: 'Swords Dance', tport: 'Teleport', protec: 'Protect', soft: 'Soft-Boiled', luster: 'Luster Purge',
    diamon: 'Diamond Storm', aurora: 'Aurora Veil', future: 'Future Sight', body: 'Body Press', belly: 'Belly Drum',
    focusmiss: 'Focus Blast', healinwish: 'Healing Wish', heallinwish: 'Healing Wish',
    ejectbuttom: 'Eject Button', ejjectbuttom: 'Eject Button', asaultbest: 'Assault Vest', heallungrush: 'Headlong Rush',
    bleakinkstorm: 'Bleakwind Storm', breakingstorm: 'Bleakwind Storm', xscizor: 'X-Scissor', xscisor: 'X-Scissor',
    arialace: 'Aerial Ace', chanchingscales: 'Clanging Scales', kingrocks: 'King\'s Rock',
    xcisor: 'X-Scissor', ada: 'Adamant', boltswitch: 'Volt Switch', voltswich: 'Volt Switch', voltswicht: 'Volt Switch',
    flashcanon: 'Flash Cannon', flascanon: 'Flash Cannon', flasgcanon: 'Flash Cannon', chillingreception: 'Chilly Reception',
    chillinngreception: 'Chilly Reception', chandonball: 'Shadow Ball', whilwhind: 'Whirlwind', whilwind: 'Whirlwind',
    vscumwave: 'Vacuum Wave', fairedance: 'Fiery Dance', fieredance: 'Fiery Dance', stealrocks: 'Stealth Rock',
    steathrocks: 'Stealth Rock', sworddamce: 'Swords Dance', zenheadboot: 'Zen Headbutt', meteorsmash: 'Meteor Mash',
    thuder: 'Thunder', bugbuz: 'Bug Buzz', bugbyzz: 'Bug Buzz', dowloand: 'Download', dowload: 'Download',
    twave: 'Thunder Wave', thunwave: 'Thunder Wave', outage: 'Outrage', endeveador: 'Endeavor', storepopwer: 'Stored Power',
    secred: 'Secret Sword', secredsword: 'Secret Sword', left: 'Leftovers', freze: 'Freeze-Dry', frezze: 'Freeze-Dry',
    frezzy: 'Freeze-Dry', frezeshock: 'Freeze Shock', frezzeshock: 'Freeze Shock', psycut: 'Psycho Cut',
    intimitiade: 'Intimidate', spiritbreaker: 'Spirit Break',
    seimistoss: 'Seismic Toss', cealessedge: 'Ceaseless Edge', quickatak: 'Quick Attack', sw: 'Swords Dance',
    changleroussoul: 'Clangorous Soul', clangleroussoul: 'Clangorous Soul',
    clangscales: 'Clanging Scales', clanchingscales: 'Clanging Scales', clanchigscales: 'Clanging Scales',
    changlingscales: 'Clanging Scales', changlinscales: 'Clanging Scales', clangeroussoul: 'Clangorous Soul',
    clanglerousoul: 'Clangorous Soul', clanglerousssoul: 'Clangorous Soul', changlerousoul: 'Clangorous Soul',
    changlerousssoul: 'Clangorous Soul', changlinsoul: 'Clangorous Soul', changlinsouls: 'Clangorous Soul',
    hdb: 'Heavy-Duty Boots', pyro: 'Pyro Ball', veil: 'Aurora Veil', glow: 'Tail Glow', vacuum: 'Vacuum Wave',
    vacum: 'Vacuum Wave', vaccum: 'Vacuum Wave', diamond: 'Diamond Storm', mysticfire: 'Mystical Fire',
    clangorous: 'Clangorous Soul', phantom: 'Phantom Force',
    // Shorthand and misspellings from the CC archives.
    steam: 'Steam Eruption', toss: 'Seismic Toss', seismic: 'Seismic Toss', softboil: 'Soft-Boiled', vswitch: 'Volt Switch',
    hw: 'Heat Wave', ww: 'Whirlwind', idef: 'Iron Defense', irond: 'Iron Defense', extrspd: 'Extreme Speed',
    exspeed: 'Extreme Speed', extspd: 'Extreme Speed', exspd: 'Extreme Speed', dbond: 'Destiny Bond', spixe: 'Spikes',
    hfurry: 'Hyperspace Fury', hyperfurry: 'Hyperspace Fury', fyperfurry: 'Hyperspace Fury', hyperfury: 'Hyperspace Fury',
    darkplus: 'Dark Pulse', psyhic: 'Psychic', pshyhic: 'Psychic', pshycic: 'Psychic', drako: 'Draco Meteor',
    procet: 'Protect', taun: 'Taunt', stearock: 'Stealth Rock', steakrock: 'Stealth Rock', stelthrock: 'Stealth Rock',
    stelthrocks: 'Stealth Rock', earq: 'Earthquake',
    eartquick: 'Earthquake', earthqt: 'Earthquake', utun: 'U-turn', bulet: 'Bullet Punch', dische: 'Discharge',
    nuuzzle: 'Nuzzle', dazleinggleam: 'Dazzling Gleam', flamethorwrer: 'Flamethrower', flamethrowerer: 'Flamethrower',
    solar: 'Solar Beam', endevoar: 'Endeavor', seimisstoss: 'Seismic Toss', semictoss: 'Seismic Toss', boom: 'Explosion',
    lefty: 'Leftovers', speck: 'Choice Specs', spec: 'Choice Specs', dutyboot: 'Heavy-Duty Boots',
    dutyboots: 'Heavy-Duty Boots', kommoz: 'Kommonium Z', flyiumz: 'Flyinium Z', rockiniumz: 'Rockium Z',
    normalinium: 'Normalium Z', waterinium: 'Waterium Z', mentholherb: 'Mental Herb', sandrock: 'Smooth Rock',
    moldbreak: 'Mold Breaker', tech: 'Technician', roose: 'Roost', couter: 'Counter', guiver: 'Quiver Dance',
    quiver: 'Quiver Dance', icebem: 'Ice Beam', xscizzor: 'X-Scissor', pursui: 'Pursuit', substiteue: 'Substitute',
    substite: 'Substitute', fantomforce: 'Phantom Force', dragondrat: 'Dragon Darts', psysoch: 'Psyshock',
    lunar: 'Lunar Dance', sukerp: 'Sucker Punch', wood: 'Wood Hammer', powerup: 'Power-Up Punch',
    gasability: 'Neutralizing Gas', liveorb: 'Life Orb', liftorb: 'Life Orb', rockyhemet: 'Rocky Helmet',
    rockethelmet: 'Rocky Helmet', imp: 'Impish', spor: 'Spore', quickatk: 'Quick Attack', stealrock: 'Stealth Rock',
    rocksetter: 'Stealth Rock', rockssetter: 'Stealth Rock', srsetter: 'Stealth Rock',
    normalium: 'Normalium Z', firium: 'Firium Z', waterium: 'Waterium Z', grassium: 'Grassium Z', electrium: 'Electrium Z',
    icium: 'Icium Z', fightinium: 'Fightinium Z', poisonium: 'Poisonium Z', groundium: 'Groundium Z', flyinium: 'Flyinium Z',
    buginium: 'Buginium Z', rockium: 'Rockium Z', ghostium: 'Ghostium Z', dragonium: 'Dragonium Z', darkinium: 'Darkinium Z',
    steelium: 'Steelium Z', fairium: 'Fairium Z' },
// Spanish words and slang that scouts use besides the official names below.
es: {
    rocas: 'Stealth Rock', roquitas: 'Stealth Rock', terremoto: 'Earthquake', teramoto: 'Earthquake',
    botas: 'Heavy-Duty Boots', bota: 'Heavy-Duty Boots', chaleco: 'Assault Vest',
    restos: 'Leftovers', leche: 'Leech Seed', lanzallamas: 'Flamethrower', sustituto: 'Substitute',
    danzaespada: 'Swords Dance', danzadragon: 'Dragon Dance', toxico: 'Toxic', puas: 'Spikes', puastoxicas: 'Toxic Spikes',
    spora: 'Spore', globo: 'Air Balloon', huracan: 'Hurricane', hidrobomba: 'Hydro Pump', hydrobomba: 'Hydro Pump',
    hiperrayo: 'Hyper Beam', hyperrayo: 'Hyper Beam', psiquico: 'Psychic', psiquic: 'Psychic', psyquic: 'Psychic',
    llamaesfera: 'Flame Orb', toxiesfera: 'Toxic Orb', vidasfera: 'Life Orb', bolafoco: 'Focus Sash',
    enfado: 'Outrage', prostituto: 'Substitute', gemalucha: 'Fighting Gem', pyrobola: 'Pyro Ball', extrema: 'Extreme Speed' } };
for (const [language, aliases] of Object.entries(TERM_ALIASES)) {
    for (const [alias, name] of Object.entries(aliases)) {
        if (!termsByKey.has(alias)) termsByKey.set(alias, []);
        termsByKey.get(alias).push({ kind: ['nature', 'item', 'ability'].find(kind => termNames.get(kind).has(name)) || 'move',
            name, language });
    }
}
// The official Spanish names, as "Danza Espada" or "Pañuelo Elección". Scouts may leave out the joining words, as in
// "ida vuelta" for "Ida y Vuelta".
for (const [kind, names] of Object.entries({ move: spanishVocabulary.moves, item: spanishVocabulary.items,
    ability: spanishVocabulary.abilities, nature: spanishVocabulary.natures })) {
    for (const [spanish, name] of Object.entries(names)) {
        const keys = new Set([nameKey(spanish), nameKey(spanish.replace(/(?<![\p{L}\p{N}])(?:de|del|y|el|la|los|las)(?![\p{L}\p{N}])/giu, ' '))]);
        for (const key of keys) {
            if (!termsByKey.has(key)) termsByKey.set(key, []);
            termsByKey.get(key).push({ kind, name, language: 'es' });
            if (key.length < 7) continue;
            if (!fuzzyTermsByLength.has(key.length)) fuzzyTermsByLength.set(key.length, []);
            fuzzyTermsByLength.get(key.length).push({ key, kind, name, language: 'es', counts: letterCounts(key) });
        }
    }
}

const closeTermCache = new Map();
const CLOSE_TERM_CACHE_SIZE = 4096;
const LEARNSET_MOVE_CODES = new Map(LEARNSETS.moves.map((move, at) => [move, at.toString(36)]));
const learnsetCache = new Map();
// The Pokémon whose details formatRow is reading; recognizedTerms uses its learnset when no species is given.
let rowSpecies = null;
// Scouts write in English and Spanish, and both are always read. A word that names different terms in the two languages
// takes the bot's primary language (scoutLanguages in config.json, applied with setTermLanguages).
const TERM_LANGUAGES = ['en', 'es'];
let termLanguages = TERM_LANGUAGES;

function setTermLanguages(languages) {
    const order = (Array.isArray(languages) ? languages : []).map(language => String(language).toLowerCase());
    termLanguages = [...new Set([...order.filter(language => TERM_LANGUAGES.includes(language)), ...TERM_LANGUAGES])];
    closeTermCache.clear();
}

// The languages in priority order; the first is the language the bot shows remarks in.
function termLanguageOrder() {
    return [...termLanguages];
}

// The distinct terms a word can name, narrowed to the first language in priority order that has any.
function preferredTerms(entries = []) {
    const distinct = list => [...new Map(list.map(term => [`${term.kind}:${term.name}`, term])).values()];
    const terms = distinct(entries);
    if (terms.length < 2) return terms;
    for (const language of termLanguages) {
        const own = distinct(entries.filter(term => term.language === language));
        if (own.length) return own;
    }
    return terms;
}

// The moves a Pokémon learns in the main-series games (PokéAPI), together with those of its base species, because
// PokéAPI leaves some moves off a form's own list: Hoopa-Unbound keeps Hoopa's Hyperspace Hole. Null when no learnset
// is known. PRO follows these learnsets a few generations behind, keeps older moves such as Hidden Power and gives a few
// Pokémon extra moves, so a learnset only settles a reading the spelling leaves open and never rejects a move.
function learnset(species) {
    if (!species) return null;
    if (learnsetCache.has(species)) return learnsetCache.get(species);
    const parts = String(species).split('-');
    let moves = null;
    for (let count = parts.length; count >= 1; count--) {
        const own = LEARNSETS.learnsets[parts.slice(0, count).join('-')];
        if (own) moves = new Set([...(moves || []), ...own.split(' ')]);
    }
    learnsetCache.set(species, moves);
    return moves;
}

function canLearn(species, move) {
    const moves = learnset(species);
    const code = LEARNSET_MOVE_CODES.get(move);
    return moves && code !== undefined ? moves.has(code) : null;
}

// Of several moves one written word can name, the only one the Pokémon learns: "sacret sword" on Aegislash is Sacred
// Sword, while Keldeo learns both Sacred Sword and Secret Sword and the word stays as written.
function learnableChoice(terms, species) {
    if (!species || terms.length < 2 || terms.some(term => term.kind !== 'move')) return null;
    const answers = terms.map(term => canLearn(species, term.name));
    if (answers.includes(null)) return null;
    const learnable = terms.filter((term, at) => answers[at]);
    return learnable.length === 1 ? learnable[0] : null;
}

// The one Pokémon of a shared nickname that the moves point to: some move only it learns, and none that only another
// one learns.
function learnsetFit(candidates, moves) {
    if (candidates.some(species => !learnset(species))) return null;
    const pointed = new Set();
    for (const move of moves) {
        const learners = candidates.filter(species => canLearn(species, move));
        if (learners.length === 1) pointed.add(learners[0]);
    }
    return pointed.size === 1 ? [...pointed][0] : null;
}

// The closest names to a misspelling, in the preferred language: one wrong, missing or swapped letter from six letters
// on, two from ten, and two swapped neighbouring letters in a five- or six-letter name.
function closeTermChoices(key) {
    if (key.length < 5) return [];
    if (closeTermCache.has(key)) {
        const cached = closeTermCache.get(key);
        closeTermCache.delete(key);
        closeTermCache.set(key, cached);
        return cached;
    }
    const limit = key.length >= 10 ? 2 : 1;
    const matches = [...(swappedShortTerms.get(key) || [])];
    const counts = letterCounts(key);
    for (let length = key.length < 6 ? Infinity : key.length - limit; length <= key.length + limit; length++) {
        for (const term of fuzzyTermsByLength.get(length) || []) {
            const swapped = adjacentSwap(key, term.key);
            if (!swapped && !countsWithin(counts, term.counts, 2 * limit)) continue;
            const distance = swapped ? 1 : editDistanceWithin(key, term.key, limit);
            if (distance >= 1 && distance <= limit) matches.push({ kind: term.kind, name: term.name, language: term.language, key: term.key, distance });
        }
    }
    const closest = Math.min(...matches.map(term => term.distance));
    const result = preferredTerms(matches.filter(term => term.distance === closest));
    closeTermCache.set(key, result);
    while (closeTermCache.size > CLOSE_TERM_CACHE_SIZE) closeTermCache.delete(closeTermCache.keys().next().value);
    return result;
}

// Players misspell often: "pursui" is Pursuit, "seimisstoss" Seismic Toss. A misspelling counts only when a single
// name is closest to it.
function closeUniqueTerm(key) {
    const choices = closeTermChoices(key);
    return choices.length === 1 ? choices[0] : null;
}

const JOINING_WORD = /^(?:and|the|but|not|also|then|with|con|pero|sin|que)$/iu;
const CHOICE_WORD = /^(?:or|o)$/iu;

// `species` is the Pokémon whose details are read; its learnset settles a word that names several moves.
function recognizedTerms(text, { allowTypo = false, species = rowSpecies } = {}) {
    const source = String(text || '');
    // Moves joined by a hyphen, as in "uturn-body press", are read apart unless the joined word is itself a term
    // or a misspelt one, as "U-turn" and "Will-O-Wisp" are.
    const words = [...source.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)].flatMap(token => {
        if (!token[0].includes('-') || termsByKey.has(nameKey(token[0]))
            || allowTypo && closeUniqueTerm(nameKey(token[0]))) return [token];
        let offset = 0;
        return token[0].split('-').map(part => {
            const piece = Object.assign([part], { index: token.index + offset });
            offset += part.length + 1;
            return piece;
        }).filter(piece => nameKey(piece[0]));
    });
    // Punctuation between words ends a phrase: "Knock Of, U Turn" and "flare - brave bird" are two moves, and
    // "draco meteor (z dragon)" is a move and a Z-Crystal. A dash touching a word, as in "u -turn", joins it.
    const phraseLength = start => {
        let count = 1;
        while (count < 5 && start + count < words.length && !/[,;/|+()[\]\n]|\s[-–—]\s/u.test(source.slice(
            words[start + count - 1].index + words[start + count - 1][0].length, words[start + count].index))) count++;
        return count;
    };
    const consumed = new Set();
    const found = [];
    for (let index = 0; index < words.length;) {
        const longest = phraseLength(index);
        const phrase = count => nameKey(words.slice(index, index + count).map(word => word[0]).join(''));
        let match = null;
        for (let count = longest; count >= 1 && !match; count--) {
            const choices = preferredTerms(termsByKey.get(phrase(count)));
            const choice = choices.length === 1 ? choices[0] : learnableChoice(choices, species);
            if (choice) match = { ...choice, count };
        }
        if (allowTypo) {
            // Shorthand can start a misspelt full name: "Zen Headbut" is one move, not Zen Headbutt and Headbutt.
            // A lone Z before a move marks the Z-Move and is never part of its spelling: "z hurricane".
            const shorthand = match && phrase(match.count) !== nameKey(match.name);
            const zMarker = /^z$/iu.test(words[index][0]);
            // The closest misspelling wins over a longer one: "earthqueke u -turn" is Earthquake and U-turn, not an
            // Earthquake that swallowed the "u".
            let typoMatch = null;
            for (let count = Math.min(4, longest); count >= 1 && (!match || shorthand && count > match.count) && !zMarker; count--) {
                // A short or joining word is its own word and never starts a misspelling: "Waterfall or Liquidation"
                // keeps its "or".
                if (count > 1 && (nameKey(words[index][0]).length <= 2 || JOINING_WORD.test(words[index][0]))) continue;
                const typo = closeUniqueTerm(phrase(count)) || learnableChoice(closeTermChoices(phrase(count)), species);
                // Two wrong letters across several words need the first word spelled right: "dragon drat" is Dragon
                // Darts, while "fairy attack move" is not Fury Attack.
                if (typo && count > 1 && typo.distance > 1
                    && nameKey(words[index][0]) !== nameKey(typo.name.split(/[\s-]+/u)[0])) continue;
                if (typo && (!match || typo.name === match.name) && (!typoMatch || typo.distance < typoMatch.distance)) {
                    typoMatch = { ...typo, count };
                }
            }
            if (typoMatch) match = typoMatch;
        }
        if (!match) { index++; continue; }
        found.push({ kind: match.kind, name: match.name, start: index, end: index + match.count,
            written: words.slice(index, index + match.count).map(word => word[0]).join(' ') });
        for (let offset = 0; offset < match.count; offset++) consumed.add(index + offset);
        index += match.count;
    }
    // Two terms of one kind joined by "or" (Spanish "o") are one choice the scout could not settle: "Waterfall or
    // Liquidation". A Pokémon holds one item and has one ability and nature, so a slash between two of those is a
    // choice too ("scarf/specs", "bold/modest"); between moves a slash lists them ("volt/defog/roost").
    const settled = [];
    for (const term of found) {
        const previous = settled.at(-1);
        const gap = previous && previous.kind === term.kind
            && source.slice(words[previous.end - 1].index + words[previous.end - 1][0].length, words[term.start].index);
        const joinedByWord = gap && term.start === previous.end + 1 && CHOICE_WORD.test(words[previous.end][0])
            && /^\s+\S+\s+$/u.test(gap);
        const joinedBySlash = gap && term.start === previous.end && term.kind !== 'move' && /^\s*\/\s*$/u.test(gap);
        if (!joinedByWord && !joinedBySlash) {
            settled.push({ ...term, gap: previous
                ? source.slice(words[previous.end - 1].index + words[previous.end - 1][0].length, words[term.start].index) : '' });
            continue;
        }
        if (joinedByWord) consumed.add(previous.end);
        previous.name = `${previous.name} or ${term.name}`;
        previous.written = `${previous.written} ${joinedByWord ? words[previous.end][0] : '/'} ${term.written}`;
        previous.end = term.end;
    }
    // A Pokémon knows four moves. With five listed, the one pair joined by a slash is a choice ("dd, waterfall, eq,
    // taunt/bounce"); when that pair is unclear, the detail is marked so it stays as written.
    // A move written twice ("sd agility sd facade/ eq") counts once.
    const moves = new Set(settled.filter(term => term.kind === 'move').map(term => term.name));
    let unclearMoves = false;
    if (moves.size > 4) {
        const pairs = settled.map((term, at) => at > 0 && term.kind === 'move' && settled[at - 1].kind === 'move'
            && /^\s*\/\s*$/u.test(term.gap) ? at : null).filter(at => at !== null);
        const chained = pairs.some((at, n) => pairs[n + 1] === at + 1);
        if (pairs.length === moves.size - 4 && !chained) {
            for (const at of [...pairs].reverse()) {
                const [first, second] = [settled[at - 1], settled[at]];
                first.name = `${first.name} or ${second.name}`;
                first.written = `${first.written} / ${second.written}`;
                settled.splice(at, 1);
            }
        } else {
            unclearMoves = true;
        }
    }
    return { found: settled.map(({ start, end, gap, ...term }) => term), unclearMoves,
        leftover: words.filter((_, index) => !consumed.has(index)).map(word => word[0]).join(' ') };
}

function matchKnownTermHeading(text) {
    const words = [...String(text || '').trim().matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)].slice(0, 5);
    if (!words.length || words[0].index !== 0) return null;
    for (let count = words.length; count >= 1; count--) {
        const key = nameKey(words.slice(0, count).map(word => word[0]).join(''));
        const choices = preferredTerms(termsByKey.get(key));
        if (choices.length === 1) return choices[0];
    }
    return null;
}

function hasKnownTeamDetail(text, { allowTypo = false } = {}) {
    return recognizedTerms(text, { allowTypo }).found.some(term => nameKey(term.written) !== 'wow')
        || Z_MOVE.test(String(text || '')) || TYPED_Z_TEST.test(String(text || ''));
}

function organizedDetail(detail) {
    const original = String(detail || '').trim().replace(/^[:;,\s]+/u, '');
    if (!original || /^[-–—:;,.\s]+$/u.test(original)) return '';
    if (/^[\s(:=-]*z[\s).!?]*$/iu.test(original)) return ' (Z-Move)';
    // A hedge or negation changes the meaning of a term. Preserve the author's
    // exact wording rather than presenting a speculative item as confirmed.
    if (UNCERTAIN_DETAIL.test(original)) {
        return ` ${original}`;
    }
    const other = [];
    // "z move", or a lone Z in brackets as in "[Kyurem Black Z] Freeze Dry", marks a Z-Move holder.
    let source = original.replace(new RegExp(`${Z_MOVE.source}|[[(]\\s*z\\s*[\\])]`, 'giu'), () => { other.push('Z-Move'); return ' '; });
    source = source.replace(/\+\s*speed\b/giu, () => { other.push('+Speed'); return ' '; });
    source = source.replace(HIDDEN_ABILITY, () => { other.push('Hidden Ability'); return ' '; });
    const { found, leftover, unclearMoves } = recognizedTerms(source, { allowTypo: true });
    if (!found.length && !other.length || unclearMoves) return ` ${original}`;
    const byKind = { item: [], ability: [], nature: [], move: [] };
    for (const { kind, name } of found) {
        if (!byKind[kind].includes(name)) byKind[kind].push(name);
    }
    let remainder = leftover.replace(new RegExp(`\\b(?:with|and|both|hold|holding|holds|held|has|using|is|a|the|moves?|movesets?|sets?|item|ability|nature|${SPANISH_FILLER})\\b`, 'giu'), ' ')
        .replace(/\s+/gu, ' ').trim();
    // A Z left beside the moves, as in "(hurricane z)", marks the Z-Move holder.
    if (/^(?:z\s*)+$/iu.test(remainder)) {
        if (!other.includes('Z-Move')) other.push('Z-Move');
        remainder = '';
    }
    // An unknown word can modify a nearby term ("Pscyco cut" is not Cut).
    // Keep the original detail whenever not every word can be assigned safely. Two items, abilities or natures are a
    // choice the writer could not make, as in "specs, scarf".
    if (remainder || byKind.item.length > 1 || byKind.ability.length > 1 || byKind.nature.length > 1) return ` ${original}`;
    const attributes = [
        byKind.item.length && `Item: ${byKind.item.join(', ')}`,
        byKind.ability.length && `Ability: ${byKind.ability.join(', ')}`,
        byKind.nature.length && `Nature: ${byKind.nature.join(', ')}`,
        // A named Z-Crystal already says the Pokémon has a Z-Move.
        ...new Set(other.filter(marker => marker !== 'Z-Move' || !byKind.item.some(item => / Z$/u.test(item))))
    ].filter(Boolean);
    return `${attributes.length ? ` (${attributes.join('; ')})` : ''}${byKind.move.length ? `: ${byKind.move.join(', ')}` : ''}`;
}

// The bracket after a name lists labelled details and markers: "(Item: Choice Band; Nature: Jolly; Z-Move)". Saved
// officer text and learned corrections can still label the markers "Other: Z-Move".
const DETAIL_ATTRIBUTE = '(?:(?:Item|Ability|Nature|Other): [^();]*|Z-Move|\\+Speed|Hidden Ability)';

// Markers such as Z-Move show without a label.
function withoutOtherLabel(text) {
    return text === null || text === undefined ? text : String(text).replace(/(\(|; )Other: /gu, '$1');
}
const DETAIL_ROW = new RegExp(`^- ([^():;]+?)(?: \\((${DETAIL_ATTRIBUTE}(?:; ${DETAIL_ATTRIBUTE})*)\\))?(?:: ([^():;]+))?$`, 'u');

// A line of only moves, items or natures under a Pokémon row adds to that row: "Clodsire (Careful)" followed by
// "-Stealth Rock" and "-Toxic", or "jirachi - light clay" followed by an indented "Encore". A colon or bracket
// starts another Pokémon, as in "Thunder(z fighting) : nastyplot" for Thundurus. Returns the merged row, or null
// when the line holds anything else or the row keeps the author's own wording.
function withDetailLine(row, line) {
    const parts = String(row || '').match(DETAIL_ROW);
    if (!parts || /[:()[\]{}]/u.test(line) || matchSpeciesHeading(parts[1], { allowBroadAlias: true })?.end !== parts[1].length) return null;
    const { found, leftover } = recognizedTerms(line.replace(/^\s*(?:[-•+*.]\s*)+/u, ''), { allowTypo: true });
    if (!found.length || nameKey(leftover.replace(/\b(?:and|or|with|also|moves?|item)\b/giu, ' '))) return null;
    const attributes = new Map();
    for (const part of (parts[2] || '').split('; ').filter(Boolean)) {
        const labelled = part.match(/^(Item|Ability|Nature|Other): (.*)$/u);
        const kind = labelled ? labelled[1] : 'Other';
        attributes.set(kind, [...(attributes.get(kind) || []), ...(labelled ? labelled[2].split(', ') : [part])]);
    }
    const moves = parts[3] ? parts[3].split(', ') : [];
    for (const { kind, name } of found) {
        const label = `${kind[0].toUpperCase()}${kind.slice(1)}`;
        if (kind !== 'move' && !attributes.has(label)) attributes.set(label, []);
        const list = kind === 'move' ? moves : attributes.get(label);
        if (!list.includes(name)) list.push(name);
    }
    const shown = ['Item', 'Ability', 'Nature'].filter(kind => attributes.get(kind)?.length)
        .map(kind => `${kind}: ${attributes.get(kind).join(', ')}`).concat(attributes.get('Other') || []);
    return `- ${parts[1]}${shown.length ? ` (${shown.join('; ')})` : ''}${moves.length ? `: ${moves.join(', ')}` : ''}`;
}

function readsInFull(detail) {
    const parts = `- X${organizedDetail(detail)}`.match(DETAIL_ROW);
    return parts?.[1] === 'X';
}

// Spanish hedges: "creo q swarm", "no se si timid", "tal vez sash", "posible z".
const SPANISH_HEDGE = 'creo(?:\\s+q(?:ue)?)?|creer[ií]a|dir[ií]a|supongo|quiz[aá]s?|posible(?:mente)?|probable(?:mente)?|seguramente'
    + '|parece|parec[ií]a|tal\\s+vez|capaz|no\\s+s[eé](?:\\s+si)?';
// Spanish words that describe the set or the battle rather than name a detail: "set de siempre", "full hp", "ofensivo".
const SPANISH_COMMENT = `${SPANISH_HEDGE}|q|que|no|ni|si|es|era|fue|sin|nunca|idea|info|v[ií]|vio|usa|uso|us[oó]|muri[oó]|siempre`
    + '|habitual|t[ií]pico|b[aá]sico|com[uú]n|standar|random|muy|m[aá]s|menos|mixto|ofensivo|defensivo|r[aá]pido|lento'
    + '|entrenado|invertido|cuidado|ojo|daño|veloc\\p{L}*|full\\s+(?:hp|atk|spa?t?k|spd|spe|spdef|def|speed)';
// A hedge belongs to the detail beside it: "scarf maybe", "maybe scarf", "timid ig".
const HEDGE_START = new RegExp(`^(?:maybe|probably|prob|prolly|possibly|perhaps|likely|might|ig|idk|seems?|looks?|looked|felt|i\\s+(?:think|guess|believe)|not\\s+sure|unsure|${SPANISH_HEDGE})(?![\\p{L}\\p{N}])`, 'iu');
const HEDGE_END = new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:maybe|probably|prob|prolly|possibly|perhaps|likely|might|not|no|seems?|${SPANISH_HEDGE})$`, 'iu');
// Words that describe a Pokémon before its details: "fast sash", "bulky rocky helmet stealth rock", "normal one hp ice",
// and in Spanish "set de siempre botas", "full hp spd scarf", "ofensivo life orb".
const LEADING_DESCRIPTION = /^(?:(?:(?:very|so|really|super|quite)\s+)*(?:fast|faster|slow|slower|tank|tanky|bulky|defensive|offensive|physical|special)|(?:normal|basic|standard|standart|usual|common)\s+(?:one|set)|[-+]?\d+\s*(?:speed|spe|spd)|set\s+(?:\p{L}+\s+){0,2}de\s+siempre|set\s+(?:normal|b[aá]sico|t[ií]pico|habitual|com[uú]n|standar[dt]?)|full(?:\s+(?:y\s+)?(?:hp|atk|spa?t?k|spd|spe|spdef|def|speed))+|ofensivo|defensivo|mixto|r[aá]pido|lento)\s+/iu;
// A remark about the Pokémon rather than a misspelt detail such as "bp" or "u-turm": "felt timid", "no scarf",
// "basic set", "slower than 243", "my garchomp 241 speed attack first", "unsure on sets".
const COMMENT_WORD = new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:i|he|she|they|we|it|his|her|their|my|our|me|was|were|is|are|been|felt|feels?|seems?|seemed|looks?|looked|believe|think|guess|know|knew|saw|didn'?t|doesn'?t|don'?t|never|had|has|got|outsp\\p{L}*|survived?|killed|rotating|leads?|leading|maybe|probably|prob|prolly|possibly|perhaps|likely|might|ig|idk|not|no|unsure|unknown|sure|idea|fast|faster|slow|slower|tank|tanky|bulky|bulk|defensive|offensive|mixed|shiny|spdef|setter|cleric|spam|max-?speed|attackers?|sweeper|wall|staller|pivot|support|than|very|so|really|(?:normal|basic|standard|standart|usual|common)\\s+(?:one|set)|(?:low|high|max|min)\\s+(?:speed|spd)|${SPANISH_COMMENT})(?![\\p{L}\\p{N}])|⚠|\\d+\\s*(?:speed|spe|spd|hp|evs?)(?!\\p{L})`, 'iu');
// "asusual headlong rush set" and "standard sd set" put the details inside the set they describe.
const SET_AROUND_DETAILS = /^(?:as\s*)?(normal|basic|standard|standart|usual|common)\s+(.+)\s+set$/iu;
// A hedge or an alternative after a detail can be about that detail: "HP ghost or ground or fire unsure", "scarf o band".
const HEDGE_OR_CHOICE = new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:maybe|probably|prob|prolly|possibly|perhaps|likely|might|ig|idk|seems?|unsure|not\\s+sure|i\\s+(?:think|guess|believe)|or|nor|o|ni|${SPANISH_HEDGE})(?![\\p{L}\\p{N}])`, 'iu');

// "my lando", "slower than bold pelipper" and "faster that mimikyu 31 speed" name a Pokémon to compare with, never
// one of the opponent's.
function referencedPokemon(text, start) {
    return reporterPokemon(text, start)
        || /(?:^|[^\p{L}\p{N}])(?:my|our|(?:faster|slower|quicker)\s+(?:than|then|that)|outsp\p{L}*(?:\s+by)?)\s+(?:[\p{L}\p{N}'’-]+\s+){0,3}$/iu
            .test(text.slice(0, start));
}

function otherPokemonMentioned(text) {
    return [...text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)].some(word => {
        const match = matchSpeciesHeading(text.slice(word.index), { allowTypo: true, allowBroadAlias: true });
        return match?.species && !partOfKnownTerm(text, word.index, word.index + match.end) && !referencedPokemon(text, word.index);
    });
}

// The parts a writer separated with commas, semicolons, colons, sentence ends, spaced dashes or slashes, or "and".
// Brackets hold parts of their own. A hedge at the start covers the whole "and" list: "probably Hex and Steel Wing".
function detailSegments(text) {
    const segments = [];
    const split = value => {
        for (const raw of value.split(/\s*(?:[,;:|]|\.+(?=\s|$)|\s(?:-+|[–—/])(?=\s))\s*/u)) {
            const part = raw.replace(/^(?:[\s–—]|-(?!\d))+/u, '');
            const pieces = HEDGE_START.test(part) || part.includes('?') ? [part] : part.split(/\s+and\s+/iu);
            for (const piece of pieces) if (piece.trim()) segments.push(piece.trim());
        }
    };
    let depth = 0;
    let start = 0;
    for (let index = 0; index < text.length; index++) {
        if (text[index] === '(' || text[index] === '[') {
            if (!depth) { split(text.slice(start, index)); start = index + 1; }
            depth++;
        } else if ((text[index] === ')' || text[index] === ']') && depth) {
            depth--;
            if (!depth) { split(text.slice(start, index)); start = index + 1; }
        }
    }
    split(text.slice(start));
    return segments;
}

// Splits one part into the details it reads in full and a remark about the Pokémon, which is kept as written.
// Returns null for a lone hedge, which belongs to the part beside it, and for words that may be a misspelt detail.
function segmentParts(segment) {
    // Beside a remark, a question such as "with swords dance and flame charge?" is not a confirmed detail.
    const certain = text => !text.includes('?') && readsInFull(text);
    if (certain(segment)) return { detail: segment, comment: '' };
    const around = segment.match(SET_AROUND_DETAILS);
    if (around && certain(around[2])) return { detail: around[2], comment: `${around[1]} set` };
    if (HEDGE_START.test(segment) && !nameKey(segment.replace(HEDGE_START, ''))) return null;
    const words = [...segment.matchAll(/\S+/gu)];
    // "protect leechseed spikes defensive bulk" and "leftover slower than 243" end with a remark. The cut never
    // falls inside a misspelt term, as in "Rage First" or "z move".
    for (let index = words.length - 1; index >= 1; index--) {
        const head = segment.slice(0, words[index].index).trim();
        const tail = segment.slice(words[index].index);
        if (HEDGE_OR_CHOICE.test(tail) || HEDGE_END.test(head) || !COMMENT_WORD.test(tail)) continue;
        const joined = `${words[index - 1][0]} ${words[index][0]}`;
        if (Z_MOVE.test(joined) || termsByKey.has(nameKey(joined)) || closeUniqueTerm(nameKey(joined))) continue;
        if (certain(head)) return { detail: head, comment: tail };
    }
    const lead = segment.match(LEADING_DESCRIPTION);
    if (lead && certain(segment.slice(lead[0].length))) return { detail: segment.slice(lead[0].length), comment: lead[0].trim() };
    return COMMENT_WORD.test(segment) ? { detail: '', comment: segment } : null;
}

// Words about the Pokémon follow its details in parentheses, as written: "zapdos hurricane Z. Felt timid." is
// Zapdos (Z-Move): Hurricane (Felt timid), and "charizard mega X ⚠️ BULKY, my landorus jolly was faster" keeps
// its comment on the Mega Charizard X row. Returns null when the text reads in full, may name another of the
// opponent's Pokémon, or holds words whose meaning is unclear (a lone hedge, a possible misspelling, a choice
// between two items); the text is then shown as written.
function commentedDetail(detail) {
    const source = String(detail || '').replace(/\b(?:held\s+)?(?:items?|abilit(?:y|ies)|natures?|moves?)\s*:/giu, ' ');
    if (!nameKey(source) || readsInFull(source) || otherPokemonMentioned(source)) return null;
    const details = [];
    const comments = [];
    for (const segment of detailSegments(source)) {
        const part = segmentParts(segment);
        if (!part) return null;
        if (part.detail) details.push(part.detail);
        if (part.comment) comments.push(part.comment);
    }
    const read = details.join(', ');
    if (!comments.length || !readsInFull(read)) return null;
    // Two items, abilities or natures are a choice the writer could not make: "magic gaurd / unaware".
    const attributes = `- X${organizedDetail(read)}`.match(DETAIL_ROW)?.[2] || '';
    if (/(?:^|; )(?:Item|Ability|Nature): [^;]*,/u.test(attributes)) return null;
    const written = details.length || /[()[\]]/u.test(source) ? comments.join(', ') : source;
    return { detail: read, comment: written.replace(/^(?:[\s,;:–—]|-(?!\d))+|[\s,;:–—.-]+$/gu, '').replace(/\s+/gu, ' ') };
}

// Spanish set descriptions are shown in the bot's words: "set de siempre", "lo típico" and "como siempre" are the usual
// set, "set normal" and "lo básico" the standard set, and "ni idea" means no information. "lo" in these phrases is never
// Life Orb.
const SET_PHRASES = [
    [/(?<![\p{L}\p{N}])(?:(?:(?:el|su|un)\s+)?(?:mismo\s+)?set\s+(?:\p{L}+\s+){0,2}de\s+siempre|(?:lo|el|la)\s+de\s+siempre|de\s+siempre|como\s+siempre|(?:el\s+|su\s+)?mismo\s+set|lo\s+(?:mismo|t[ií]pico|normal|usual|habitual)|set\s+(?:t[ií]pico|habitual|com[uú]n|usual))(?![\p{L}\p{N}])/giu, 'usual set'],
    [/(?<![\p{L}\p{N}])(?:lo\s+b[aá]sico|set\s+(?:b[aá]sico|normal|est[aá]ndar|standar[dt]?)|(?:b[aá]sico|est[aá]ndar|standar)\s+set)(?![\p{L}\p{N}])/giu, 'standard set'],
    [/(?<![\p{L}\p{N}])(?:ni\s+(?:puta\s+)?(?:idea|diea)|no\s+lo\s+s[eé])(?![\p{L}\p{N}])/giu, 'no info'],
    [/(?<![\p{L}\p{N}])no\s+(?:le\s+)?vi\s+(?:sus?\s+)?(?:moves?|moveset|movimientos|ataques|set)(?![\p{L}\p{N}])/giu, 'moves not seen']
];
// A detail of one word that only describes the set.
const SET_WORDS = [[/^(?:t[ií]pico|habitual|com[uú]n|siempre)$/iu, 'usual set'], [/^(?:est[aá]ndar|standar[dt]?|b[aá]sico)$/iu, 'standard set'],
    [/^(?:no\s+s[eé]|sin\s+info|n\/?a)$/iu, 'no info'], [/^mixto$/iu, 'mixed'], [/^ofensivo$/iu, 'offensive'], [/^defensivo$/iu, 'defensive']];

// Moves named in a Spanish remark, as "surf" in "solo me usó surf"; null when anything else is written there.
function remarkMoves(text) {
    const { found, leftover } = recognizedTerms(text, { allowTypo: true });
    return found.length && found.every(term => term.kind === 'move') && !nameKey(leftover.replace(/\b(?:y|and|o|or)\b/giu, ''))
        ? found.map(term => term.name) : null;
}

// "solo me usó surf" and "solo pegó con scald" list the only moves seen; "murió de un earthquake" and "se fue de un
// rayo hielo" name the move that knocked the Pokémon out, and a "?" before it means its set was not seen. Words after
// the move about who used it ("de mi garchomp", "del Mega Diancie") are left out. A speed such as "con más de
// 241spd" is a remark about the Pokémon. Returns the detail without these phrases and the remarks they make.
const BATTLE_REMARKS = [
    [/(?:^|\s)(\?\s*)?(?:muri[oó]|se\s+fue)\s+de\s+un\s+(?:golpe|putazo)(?![\p{L}\p{N}]).*$/iu, () => ({ remarks: ["KO'd in one hit"] }), false],
    [/(?<![\p{L}\p{N}])s[oó]lo\s+(?:me\s+|nos\s+)?(?:us[oó]|peg[oó]|atac[oó]|tir[oó])(?:\s+con)?\s+(.+?)\s*$/iu, moves => ({
        moves: moves.join(', '), remarks: [moves.length > 1 ? 'only moves used' : 'only move used'] })],
    [/(?:^|\s)(\?\s*)?(?:muri[oó]|se\s+fue)\s+(?:de|con)\s+(?:un\s+|una\s+)?(.+?)(?:\s+(?:de\s+(?:mi|su|un|una|el|la)|del|con\s+(?:el|la|mi|su))\s+.*)?\s*$/iu,
        (moves, unseen) => ({ remarks: [unseen ? 'no info' : null, `KO'd with ${moves.join(' or ')}`].filter(Boolean) })]
];
const SPEED_REMARK = /(?:^|\s)(?:con\s+)?(m[aá]s|menos)\s+de\s+(\d{3})\s*(?:spd|spe|speed|de\s+velocidad)(?![\p{L}\p{N}])/iu;

function battleRemarks(detail) {
    let text = String(detail || '');
    const remarks = [];
    for (const [pattern, write, needsMoves = true] of BATTLE_REMARKS) {
        const match = text.match(pattern);
        if (!match) continue;
        const moves = needsMoves ? remarkMoves(match[match.length - 1] || '') : [];
        if (!moves) continue;
        const written = write(moves, match[1]);
        text = `${text.slice(0, match.index)} ${written.moves || ''}`.trim();
        remarks.push(...written.remarks);
    }
    const speed = text.match(SPEED_REMARK);
    if (speed) {
        text = `${text.slice(0, speed.index)} ${text.slice(speed.index + speed[0].length)}`.trim();
        remarks.push(`${/^m[aá]s$/iu.test(speed[1]) ? 'more' : 'less'} than ${speed[2]} Speed`);
    }
    return { text, remarks };
}

// A formatted row with more remarks after its own, in one bracket: "- Zapdos (defensive; more than 241 Speed)".
function withRemarks(row, remarks) {
    if (!remarks.length) return row;
    const own = row.match(/^(.*) \(([^()]+)\)$/u);
    const attributes = own && new RegExp(`^${DETAIL_ATTRIBUTE}(?:; ${DETAIL_ATTRIBUTE})*$`, 'u').test(own[2]);
    return own && !attributes ? `${own[1]} (${own[2]}; ${remarks.join('; ')})` : `${row} (${remarks.join('; ')})`;
}

function standardRemarks(detail) {
    // A phrase is replaced where it starts the detail or ends a part of it, never inside a sentence: "hacía lo mismo era
    // la única forma" keeps its words.
    const text = SET_PHRASES.reduce((value, [pattern, phrase]) => value.replace(pattern, (match, offset, input) =>
        !input.slice(0, offset).trim() || /^\s*(?:$|[,;/|()[\].!?]|[-–—])/u.test(input.slice(offset + match.length))
            ? phrase : match), String(detail || ''));
    const bare = text.trim().replace(/^[-:;,\s]+|[\s.!]+$/gu, '');
    const word = SET_WORDS.find(([pattern]) => pattern.test(bare));
    return word ? text.replace(bare, word[1]) : text;
}

// "sacred" is Sacred Fire for Ho-Oh and Entei, the only Pokémon that learn it, and Sacred Sword for any other.
const SACRED_FIRE_SPECIES = new Set(['Ho-Oh', 'Entei']);
// Two-letter shorthand whose meaning depends on the Pokémon: "ss" is Aegislash's Sacred Sword, "bp" is Scizor's Bullet
// Punch but Corviknight's Body Press, "bb" Greninja's Battle Bond and "sb" Chansey's Soft-Boiled. Keldeo learns both
// Sacred Sword and Secret Sword, so its "ss" stays as written, as do the letters on any other Pokémon.
const SPECIES_SHORTHAND = new Map([
    ['ss', [[/^(?:Aegislash|Gallade|Cobalion|Terrakion|Virizion)/u, 'Sacred Sword']]],
    ['bp', [[/^(?:Scizor|Metagross|Lucario|Mawile)/u, 'Bullet Punch'],
        [/^(?:Corviknight|Skarmory|Ferrothorn|Registeel|Cobalion|Zamazenta|Avalugg)/u, 'Body Press']]],
    ['bb', [[/^Greninja/u, 'Battle Bond']]],
    ['sb', [[/^(?:Chansey|Blissey)/u, 'Soft-Boiled']]]
]);

function speciesMoves(species, text) {
    return text.replace(/(?<![\p{L}\p{N}])sacred(?!\s*(?:fire|sword))(?![\p{L}\p{N}])/giu,
        SACRED_FIRE_SPECIES.has(species) ? 'Sacred Fire' : 'Sacred Sword')
        .replace(/(?<![\p{L}\p{N}])(?:ss|bp|bb|sb)(?![\p{L}\p{N}])/giu, word =>
            SPECIES_SHORTHAND.get(word.toLowerCase()).find(([pattern]) => pattern.test(species))?.[1] || word);
}

// A row the parser read in full: a Pokémon, then its labelled details, moves and a remark.
function readRow(row) {
    const parts = String(row || '').match(/^- ([^():;]+?)(?: \(([^()]*\p{L}[^()]*)\))?(?:: ([^():;]+))?(?: \(([^()]*\p{L}[^()]*)\))?$/u);
    const label = parts?.[1]?.trim();
    const heading = label && matchSpeciesHeading(label, { allowBroadAlias: true });
    const moves = parts?.[3] ? parts[3].split(', ') : [];
    // A bracket before the moves or before a remark holds labelled details; only a lone bracket may be a remark.
    const labelled = !parts?.[2] || !parts[3] && !parts[4]
        || new RegExp(`^${DETAIL_ATTRIBUTE}(?:; ${DETAIL_ATTRIBUTE})*$`, 'u').test(parts[2]);
    return Boolean(heading?.species && heading.end === label.length) && labelled
        && moves.every(move => move.split(' or ').every(name => termNames.get('move').has(name)));
}

// The set phrases, "sacred" and unseen move slots are tidied only when that lets the whole line be read; free text
// stays exactly as the scout wrote it.
function formatEntry(species, remainder) {
    const written = String(remainder || '');
    const battle = battleRemarks(written);
    const tidy = speciesMoves(species, standardRemarks(battle.text))
        // A "?" in a slot of the move list stands for a move the scout did not see: "volt switch - roost - ? - ?",
        // and a bracket of such slots, "( ? - ? - ? - ? )", says nothing was seen.
        .replace(/[([]\s*(?:\?+\s*[-–—/,]?\s*)+[)\]]/gu, ' ')
        .replace(/(?:^\s*|\s*[-–—/,|:]\s*)\?+(?=\s*(?:[-–—/,|]|$))/gu, '');
    const row = withRemarks(formatRow(species, tidy), battle.remarks);
    if (readRow(row)) return row;
    // A short remark without any detail, as "not sure" or "unknown movesets, unknown held item", is shown as a remark.
    const remark = written.trim().replace(/^[-–—:;,\s]+/u, '');
    if (remark && !/[:()[\]\n?]/u.test(remark) && remark.split(/\s+/u).length <= 8 && COMMENT_WORD.test(remark)
        && !recognizedTerms(remark, { allowTypo: true }).found.length) {
        return `- ${displaySpecies(species)} (${remark})`;
    }
    return tidy === written ? row : formatRow(species, written);
}

function formatRow(species, remainder) {
    let detail = String(remainder || '');
    const regional = detail.match(/^\s*\/?\s*((?:choice\s+)?(?:scarf|scraff))?\s*[-/;,]*\s*(Hisui|Alola|Galar|Paldea)(?:i?an|n)?\b\s*[-/;,]?/iu);
    if (regional) {
        const region = regional[2][0].toUpperCase() + regional[2].slice(1).toLowerCase();
        if (knownSpecies.has(`${species}-${region}`)) {
            species = `${species}-${region}`;
            detail = `${regional[1] ? 'Choice Scarf ' : ''}${detail.slice(regional[0].length)}`;
        }
    }
    // A region's initial joined to the name: "Samurot-H" is Hisuian Samurott, "Muk-A" Alolan Muk.
    const initial = detail.match(/^\s*\[?\s*-\s*([HAGP])(?![\p{L}\p{N}])\s*\]?\s*/iu);
    const initialForm = initial && `${species}-${{ H: 'Hisui', A: 'Alola', G: 'Galar', P: 'Paldea' }[initial[1].toUpperCase()]}`;
    if (initialForm && knownSpecies.has(initialForm)) {
        species = initialForm;
        detail = detail.slice(initial[0].length);
    }
    // "magic" or "m.g" after a Pokémon that can have Magic Guard is that ability, as in "Cle magic ( calm mind )"; Magic
    // Coat, Magic Room and Magic Powder are moves. "f.f" is Flash Fire on a Pokémon that can have it.
    if (MAGIC_GUARD_SPECIES.has(species)) detail = detail.replace(/\b(?:magic|m\.?g)\b(?!\s*(?:g\p{L}*|bounce|coat|room|powder))/iu, 'Magic Guard');
    if (FLASH_FIRE_SPECIES.has(species)) detail = detail.replace(/(?<![\p{L}\p{N}])f\.?f(?![\p{L}\p{N}])/iu, 'Flash Fire');
    // A misspelt name keeps the form letter after it: "Charuzard X" is Mega Charizard X, "Indedee F" female Indeedee.
    const letter = detail.match(/^\s*-?\s*([XYF])(?![\p{L}\p{N}'’])\s*[:;,–-]?\s*/iu);
    const letterForm = letter && (letter[1].toUpperCase() === 'F' ? `${species}-F` : `${species}-Mega-${letter[1].toUpperCase()}`);
    if (letterForm && knownSpecies.has(letterForm)) {
        species = letterForm;
        detail = detail.slice(letter[0].length);
    }
    // A lone "M" after a Pokémon with a Mega form means Mega: "Diancie M: Moonblast", "Loppuny M - Adamant".
    const mega = detail.match(/^\s*-?\s*(?:\(\s*m(?:ega)?(?:\s+([XY]))?\s*\)|m(?:ega)?(?:\s+([XY]))?(?![\p{L}\p{N}])(?!\s+(?:punch|kick|drain)(?![\p{L}\p{N}])))\s*[:;,–-]?\s*/iu);
    if (mega) {
        const form = `${species}-Mega${mega[1] || mega[2] ? `-${(mega[1] || mega[2]).toUpperCase()}` : ''}`;
        if (knownSpecies.has(form)) {
            species = form;
            detail = detail.slice(mega[0].length);
        }
    }
    const outer = rowSpecies;
    rowSpecies = species;
    try {
        const typedZ = [];
        const rest = detail.replace(TYPED_Z, written => {
            const crystal = Z_CRYSTALS[written.match(new RegExp(Z_TYPE, 'iu'))?.[0].toLowerCase()];
            if (crystal) return ` ${crystal} `;
            typedZ.push(written.trim());
            return ' ';
        }).replace(/\(\s*\)|\[\s*\]/gu, ' ');
        const comment = commentedDetail(rest);
        const readable = Boolean(comment) || readsInFull(rest);
        // When the rest cannot be read, or a crystal name would land inside a remark, the Z words stay as written.
        const crystalInRemark = comment && Object.values(Z_CRYSTALS).some(name => comment.comment.includes(name) && !detail.includes(name));
        if (rest !== detail && (!readable || crystalInRemark)) {
            const written = commentedDetail(detail);
            return `- ${displaySpecies(species)}${organizedDetail(written ? written.detail : detail)}${written ? ` (${written.comment})` : ''}`;
        }
        // Remarks keep the order the scout wrote them in.
        const position = text => { const at = detail.toLowerCase().indexOf(text.split(', ')[0].toLowerCase()); return at < 0 ? Infinity : at; };
        const remarks = [...(comment ? [comment.comment] : []), ...typedZ].sort((a, b) => position(a) - position(b));
        return `- ${displaySpecies(species)}${organizedDetail(comment ? comment.detail : rest)}${remarks.length ? ` (${remarks.join(', ')})` : ''}`;
    } finally {
        rowSpecies = outer;
    }
}

function bracketEntries(line) {
    const bracketedRoster = line.match(/^([^\[\]\n]*)\[([^\]\n]+)\]\s*$/u);
    if (bracketedRoster) {
        const roster = commaRosterEntries(bracketedRoster[2]);
        if (roster) return { ...roster, before: bracketedRoster[1].trim() };
    }
    const headings = [];
    for (const bracket of line.matchAll(/\[([^\]\n]{2,80})\]/gu)) {
        const match = matchSpeciesHeading(bracket[1], { allowTypo: true, allowBroadAlias: true });
        if (match?.species) headings.push({ start: bracket.index, end: bracket.index + bracket[0].length, inside: bracket[1], match });
    }
    if (!headings.length) return null;

    const entries = [];
    const uncertainNames = [];
    for (let index = 0; index < headings.length; index++) {
        const heading = headings[index];
        const next = headings[index + 1]?.start ?? line.length;
        const insideTail = heading.inside.slice(heading.match.end).trim();
        const body = line.slice(heading.end, next).trim();
        entries.push(formatEntry(heading.match.species, [insideTail && `[${insideTail}]`, body].filter(Boolean).join(' ')));
        if (heading.match.kind === 'typo' && heading.match.distance > 2) uncertainNames.push(`${heading.inside.slice(0, heading.match.end)} → ${heading.match.species}`);
    }
    return { entries, before: line.slice(0, headings[0].start).trim(), uncertainNames };
}

// A broad alias or near-miss spelling can be the last word of a move or item:
// "Sand Tomb" and "Rock Tomb" are moves, not Spiritomb.
function endsKnownTerm(line, start, end) {
    const previous = line.slice(0, start).match(/([\p{L}\p{N}'’]+)\s+$/u)?.[1];
    if (!previous) return false;
    const { found, leftover } = recognizedTerms(`${previous} ${line.slice(start, end)}`);
    return found.length === 1 && !nameKey(leftover) && /\s/u.test(found[0].written);
}

// A nickname can also be the first or last word of a move: "final gambit" is not Kingambit, "moon blast" not
// Roaring Moon.
function partOfKnownTerm(line, start, end) {
    if (endsKnownTerm(line, start, end)) return true;
    const next = line.slice(end).match(/^\s+([\p{L}\p{N}'’]+)/u)?.[1];
    if (!next) return false;
    const { found, leftover } = recognizedTerms(`${line.slice(start, end)} ${next}`);
    return found.length === 1 && !nameKey(leftover) && /\s/u.test(found[0].written);
}

// "my landorus jolly was faster", "killed my diance and latios", "mi garchomp" and "el magnezone mío" name the scout's
// own Pokémon, never the opponent's.
function reporterPokemon(line, start, end = null) {
    return /(?:^|[^\p{L}\p{N}])(?:my|our|mis?|nuestr[oa]s?)\s+(?:own\s+)?(?:[\p{L}\p{N}'’-]+\s*(?:,|\band\b|&|\by\b)\s*){0,3}$/iu.test(line.slice(0, start))
        || end !== null && /^\s+m[ií][oa]s?(?![\p{L}\p{N}])/iu.test(line.slice(end));
}

// "murió de un power gem del Mega Diancie", "killed by a Garchomp" and "lo maté con el venu" name the Pokémon that
// used a move, not another team member.
function attackerPokemon(line, start) {
    return /(?:^|[^\p{L}\p{N}])(?:del|de\s+(?:un|una|el|la|mi|su)|by|from|con\s+(?:el|la|mi|su)|vs\.?|contra|against)\s+(?:mega\s+)?$/iu
        .test(line.slice(0, start));
}

// Whether a Pokémon read inside a clause rather than at its start is a real team member.
function teamMention(line, start, match) {
    // A lone Z before a name marks its Z-Move, as in "Z mew", which the move dictionary also lists as Genesis Supernova.
    const zBefore = /(?:^|[^\p{L}\p{N}])z\s+$/iu.test(line.slice(0, start));
    return Boolean(match?.species) && !reporterPokemon(line, start, start + match.end) && !attackerPokemon(line, start)
        && (match.kind === 'exact' ? zBefore || !endsKnownTerm(line, start, start + match.end) : !partOfKnownTerm(line, start, start + match.end));
}

// "hypno" names Hypno and is also shorthand for Hypnosis. After another Pokémon on the same line, as in
// "haunter : destiny bond - hypno - hex", it is that Pokémon's move.
function moveNamedLikeSpecies(text) {
    const { found, leftover } = recognizedTerms(text);
    return found.length === 1 && found[0].kind === 'move' && !nameKey(leftover);
}

// "bolt" in a list of a Pokémon's details is its Bolt move, as in "victini band / v / bolt" and "kyurem z / bolt / sub",
// not Raging Bolt.
const BOLT_MOVES = new Map([['Victini', 'Bolt Strike'], ['Zekrom', 'Bolt Strike'], ['Kyurem', 'Fusion Bolt'],
    ['Kyurem-Black', 'Fusion Bolt'], ['Dracozolt', 'Bolt Beak'], ['Arctozolt', 'Bolt Beak']]);

function inlineSeparatedEntries(line) {
    const headings = [];
    for (const token of line.matchAll(/\S+/gu)) {
        const start = token.index;
        if (headings.length && start < headings.at(-1).end) continue;
        const match = matchSpeciesHeading(line.slice(start), { allowTypo: true, allowBroadAlias: true });
        if (!match?.species || !/^\s*(?:-->|->|=>|→|[-–:])\s*(?:\S|$)/u.test(line.slice(start + match.end))) continue;
        if (match.kind !== 'exact' && endsKnownTerm(line, start, start + match.end)) continue;
        if (headings.length && moveNamedLikeSpecies(line.slice(start, start + match.end))) continue;
        headings.push({ start, end: start + match.end, match });
    }
    if (headings.length < 2) return null;
    const entries = [];
    const uncertainNames = [];
    for (let index = 0; index < headings.length; index++) {
        const heading = headings[index];
        const next = headings[index + 1]?.start ?? line.length;
        const detail = line.slice(heading.end, next).trim().replace(/^(?:-->|->|=>|→|[-–:])\s*/u, '');
        entries.push(formatEntry(heading.match.species, detail));
        if (heading.match.kind === 'typo' && heading.match.distance > 2) uncertainNames.push(`${line.slice(heading.start, heading.end)} → ${heading.match.species}`);
    }
    return { entries, before: line.slice(0, headings[0].start).trim(), uncertainNames };
}

function arrowEntry(line) {
    const match = String(line || '').match(/^(.{2,35}?)\s*(?:-->|->|=>|→)\s*(.*)$/u);
    if (!match) return null;
    const heading = matchSpeciesHeading(match[1].trim(), { allowTypo: true, allowBroadAlias: true });
    if (!heading?.species || heading.end !== match[1].trim().length) return null;
    return {
        entry: formatEntry(heading.species, match[2]),
        uncertainName: heading.kind === 'typo' && heading.distance > 2
            ? `${match[1].trim()} → ${heading.species}` : null
    };
}

function splitTopLevelClauses(line, { loose = false } = {}) {
    const clauses = [];
    let start = 0;
    let parentheses = 0;
    let brackets = 0;
    const source = String(line || '');
    for (let index = 0; index < source.length; index++) {
        const character = source[index];
        if (character === '(') parentheses++;
        else if (character === ')') parentheses = Math.max(0, parentheses - 1);
        else if (character === '[') brackets++;
        else if (character === ']') brackets = Math.max(0, brackets - 1);
        else if (parentheses === 0 && brackets === 0 && (character === ',' || character === ';'
            || loose && (character === '.' || /[-–]/u.test(character) && /\s/u.test(source[index - 1] || '')
                && /\s/u.test(source[index + 1] || '')))) {
            clauses.push(source.slice(start, index).trim());
            start = index + 1;
        }
    }
    clauses.push(source.slice(start).trim());
    return clauses.filter(Boolean);
}

// How the battle went says nothing about one Pokémon: "I won 🥇", "he rage quit on me", "Guess who won?",
// "never got to battle", or a lone medal.
function battleComment(text) {
    const source = String(text || '');
    const words = source.replace(/<a?:\w+:\d+>|:[\w-]+:/gu, ' ').replace(/[^\p{L}\p{N}\s'’]/gu, ' ')
        .replace(/\s+/gu, ' ').trim();
    if (!words) return /[🥇🥈🥉🏆🏅]/u.test(source);
    // "rage" in "he rage quit" is no move; only the words after the outcome must not name a Pokémon or a term.
    const outcome = words.match(/^(?:(?:i|we|he|she|they)\s+(?:[\p{L}'’]+\s+)?(?:won|win|lost|lose|beat|surrendered|forfeited|ff(?:ed)?|quit|ragequit|disconnected|dc(?:ed)?|left)|guess\s+who\s+won|never\s+got\s+to\s+battle)(?![\p{L}\p{N}])/iu);
    const rest = outcome ? words.slice(outcome[0].length) : '';
    return Boolean(outcome) && !mentionsSpecies(rest) && !hasKnownTeamDetail(rest, { allowTypo: true });
}

// A sentence after a Pokémon that names no Pokémon and no game term: "Volcanion.  I won 🥇".
function withoutTrailingSentence(clause) {
    let depth = 0;
    for (let index = 0; index < clause.length; index++) {
        if (clause[index] === '(' || clause[index] === '[') depth++;
        else if (clause[index] === ')' || clause[index] === ']') depth = Math.max(0, depth - 1);
        else if (!depth && /[.!]/u.test(clause[index]) && /^[.!]*\s+\S/u.test(clause.slice(index + 1))) {
            const sentence = clause.slice(index + 1).replace(/^[.!]*\s+/u, '').trim();
            if (!mentionsSpecies(sentence) && !hasKnownTeamDetail(sentence, { allowTypo: true })) {
                return { clause: clause.slice(0, index).trim(), sentence };
            }
        }
    }
    return { clause, sentence: '' };
}

function structuredClauseEntries(line) {
    const remaining = [];
    // A sentence about the battle is a note and a remark stays beside its Pokémon in parentheses. Other words, such
    // as "meteo" cut from Meteor Mash, stay in the clause as written.
    const clauses = splitTopLevelClauses(line).map(value => {
        const { clause, sentence } = withoutTrailingSentence(value);
        const note = sentence && (!clause || battleComment(sentence));
        if (note) remaining.push(sentence);
        const remark = !note && COMMENT_WORD.test(sentence);
        return { clause: sentence && !note && !remark ? value : clause, comment: remark ? sentence : '' };
    }).filter(item => item.clause);
    if (!clauses.length || clauses.length > 6) return null;
    const parsed = [];
    for (const { clause, comment } of clauses) {
        if (matchKnownTermHeading(clause) && !nameKey(recognizedTerms(clause).leftover)) return null;
        const words = speciesWordsOutsideParentheses(clause);
        const speciesReads = [];
        for (const word of words) {
            if (speciesReads.some(read => word.index < read.end)) continue;
            const match = matchSpeciesHeading(clause.slice(word.index), { allowBroadAlias: true });
            if (teamMention(clause, word.index, match)) speciesReads.push({ ...match, start: word.index, end: word.index + match.end });
        }
        if (speciesReads.length !== 1) return null;
        const read = speciesReads[0];
        const detail = `${clause.slice(0, read.start)} ${clause.slice(read.end)}`.trim();
        const hasGameTerm = hasKnownTeamDetail(detail, { allowTypo: true }) || /\+\s*speed\b/iu.test(detail);
        const explicitForm = /\bmega\b/iu.test(clause) && read.species.includes('-Mega');
        if (read.kind === 'alias' && !hasGameTerm && !explicitForm && clauses.length < 2) return null;
        // Do not turn an incidental Pokémon word in free text into a team row.
        if (read.start > 0 && !hasGameTerm && !explicitForm && clauses.length < 2) return null;
        parsed.push({ read, entry: `${formatEntry(read.species, detail)}${comment ? ` (${comment})` : ''}` });
    }
    return { entries: parsed.map(item => item.entry), uncertainNames: [], remaining };
}

// Words a scout puts before a Pokémon: an item, ability, nature, Z marker or description, as in "careful gliscor",
// "eviolite bisharp", "very fast gliscor" or "(likely boots) kyurem-b".
const FIXED_PREFIX = new RegExp(`^(?:(?:choice\\s+)?(?:scarf|band|specs)|sash|life\\s+orb|leftovers|(?:assault\\s+)?vest|sand\\s*veil|will-?o-?wisp|wilowisp|wisp|mega|z|z\\s*move|z\\s+${Z_TYPE})$`, 'iu');
function pokemonPrefix(before) {
    if (FIXED_PREFIX.test(before) || /^\([^()]*\)$/u.test(before)) return true;
    // "so" or "very" alone describes nothing.
    const words = before.split(/\s+/u).filter(word => !/^(?:very|so|really|super|quite|semi)$/iu.test(word));
    const rest = words.filter(word => !/^(?:fast|faster|slow|slower|tank|tanky|bulky|defensive|offensive|physical|special|normal|basic|standard|common|lead)$/iu.test(word));
    return words.length > 0 && (!rest.length || onlyKnownDetails(rest.join(' ')));
}

function modifierFirstEntries(line) {
    // Notes occasionally put an item, ability or move before the Pokémon name.
    // Require a real species after a short prefix; scanning every word would turn moves into names.
    const clauses = String(line || '').split(/\s*[.;]\s*/u).map(value => value.trim()).filter(Boolean);
    const entries = [];
    const uncertainNames = [];
    for (const written of clauses) {
        // "z-azu" puts the Z marker before the name with a hyphen.
        const clause = written.replace(/^z-(?=\p{L})/iu, 'z ');
        const megaHeading = /^mega\s/iu.test(clause) && matchSpeciesHeading(clause, { allowBroadAlias: true });
        // "mega metagross (hammer arm), keldeo Z, amoongus …" lists a team, which the comma readers take.
        if (megaHeading?.species && mentionsSpecies(clause.slice(megaHeading.end))) return null;
        if (megaHeading?.species?.includes('-Mega')) {
            // Consume the full form name before treating Mega as a prefix note.
            entries.push(formatEntry(megaHeading.species, clause.slice(megaHeading.end)));
            continue;
        }
        const tokens = [...clause.matchAll(/\S+/gu)];
        let heading = null;
        let prefix = null;
        for (let index = 1; index <= Math.min(3, tokens.length - 1); index++) {
            const before = clause.slice(0, tokens[index].index).trim();
            if (!pokemonPrefix(before)) continue;
            const candidate = matchSpeciesHeading(clause.slice(tokens[index].index), { allowTypo: true, allowBroadAlias: true });
            if (teamMention(clause, tokens[index].index, candidate)) {
                heading = { ...candidate, start: tokens[index].index };
                prefix = before;
                break;
            }
        }
        if (!heading) return null;
        const after = clause.slice(heading.start + heading.end).trim();
        entries.push(formatEntry(heading.species, `${/^\(.*\)$/u.test(prefix) ? prefix : `(${prefix})`}${after ? `: ${after}` : ''}`));
        if (heading.kind === 'typo' && heading.distance > 2) {
            uncertainNames.push(`${clause.slice(heading.start, heading.start + heading.end)} → ${heading.species}`);
        }
    }
    return entries.length ? { entries, uncertainNames } : null;
}

// Words that join details without adding one, as in "scarf with flip turn".
const DETAIL_FILLER = new RegExp(`\\b(?:with|and|holding|holds|has|have|using|is|a|the|moves?|item|ability|nature|prob(?:ably)?|maybe|might|${SPANISH_FILLER})\\b`, 'giu');

function onlyKnownDetails(text) {
    const source = String(text || '').replace(Z_MOVES, ' ').replace(/\+\s*speed\b/giu, ' ');
    const { found, leftover } = recognizedTerms(source, { allowTypo: true });
    return found.length > 0 && !nameKey(leftover.replace(DETAIL_FILLER, ' '));
}

// "swords dance land" and "leftovers rotom defog" name the Pokémon after some of its details.
function modifierLedClause(clause) {
    const words = speciesWordsOutsideParentheses(clause);
    for (let index = 1; index < words.length; index++) {
        const start = words[index].index;
        const before = clause.slice(0, start).trim();
        if (!onlyKnownDetails(before)) continue;
        const match = matchSpeciesHeading(clause.slice(start), { allowTypo: true, allowBroadAlias: true });
        if (!teamMention(clause, start, match) || endsKnownTerm(clause, start, start + match.end)) continue;
        const after = clause.slice(start + match.end).trim();
        return mentionsSpecies(after) ? null : { species: match.species, details: [before, after].filter(Boolean) };
    }
    return null;
}

// "I remember it had muk alola" mentions a Pokémon inside other words, which stay beside it.
function mentionedSpeciesClause(clause) {
    const found = speciesWordsOutsideParentheses(clause).map(word => ({
        start: word.index, match: matchSpeciesHeading(clause.slice(word.index))
    })).find(item => teamMention(clause, item.start, item.match));
    if (!found) return null;
    const before = clause.slice(0, found.start).trim();
    const after = clause.slice(found.start + found.match.end).trim();
    return { species: found.match.species,
        details: [`${before ? `(${before})` : ''}${before && after ? ': ' : ''}${after}`].filter(Boolean) };
}

function mentionsSpecies(text) {
    const source = String(text || '');
    return [...source.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu)]
        .some(word => matchSpeciesHeading(source.slice(word.index))?.species);
}

// "slowking (future sight, chilly) weavile (knock off)" starts another Pokémon right after a closing parenthesis.
function splitAtPokemonAfterParenthesis(clause) {
    const parts = [];
    let start = 0;
    for (const match of clause.matchAll(/\)\s+(?=\p{L})/gu)) {
        const next = match.index + match[0].length;
        if (!teamMention(clause, next, matchSpeciesHeading(clause.slice(next), { allowTypo: true }))) continue;
        parts.push(clause.slice(start, match.index + 1));
        start = next;
    }
    parts.push(clause.slice(start));
    return parts;
}

// "magne zone and nido ???" and "zapdos y heatran ni idea" name two Pokémon; a "?" or "ni idea" after both applies to
// both of them.
function pairedEntries(line) {
    const first = matchSpeciesHeading(line, { allowTypo: true, allowBroadAlias: true });
    const join = first?.species && line.slice(first.end).match(/^\s+(?:and|y|&|\+)\s+/iu);
    if (!join) return null;
    const rest = line.slice(first.end + join[0].length);
    const second = matchSpeciesHeading(rest, { allowTypo: true, allowBroadAlias: true });
    if (!second?.species || second.species === first.species) return null;
    const tail = rest.slice(second.end).trim();
    const unseen = /^[?¿\s]*$/u.test(tail);
    if (!unseen && standardRemarks(tail).trim().replace(/[?.!\s]+$/u, '') !== 'no info') return null;
    const detail = unseen ? '' : 'no info';
    const uncertainNames = [[first, line], [second, rest]].filter(([match]) => match.kind === 'typo' && match.distance > 2)
        .map(([match, text]) => `${text.slice(0, match.end)} → ${match.species}`);
    return { entries: [formatEntry(first.species, detail), formatEntry(second.species, detail)], uncertainNames };
}

// Comma-separated notes often name a Pokémon and continue with clauses that hold only its moves or item:
// "dragapult u-turn, will-o-wisp, dragon darts, hoopa choice band". A clause may start with a Pokémon, name one after
// some of its details, mention one inside other words, or hold only known details of the Pokémon before it. Other
// clauses, such as "I won", are kept as notes. A Pokémon whose details name another Pokémon leaves the line to the
// other readers.
function detailClauseEntries(line) {
    // Sentences and a spaced slash also separate Pokémon: "azelf taunt / pinsir adamant / breloom spore".
    const clauses = splitTopLevelClauses(line).flatMap(clause => clause.split(/\.+\s+(?=\S)|\s+\/\s+/u))
        .flatMap(splitAtPokemonAfterParenthesis)
        .map(clause => clause.trim().replace(/[\s.…]+$/u, '')).filter(Boolean);
    if (clauses.length < 2) return null;
    const rows = [];
    const remaining = [];
    const uncertainNames = [];
    // Details after an unrecognised clause, as in "glorp life orb, psycho cut", belong to it rather than the Pokémon
    // before.
    let afterNote = false;
    for (const clause of clauses) {
        const bolt = rows.length && nameKey(clause) === 'bolt' && BOLT_MOVES.get(rows.at(-1).species);
        if (bolt) {
            rows.at(-1).details.push(bolt);
            continue;
        }
        let lead = matchSpeciesHeading(clause);
        if (rows.length && lead?.species && lead.end === clause.length && moveNamedLikeSpecies(clause)) lead = null;
        if (!lead?.species && onlyKnownDetails(clause)) {
            if (!rows.length) return null;
            if (afterNote) remaining[remaining.length - 1] += `, ${clause}`;
            else rows.at(-1).details.push(clause);
            continue;
        }
        afterNote = false;
        if (!lead?.species) lead = matchSpeciesHeading(clause, { allowTypo: true, allowBroadAlias: true });
        if (lead?.species) {
            const detail = clause.slice(lead.end).trim();
            // "anni and staraptor choice scarf final gambit" gives both Pokémon the details after them.
            const partner = detail.match(/^(?:and|&|\+)\s+/iu);
            const second = partner && matchSpeciesHeading(detail.slice(partner[0].length), { allowTypo: true, allowBroadAlias: true });
            if (second?.species && second.species !== lead.species) {
                const shared = detail.slice(partner[0].length + second.end).trim();
                if (mentionsSpecies(shared)) return null;
                rows.push({ species: lead.species, details: [shared].filter(Boolean) },
                    { species: second.species, details: [shared].filter(Boolean) });
                continue;
            }
            if (mentionsSpecies(detail)) return null;
            rows.push({ species: lead.species, details: [detail].filter(Boolean) });
            if (lead.kind === 'typo' && lead.distance > 2) uncertainNames.push(`${clause.slice(0, lead.end)} → ${lead.species}`);
            continue;
        }
        const named = modifierLedClause(clause) || mentionedSpeciesClause(clause);
        if (named) rows.push(named);
        else {
            remaining.push(clause);
            afterNote = true;
        }
    }
    if (new Set(rows.map(row => row.species)).size < 2) return null;
    return { entries: rows.map(row => formatEntry(row.species, row.details.join(', '))), remaining, uncertainNames };
}

function looseMentionEntries(line) {
    // A few reports list multiple Pokémon as prose: "left over Landorus,
    // Lopunny quick attack, unaware Clef". Require two separate, exact species
    // mentions before treating the text as a team.
    const clauses = splitTopLevelClauses(line, { loose: true });
    if (clauses.length < 2) return null;
    const entries = [];
    const remaining = [];
    const species = new Set();
    for (const clause of clauses) {
        const words = speciesWordsOutsideParentheses(clause);
        const found = words.map(word => ({
            start: word.index,
            match: matchSpeciesHeading(clause.slice(word.index))
        })).find(item => teamMention(clause, item.start, item.match) && !(entries.length
            && moveNamedLikeSpecies(clause.slice(item.start, item.start + item.match.end))));
        if (!found) {
            remaining.push(clause);
            continue;
        }
        const before = clause.slice(0, found.start).trim();
        const after = clause.slice(found.start + found.match.end).trim();
        entries.push(formatEntry(found.match.species,
            `${before ? `(${before})` : ''}${before && after ? ': ' : ''}${after}`));
        species.add(found.match.species);
    }
    return species.size >= 2 ? { entries, remaining } : null;
}

function speciesWordsOutsideParentheses(text) {
    const source = String(text || '');
    let cursor = 0, depth = 0;
    return [...source.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu)].filter(word => {
        while (cursor < word.index) {
            if (source[cursor] === '(') depth++;
            else if (source[cursor] === ')') depth = Math.max(0, depth - 1);
            cursor++;
        }
        return depth === 0;
    });
}

function commaRosterEntries(line) {
    const names = String(line || '').split(/[,，]/u).map(name => name.trim()).filter(Boolean);
    if (names.length < 3 || names.length > 6) return null;
    const matches = names.map(name => matchSpeciesHeading(name, { allowTypo: true, allowBroadAlias: true }));
    if (matches.some((match, index) => !match?.species || match.end !== names[index].length)) return null;
    return {
        entries: matches.map(match => formatEntry(match.species, '')),
        uncertainNames: matches.flatMap((match, index) => match.kind === 'typo' && match.distance > 2
            ? [`${names[index]} → ${match.species}`] : [])
    };
}

// Field labels members write before the opponent's name, such as "name : PlayerName"
// or "Opponent IGN: PlayerName". The label itself is never the IGN.
const IGN_LABEL = String.raw`(?:(?:opponent|opp|enemy|player|trainer)(?:['’]s)?(?:[ \t]+(?:ign|name|nick(?:name)?))?|(?:in[- ]?game[ \t]+)?name|ign(?:[ \t]+name)?|nick(?:name)?|username)`;
// A dash only separates the label from the name when it stands alone, so "Player-123" stays one IGN.
const IGN_LABEL_SEPARATOR = String.raw`(?:[ \t]*[:=][ \t]*|[ \t]+[-–—][ \t]+)`;
const IGN_LABEL_PREFIX = new RegExp(String.raw`^\s*(?:>+\s*)?(?:[-*•]\s+)?\*{0,2}${IGN_LABEL}\*{0,2}${IGN_LABEL_SEPARATOR}\*{0,2}[ \t]*`, 'iu');

// Returns the text after an IGN field label, or null when the line does not start with one.
function ignLabelValue(line) {
    const source = String(line || '');
    const label = source.match(IGN_LABEL_PREFIX);
    return label ? source.slice(label[0].length) : null;
}

// Divider rows such as "--------" or "=====" separate pasted reports and carry no scout details.
function isSeparatorLine(line) {
    return /^[\s\-_=~*#+|.·•—–─━═]{3,}$/u.test(String(line || ''));
}

// Scouts number an opponent's teams after the name: "Giini T2", "karvelas team 2", "Caauu (Team 2)", "GDarch (2)",
// "Tgbnamish [2]". A single digit in brackets is that number, never a rating.
const TEAM_NUMBER_SUFFIX = /\s+(?:\(?(?:team|t)\s*(\d{1,2})\)?|[([](\d)[)\]])$/iu;

function teamNumberNote(text) {
    const match = ` ${String(text || '').trim()}`.match(TEAM_NUMBER_SUFFIX);
    return match && match.index === 0 ? `Team ${Number(match[1] || match[2])}` : null;
}

function noteWithoutIgnHeading(value, ign) {
    const original = String(value || '').trim();
    if (!ign) return original;
    const line = ignLabelValue(original) ?? original;
    const heading = line.match(/^\s*(?:>+\s*)?(?:\*\*)?([\p{L}\p{N}_.-]{2,32})(?:\*\*)?([\s\S]*)$/u);
    // "vennus(341)" for Venuus is the heading with its rating, a letter away from the name.
    const near = heading && nameKey(ign).length >= 5 && editDistanceWithin(nameKey(heading[1]), nameKey(ign), 1) <= 1
        && /^\(\s*\d{1,4}\s*(?:(?:pvp\s*)?(?:rating|rtg|rt))?\s*\)$/iu.test(heading[2].trim());
    if (!heading || nameKey(heading[1]) !== nameKey(ign) && !near) return original;

    let detail = heading[2].trim().replace(/^\*+|\*+$/gu, '').trim();
    const teamNote = teamNumberNote(detail);
    if (teamNote) return teamNote;
    // "Name [391]" gives the rating in square brackets.
    if (/^\[\s*\d{2,4}\s*(?:(?:pvp\s*)?(?:rating|rtg|rt|elo))?\s*\]$/iu.test(detail)) return '';
    const parenthetical = detail.match(/^\(([^)\n]{1,80})\)\s*([\s\S]*)$/u);
    if (parenthetical) {
        const inside = parenthetical[1].trim();
        const isRating = /^\d{1,4}\s*(?:(?:pvp\s*)?(?:rating|rtg|rt))?$/iu.test(inside);
        detail = [isRating ? '' : inside, parenthetical[2].trim()].filter(Boolean).join(' ');
    }
    return detail.replace(/^(?:-{1,2}>|=>|[:;–—-])\s*/u, '').trim();
}

function isPokemonDetailNote(text) {
    const lines = String(text || '').trim().split(/\n+/u);
    return lines.length > 0 && lines.every(line => {
        const heading = line.trim().replace(/^(?:>+\s*|[-*•]\s*)/u, '');
        const pokemon = matchSpeciesHeading(heading, {
            allowBroadAlias: true, allowTypo: hasKnownTeamDetail(heading, { allowTypo: true })
        });
        const detail = pokemon?.species && heading.slice(pokemon.end).trim();
        if (!detail || !/[\p{L}\p{N}?]/u.test(detail)) return false;
        // Short observations can describe an unknown set. Questions and general
        // Pokémon chatter do not become part of a scout just by mentioning one.
        return !/\b(?:my|your|our)\s+(?:team|favou?rite)|\b(?:lol|lmao|rofl)\b|\b(?:looks?\s+(?:cool|cute)|(?:is|are)\s+(?:cool|cute|op|broken|trash)|sucks?|needs?\s+(?:a\s+)?nerf)\b/iu.test(detail)
            && !/\b(?:why|how|what|which|where|when|should|can\s+(?:i|you|we))\b.*\?/iu.test(detail);
    });
}

function reportContextSpecies(row = {}) {
    row ||= {};
    const species = new Set(String(row.team_text || '').split(/\n/u)
        .map(line => matchSpeciesHeading(line.replace(/^\s*[-•]\s*/u, ''))?.species).filter(Boolean));
    let results = row.ocrResults;
    if (!Array.isArray(results)) {
        try { results = JSON.parse(row.ocr_json || '[]'); } catch { results = []; }
    }
    if (!Array.isArray(results)) results = [];
    for (const result of results) {
        const text = String(result.text || '');
        const name = text.match(/team\s*preview\s+vs\s+([\p{L}\p{N}_.-]+)/iu)?.[1];
        if (!name || !row.opponent_ign || nameKey(name) !== nameKey(row.opponent_ign)) continue;
        const preview = teamFromPreview(text);
        if (preview.uncertainNames.length) continue;
        for (const line of String(preview.teamText || '').split('\n')) {
            const pokemon = matchSpeciesHeading(line.replace(/^[-•]\s*/u, ''))?.species;
            if (pokemon) species.add(pokemon);
        }
    }
    return species;
}

function resolveNoteShorthand(text, contextSpecies = []) {
    const source = String(text || '');
    const species = [...new Set(contextSpecies)];
    if (!species.length) return source;
    return source.replace(/\b[\p{L}]{4,}\b/gu, (word, offset) => {
        if (matchSpeciesHeading(word, { allowBroadAlias: true })?.species
            || matchKnownTermHeading(source.slice(offset))) return word;
        // "Lati" stays ambiguous unless this report's own team identifies one side.
        const choices = species.filter(name => nameKey(name).startsWith(nameKey(word)));
        return choices.length === 1 ? displaySpecies(choices[0]) : word;
    });
}

// "3.timid-zapdos:hurricane/volt swith" and "5.f.f-timid-heatran:lava plume" number the row and chain its details to
// the Pokémon with hyphens.
function chainedHeadingEntry(line) {
    const parts = String(line || '').match(/^\d{1,2}[.)]\s*((?:[^\s:-]{1,12}-)+)\s*([^:]{2,30}?)\s*:\s*(.*)$/u);
    const match = parts && matchSpeciesHeading(parts[2], { allowTypo: true, allowBroadAlias: true });
    if (!match?.species || match.end !== parts[2].length) return null;
    return formatEntry(match.species, `${parts[1].split('-').filter(Boolean).join(' ')} ${parts[3]}`);
}

// "Power whip , leech seed, protect and spikse  ferro" names the Pokémon after its details.
function trailingPokemonEntry(line) {
    const words = [...String(line || '').matchAll(/\S+/gu)];
    for (let count = 1; count <= Math.min(2, words.length - 1); count++) {
        const start = words[words.length - count].index;
        const written = line.slice(start).trim();
        const match = matchSpeciesHeading(written, { allowBroadAlias: true });
        if (!match?.species || match.end !== written.length) continue;
        const before = line.slice(0, start).trim();
        if (readsInFull(before) && !mentionsSpecies(before)) return formatEntry(match.species, before);
    }
    return null;
}

// A line laid out as "name : moves" whose name is no Pokémon, term or label the parser knows. Returns that name.
// "update: change Gliscor to Tornadus" names its Pokémon after the colon and is no such line.
function unreadPokemonRow(line) {
    const parts = String(line || '').match(/^([\p{L}][\p{L}\p{N}'’-]{3,})(?:\s*\([^()]*\))?\s*:\s*(\S.*)$/u);
    if (!parts || matchKnownTermHeading(parts[1]) || mentionsSpecies(parts[2])
        || /^(?:notes?|team|name|ign|rating|items?|moves?|abilit(?:y|ies)|natures?|edit|edited|update|updated|change|changes|correction|fix|info|tips?|leads?|speed|evs?|sets?|opponent|player|pok[eé]mon)$/iu.test(parts[1])) return null;
    return recognizedTerms(parts[2], { allowTypo: true }).found.length >= 2 ? parts[1] : null;
}

// The end of a row can comment on the battle rather than the Pokémon, as in "Gengar (I won 🥇 )" or "Dragonite
// ( he rage quit on me)". That comment is a note; a comment about the Pokémon beside it stays on the row.
function withoutBattleComment(row) {
    const text = String(row || '');
    const group = text.match(/\s*\(([^()]*)\)([^\p{L}\p{N}()]*)$/u);
    if (group) {
        const clauses = splitTopLevelClauses(group[1]);
        const outcome = [];
        while (clauses.length && battleComment(clauses.at(-1))) outcome.unshift(clauses.pop());
        if (!outcome.length) return { row: text, note: null };
        const before = text.slice(0, group.index);
        const after = /[^\s.,;:!?]/u.test(group[2]) ? group[2].trim() : '';
        return { row: clauses.length ? `${before} (${clauses.join(', ')})` : before,
            note: [outcome.join(', '), after].filter(Boolean).join(' ') };
    }
    const heading = text.startsWith('- ') ? matchSpeciesHeading(text.slice(2)) : null;
    const rest = heading?.species ? text.slice(2 + heading.end) : '';
    if (/^\s+\S/u.test(rest) && battleComment(rest)) return { row: text.slice(0, 2 + heading.end), note: rest.trim() };
    return { row: text, note: null };
}

// Some members pad a one-line message with spaces so that each Pokémon starts a new line in their window. A run of
// ten or more spaces separates lines like a line break.
function paddedLineBreaks(text) {
    return String(text || '').replace(/[^\S\n]{10,}/gu, '\n');
}

function splitScoutText(text, ign = null, { allowContextualDetails = false, contextSpecies = [] } = {}) {
    const padded = paddedLineBreaks(text);
    const source = (allowContextualDetails ? resolveNoteShorthand(padded, contextSpecies) : padded).trim();
    if (!source) return { teamText: null, notes: null, uncertainNames: [] };
    const team = [];
    const notes = [];
    const uncertainNames = [];
    const addNote = value => {
        const note = noteWithoutIgnHeading(value, ign);
        if (note) notes.push(note);
    };
    let rowsBeforeLine = 0, detailAdded = false;
    for (const rawLine of source.replace(/\r/g, '').split(/\n+/)) {
        const followsTeamRow = team.length > rowsBeforeLine || detailAdded;
        rowsBeforeLine = team.length;
        detailAdded = false;
        const line = rawLine.trim();
        if (!line || (ign && nameKey(line) === nameKey(ign))) continue;
        const unquoted = line.replace(/^>+\s*/, '');
        if (isSeparatorLine(unquoted)) continue;
        const chained = chainedHeadingEntry(unquoted);
        if (chained) {
            team.push(chained);
            continue;
        }
        // A comma or semicolon can start a line like a bullet: " , mega siczor curse". A number can touch the name:
        // "6.ferrohorn:protect".
        let withoutBullet = unquoted.replace(/^(?:\d{1,2}[.)]\s+|\d{1,2}[.)](?=\p{L})|[-*+.]\s+|[•·▪◦►,;]\s*)/u, '');
        // "name : PlayerName" only labels the opponent. Text after the name is read as if it followed a bare IGN.
        const labelled = ign ? ignLabelValue(withoutBullet) : null;
        if (labelled !== null && nameKey(labelled.match(/^\*{0,2}([\p{L}\p{N}_.-]{2,32})/u)?.[1]) === nameKey(ign)) {
            if (!noteWithoutIgnHeading(labelled, ign)) continue;
            withoutBullet = labelled;
        }
        const namedLine = ign && withoutBullet.match(/^([^\s:(]+)\s*([\s\S]+)$/u);
        if (namedLine && nameKey(namedLine[1]) === nameKey(ign)) {
            const afterIgn = namedLine[2]
                .replace(/^\(\s*\d{1,4}\s*\)\s*/u, '')
                .replace(/^(?:-->|->|=>|:)\s*/u, '');
            if (matchSpeciesHeading(afterIgn, { allowBroadAlias: true })?.species || /^\[/u.test(afterIgn)) {
                withoutBullet = afterIgn;
            } else {
                // "Qunnah (177): SUPER ANNOYING TEAM - Slowking (toxic …)" puts a comment between the name and the team.
                const comment = afterIgn.match(/^([^:\n]{1,60}?)\s+[-–—:]\s+(?=\S)/u);
                const rest = comment ? afterIgn.slice(comment[0].length) : '';
                if (rest && matchSpeciesHeading(rest, { allowTypo: true, allowBroadAlias: true })?.species) {
                    addNote(comment[1]);
                    withoutBullet = rest;
                }
            }
        }
        const arrow = arrowEntry(withoutBullet);
        if (arrow) {
            team.push(arrow.entry);
            if (arrow.uncertainName) uncertainNames.push(arrow.uncertainName);
            continue;
        }
        const bracketed = bracketEntries(withoutBullet);
        if (bracketed) {
            if (bracketed.before && (!ign || nameKey(bracketed.before) !== nameKey(ign))
                && !/^(?:team|opponent|pokemon)\s*:?$/iu.test(bracketed.before)) addNote(bracketed.before);
            team.push(...bracketed.entries);
            uncertainNames.push(...bracketed.uncertainNames);
            continue;
        }
        const inline = inlineSeparatedEntries(withoutBullet);
        if (inline) {
            if (inline.before && (!ign || nameKey(inline.before) !== nameKey(ign))) addNote(inline.before);
            team.push(...inline.entries);
            uncertainNames.push(...inline.uncertainNames);
            continue;
        }

        // After a full team, a line that does not start with a Pokémon is an aside, as in "des fois jonaleen change
        // a cinderace (sword dance …)" for a Pokémon the opponent sometimes uses instead.
        if (team.length >= 6 && !matchSpeciesHeading(withoutBullet, { allowTypo: true, allowBroadAlias: true })?.species) {
            const detailRow = followsTeamRow ? withDetailLine(team.at(-1), unquoted) : null;
            if (detailRow) {
                team[team.length - 1] = detailRow;
                detailAdded = true;
            } else addNote(line);
            continue;
        }

        const clauses = structuredClauseEntries(withoutBullet);
        if (clauses) {
            team.push(...clauses.entries);
            for (const note of clauses.remaining) addNote(note);
            continue;
        }

        const modifierFirst = modifierFirstEntries(withoutBullet);
        if (modifierFirst) {
            team.push(...modifierFirst.entries);
            uncertainNames.push(...modifierFirst.uncertainNames);
            continue;
        }

        const firstWord = withoutBullet.match(/^([^\s]+)\s+(.+)$/u);
        const rosterLine = firstWord && ign && nameKey(firstWord[1]) === nameKey(ign)
            ? firstWord[2] : withoutBullet;
        const commaRoster = commaRosterEntries(rosterLine);
        if (commaRoster) {
            team.push(...commaRoster.entries);
            uncertainNames.push(...commaRoster.uncertainNames);
            continue;
        }

        const body = ign && firstWord && nameKey(firstWord[1]) === nameKey(ign)
            ? rosterLine.replace(/^\s*(?:\(\s*\d{1,4}\s*\)\s*)?(?:-->|->|=>|:)?\s*/u, '') : rosterLine;
        const paired = pairedEntries(body);
        if (paired) {
            team.push(...paired.entries);
            uncertainNames.push(...paired.uncertainNames);
            continue;
        }
        const detailClauses = detailClauseEntries(body);
        if (detailClauses) {
            team.push(...detailClauses.entries);
            uncertainNames.push(...detailClauses.uncertainNames);
            for (const remainder of detailClauses.remaining) addNote(remainder);
            continue;
        }
        const mentions = looseMentionEntries(body);
        if (mentions) {
            team.push(...mentions.entries);
            for (const remainder of mentions.remaining) addNote(remainder);
            continue;
        }

        const hasHeadingFormat = withoutBullet !== unquoted || /^\[/u.test(withoutBullet)
            || /^[^\s:]{2,35}\s*[-–:]\s*\S/u.test(withoutBullet)
            || /[,;]\s*\S/u.test(withoutBullet);
        // A line that starts with a misspelt Pokémon is that Pokémon inside a team list ("annhilape normal set",
        // "cressela ?") and wherever a move or item follows ("gliscord sub - eq - toxic").
        const match = matchSpeciesHeading(withoutBullet, {
            allowTypo: hasHeadingFormat || allowContextualDetails || team.length > 0
                || hasKnownTeamDetail(withoutBullet, { allowTypo: true }),
            allowBroadAlias: true
        });
        const aliasDetail = match?.species ? withoutBullet.slice(match.end) : '';
        const strongAlias = match?.kind !== 'alias' || hasHeadingFormat || team.length > 0
            || allowContextualDetails && isPokemonDetailNote(withoutBullet)
            || recognizedTerms(aliasDetail, { allowTypo: true }).found.length > 0;
        const detailRow = !match?.species && followsTeamRow ? withDetailLine(team.at(-1), unquoted) : null;
        if (match?.species && strongAlias) {
            team.push(formatEntry(match.species, withoutBullet.slice(match.end)));
            if (match.kind === 'typo' && match.distance > 2) uncertainNames.push(`${withoutBullet.slice(0, match.end)} → ${match.species}`);
        } else if (detailRow) {
            team[team.length - 1] = detailRow;
            detailAdded = true;
        } else if (!match?.species && trailingPokemonEntry(withoutBullet)) {
            team.push(trailingPokemonEntry(withoutBullet));
        } else if (team.length && unreadPokemonRow(withoutBullet)) {
            // "zzlorp : knock off - toxic - scald - haze" is another Pokémon whose name could not be read; it keeps
            // its own row as written, and its moves never belong to the Pokémon above.
            team.push(`- ${withoutBullet.trim()}`);
            uncertainNames.push(unreadPokemonRow(withoutBullet));
        } else if (/^[-•]\s*\S/u.test(unquoted) && team.length) {
            team[team.length - 1] += `; ${unquoted.replace(/^[-•]\s*/, '')}`;
        } else {
            addNote(line);
        }
    }
    const rows = team.map(withoutBattleComment);
    for (const { note } of rows) if (note) addNote(note);
    for (const [nickname, species] of REMARK_NICKNAMES) {
        const written = source.match(new RegExp(`(?<![\\p{L}\\p{N}])${nickname}(?![\\p{L}\\p{N}])`, 'iu'))?.[0];
        const row = written && rows.find(item => teamLineSpecies(item.row) === species && !nameKey(item.row).includes(nickname));
        if (row) row.row += ` (${written})`;
    }
    // "basic diancie" keeps its word before the name: "Basic Diancie".
    for (const written of source.matchAll(/(?<![\p{L}\p{N}])(basic|normal|regular|non-?mega)[^\S\n]+(?=\p{L})/giu)) {
        const species = matchSpeciesHeading(source.slice(written.index).split('\n', 1)[0])?.species;
        const row = species && rows.find(item => teamLineSpecies(item.row) === species && /^- (?!(?:basic|normal|regular|non-?mega)\s)/iu.test(item.row));
        if (row) row.row = row.row.replace(/^- /u, `- ${written[1][0].toUpperCase()}${written[1].slice(1).toLowerCase()} `);
    }
    return {
        teamText: rows.map(item => item.row).join('\n') || null,
        notes: notes.join('\n') || null,
        uncertainNames
    };
}

function teamFromPreview(ocrText) {
    const lines = String(ocrText || '').replace(/\r/g, '').split(/\n+/).map(line => line.trim()).filter(Boolean);
    for (let index = 0; index < lines.length - 1; index++) {
        if (!/team\s*preview\s+vs|teampreview\s+vs/iu.test(lines[index])) continue;
        const names = [];
        for (const line of lines.slice(index + 1, index + 5)) {
            if (/^\[?\d{1,2}:\d{2}(?::\d{2})?\]?|^(?:system|battle)\s*:/iu.test(line)) break;
            // A mark such as "|" read beside the names is no Pokémon slot.
            const parts = line.split(/[,，]/u)
                .map(value => value.trim().replace(/^[^\p{L}\p{N}]{1,3}(?=\p{L})/u, ''))
                .filter(value => /\p{L}/u.test(value));
            if (!parts.some(name => matchSpeciesHeading(name, { allowTypo: true, preview: true })?.species)) break;
            names.push(...parts);
            if (names.length >= 6) break;
        }
        if (names.length < 4 || names.length > 6) continue;
        const entries = [];
        const uncertainNames = [];
        for (const name of names) {
            const match = matchSpeciesHeading(name, { allowTypo: true, preview: true });
            entries.push(match?.species ? formatEntry(match.species, '') : `- [Unclear] ${name || '?'}`);
            if (!match?.species || (match.kind === 'typo' && match.distance > 2)) uncertainNames.push(name || '?');
        }
        return { teamText: entries.join('\n'), uncertainNames };
    }
    return { teamText: null, uncertainNames: [] };
}

// Porygon-Z is its own Pokémon, not a form of Porygon, as Porygon2 is.
const SEPARATE_HYPHENATED_SPECIES = ['Porygon-Z'];

function formOf(species, base) {
    return species.startsWith(`${base}-`) && !SEPARATE_HYPHENATED_SPECIES.some(name =>
        name.startsWith(`${base}-`) && (species === name || species.startsWith(`${name}-`)));
}

function sameTeamSpecies(left, right) {
    if (!left || !right) return false;
    return left === right || formOf(left, right) || formOf(right, left);
}

function teamLineSpecies(line) {
    const body = String(line || '').trim().replace(/^(?:[-•]|\d+[.)])\s*/u, '');
    const match = matchSpeciesHeading(body, { allowTypo: true });
    return match?.species || null;
}

// A Pokémon the bot read from a screenshot rather than from a scout's words carries this remark until a person
// confirms the report or another message of the report names it (`withoutScreenshotMark`).
const SEEN_IN_SCREENSHOT = 'seen in screenshot';
const SCREENSHOT_MARK = / \(seen in screenshot\)|; seen in screenshot(?=\))/gu;

function withoutScreenshotMark(text) {
    return String(text ?? '').replace(SCREENSHOT_MARK, '');
}

// The screenshot's team preview adds the Pokémon a message left out, marked as seen in the screenshot. When both
// together name more than six, they disagree on a name, as when a scout writes "Porygon" for the Porygon2 on screen:
// the message's team stays as written and the preview rows that do not fit are returned in leftOut.
function mergePreviewTeam(teamText, previewText) {
    const rows = String(teamText || '').split(/\n/u).map(line => line.trim()).filter(Boolean);
    const missing = [];
    for (const line of String(previewText || '').split(/\n/u).map(value => value.trim()).filter(Boolean)) {
        const species = teamLineSpecies(line);
        if (species && rows.some(row => sameTeamSpecies(teamLineSpecies(row), species))) continue;
        if (!rows.includes(line) && !missing.includes(line)) missing.push(line);
    }
    const fits = rows.length + missing.length <= 6;
    const seen = missing.map(line => withRemarks(line, [SEEN_IN_SCREENSHOT]));
    return { teamText: [...rows, ...(fits ? seen : [])].join('\n') || null, leftOut: fits ? [] : missing };
}

module.exports = {
    IGN_LABEL, IGN_LABEL_SEPARATOR, isSeparatorLine, adjacentSwap, editDistanceWithin,
    commaRosterEntries, hasKnownTeamDetail, inlineSeparatedEntries, isPokemonDetailNote,
    matchKnownTermHeading, matchSpeciesHeading, mergePreviewTeam, nameKey, paddedLineBreaks, reportContextSpecies,
    recognizedTerms, resolveNoteShorthand, sameTeamSpecies, setTermLanguages, soundKey, termLanguageOrder, SPANISH_FILLER, splitScoutText, TEAM_NUMBER_SUFFIX, teamFromPreview,
    teamLineSpecies, teamNumberNote, UNCERTAIN_DETAIL, withoutOtherLabel, withoutScreenshotMark, Z_MOVE
};
