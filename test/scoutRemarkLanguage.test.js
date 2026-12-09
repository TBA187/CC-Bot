// Cover scout remarks shown in each bot's primary language.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTermLanguages } = require('../features/pvp-scouting/PokemonTeamParser.js');
const { localizeNote, localizeTeamText } = require('../features/pvp-scouting/ScoutRemarkLanguage.js');

test('English remarks are shown in Spanish when Spanish is the primary language', () => {
    const spanish = line => localizeTeamText(line, 'es');
    assert.equal(spanish('- Mega Greninja: Surf (only move used)'), '- Mega Greninja: Surf (único movimiento usado)');
    assert.equal(spanish('- Keldeo (Item: Leftovers): Scald (only attacked with Scald)'),
        '- Keldeo (Item: Leftovers): Scald (solo atacó con Scald)');
    assert.equal(spanish('- Zapdos (defensive; more than 241 Speed)'), '- Zapdos (defensivo; más de 241 de velocidad)');
    assert.equal(spanish('- Clodsire (usual set)'), '- Clodsire (set de siempre)');
    assert.equal(spanish("- Tyranitar (no info; KO'd with Earthquake)"), '- Tyranitar (sin info; murió de un Earthquake)');
    assert.equal(spanish('- Diancie (Nature: Modest, uncertain)'), '- Diancie (Nature: Modest, sin confirmar)');
    assert.equal(spanish('- Sneasler (not focus sash)'), '- Sneasler (no es Focus Sash)');
    assert.equal(spanish('- Ferrothorn (no Protect)'), '- Ferrothorn (sin Protect)');
    assert.equal(spanish('- Gyarados: Dragon Dance, Waterfall (plus a Fire-type move)'),
        '- Gyarados: Dragon Dance, Waterfall (más un movimiento de tipo Fuego)');
    assert.equal(spanish('- Kyurem-Black: Substitute (fourth move probably Freeze-Dry or a Z-Move)'),
        '- Kyurem-Black: Substitute (cuarto movimiento probablemente Freeze-Dry o un movimiento Z)');
});

test('Spanish remarks are shown in English when English is the primary language', () => {
    const english = line => localizeTeamText(line, 'en');
    assert.equal(english('- Victini: V-create (tiene menos de 229 spd)'), '- Victini: V-create (less than 229 Speed)');
    assert.equal(english('- Gastrodon: Toxic (no me ha tirado scald)'), '- Gastrodon: Toxic (has not used Scald)');
    assert.equal(english('- Tyranitar (? murio de un earthquake)'), "- Tyranitar (no info, KO'd with Earthquake)");
    assert.equal(english('- Hoopa (no se si es band o chaleco)'), '- Hoopa (Choice Band or Assault Vest, unsure)');
    assert.equal(english('- Mew (posiblemente SCARF)'), '- Mew (possibly Choice Scarf)');
});

test('a remark with any unknown part, and the labels, Z-Move and Hidden Ability markers, stay as written', () => {
    for (const line of ['- Klefki (the same one as last season)', '- Heatran (Item: Choice Specs; Z-Move)',
        '- Garchomp (Hidden Ability)', '- Landorus (es retrasado)', '- Volcarona (Likely Z-Celebrate)', '- Mew (31 speed)',
        '- Azumarill (con hp): Belly Drum', '- Metagross: Power-Up Punch (serenegrace)']) {
        assert.equal(localizeTeamText(line, 'es'), line);
        assert.equal(localizeTeamText(line, 'en'), line);
    }
    // Remarks already in the shown language are unchanged.
    assert.equal(localizeTeamText('- Clodsire (set de siempre)', 'es'), '- Clodsire (set de siempre)');
    assert.equal(localizeTeamText('- Clodsire (usual set)', 'en'), '- Clodsire (usual set)');
});

test('remarks follow the primary scouting language when none is given', () => {
    try {
        setTermLanguages(['es', 'en']);
        assert.equal(localizeTeamText('- Clodsire (usual set)'), '- Clodsire (set de siempre)');
        assert.equal(localizeNote('no info'), 'sin info');
        assert.equal(localizeNote('Ferrothorn replaced Tentacruel.'), 'Ferrothorn replaced Tentacruel.');
        setTermLanguages(['en', 'es']);
        assert.equal(localizeTeamText('- Clodsire (set de siempre)'), '- Clodsire (usual set)');
    } finally {
        setTermLanguages(['en', 'es']);
    }
});

test('reviewed remarks and notes switch language as whole sentences, and chat stays as written', () => {
    assert.equal(localizeNote('The rest of the team uses standard sets.', 'es'), 'Todo lo demás como se suele llevar.');
    assert.equal(localizeNote('Todo lo demás como se suele llevar', 'en'), 'The rest of the team uses standard sets.');
    assert.equal(localizeNote('JAJAJA', 'en'), 'JAJAJA');
    assert.equal(localizeTeamText('- Mega Metagross: Knock Off (sometimes replaced by Mega Gardevoir)', 'es'),
        '- Mega Metagross: Knock Off (a veces cambiado por Mega Gardevoir)');
    // IV figures read the same in both languages and do not stop the rest of the remark from switching.
    assert.equal(localizeTeamText('- Hippowdon (25 HP, 8 Def; HP + SpDef invested)', 'es'),
        '- Hippowdon (25 HP, 8 Def; EVs en PS/Defensa Especial)');
    assert.equal(localizeTeamText('- Landorus (Entrenado spatk y hp)', 'en'), '- Landorus (Special Attack/HP EVs)');
});

test('a reading marked as the bot opinion and an alternative seventh Pokémon switch language', () => {
    assert.equal(localizeNote('Alternative: Mega Gardevoir: Mystical Fire, Hyper Voice (Bot opinion)', 'es'),
        'Alternativa: Mega Gardevoir: Mystical Fire, Hyper Voice (Opinión del bot)');
    assert.equal(localizeNote('Alternativa: Keldeo (Item: Waterium Z): Scald (Opinión del bot)', 'en'),
        'Alternative: Keldeo (Item: Waterium Z): Scald (Bot opinion)');
    assert.equal(localizeTeamText('- Zapdos (no info; same as above)', 'es'), '- Zapdos (sin info; igual que el anterior)');
    assert.equal(localizeTeamText('- Zapdos (igual)', 'en'), '- Zapdos (same as above)');
    assert.equal(localizeNote('Flinch-focused team', 'es'), 'va full flinch el mierda este');
});

test('the screenshot mark reads in the primary language', () => {
    assert.equal(localizeTeamText('- Cresselia (seen in screenshot)', 'es'), '- Cresselia (visto en la captura)');
    assert.equal(localizeTeamText('- Cresselia (visto en la captura)', 'en'), '- Cresselia (seen in screenshot)');
});
