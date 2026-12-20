// Checks profanity masking, the shared word lists and the innocent words they must leave alone.
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { PROFANITY_LISTS, maskProfanity, maskWord } = require('../features/translation/profanity.js');

const mask = (text, language) => maskProfanity(text, { language });

test('masking keeps the first and last letters and leaves innocent words', () => {
    assert.deepEqual([maskWord('shit'), maskWord('fucking'), maskWord('fag'), maskWord('ok')],
        ['s\\*\\*t', 'f\\*\\*\\*\\*\\*g', 'f\\*\\*', '\\*\\*']);
    assert.equal(mask('He is a <profanity>jackass</profanity>, <profanity>huge idiot</profanity>.', 'es'),
        'He is a j\\*\\*\\*\\*\\*s, h\\*\\*e i\\*\\*\\*t.');
    assert.equal(mask('What the FUCK, this is bullshit, shitty assholes!', 'en'),
        'What the F\\*\\*K, this is b\\*\\*\\*\\*\\*\\*t, s\\*\\*\\*\\*y a\\*\\*\\*\\*\\*\\*s!');
    // Inside a phrase Azure tagged, only the listed words are masked.
    assert.equal(mask("<profanity>Damn</profanity>, you're a <profanity>son of a bitch</profanity>", 'en'),
        "D\\*\\*n, you're a son of a b\\*\\*\\*h");
    const innocent = 'Scunthorpe classic shiitake shitake Bitche retardant fagotto Dick cock-a-doodle';
    assert.equal(mask(innocent, 'en'), innocent);
    assert.equal(mask('<profanity>fuck [[CC0]]</profanity> [[CC1]] <profanity>stray', 'en'), 'f\\*\\*k [[CC0]] [[CC1]] stray');
    // English swear words that stay untranslated are masked in every language; English-only words,
    // such as Swedish "slut" (end), are not.
    assert.equal(mask('Das ist shit, slut', 'de'), 'Das ist s\\*\\*t, slut');
    assert.equal(mask('それはshitだ', 'ja'), 'それはs\\*\\*tだ');
});

test('masking sees through disguised and stretched spellings', () => {
    for (const [text, expected] of [
        ['sh1t, a$$hole, a$$ho1e, $hit, b1tch, n1gga', 's\\*\\*t, a\\*\\*\\*\\*\\*e, a\\*\\*\\*\\*\\*e, $\\*\\*t, b\\*\\*\\*h, n\\*\\*\\*a'],
        ['fuuuuck, shiiiit!, sh!t, fck, phuck', 'f\\*\\*\\*\\*\\*k, s\\*\\*\\*\\*\\*t!, s\\*\\*t, f\\*\\*, p\\*\\*\\*k'],
        ['cyka blyat', 'c\\*\\*a b\\*\\*\\*t']
    ]) {
        assert.equal(mask(text, 'en'), expected, text);
    }
    assert.equal(mask('putaaaa, put@', 'es'), 'p\\*\\*\\*\\*\\*a, p\\*\\*@');
    const innocent = 'mp3 l33t n00b 1v1 b4 a55 2nite h264 shiiitake shitakeee Schifffahrt';
    assert.equal(mask(innocent, 'en'), innocent);
    assert.equal(mask('Schifffahrt und Brennnessel', 'de'), 'Schifffahrt und Brennnessel');
});

test('the word lists mask every language and leave look-alike words', () => {
    for (const [alias, code] of Object.entries(PROFANITY_LISTS.aliases)) {
        assert.ok(Object.hasOwn(PROFANITY_LISTS.languages, code), alias);
    }
    for (const [code, group] of Object.entries({ en: PROFANITY_LISTS.all_languages, ...PROFANITY_LISTS.languages })) {
        for (const [key, entries] of Object.entries(group)) {
            if (key === 'exceptions' || key === 'substring_exceptions') continue;
            for (const entry of entries) assert.notEqual(mask(entry, code), entry, `${code}: ${entry}`);
        }
    }
    for (const [language, text, expected] of [
        ['es', 'Eres un pendejo y un cabrón', 'Eres un p\\*\\*\\*\\*\\*o y un c\\*\\*\\*\\*n'],
        ['pt-br', 'Porra, foda-se', 'P\\*\\*\\*a, f\\*\\*a-se'],
        ['ru', 'Блядь, пиздец', 'Б\\*\\*\\*ь, п\\*\\*\\*\\*ц'],
        ['zh-Hant', '他媽的', '\\*\\*\\*'],
        ['ja', 'クソ野郎', '\\*\\*\\*\\*'],
        ['th', 'ไอ้เหี้ย', 'ไอ้\\*\\*\\*'],
        ['ko', '씨발놈아', '씨\\*\\*아'],
        ['fa', 'کس\u200cکش', 'ک\\*\\*ش'],
        ['sr-Latn', 'Jebote', 'J\\*\\*\\*\\*e'],
        ['ms', 'Pukimak', 'P\\*\\*\\*\\*\\*k'],
        ['tr', 'SİKTİR', 'S\\*\\*\\*\\*R'],
        ['ca', 'Collons, quin merder', 'C\\*\\*\\*\\*\\*s, quin merder'],
        ['sw', 'kumamako', 'k\\*\\*\\*\\*\\*\\*o'],
        ['ur', 'چوتیا', 'چ\\*\\*\\*ا'],
        ['et', 'Türa', 'T\\*\\*a']
    ]) {
        assert.equal(mask(text, language), expected, language);
    }
    for (const [language, text] of [
        ['es', 'la concha, la perra, maricultura'],
        ['pt', 'o cofre foi arrombado'],
        ['fr', 'une salopette, en retard, con'],
        ['de', 'Schlamperei, Marsch, Spastik, Fagott'],
        ['it', 'la cazzuola, lo stronzio, Troia'],
        ['tr', 'şık bir sikke, götür, yarar'],
        ['hu', 'szarvas, baszk, basszus'],
        ['ru', 'колебаться, хлеба, требую, страхуй, сучок, мандарин'],
        ['pl', 'dupa, potrzeba'],
        ['el', 'γάμος, μαλακά'],
        ['sv', 'slut på detta, hora'],
        ['nl', 'LUL'],
        ['ja', '早くそれをやって。ファックス。ロックソング。'],
        ['zh', '我妈逼我学习，体操你会吗，烤鸡巴西风味，混蛋白，操作'],
        ['th', 'โหดเหี้ยม เชี่ยวชาญ สัสดี หน้าหีบ แกงกะหรี่'],
        ['ko', '5개년 계획 시발점 보지 마'],
        ['vi', 'các bạn, vcl'],
        ['fa', 'هیچ\u200cکس'],
        ['hi', 'लौटना'],
        ['hr', 'potrebe, hljeb, žlijeb, pobjeda, alsjeblieft'],
        ['id', 'butuh anjing babi'],
        ['hr-HR', 'kurcze'],
        ['af', 'kak'],
        ['sw', 'kumaliza kazi'],
        ['ca', 'la clau, la figa, la polla'],
        ['lv', 'suka'],
        ['ur', 'کون کس'],
        ['ta', 'பந்து']
    ]) {
        assert.equal(mask(text, language), text, language);
    }
});
