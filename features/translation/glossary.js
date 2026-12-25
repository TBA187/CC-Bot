// Game terms that translation services must return unchanged.
'use strict';

const { _caseFold } = require('./languages.js');

// Unambiguous game terms and unique Pokémon names matched in any letter case.
const CASE_INSENSITIVE_TERMS = [
    // Stats, values and general game words
    'EV', 'EVs', 'IV', 'IVs', 'HP', 'Atk', 'Def', 'SpA', 'SpAtk', 'SpD', 'SpDef', 'Spe', 'BST',
    'shiny', 'shinies', 'Pokémon', 'Pokemon', 'Pokédex', 'Pokedex', 'Crow Control',
    'Pokécenter', 'Pokecenter', 'PokéDollars', 'Pokedollar', 'Pokedollars', 'PvP', 'PvE',
    // Held items, PRO currencies, quest items and Mega Stones
    'Leftovers', 'Choice Scarf', 'Choice Band', 'Choice Specs', 'Focus Sash', 'Life Orb',
    'Assault Vest', 'Rocky Helmet', 'Heavy-Duty Boots', 'Eviolite', 'Black Sludge',
    'Toxic Orb', 'Flame Orb', 'Coin Capsule', 'Reroll Ticket', 'Nature Reroll', 'IV Reroll',
    'Time Flute', 'Mega Bracelet', 'Z-Ring',
    'Abomasnowite', 'Tyranitarite', 'Slowbronite', 'Alakazite', 'Scizorite', 'Metagrossite',
    'Manectite', 'Mawilite', 'Sablenite', 'Cameruptite', 'Sharpedonite', 'Swampertite',
    'Sceptilite', 'Blazikenite', 'Absolite', 'Glalitite', 'Gyaradosite', 'Garchompite',
    'Altarianite', 'Medichamite', 'Lopunnite', 'Charizardite X', 'Charizardite Y',
    'Charizardite', 'Venusaurite', 'Blastoisinite', 'Gardevoirite', 'Galladite',
    'Gengarite', 'Kangaskhanite', 'Lucarionite', 'Salamencite',
    // PRO regions and quest areas
    'Kanto', 'Johto', 'Hoenn', 'Sinnoh', 'Unova', 'Kalos', 'Alola', 'Galar', 'Hisui', 'Paldea',
    'Pinkan', 'Crater Town', 'Arche Valley', 'Alto Mare', 'Murky Town',
    // Unique Pokémon names (popular species plus legendary, dungeon and Z-Crystal rewards)
    'Slowpoke', 'Slowbro', 'Slowking', 'Mewtwo', 'Eevee', 'Snorlax', 'Magikarp', 'Gyarados',
    'Lapras', 'Dragonite', 'Dratini', 'Dragonair', 'Charizard', 'Charmander', 'Bulbasaur',
    'Venusaur', 'Squirtle', 'Blastoise', 'Pikachu', 'Raichu', 'Chansey', 'Blissey', 'Gengar',
    'Gastly', 'Haunter', 'Machamp', 'Alakazam', 'Ninetales', 'Vulpix', 'Butterfree', 'Beedrill',
    'Pidgey', 'Rattata', 'Zubat', 'Golbat', 'Crobat', 'Voltorb', 'Starmie', 'Staryu', 'Scyther',
    'Scizor', 'Heracross', 'Kangaskhan', 'Tauros', 'Hypno', 'Cubone', 'Marowak', 'Weezing',
    'Rhydon', 'Porygon', 'Kabuto', 'Aerodactyl', 'Articuno', 'Zapdos', 'Moltres', 'Togepi',
    'Togekiss', 'Wobbuffet', 'Smeargle', 'Shuckle', 'Rotom', 'Lucario', 'Gible', 'Garchomp',
    'Metagross', 'Tyranitar', 'Salamence', 'Lugia', 'Celebi', 'Entei', 'Raikou', 'Suicune',
    'Kyogre', 'Groudon', 'Rayquaza', 'Jirachi', 'Deoxys', 'Latias', 'Latios', 'Darkrai',
    'Arceus', 'Dialga', 'Palkia', 'Giratina', 'Heatran', 'Zoroark', 'Hydreigon', 'Volcarona',
    'Excadrill', 'Ferrothorn', 'Chandelure', 'Haxorus', 'Reshiram', 'Zekrom', 'Kyurem',
    'Victini', 'Meloetta', 'Hoopa', 'Manaphy', 'Keldeo', 'Diancie', 'Volcanion',
    'Azelf', 'Mesprit', 'Uxie', 'Landorus', 'Tornadus', 'Thundurus',
    'Cobalion', 'Terrakion', 'Virizion', 'Cresselia', 'Registeel', 'Regice', 'Regirock',
    'Genesect', 'Kommo-o', 'Lycanroc', 'Mimikyu', 'Houndoom', 'Gardevoir', 'Gallade',
    'Blaziken', 'Swampert', 'Sceptile', 'Abomasnow', 'Manectric', 'Mawile', 'Sableye',
    'Camerupt', 'Sharpedo', 'Glalie', 'Altaria', 'Medicham', 'Lopunny', 'XD001'
];

