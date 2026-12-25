// Voice sessions remain separate across guilds and clients.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
    let now = 0;
    const awards = [], activity = [], receipts = new Set();
    const settings = { sources: { voice: true }, voiceXp: { ignoreSelfMuted: true, minTimeForXp: 60, xpPerMinuteMin: 1, xpPerMinuteMax: 1 }, boostStackStrategy: 'additive' };
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../events/levels/xpVoiceHandler.js'), 'utf8'), {
        module, Date: { now: () => now }, Map, WeakMap, Math,
        require(name) {
            if (name.endsWith('xpConfig')) return settings;
            if (name.endsWith('xpHelper')) return { getXPTracksForUser: async () => [{ xpType: 'global' }],
                calculateVoiceActivityMultiplier: () => 1, calculateXpBoostMultiplier: () => 1 };
            if (name.endsWith('xpEngine')) return { processXp: async (...args) => { awards.push(args); receipts.add(args.at(-1)); } };
            if (name.endsWith('xpDbHelper')) return { getXpTypeFromTrackInfo: track => track.xpType,
                recordRawActivity: async (...args) => { activity.push(args); receipts.add(args.at(-1)); } };
            if (name.endsWith('networkErrors')) return { temporaryFailure: () => false };
            if (name.endsWith('xpStore')) return { messageOperationId: (...parts) => parts.join(' '),
                getXpStore: () => ({ recorded: async ids => new Set(ids.filter(id => receipts.has(id))) }) };
            throw new Error(`Unexpected dependency ${name}`);
        }
    });
    const state = (guildId, channelId, member = { id: 'user', user: { bot: false, username: 'user' } }) =>
        ({ id: 'user', guild: { id: guildId }, channelId, member });
    return { ...module.exports, awards, activity, state, setTime: value => { now = value; } };
}

test('the same user can have independent voice sessions in two guilds', async () => {
    const { execute, state, setTime, awards } = fixture();
    const config = {};
    await execute(state('gold', null), state('gold', 'voice'), config);
    setTime(60_000);
    await execute(state('silver', null), state('silver', 'voice'), config);
    setTime(180_000);
    await execute(state('gold', 'voice'), state('gold', null), config);
    setTime(240_000);
    await execute(state('silver', 'voice'), state('silver', null), config);
    assert.deepEqual(awards.map(args => [args[1].id, args[4], args[8]]), [['gold', 3, 3], ['silver', 3, 3]]);
});

test('voice sessions from a different client cannot be awarded or discarded', async () => {
    const { execute, state, setTime, awards } = fixture();
    const first = { client: {} }, second = { client: {} };
    await execute(state('guild', null), state('guild', 'voice'), first);
    setTime(60_000);
    await execute(state('guild', null), state('guild', 'voice'), second);
    setTime(180_000);
    await execute(state('guild', 'voice'), state('guild', null), first);
    await execute(state('guild', 'voice'), state('guild', null), second);
    assert.deepEqual(awards.map(args => args[4]), [3, 2]);
});

function voiceGuild(state) {
    const members = new Map();
    const guild = { id: 'guild', voiceStates: { cache: new Map() }, members: { fetch: async id => {
        if (!members.has(id)) throw new Error('Unknown Member');
        return members.get(id);
    } } };
    const inVoice = (id, extra = {}) => {
        members.set(id, { id, user: { bot: false, username: id } });
        const voice = { ...state('guild', 'voice', members.get(id)), id, guild, ...extra };
        guild.voiceStates.cache.set(id, voice);
        return voice;
    };
    return { guild, inVoice, members };
}

test('members already in voice are timed from the start, and those who left unnoticed are forgotten', async () => {
    const { execute, continueVoiceSessions, openVoiceSessions, state, setTime, awards } = fixture();
    const trackVoiceMembers = (...args) => assert.deepEqual([...continueVoiceSessions(...args)], []);
    const config = {}, { guild, inVoice } = voiceGuild(state);
    inVoice('present');
    inVoice('muted', { selfMute: true });
    inVoice('bot', { member: { id: 'bot', user: { bot: true } } });
    trackVoiceMembers(guild, config);
    setTime(120_000);
    // A new Discord session keeps running timers, adds new members and forgets those who left unnoticed.
    inVoice('later');
    await execute({ ...state('guild', null), id: 'gone' }, { ...state('guild', 'voice'), id: 'gone' }, config);
    trackVoiceMembers(guild, config);
    setTime(300_000);
    await execute({ ...state('guild', 'voice'), id: 'gone' }, { ...state('guild', null), id: 'gone' }, config);
    assert.deepEqual(Object.entries(openVoiceSessions('guild', config)).map(([id, { since, channelId }]) => [id, since, channelId]),
        [['present', 0, 'voice'], ['later', 120_000, 'voice']]);
    assert.equal(awards.length, 0);
});

test('a killed bot loses no voice time: short gaps count through, and others up to the last time the bot was online', async () => {
    for (const [gapMinutes, expected] of [[2, [['stays', 60 + 2 + 5], ['gone', 60], ['moved', 60], ['muted', 60]]],
        [600, [['stays', 60], ['gone', 60], ['moved', 60], ['muted', 60], ['stays', 5]]]]) {
        const { execute, awardEndedSession, continueVoiceSessions, openVoiceSessions, state, setTime, awards } = fixture();
        const before = { client: {} }, after = { client: {} }, { guild, inVoice, members } = voiceGuild(state);
        for (const id of ['stays', 'gone', 'moved', 'muted', 'leaver']) inVoice(id);
        continueVoiceSessions(guild, before);
        const online = 60 * 60_000 + 30_000;
        setTime(online);
        const saved = JSON.parse(JSON.stringify(openVoiceSessions('guild', before)));

        const start = online + gapMinutes * 60_000;
        setTime(start);
        guild.voiceStates.cache.delete('gone');
        guild.voiceStates.cache.delete('leaver');
        members.delete('leaver');
        inVoice('moved', { channelId: 'other' });
        inVoice('muted', { selfMute: true });
        const ended = continueVoiceSessions(guild, after, saved, online);
        for (const session of ended) await awardEndedSession(guild, after, session);
        setTime(start + 5 * 60_000);
        await execute(guild.voiceStates.cache.get('stays'), { ...state('guild', null, members.get('stays')), id: 'stays' }, after);
        assert.deepEqual(awards.map(args => [args[0], args[8]]).toSorted(), expected.toSorted(), `gap of ${gapMinutes} minutes`);

        // A kill during the awards leaves some of them open, and the next start repeats those.
        for (const session of ended) await awardEndedSession(guild, { client: {} }, session);
        assert.equal(awards.length, expected.length);
    }
});

test('missing voice members discard their session without crashing or awarding XP', async () => {
    const { execute, state, setTime, awards } = fixture();
    const config = {};
    await execute(state('guild', null), state('guild', 'voice'), config);
    setTime(60_000);
    await execute(state('guild', 'voice'), state('guild', null, null), config);
    await execute(state('guild', 'voice'), state('guild', null), config);
    assert.equal(awards.length, 0);
});
