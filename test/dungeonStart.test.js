// Check how a Dungeon run starts: the role mention, the panel that follows it, and failed starts.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DungeonRecruitment = require('../commands/dungeon_recruitment.js');
const { createInteractionHandler } = require('../app/interactionRouter.js');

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
        isUserSelectMenu: () => false, isChannelSelectMenu: () => false, isModalSubmit: () => false,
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
    assert.deepEqual(Object.keys(first).sort(), ['allowedMentions', 'content']);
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
        await assert.rejects(f.command.execute(f.interaction), { code: 10062 });
        assert.equal(f.command.activeRuns.size, 0);
        assert.deepEqual(f.calls, []);
    }
});

test('a failed Dungeon start replaces the announcement and removes a panel that Discord already shows', async () => {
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

            await f.route(f.interaction);
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(failed, true);
            assert.equal(f.command.activeRuns.size, 0);
            assert.match(f.shown.content, /Something went wrong/u);
            assert.deepEqual([f.shown.embeds, f.shown.components, f.shown.attachments], [[], [], []]);
            assert.equal(f.calls.filter(call => call[0] === 'reply').length, choice === 'yes' ? 1 : 0);
        }
    }
});