// Matched only in capitals, because the lowercase forms are common words in other languages.
const CASE_SENSITIVE_TERMS = ['PRO', 'HA', 'OT'];

// Ambiguous Pokémon names and all 25 Pokémon natures - protected only when the message has Pokémon context.
const CONTEXTUAL_TERMS = [
    // Pokémon names that are also ordinary words or language names
    'Persian', 'Ditto', 'Golem', 'Electrode', 'Mew', 'Onix', 'Jynx', 'Unown', 'Absol',
    // All 25 Pokémon natures
    'Adamant', 'Bashful', 'Bold', 'Brave', 'Calm', 'Careful', 'Docile', 'Gentle', 'Hardy',
    'Hasty', 'Impish', 'Jolly', 'Lax', 'Lonely', 'Mild', 'Modest', 'Naive', 'Naughty',
    'Quiet', 'Quirky', 'Rash', 'Relaxed', 'Sassy', 'Serious', 'Timid'
];

// Explicit Pokémon/PRO cues used to decide whether contextual terms should stay untranslated.
const _POKEMON_CONTEXT_RE = new RegExp(
    '(?<![\\p{L}\\p{N}_-])(?:'
    + 'pokes?|pok[eé]balls?|masterball|ultraball|greatball|megastone|mega\\s+stone'
    + '|mons?|dex|synchro(?:nize)?|sync|daycare|reroll|hidden\\s+ability|coin\\s+capsule'
    + '|natures?|naturaleza|natureza|wesen|abilit(?:y|ies)|habilidad|habilidade'
    + '|leveling|ev\\s*train(?:ing)?|lvl?\\.?\\s*\\p{Nd}+|level\\s+\\p{Nd}+|n[ií]vel\\s+\\p{Nd}+'
    + '|[1-6]x31|31\\s*/\\s*31|252\\s+(?:hp|atk|def|spa|spd|spe)'
    + '|kanto|johto|hoenn|sinnoh|vermilion|celadon|saffron|cerulean|goldenrod'
    + '|lilycove|slateport|hearthome|cianwood|olivine|ecruteak|mauville|rustboro'
    + '|veilstone|canalave|sunyshore'
    + ')(?![\\p{L}\\p{N}_-])',
    'iu'
);

function _search(pattern, text) {
    pattern.lastIndex = 0;
    return pattern.exec(text);
}

// A typo is accepted only in a long single-word name, as two swapped neighbouring letters or one
// letter typed once too often ("Charizzard", "Pikachuuu", "Garhcomp"). A missing or wrong letter can
// turn a name into a real word ("Goldeen" and "golden", "Seaking" and "seeking"), so neither counts.
const _TYPO_MIN_LETTERS = 7;
const _TYPO_WORD_RE = new RegExp(`(?<![\\p{L}\\p{N}_-])\\p{L}{${_TYPO_MIN_LETTERS},}(?![\\p{L}\\p{N}_-])`, 'gu');
const _STRETCH_RE = /(.)\1{2,}/gu;
const _LETTERS_ONLY_RE = /^\p{L}+$/u;

// Spellings one swap or one repeated letter away from a word, given as its letters after cutting stretched ones.
function _typoSpellings(base) {
    const spellings = new Set([base.join('')]);
    for (let index = 1; index < base.length; index += 1) {
        if (base[index] === base[index - 1]) spellings.add([...base.slice(0, index), ...base.slice(index + 1)].join(''));
    }
    for (let index = 0; index < base.length - 1; index += 1) {
        if (base[index] !== base[index + 1]) {
            spellings.add([...base.slice(0, index), base[index + 1], base[index], ...base.slice(index + 2)].join(''));
        }
    }
    return spellings;
}

