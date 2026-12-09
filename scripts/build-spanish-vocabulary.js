// Builds features/pvp-scouting/PokemonVocabularySpanish.js from PokéAPI's name tables (data/v2/csv in
// https://github.com/PokeAPI/pokeapi): move_names.csv, item_names.csv, ability_names.csv and nature_names.csv.
// Each Spanish name is mapped to the English name that PokemonVocabulary.js uses, so the parser reports one name.
// Usage: node scripts/build-spanish-vocabulary.js <folder with the four CSV files> <PokéAPI revision>
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vocabulary = require('../features/pvp-scouting/PokemonVocabulary.js');
const speciesNames = require('../features/pvp-scouting/PokemonSpecies.js');

const SPANISH = '7';
const ENGLISH = '9';
// Neutral natures change no stat, so scouts never name them; their Spanish names are everyday words
// ("fuerte", "seria", "rara").
const NEUTRAL_NATURES = new Set(['Hardy', 'Docile', 'Serious', 'Bashful', 'Quirky']);

const nameKey = value => String(value || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
// Spanish names that are also ordinary words in chat ("menos de 270", "rata copion", "que rabia", "al ataque") or
// name moves and abilities that scouts write in English. Other names of several words are distinctive.
const EVERYDAY_WORDS = new Set(`acoso adaptacion afilar agarre agarron aguante alivio alboroto alud amago amplificador anclaje
    anticipo antojo anulacion arrumaco atadura atizar atraccion aullido auxilio avalancha avivar ayuda azote barrera batido
    bloqueo bombardeo bote brinco buceo burbuja cabezazo calamidad camaraderia camelo camuflaje canon canto carambano carga
    castigo cepo chachara chirrido chispa chuleria ciclon clemencia confidencia conjuro constriccion contraataque copion
    cornada corte cosquillas cuchillada decoracion derribo desahogo desarrollo descanso deseo desquite destello destructor
    deteccion distorsion empapar empujon encanto eructo escaramuza escupir esfuerzo espabila espejo esquema estimulo
    estoicismo estrujon excavar fanfarronear finta fisura foco follaje forcejeo fortaleza frustracion fuerza furia granizo
    gravedad grunido guillotina halloween imitacion impresionar infierno intercambio inversion irreverencia ladron
    lanzamiento legado lenguetazo magnitud maldicion malicioso mandato martillazo meditacion metronomo mimetico mordisco
    motivacion neblina obstruccion ofrenda paliza paranormal pataleta persecucion pesadilla picadura picotazo picoteo pisoton
    placaje plancha plumerazo polucion presente profecia proliferacion proteccion puntapie purificacion rabia rastreo reciclaje
    recuperacion reduccion reflejo refuerzo refugio relajo rencor represalia resarcimiento reserva residuos restriccion
    retraccion reversion robo rodar ronquido sacrificio salmuera salpicadura salpicar sana seduccion sellar sentencia senuelo
    silbato sorpresa sumision supersonico telarana tenaza testarazo tinieblas torbellino tormento tornado tragar transformacion
    vendetta venganza adaptable afortunado alerta audaz ausente baba banco colera competitivo cosecha dicha encadenado
    entusiasmo filtro firmeza flaqueza fuga funda gula hedor huida humedad hurto indefenso liviano menos nevada normalidad
    peluche pelusa pompa potencia prediccion presion receptor recogida remoto retirada reves rezagado rivalidad rumia telepatia
    tenacidad torrente tumbos vigilante zoquete blanco hechizo mejora pila adefender alataque`.split(/\s+/u).filter(Boolean));

function readCsv(file) {
    const rows = [];
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/u).slice(1)) {
        if (!line) continue;
        const cells = [];
        let cell = '';
        let quoted = false;
        for (let index = 0; index < line.length; index++) {
            const character = line[index];
            if (quoted && character === '"' && line[index + 1] === '"') { cell += '"'; index++; }
            else if (character === '"') quoted = !quoted;
            else if (character === ',' && !quoted) { cells.push(cell); cell = ''; }
            else cell += character;
        }
        cells.push(cell);
        rows.push(cells);
    }
    return rows;
}

function spanishNames(file, englishNames, { skip = () => false, everyday = true } = {}) {
    const byId = new Map();
    for (const [id, language, name] of readCsv(file)) {
        if (language !== SPANISH && language !== ENGLISH) continue;
        if (!byId.has(id)) byId.set(id, {});
        byId.get(id)[language === SPANISH ? 'es' : 'en'] = name.trim();
    }
    const english = new Map(englishNames.map(name => [nameKey(name), name]));
    const species = new Set(speciesNames.map(nameKey));
    const result = {};
    for (const { es, en } of byId.values()) {
        const target = english.get(nameKey(en));
        if (!es || !target || skip(target)) continue;
        const key = nameKey(es);
        // A Spanish name spelled like the English one or like a Pokémon adds nothing, and one short word is too
        // easily an ordinary word. Max Moves and Technical Records never appear in a scouted team.
        if (key === nameKey(target) || species.has(key) || !/\s/u.test(es) && key.length < 4
            || everyday && EVERYDAY_WORDS.has(key) || /^Max /u.test(target) || /^TR\d+$/u.test(target)) continue;
        result[es] = target;
    }
    return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b, 'es')));
}

const [folder, revision] = process.argv.slice(2);
if (!folder || !revision) {
    console.error('Usage: node scripts/build-spanish-vocabulary.js <csv folder> <PokéAPI revision>');
    process.exit(1);
}
const data = {
    moves: spanishNames(path.join(folder, 'move_names.csv'), vocabulary.moves),
    items: spanishNames(path.join(folder, 'item_names.csv'), vocabulary.items),
    abilities: spanishNames(path.join(folder, 'ability_names.csv'), vocabulary.abilities),
    natures: spanishNames(path.join(folder, 'nature_names.csv'), vocabulary.natures,
        { skip: name => NEUTRAL_NATURES.has(name), everyday: false })
};
const output = path.join(__dirname, '..', 'features', 'pvp-scouting', 'PokemonVocabularySpanish.js');
fs.writeFileSync(output, [
    '// Spanish names of Pokémon moves, items, abilities and natures, mapped to the English names in PokemonVocabulary.js.',
    `// Derived from PokéAPI data/v2/csv, revision ${revision} (BSD-3-Clause), by scripts/build-spanish-vocabulary.js.`,
    '// See POKEAPI_LICENSE.txt for the upstream license notice.',
    '\'use strict\';',
    `module.exports = ${JSON.stringify(data, null, 2)};`,
    ''
].join('\n'));
console.log(Object.entries(data).map(([kind, names]) => `${kind}: ${Object.keys(names).length}`).join(', '));
