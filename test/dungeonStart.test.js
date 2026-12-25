// Check how a Dungeon run starts: the role mention, the panel that follows it, and failed starts.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DungeonRecruitment = require('../commands/dungeon_recruitment.js');
const { createInteractionHandler } = require('../app/interactionRouter.js');
const { MessageFlags } = require('discord.js');

const ROLE_ID = '123456789012345678';

function fixture(options = {}) {
    // Avoid the constructor's production storage restoration and timers.
    const command = Object.assign(Object.create(DungeonRecruitment.prototype), {
        activeRuns: new Map(), dungeonChannelID: 'channel', dungeonRoleID: ROLE_ID, async saveRuns() {}
    });
    const calls = [], shown = {};
    const interaction = {
        commandName: 'forlorn', guildId: 'guild', channelId: 'channel', deferred: false, replied: false,
        user: { id: 'leader', username: 'Leader' }, member: { displayName: 'Leader' },
        options: { getString: name => ({ dungeon_start: '5h', ...options })[name] ?? null },
        isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false,
        isUserSelectMenu: () => false, isChannelSelectMenu: () => false, isRoleSelectMenu: () => false, isModalSubmit: () => false,
        isMessageContextMenuCommand: () => false, isChatInputCommand: () => true,
        async deferReply(payload) { calls.push(['deferReply', payload]); this.deferred = true; },
        async reply(payload) { calls.push(['reply', payload]); Object.assign(shown, payload); this.replied = true; },
        async editReply(payload) {
            calls.push(['editReply', payload]);
            Object.assign(shown, payload);
            return { id: 'message', url: 'https://discord.com/channels/guild/channel/message' };
        }
    };
    const route = createInteractionHandler({
        lifecycle: { stopping: false }, interactionDiagnostics: { track() {}, describe: () => 'failed' },
        commandMap: new Map([['forlorn', command]]), botDiagnostics: { secrets: [] }, consoleObject: { error() {} }
    });
    return { command, interaction, calls, shown, route };
}

test('a selected Dungeon role is mentioned in the first response, and the panel keeps the mention', async () => {
    const f = fixture({ ping_dungeon_role: 'yes' });
    await f.command.execute(f.interaction);

    assert.deepEqual(f.calls.map(call => call[0]), ['reply', 'editReply']);
    const [first, panel] = f.calls.map(call => call[1]);
    assert.deepEqual(Object.keys(first).sort(), ['allowedMentions', 'content', 'withResponse']);
    assert.ok(first.content.includes(`<@&${ROLE_ID}>`));
    assert.deepEqual(first.allowedMentions, { roles: [ROLE_ID] });
    assert.equal(panel.content, first.content);
    assert.deepEqual(panel.allowedMentions, first.allowedMentions);
    assert.equal(panel.embeds[0].toJSON().footer.icon_url, `attachment://${panel.files[0].name}`);
    assert.ok(panel.components[0].toJSON().components[0].custom_id.startsWith('dgn:'));
    assert.equal([...f.command.activeRuns.values()][0].messageId, 'message');
});

test('a Dungeon run without a ping keeps the loading response and mentions no role', async () => {
    for (const choice of [null, 'no']) {
        const f = fixture({ ping_dungeon_role: choice });
        await f.command.execute(f.interaction);
        assert.deepEqual(f.calls.map(call => call[0]), ['deferReply', 'editReply']);
        const panel = f.calls[1][1];
        assert.ok(!panel.content.includes('<@&'));
        assert.deepEqual(panel.allowedMentions, { roles: [] });
        assert.equal(panel.files.length, 1);
    }
});

test('a Dungeon run whose first response is rejected is not kept', async () => {
    for (const choice of [null, 'yes']) {
        const f = fixture({ ping_dungeon_role: choice });
        const expired = async () => { throw Object.assign(new Error('Unknown interaction'), { code: 10062 }); };
        Object.assign(f.interaction, { reply: expired, deferReply: expired });
        let saves = 0;
        f.command.saveRuns = async () => { saves += 1; };
        await assert.rejects(f.command.execute(f.interaction), { code: 10062 });
        assert.equal(f.command.activeRuns.size, 0);
        assert.equal(saves, 0, 'the storage requires the message ID, which this run never received');
        assert.deepEqual(f.calls, []);
    }
});

test('a failed Dungeon start removes its panel, keeps a pinged announcement and tells only the leader otherwise', async t => {
    t.mock.method(console, 'error', () => {});
    for (const choice of [null, 'yes']) {
        for (const failure of ['edit', 'save']) {
            const f = fixture({ ping_dungeon_role: choice });
            const editReply = f.interaction.editReply;
            let failed = false;
            const failOnce = () => {
                if (failed) return;
                failed = true;
                throw new Error('Unavailable');
            };
            if (failure === 'edit') f.interaction.editReply = async function (payload) {
                const message = await editReply.call(this, payload);
                failOnce();
                return message;
            };
            else f.command.saveRuns = async () => failOnce();
            f.interaction.deleteReply = async () => { f.calls.push(['deleteReply']); };
            f.interaction.followUp = async payload => { f.calls.push(['followUp', payload]); };

            await f.route(f.interaction);
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(failed, true);
            assert.equal(f.command.activeRuns.size, 0);
            if (choice === 'yes') {
                assert.match(f.shown.content, /Something went wrong/u);
                assert.deepEqual([f.shown.embeds, f.shown.components, f.shown.attachments], [[], [], []]);
                assert.equal(f.calls.filter(call => call[0] === 'reply').length, 1);
                assert.equal(f.calls.some(call => call[0] === 'deleteReply'), false);
            } else {
                assert.deepEqual(f.calls.slice(-2), [['deleteReply'], ['followUp', {
                    content: '### ❌ The Dungeon run could not be started. Please try again.',
                    allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral }]]);
            }
        }
    }
});

test('Dungeon start and registration times read full unit names, weeks, calendar months and a leading "in"', async t => {
    const now = Date.UTC(2026, 0, 31, 12, 0, 0);
    t.mock.method(Date, 'now', () => now);
    const cases = [['2 days', '2026-02-02T12:00:00.000Z'], ['30 minutes', '2026-01-31T12:30:00.000Z'],
        ['in a week', '2026-02-07T12:00:00.000Z'], ['2 wks', '2026-02-14T12:00:00.000Z'],
        ['1mo', '2026-02-28T12:00:00.000Z'], ['7 hours 17 mins', '2026-01-31T19:17:00.000Z']];
    for (const [input, expected] of cases) {
        const f = fixture({ dungeon_start: input, registration_end: '1 hour' });
        f.command.scheduleDeadline = () => {};
        await f.command.execute(f.interaction);
        const run = [...f.command.activeRuns.values()][0];
        assert.equal(new Date(run.startTime).toISOString(), expected, input);
        assert.equal(new Date(run.registrationEndTime).toISOString(), '2026-01-31T13:00:00.000Z', input);
    }
    for (const input of ['0h', '0.5mo', 'tomorrow', '5 hours ago', '9000y']) {
        const f = fixture({ dungeon_start: input });
        f.command.scheduleDeadline = () => {};
        await f.command.execute(f.interaction);
        assert.equal(f.command.activeRuns.size, 0, input);
        assert.match(f.calls[0][1].content, /Invalid Dungeon Start/u, input);
    }
});