class GlossaryMatcher {
    constructor(alwaysPattern, combinedPattern, typoTerms = new Set()) {
        this.alwaysPattern = alwaysPattern;
        this.combinedPattern = combinedPattern;
        this.typoTerms = typoTerms;
        this.longestTypoTerm = Math.max(0, ...[...typoTerms].map(term => [...term].length));
    }

    matchesTypo(word) {
        const base = [..._caseFold(word).replace(_STRETCH_RE, '$1$1')];
        // A spelling is at most one letter shorter than the word.
        return base.length <= this.longestTypoTerm + 1 && [..._typoSpellings(base)].some(spelling => this.typoTerms.has(spelling));
    }

    hasPokemonContext(text) {
        return Boolean(_search(this.alwaysPattern, text) || _search(_POKEMON_CONTEXT_RE, text));
    }

    patternFor(text) {
        return this.hasPokemonContext(text) ? this.combinedPattern : this.alwaysPattern;
    }
}

const CASE_FOLD_EXTRAS = new Map([
    ['i', 'İı'],
    ['s', 'ſ'],
    ['k', '\u212a']
]);

function _escapeLiteral(text) {
    return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function _escapeClassChar(ch) {
    return '\\]^[-'.includes(ch) ? `\\${ch}` : ch;
}

function _foldedLiteral(term) {
    let pattern = '';
    for (const ch of term) {
        const lower = ch.toLowerCase();
        const upper = ch.toUpperCase();
        const variants = new Set([ch]);
        if (lower.length === 1) {
            variants.add(lower);
        }
        if (upper.length === 1) {
            variants.add(upper);
        }
        const extras = CASE_FOLD_EXTRAS.get(lower);
        if (extras) {
            for (const extra of extras) {
                variants.add(extra);
            }
        }
        pattern += variants.size === 1
            ? _escapeLiteral(ch)
            : `[${[...variants].map(_escapeClassChar).join('')}]`;
    }
    return pattern;
}

function _sortedTerms(terms) {
    return [...terms].sort((left, right) => right.length - left.length);
}

function _compileTerms(insensitive, sensitive) {
    const folded = _sortedTerms(insensitive).map(_foldedLiteral).join('|');
    const escaped = _sortedTerms(sensitive).map(_escapeLiteral).join('|');

    return new RegExp(
        `(?<![\\p{L}\\p{N}_-])(?:(?:${folded})|(?:${escaped}))(?![\\p{L}\\p{N}_-])`,
        'gu'
    );
}

function buildGlossaryPattern(extraTerms = []) {
    const extra = new Set();
    for (const term of extraTerms) {
        if (term && term.trim()) {
            extra.add(term.trim());
        }
    }
    const alwaysInsensitive = new Set(CASE_INSENSITIVE_TERMS.filter(term => term.trim()));
    for (const term of extra) {
        alwaysInsensitive.add(term);
    }
    const combinedInsensitive = new Set(alwaysInsensitive);
    for (const term of CONTEXTUAL_TERMS) {
        if (term.trim()) {
            combinedInsensitive.add(term.trim());
        }
    }
    const sensitive = new Set(CASE_SENSITIVE_TERMS);
    const typoTerms = new Set([...alwaysInsensitive]
        .filter(term => [...term].length >= _TYPO_MIN_LETTERS && _LETTERS_ONLY_RE.test(term))
        .map(_caseFold));
    return new GlossaryMatcher(
        _compileTerms(alwaysInsensitive, sensitive),
        _compileTerms(combinedInsensitive, sensitive),
        typoTerms
    );
}

// Replaces glossary terms with the same placeholders used for Discord tokens, extending tokens. With
// typos, a long name typed with a small typo is protected too, as the member wrote it.
function protectGlossaryTerms(text, tokens, pattern, { typos = false } = {}) {
    const activePattern = pattern instanceof GlossaryMatcher ? pattern.patternFor(text) : pattern;
    const replace = match => {
        const index = tokens.length;
        tokens.push(match);
        return `[[CC${index}]]`;
    };
    const protectedText = String(text).replace(activePattern, replace);
    if (!typos || !(pattern instanceof GlossaryMatcher) || !pattern.typoTerms.size) return protectedText;
    return protectedText.replace(_TYPO_WORD_RE, match => (pattern.matchesTypo(match) ? replace(match) : match));
}

module.exports = {
    GlossaryMatcher,
    buildGlossaryPattern,
    protectGlossaryTerms,
    CASE_INSENSITIVE_TERMS,
    CASE_SENSITIVE_TERMS,
    CONTEXTUAL_TERMS
};
