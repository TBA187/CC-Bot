// Shows the remarks in scout teams and notes in the bot's primary scouting language (config.scoutLanguages).
'use strict';

const { matchSpeciesHeading, recognizedTerms, termLanguageOrder } = require('./PokemonTeamParser.js');
const TRANSLATIONS = require('./ScoutRemarkTranslations.js');

// Remarks are compared without accents, capitals or repeated spaces.
const plain = value => String(value || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();

// [English, Spanish, other English wordings, other Spanish wordings]. Only the first wording of a language is shown.
const PHRASES = [
    ['usual set', 'set de siempre', ['usual one'], ['de siempre', 'lo de siempre', 'el de siempre', 'como siempre', 'set habitual',
        'set tipico', 'lo mismo de siempre']],
    ['usual moves', 'movimientos de siempre'],
    ['standard set', 'set estándar', ['normal set', 'basic set', 'standart set', 'normal setup', 'normal one'],
        ['set normal', 'set basico', 'lo basico', 'set standar', 'set standard']],
    ['no info', 'sin info', ['no data', 'no information', 'idk the set'], ['ni idea', 'sin informacion', 'sin datos', 'no se']],
    ['no set info', 'sin info del set'],
    ['set unknown', 'set desconocido', ['unknown set'], ['no se su set']],
    ['rest of set unknown', 'resto del set desconocido'],
    ['set not seen', 'set no visto'],
    ['moves not seen', 'movimientos no vistos'],
    ['uncertain', 'sin confirmar', ['not sure', 'unsure', 'not confirmed'], ['no confirmado', 'no seguro', 'no estoy seguro', 'dudoso', 'creo']],
    ['item uncertain', 'objeto sin confirmar'],
    ['item unknown', 'objeto desconocido', ['unknown held item', 'unknown item'], ['no se que item tiene', 'no se q item tiene',
        'no se que objeto tiene']],
    ['nature uncertain', 'naturaleza sin confirmar'],
    ['ability uncertain', 'habilidad sin confirmar'],
    ['judged from damage', 'deducido por el daño'],
    ['fourth move unknown', 'cuarto movimiento desconocido', ['4th move unknown']],
    ['mixed', 'mixto'],
    ['offensive', 'ofensivo'],
    ['defensive', 'defensivo'],
    ['special', 'especial'],
    ['physical', 'físico'],
    ['fast', 'rápido'],
    ['slow', 'lento'],
    ['bulky', 'tanque', ['tank', 'tanky'], ['bulky']],
    ['hits very hard', 'pega muy fuerte', [], ['pega tortas como panes']],
    ['only move used', 'único movimiento usado'],
    ['only moves used', 'únicos movimientos usados'],
    ['possible Z-Move', 'posible movimiento Z', ['maybe Z-Move', 'possibly a Z-Move'], ['posible z']],
    ['probably a Z-Crystal', 'probablemente un cristal Z'],
    ['Z-Crystal', 'cristal Z'],
    ['Z type not stated', 'tipo de Z sin indicar'],
    ['type not stated', 'tipo sin indicar'],
    ['seen in screenshot', 'visto en la captura'],
    ['seen in screenshot only', 'solo visto en la captura'],
    ["KO'd in one hit", 'murió de un golpe', ["OHKO'd"], ['murio de un golpe', 'murio de un putazo']],
    ['physical set', 'set físico'],
    ['special set', 'set especial'],
    ['defensive set', 'set defensivo'],
    ['offensive set', 'set ofensivo'],
    ['flinches often', 'hace retroceder a menudo'],
    ['base form', 'forma base'],
    ['not seen', 'no visto'],
    ['only move seen', 'único movimiento visto'],
    ['same set as before', 'mismo set que antes'],
    ['sacrificed', 'sacrificado'],
    ['not Mega', 'no es Mega'],
    ['possibly Mega', 'posiblemente Mega'],
    ['not brought in', 'no lo sacó'],
    ['the opponent surrendered', 'el rival se rindió', [], ['se rindio']],
    ['it was not used', 'no lo usó', [], ['ni lo uso', 'no lo uso']],
    ['max Speed', 'velocidad máxima'],
    ['usual Speed set', 'set de velocidad de siempre'],
    ['standard Speed set', 'set de velocidad estándar'],
    ['mixed set', 'set mixto'],
    ['HP investment', 'EVs en PS'],
    ['probably some HP investment', 'probablemente algunos EVs en PS'],
    ['very random set', 'set muy variable'],
    // Marks a reading the bot or a reviewer made rather than the scout.
    ['Bot opinion', 'Opinión del bot'],
    ['same as above', 'igual que el anterior', [], ['igual']],
    ['support', 'soporte'],
    ['offensive setup', 'setup ofensivo'],
    ['special attacking set', 'set atacante especial'],
    ['default set', 'set por defecto'],
    ['nature probable', 'naturaleza probable'],
    ['item probable', 'objeto probable'],
    ['item and nature uncertain', 'objeto y naturaleza sin confirmar'],
    ['probable Z-Move', 'probable movimiento Z', [], ['z mov probable', 'posible z mov']],
    ['low Speed', 'velocidad baja'],
    ['fully offensive', 'totalmente ofensivo'],
    ['not fully defensive', 'no totalmente defensivo'],
    ['rotates between them', 'rota entre ellos'],
    ['one move not identified', 'un movimiento sin identificar'],
    ['one more move not identified', 'un movimiento más sin identificar'],
    ['not used', 'no usado'],
    ['did not attack', 'no atacó'],
    ['did not battle', 'no combatió'],
    ['fainted in one hit', 'murió de un golpe'],
    ['faster', 'más rápido'],
    ['Suicide lead', 'lead suicida'],
    ['RestTalk set', 'set RestTalk'],
    ['Ice Form', 'Forma Hielo'],
    ['sun', 'sol'],
    ['double boost', 'doble boost'],
    ['unknown', 'desconocido', [], ['no se que es']],
    ['took Stealth Rock damage', 'recibió daño de Stealth Rock'],
    ['fainted on switch-in', 'murió al entrar', [], ['murio en una entrada', 'ni supe se murio entrando']],
    ['no further moves seen', 'no vi más movimientos', [], ['no le vi mas moves', 'no vi el otro']],
    ['set not seen, knocked out in one hit', 'no le vi el set, lo debilité de un golpe', [],
        ['no le vi el moveset, lo onehitee', 'no vi lo onehite', 'fue 1hko asi que no tengo info']]
];

const TYPES = [['Normal', 'Normal'], ['Fire', 'Fuego'], ['Water', 'Agua'], ['Grass', 'Planta'], ['Electric', 'Eléctrico'],
    ['Ice', 'Hielo'], ['Fighting', 'Lucha'], ['Poison', 'Veneno'], ['Ground', 'Tierra'], ['Flying', 'Volador'],
    ['Psychic', 'Psíquico'], ['Bug', 'Bicho'], ['Rock', 'Roca'], ['Ghost', 'Fantasma'], ['Dragon', 'Dragón'],
    ['Dark', 'Siniestro'], ['Steel', 'Acero'], ['Fairy', 'Hada']];
const TYPE_NAMES = { en: new Map(TYPES.map(([en, es]) => [plain(en), es])), es: new Map(TYPES.map(([en, es]) => [plain(es), en])) };

// Stat words scouts use for EV spreads; "spd" is Speed, as in "241spd".
const STATS = [['HP', 'PS', ['hp', 'ps']], ['Attack', 'Ataque', ['atk', 'attack', 'ataque']], ['Defense', 'Defensa', ['def', 'defense', 'defensa']],
    ['Special Attack', 'Ataque Especial', ['spa', 'spatk', 'sp atk', 'special attack', 'ataque especial']],
    ['Special Defense', 'Defensa Especial', ['spdef', 'sp def', 'special defense', 'defensa especial']],
    ['Speed', 'Velocidad', ['spe', 'spd', 'speed', 'velocidad', 'vel']]];
const STAT_WORDS = new Map(STATS.flatMap(stat => stat[2].map(word => [word, stat])));
const STAT_PATTERN = [...STAT_WORDS.keys()].sort((a, b) => b.length - a.length).map(word => word.replace(/ /gu, '\\s?')).join('|');

const phraseMaps = { en: new Map(), es: new Map() };
for (const [en, es, enAlso = [], esAlso = []] of PHRASES) {
    for (const wording of [en, ...enAlso]) phraseMaps.en.set(plain(wording), es);
    for (const wording of [es, ...esAlso]) phraseMaps.es.set(plain(wording), en);
}
// Whole remarks and notes from reviewed reports, matched without a final full stop.
const bare = value => plain(value).replace(/[.]$/u, '');
const translationMaps = { en: new Map(TRANSLATIONS.map(([en, es]) => [bare(en), es])),
    es: new Map(TRANSLATIONS.map(([en, es]) => [bare(es), en])) };

// IV and stat figures ("27 HP, 27 Def", "31 Spe") and PvP words both languages use read the same in both.
const SAME_IN_BOTH = /^(?:\d+\s*(?:hp|atk|def|spa|spd|spdef|spe)(?:,\s*|$))+$|^(?:lead|rock setter|screen setter|wish passer|tankchomp)$/u;

// Templates read in the remark's language; `$` is one or more moves, items or abilities, kept as their official names.
const TEMPLATES = {
    en: [
        [/^(?:fourth|4th) move (?:probably|possibly|likely) (.+)$/u, 'cuarto movimiento probablemente $'],
        [/^(?:probably|likely) also (.+)$/u, 'probablemente también $'],
        [/^(?:probably|likely) (.+)$/u, 'probablemente $'],
        [/^possibly (.+)$/u, 'posiblemente $'],
        [/^maybe (.+)$/u, 'quizás $'],
        [/^not (.+)$/u, 'no es $', 'sin $'],
        [/^no (.+)$/u, 'sin $'],
        [/^(?:ko'd with|fainted to) (.+)$/u, 'murió de un $'],
        [/^sometimes (.+)$/u, 'a veces $'],
        [/^and (.+)$/u, 'y $'],
        [/^only attacked with (.+)$/u, 'solo atacó con $'],
        [/^has not used (.+)$/u, 'no ha usado $'],
        [/^used (.+)$/u, 'usó $'],
        [/^also (.+)$/u, 'también $'],
        [/^often with (.+)$/u, 'a menudo con $'],
        [/^plus (.+)$/u, 'más $'],
        [/^recently switched to (.+)$/u, 'cambió hace poco a $'],
        [/^sometimes replaced by (.+)$/u, 'a veces cambiado por $'],
        [/^(.+) uncertain$/u, '$ sin confirmar'],
        [/^(.+) possible$/u, '$ posible'],
        [/^(.+) (?:likely|probable)$/u, 'probablemente $'],
        [/^(.+) set$/u, 'set de $']
    ],
    es: [
        [/^cuarto (?:movimiento|move) (?:probablemente|posiblemente) (.+)$/u, 'fourth move probably $'],
        [/^(?:probablemente|seguramente|creo que|creo q|supongo que|supongo q)(?: es)?(?: su)? (.+)$/u, 'probably $'],
        [/^no se si (?:es |era |lleva |tiene |usa )?(.+)$/u, '$, unsure'],
        [/^(?:ni )?tampoco (?:es|lleva) (.+)$/u, 'not $ either'],
        [/^a veces (.+)$/u, 'sometimes $'],
        [/^(?:posiblemente|quizas|quiza|tal vez) (.+)$/u, 'possibly $'],
        [/^(?:no es|no lleva|no era) (.+)$/u, 'not $'],
        [/^(?:sin|no tiene) (.+)$/u, 'no $'],
        [/^(?:murio|se fue|cayo) (?:de|con) (?:un |una )?(.+)$/u, "KO'd with $"],
        [/^lo mate (?:de|con) (?:un |una )?(.+)$/u, "KO'd with $"],
        [/^solo (?:me |nos )?(?:pego|ataco|tiro|uso|usaba|pegaba)(?: con)? (.+)$/u, 'only attacked with $'],
        [/^no (?:me |nos )?(?:ha )?(?:tirado|usado|tiro|uso) (.+)$/u, 'has not used $'],
        [/^(?:me |nos )?(?:uso|tiro) (.+)$/u, 'used $'],
        [/^tambien (?:tiene |lleva )?(.+)$/u, 'also $'],
        [/^a menudo con (.+)$/u, 'often with $'],
        [/^(.+) sin confirmar$/u, '$ uncertain'],
        [/^(.+) posible$/u, 'possibly $'],
        [/^set de (.+)$/u, '$ set']
    ]
};

const CONNECTORS = { en: new Map([['or', 'o'], ['and', 'y']]),
    es: new Map([['o', 'or'], ['u', 'or'], ['ni', 'or'], ['y', 'and'], ['e', 'and']]) };

// One part of a remark slot: a move, item or ability, or a generic phrase such as "a Z-Move" or "a Fire-type move".
function slotPart(part, from) {
    const text = plain(part);
    if (from === 'en') {
        if (/^(?:a )?z-?move$/u.test(text)) return { name: 'un movimiento Z', kind: 'move' };
        if (/^(?:a )?z-?crystal$/u.test(text)) return { name: 'un cristal Z', kind: 'item' };
        const move = text.match(/^an? (?:(special|physical) )?(\p{L}+)(?:-type)? move$/u);
        if (move && TYPE_NAMES.en.has(move[2])) {
            const kind = move[1] ? ` ${move[1] === 'special' ? 'especial' : 'físico'}` : '';
            return { name: `un movimiento${kind} de tipo ${TYPE_NAMES.en.get(move[2])}`, kind: 'move' };
        }
    } else {
        if (/^(?:un )?(?:movimiento|move|mov) z$|^z(?:[- ]?mov(?:e|imiento)?)?$/u.test(text)) return { name: 'a Z-Move', kind: 'move' };
        if (/^(?:un )?cristal z$/u.test(text)) return { name: 'a Z-Crystal', kind: 'item' };
        const move = text.match(/^(?:un )?(?:movimiento|move|ataque)(?: (especial|fisico))? de (?:tipo )?(\p{L}+)$/u);
        if (move && TYPE_NAMES.es.has(move[2])) {
            const type = TYPE_NAMES.es.get(move[2]);
            const kind = move[1] ? ` ${move[1] === 'especial' ? 'special' : 'physical'}` : /^[AEIOU]/u.test(type) ? 'n' : '';
            return { name: `a${kind} ${type}-type move`, kind: 'move' };
        }
    }
    // A Z-Move written as "Z-Celebrate" is not the plain move.
    if (/^z-/u.test(text)) return null;
    // A Pokémon, as in "sometimes replaced by Mega Gardevoir", keeps its name.
    const species = matchSpeciesHeading(String(part).trim());
    if (species?.species && species.end === String(part).trim().length) return { name: String(part).trim(), kind: 'species' };
    const { found, leftover } = recognizedTerms(part, { allowTypo: true });
    if (found.length === 1 && !plain(leftover)) return { name: found[0].name, kind: found[0].kind };
    const phrase = phraseMaps[from].get(text);
    return phrase ? { name: phrase, kind: 'phrase' } : null;
}

// Moves, items or abilities joined by "or", "and" or commas, with the joining words in the other language.
function slotText(text, from) {
    const pieces = String(text).trim().replace(/^ni\s+/iu, '').split(/\s+(or|and|o|u|y|e|ni)\s+/iu);
    const out = [];
    const kinds = new Set();
    for (const [index, piece] of pieces.entries()) {
        if (index % 2) {
            const joiner = CONNECTORS[from].get(piece.toLowerCase());
            if (!joiner) return null;
            out.push(joiner);
            continue;
        }
        const part = slotPart(piece, from);
        if (!part) return null;
        out.push(part.name);
        kinds.add(part.kind);
    }
    return { text: out.join(' '), moves: kinds.size === 1 && kinds.has('move') };
}

function speedRemark(text, from) {
    const unit = '(?:speed|spe|spd|velocidad|vel)';
    if (from === 'en') {
        let match = text.match(new RegExp(`^more than (\\d{3}) but less than (\\d{3})\\s*${unit}$`, 'u'));
        if (match) return `más de ${match[1]} y menos de ${match[2]} de velocidad`;
        match = text.match(new RegExp(`^(?:more than|over|\\+)\\s*(\\d{3})\\s*${unit}$|^(\\d{3})(?:\\+| or more)\\s*${unit}$`, 'u'));
        if (match) return `más de ${match[1] || match[2]} de velocidad`;
        match = text.match(new RegExp(`^(?:less than|under|slower than|-)\\s*(\\d{3})(?:\\s*${unit})?$`, 'u'));
        if (match) return `menos de ${match[1]} de velocidad`;
        match = text.match(new RegExp(`^(\\d{3})\\s*${unit}$`, 'u'));
        return match ? `${match[1]} de velocidad` : null;
    }
    let match = text.match(new RegExp(`^(?:tiene |con )?mas de (\\d{3})\\s*(?:de )?${unit}?$`, 'u'));
    if (match) return `more than ${match[1]} Speed`;
    match = text.match(new RegExp(`^(?:tiene |con )?menos de (\\d{3})\\s*(?:de )?${unit}?$`, 'u'));
    if (match) return `less than ${match[1]} Speed`;
    match = text.match(/^(\d{3})\s*de (?:velocidad|vel)$/u);
    return match ? `${match[1]} Speed` : null;
}

// "Speed/HP EVs", "full HP and Speed EVs", "EVs en Defensa Especial" and the Spanish shorthand "full hp spd".
function evRemark(text, from) {
    const list = `((?:${STAT_PATTERN})(?:\\s*(?:/|,|\\+|and|y|\\s)\\s*(?:${STAT_PATTERN}))*)`;
    const match = from === 'en' ? text.match(new RegExp(`^((?:full|max) )?${list} (?:evs|invested)$`, 'u'))
            || text.match(new RegExp(`^((?:full|max) )${list}$`, 'u'))
        : text.match(new RegExp(`^evs (completos )?en ${list}$`, 'u')) || text.match(new RegExp(`^(full )${list}$`, 'u'))
            || text.match(new RegExp(`^()entrenado (?:en )?${list}$`, 'u'));
    if (!match) return null;
    const words = [...match[2].matchAll(new RegExp(`${STAT_PATTERN}`, 'gu'))].map(word => STAT_WORDS.get(word[0].replace(/\s+/gu, ' ')));
    if (!words.length || words.some(stat => !stat)) return null;
    return from === 'en' ? `EVs${match[1] ? ' completos' : ''} en ${words.map(stat => stat[1]).join('/')}`
        : `${match[1] ? 'full ' : ''}${words.map(stat => stat[0]).join('/')} EVs`;
}

// The slot as the remark wrote it, so a Pokémon keeps its capitals; the compared form when accents changed it.
function writtenSlot(clause, slot) {
    const pattern = slot.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/ /gu, '\\s+');
    return String(clause).match(new RegExp(pattern, 'iu'))?.[0] || slot;
}

// One remark clause in the other language, or null when any part of it is not known.
function translateClause(clause, from) {
    const text = plain(clause);
    if (!text) return null;
    const known = translationMaps[from].get(bare(clause));
    if (known) return known;
    if (SAME_IN_BOTH.test(text)) return clause.trim();
    // Spanish scouts write "?" for a Pokémon whose set they did not see.
    if (from === 'es' && /^\?(?:\s+|$)/u.test(text)) {
        const rest = text.replace(/^\?\s*/u, '');
        const translated = rest ? translateClause(rest, from) : '';
        return translated === null ? null : ['no info', translated].filter(Boolean).join(', ');
    }
    const phrase = phraseMaps[from].get(text);
    if (phrase) return phrase;
    const special = speedRemark(text, from) || evRemark(text, from);
    if (special) return special;
    for (const [pattern, template, moveTemplate = template] of TEMPLATES[from]) {
        const match = text.match(pattern);
        if (!match) continue;
        const slot = slotText(writtenSlot(clause, match[1]), from);
        if (slot) return (slot.moves ? moveTemplate : template).replace('$', slot.text);
    }
    if (/\s(?:or|and|o|u|y|e)\s/iu.test(clause)) return slotText(clause, from)?.text || null;
    return null;
}

// A remark of several clauses changes only when every clause is known; otherwise it is shown as written.
function translateRemark(remark, from) {
    const whole = translationMaps[from].get(bare(remark));
    if (whole) return whole;
    const clauses = String(remark).split(/;\s*/u);
    const translated = [];
    for (const clause of clauses) {
        const label = clause.match(/^((?:Item|Ability|Nature|Other): [^,]+)(?:,\s*(.+))?$/u);
        if (label) {
            if (!label[2]) { translated.push(clause); continue; }
            const tail = translateClause(label[2], from);
            if (!tail) return null;
            translated.push(`${label[1]}, ${tail}`);
            continue;
        }
        if (/^(?:Z-Move|Hidden Ability|\+Speed)$/u.test(clause.trim())) { translated.push(clause); continue; }
        const parts = clause.split(/,\s+/u);
        const done = parts.map(part => translateClause(part, from));
        if (done.some(part => !part)) {
            const whole = translateClause(clause, from);
            if (!whole) return null;
            translated.push(whole);
        } else {
            translated.push(done.join(', '));
        }
    }
    return translated.join('; ');
}

const language = value => (value || termLanguageOrder()[0]) === 'es' ? 'es' : 'en';

// Bracketed remarks in team lines, such as "Surf (only move used)", in the given or primary language.
function localizeTeamText(team, target) {
    const to = language(target);
    const from = to === 'es' ? 'en' : 'es';
    return String(team || '').replace(/\(([^()\n]+)\)/gu, (whole, inside) => {
        const translated = translateRemark(inside, from);
        return translated ? `(${translated})` : whole;
    });
}

// "Alternative: Mega Gardevoir: Hyper Voice (Bot opinion)" names a seventh Pokémon in a team line, which keeps its
// official names; only the label and a known bracketed remark change language.
const ALTERNATIVE = { en: /^Alternative: (.+?)(?: \(([^()]+)\))?$/u, es: /^Alternativa: (.+?)(?: \(([^()]+)\))?$/u };

function alternativeNote(line, from) {
    const match = line.match(ALTERNATIVE[from]);
    if (!match) return null;
    const remark = match[2] && translateRemark(match[2], from);
    if (match[2] && !remark) return null;
    return `${from === 'en' ? 'Alternativa' : 'Alternative'}: ${match[1]}${remark ? ` (${remark})` : ''}`;
}

// A whole note line changes only when every clause of it is a known remark.
function localizeNote(note, target) {
    const to = language(target);
    const from = to === 'es' ? 'en' : 'es';
    return String(note || '').split('\n').map(line => {
        const body = line.trim().replace(/[.]$/u, '');
        const translated = body && (alternativeNote(body, from) || translateRemark(body, from));
        return translated || line;
    }).join('\n');
}

module.exports = { localizeNote, localizeTeamText };
