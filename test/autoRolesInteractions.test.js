// Accept role-panel requests before channel fetches or color image preparation.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection, DiscordAPIError, HTTPError, MessageFlags } = require('discord.js');
const sharp = require('sharp');
const AutoRoles = require('../commands/auto_roles.js');
const { autoRolePanelConfig, findAutoRolePanel, handleAutoRoleButton, handleAutoRoleSelect, handleAutoRoleModal,
    sendAutoRolePanel } = require('../events/auto_roles.js');
const { roleSource } = require('../utils/roleAuditSource.js');
const { DiscordDiagnosticLogger } = require('../utils/discordDiagnostics.js');

function panelRequest() {
    const calls = [];
    const interaction = {
        commandName: 'auto_roles_send', calls,
        member: { roles: { cache: new Collection([['admin', { id: 'admin' }]]) } },
        options: { getString: () => 'color_roles', getChannel: () => null },
        client: { channels: { cache: new Collection(), async fetch() { calls.push('fetch'); return null; } } },
        async deferReply(payload) { calls.push(['defer', payload]); this.deferred = true; },
        async editReply(payload) { calls.push(['edit', payload]); },
        async reply(payload) { calls.push(['reply', payload]); }
    };
    return interaction;
}

test('role button writes verified panel provenance on both assign and remove requests', async () => {
    const panel = findAutoRolePanel('guild_roles'), choice = panel.roles.find(item => item.key === 'pvp');
    const calls = [], cache = new Collection(), bot = { id: '223456789012345678', bot: true };
    const role = { id: choice.roleId, name: 'PvP', comparePositionTo: () => -1, toString: () => `<@&${choice.roleId}>` };
    const member = { id: '296447098298171393', user: { id: '296447098298171393', username: 'kaasfondue' }, roles: { cache,
        add: async (_, reason) => { calls.push(reason); cache.set(role.id, role); },
        remove: async (_, reason) => { calls.push(reason); cache.delete(role.id); } } };
    const guild = { roles: { cache: new Collection([[role.id, role]]) }, members: { me: { permissions: { has: () => true }, roles: { highest: {} } }, fetch: async () => member } };
    const interaction = { customId: panel.customIdForRole(choice.key), channelId: '1184121209609269409', user: member.user, member, guild,
        async deferReply() { this.deferred = true; }, editReply: async () => {} };
    await handleAutoRoleButton(interaction);
    await handleAutoRoleButton(interaction);
    assert.equal(calls.length, 2);
    for (const reason of calls) assert.equal(roleSource({ executor: bot, reason }, member, bot.id).kind, 'self_panel');
});

test('renamed PRO Auctions role works with its current role-panel button', async () => {
    const panel = findAutoRolePanel('guild_roles');
    const choice = panel.roles.find(item => item.key === 'pro_auctions');
    assert.equal(choice.label, 'PRO Auctions');

    const cache = new Collection();
    const role = { id: choice.roleId, name: choice.label, comparePositionTo: () => -1,
        toString: () => `<@&${choice.roleId}>` };
    const user = { id: '296447098298171393', username: 'kaasfondue' };
    const member = { id: user.id, user, roles: { cache,
        add: async value => cache.set(typeof value === 'string' ? value : value.id, role),
        remove: async value => cache.delete(typeof value === 'string' ? value : value.id) } };
    const interaction = { customId: panel.customIdForRole('pro_auctions'), channelId: '1184121209609269409',
        user, member, guild: { roles: { cache: new Collection([[role.id, role]]) }, members: {
            me: { permissions: { has: () => true }, roles: { highest: {} } }
        } },
        async deferReply() { this.deferred = true; },
        async editReply(payload) { this.response = payload; } };

    assert.equal(await handleAutoRoleButton(interaction), true);
    assert.equal(cache.has(role.id), true);
    assert.match(interaction.response.content, /assigned the <@&1537991574162640906> role/u);
});

test('server-panel denials report who and why without a bot error, while real failures remain errors', async t => {
    const logs = [], errors = [];
    t.mock.method(console, 'log', (...args) => logs.push(args));
    t.mock.method(console, 'error', (...args) => errors.push(args));
    const panel = findAutoRolePanel('guild_roles');
    for (const server of ['gold', 'silver', 'cross']) {
        const calls = [];
        const interaction = {
            customId: panel.customIdForRole(server), guildId: '1148499020038295582', channelId: '1184121209609269409',
            user: { id: '296447098298171393', username: 'Player\nname' }, message: { id: '1567080500479266877' },
            async deferReply(payload) { this.deferred = true; calls.push(['defer', payload]); },
            async editReply(payload) { calls.push(['edit', payload]); }
        };
        const denied = Object.assign(new Error('No permission!'), {
            code: 'SCOUT_SERVER_FORBIDDEN', permissionReason: 'missing_guild_role', permissionStage: 'current member roles',
            reason: 'The member has none of the configured member or staff roles and does not have Discord Administrator permission.',
            checkedRoleIds: ['unrelated'], requiredRoleIds: ['member', 'officer']
        });
        const settings = { async select(_interaction, selected) {
            assert.equal(calls[0][0], 'defer');
            assert.equal(selected, server);
            throw denied;
        } };
        assert.equal(await handleAutoRoleButton(interaction, settings), true);
        assert.equal(calls[0][1].flags, MessageFlags.Ephemeral);
        assert.match(calls[1][1].content, /require a Crow Control member or staff role/);
        assert.match(logs.at(-1)[0], /User: Player name \(296447098298171393\)/);
        assert.match(logs.at(-1)[0], /Reason: The member has none/);
        assert.match(logs.at(-1)[0], /Member role IDs: unrelated/);
        assert.match(logs.at(-1)[0], /Accepted role IDs: member, officer/);
        assert.ok(logs.at(-1)[0].includes(interaction.customId));
        assert.match(logs.at(-1)[0], /Panel message: https:\/\/discord.com\/channels\/1148499020038295582\/1184121209609269409\/1567080500479266877/);
        assert.equal(errors.length, 0);
        settings.select = async () => { throw Object.assign(new Error('Role assignment failed'), { code: 50013 }); };
        await handleAutoRoleButton(interaction, settings);
        assert.match(errors.at(-1)[0], /User: Player name/);
        assert.match(errors.at(-1)[0], /Reason: Role assignment failed/);
        assert.match(calls.at(-1)[1].content, /Could not save/);
        errors.length = 0;
    }
});

test('role dropdown records its actual channel and cannot label a panel elsewhere as the roles-channel panel', async () => {
    const panel = findAutoRolePanel('region_roles'), calls = [], bot = { id: '223456789012345678', bot: true };
    const member = { id: '296447098298171393', user: { id: '296447098298171393', username: 'kaasfondue' }, roles: { cache: new Collection(),
        add: async (_, reason) => calls.push(reason), remove: async (_, reason) => calls.push(reason) } };
    const guild = { roles: { cache: new Collection(panel.roles.map(choice => [choice.roleId, { id: choice.roleId, comparePositionTo: () => -1 }])) },
        members: { me: { permissions: { has: () => true }, roles: { highest: {} } }, fetch: async () => member } };
    await handleAutoRoleSelect({ customId: panel.selectCustomId, values: ['europe'], channelId: '123456789012345678', user: member.user, member, guild,
        async deferReply() { this.deferred = true; }, editReply: async () => {} });
    assert.equal(calls.length, 1);
    assert.equal(roleSource({ executor: bot, reason: calls[0] }, member, bot.id).kind, 'other_panel');
});

test('switching panel roles uses single-role routes and preserves a CC role added while the cache is stale', async () => {
    const panel = findAutoRolePanel('region_roles');
    const definitions = new Collection(panel.roles.map(choice => [choice.roleId, { id: choice.roleId, comparePositionTo: () => -1 }]));
    const oldId = panel.roles.find(choice => choice.key === 'europe').roleId;
    const nextId = panel.roles.find(choice => choice.key === 'north_america').roleId;
    const cc = '1483676323301036072', actual = new Set([oldId]), calls = [];
    const member = { id: '296447098298171393', user: { id: '296447098298171393' }, roles: {
        cache: new Collection([[oldId, definitions.get(oldId)]]),
        async remove(id) { assert.equal(typeof id, 'string'); calls.push(['remove', id]); actual.delete(id); actual.add(cc); },
        async add(id) { assert.equal(typeof id, 'string'); calls.push(['add', id]); actual.add(id); }
    } };
    await handleAutoRoleSelect({ customId: panel.selectCustomId, values: ['north_america'], channelId: '1184121209609269409', user: member.user, member,
        guild: { roles: { cache: definitions }, members: { me: { permissions: { has: () => true }, roles: { highest: {} } } } },
        async deferReply() { this.deferred = true; }, editReply: async () => {} });
    assert.deepEqual(calls, [['remove', oldId], ['add', nextId]]);
    assert.deepEqual([...actual].sort(), [cc, nextId].sort());
});

function defaultPanelChannel(t) {
    const panel = findAutoRolePanel('color_roles'), original = panel.defaultChannelId;
    panel.defaultChannelId = '123456789012345678';
    t.after(() => { panel.defaultChannelId = original; });
}

test('role panel acknowledges before fetching an uncached default channel', async t => {
    defaultPanelChannel(t);
    const interaction = panelRequest();
    let accept;
    const gate = new Promise(resolve => { accept = resolve; });
    interaction.deferReply = payload => {
        interaction.calls.push(['defer', payload]);
        return gate.then(() => { interaction.deferred = true; });
    };
    const pending = new AutoRoles({ adminRoleID: 'admin' }).execute(interaction);
    assert.deepEqual(interaction.calls, [['defer', { flags: MessageFlags.Ephemeral }]]);
    accept(); await pending;
    assert.deepEqual(interaction.calls.map(call => typeof call === 'string' ? call : call[0]), ['defer', 'fetch', 'edit']);
    assert.match(interaction.calls[2][1].content, /Please choose a channel/u);
});

test('expired role-panel acknowledgement stops before default channel fetch or send', async t => {
    defaultPanelChannel(t);
    const interaction = panelRequest();
    interaction.deferReply = async () => { throw Object.assign(Error('Unknown interaction'), { code: 10062 }); };
    await assert.rejects(new AutoRoles({ adminRoleID: 'admin' }).execute(interaction), error => error.code === 10062);
    assert.deepEqual(interaction.calls, []);
});

function colorRequest(userId) {
    const calls = [];
    return {
        id: `click-${userId}`, user: { id: userId }, guildId: 'guild', guild: { features: [] }, channelId: 'channel', calls,
        customId: 'cc:auto_roles:color_roles:select:0', values: ['ice'],
        message: { id: 'panel', components: [], async edit() { calls.push('panel'); } },
        async deferReply(payload) { calls.push(['defer', payload]); this.deferred = true; },
        async editReply(payload) { calls.push(['edit', payload]); },
        async deleteReply() { calls.push('delete'); },
        async reply(payload) { calls.push(['reply', payload]); },
        async deferUpdate() { calls.push('deferUpdate'); this.deferred = true; }
    };
}

test('color selection acknowledges before replacing a preview or rendering its PNG', async t => {
    const rendered = [];
    t.mock.method(sharp.prototype, 'toBuffer', async () => { rendered.push('render'); return Buffer.from('preview'); });
    const first = colorRequest('preview-replacement');
    await handleAutoRoleSelect(first);
    first.calls.length = 0; rendered.length = 0;
    const next = colorRequest(first.user.id);
    let accept;
    const gate = new Promise(resolve => { accept = resolve; });
    next.deferReply = payload => {
        next.calls.push(['defer', payload]);
        return gate.then(() => { next.deferred = true; });
    };
    const pending = handleAutoRoleSelect(next);
    assert.deepEqual(next.calls, [['defer', { flags: MessageFlags.Ephemeral }]]);
    assert.deepEqual(first.calls, []);
    assert.deepEqual(rendered, []);
    accept(); await pending;
    assert.deepEqual(first.calls, ['delete']);
    assert.deepEqual(rendered, ['render']);
    assert.deepEqual(next.calls.map(call => typeof call === 'string' ? call : call[0]), ['defer', 'edit', 'panel']);
    assert.equal(next.calls[1][1].files[0].name, 'role-color-preview.png');
    const close = colorRequest(first.user.id);
    close.customId = 'cc:auto_roles:color_roles:dismiss';
    await handleAutoRoleButton(close);
});

test('expired color-preview acknowledgement stops before PNG preparation', async t => {
    const render = t.mock.method(sharp.prototype, 'toBuffer', async () => Buffer.from('preview'));
    const interaction = colorRequest('expired-preview');
    interaction.deferReply = async () => { throw Object.assign(Error('Unknown interaction'), { code: 10062 }); };
    await assert.rejects(handleAutoRoleSelect(interaction), error => error.code === 10062);
    assert.equal(render.mock.calls.length, 0);
    assert.deepEqual(interaction.calls, []);
});

test('custom color modal opener responds with the modal directly', async () => {
    const interaction = colorRequest('modal-opener');
    interaction.customId = 'cc:auto_roles:color_roles:modal:solid';
    interaction.showModal = async payload => { interaction.replied = true; interaction.calls.push(['modal', payload]); };
    await handleAutoRoleButton(interaction);
    assert.deepEqual(interaction.calls.map(call => typeof call === 'string' ? call : call[0]), ['modal', 'panel']);
});

test('custom color modal submission defers privately before image rendering', async t => {
    const interaction = colorRequest('modal-submission');
    interaction.customId = 'cc:auto_roles:color_roles:modal_submit:solid';
    interaction.fields = { getTextInputValue: () => '#5865F2' };
    t.mock.method(sharp.prototype, 'toBuffer', async () => {
        assert.equal(interaction.deferred, true); return Buffer.from('preview');
    });
    await handleAutoRoleModal(interaction);
    assert.deepEqual(interaction.calls.map(call => typeof call === 'string' ? call : call[0]), ['defer', 'edit']);
    const close = colorRequest(interaction.user.id);
    close.customId = 'cc:auto_roles:color_roles:dismiss';
    await handleAutoRoleButton(close);
});

// Records the staff alerts that DiscordDiagnosticLogger would post for console output during the test.
function staffAlerts(t) {
    const sent = [], printed = [];
    for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => printed.push([level, ...args]));
    const logger = new DiscordDiagnosticLogger({ consoleObject: console, send: event => { sent.push(event); } });
    logger.install(); logger.start();
    t.after(() => logger.stop());
    return { sent, printed };
}

test('a failed panel send names Discord only when Discord answered with the error', async t => {
    staffAlerts(t);
    const url = 'https://discord.com/api/v10/channels/1/messages';
    const cases = [
        [Object.assign(new Error('other side closed'), { code: 'ECONNRESET' }), 'The auto-role panel could not be sent. Please try again.'],
        [new HTTPError(502, 'Bad Gateway', 'POST', url, {}), 'Discord returned an error while sending the auto-role panel. Please try again.'],
        [new DiscordAPIError({ code: 50001, message: 'Missing Access' }, 50001, 403, 'POST', url, {}),
            'No permissions to send the auto-role panel in this channel.']
    ];
    for (const [error, expected] of cases) {
        const interaction = panelRequest();
        interaction.options.getChannel = () => ({ id: '1', toString: () => '<#1>', async send() { throw error; } });
        await new AutoRoles({ adminRoleID: 'admin' }).execute(interaction);
        assert.equal(interaction.calls.at(-1)[1], expected, error.message);
    }
});

function updateRequest(fetchMessage) {
    const interaction = panelRequest();
    interaction.commandName = 'auto_roles_update';
    interaction.client.user = { id: 'bot' };
    interaction.messageId = '123456789012345678';
    interaction.options.getString = name => (name === 'panel' ? 'color_roles' : interaction.messageId);
    interaction.options.getChannel = () => ({ id: '1', toString: () => '<#1>',
        messages: { async fetch(id) { interaction.calls.push(['fetch', id]); return fetchMessage(id); } } });
    return interaction;
}

const discordUrl = 'https://discord.com/api/v10/channels/1/messages/123456789012345678';
const connectionLost = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });

test('a panel update reports "not found" only for a missing message or an invalid ID', async t => {
    staffAlerts(t);
    const notFound = 'Could not find that message in the selected channel. Check the channel and message ID.';
    const cases = [
        ['123456789012345678', new DiscordAPIError({ code: 10008, message: 'Unknown Message' }, 10008, 404, 'GET', discordUrl, {}), notFound],
        ['99999999999999999999', new DiscordAPIError({ code: 50035, message: 'Invalid Form Body' }, 50035, 400, 'GET', discordUrl, {}), notFound],
        ['123456789012345678', new DiscordAPIError({ code: 50001, message: 'Missing Access' }, 50001, 403, 'GET', discordUrl, {}),
            'No permission to update the auto-role panel in this channel.'],
        ['123456789012345678', new HTTPError(503, 'Service Unavailable', 'GET', discordUrl, {}),
            'Discord returned an error while updating the auto-role panel. Please try again.'],
        ['123456789012345678', connectionLost(), 'The auto-role panel could not be updated. Please try again.']
    ];
    for (const [messageId, error, expected] of cases) {
        const interaction = updateRequest(async () => { throw error; });
        interaction.messageId = messageId;
        await new AutoRoles({ adminRoleID: 'admin' }).execute(interaction);
        assert.equal(interaction.calls.at(-1)[1], expected, error.message);
    }

    for (const messageId of ['not-a-message-id', '../../users/@me']) {
        const interaction = updateRequest(async () => { throw new Error('not requested'); });
        interaction.messageId = messageId;
        await new AutoRoles({ adminRoleID: 'admin' }).execute(interaction);
        assert.deepEqual(interaction.calls.map(call => call[0]), ['defer', 'edit'], 'an invalid ID is never requested');
        assert.equal(interaction.calls.at(-1)[1], notFound);
    }

    const pasted = updateRequest(async () => { throw new DiscordAPIError({ code: 10008 }, 10008, 404, 'GET', discordUrl, {}); });
    pasted.messageId = ' 123456789012345678 ';
    await new AutoRoles({ adminRoleID: 'admin' }).execute(pasted);
    assert.deepEqual(pasted.calls[1], ['fetch', '123456789012345678'], 'surrounding spaces are ignored');
});

test('temporary auto-role panel failures stay in the console, while other failures alert staff', async t => {
    const { sent, printed } = staffAlerts(t);
    const temporary = [connectionLost(), new HTTPError(502, 'Bad Gateway', 'GET', discordUrl, {}),
        Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })];
    for (const error of temporary) {
        const send = panelRequest();
        send.options.getChannel = () => ({ id: '1', toString: () => '<#1>', async send() { throw error; } });
        await new AutoRoles({ adminRoleID: 'admin' }).execute(send);
        const update = updateRequest(async () => { throw error; });
        await new AutoRoles({ adminRoleID: 'admin' }).execute(update);
        assert.match(send.calls.at(-1)[1], /could not be sent|Discord returned an error while sending/u);
        assert.match(update.calls.at(-1)[1], /could not be updated|Discord returned an error while updating/u);
    }
    assert.deepEqual(sent, []);
    const prefix = action => `[CC LOG] Auto-role panel ${action} failed because of a temporary connection problem:`;
    assert.deepEqual(printed, [
        ['log', prefix('send'), 'ECONNRESET'], ['log', prefix('update'), 'ECONNRESET'],
        ['log', prefix('send'), 'HTTP 502'], ['log', prefix('update'), 'HTTP 502'],
        ['log', prefix('send'), 'AbortError'], ['log', prefix('update'), 'AbortError']
    ]);

    const rejected = new DiscordAPIError({ code: 50035, message: 'Invalid Form Body' }, 50035, 400, 'POST', discordUrl, {});
    const send = panelRequest();
    send.options.getChannel = () => ({ id: '1', toString: () => '<#1>', async send() { throw rejected; } });
    await new AutoRoles({ adminRoleID: 'admin' }).execute(send);
    const update = updateRequest(async () => ({ id: '123456789012345678', author: { id: 'bot' },
        components: [{ components: [{ customId: 'cc:auto_roles:color_roles:clear' }] }],
        async edit() { throw new TypeError('panel config is broken'); } }));
    await new AutoRoles({ adminRoleID: 'admin' }).execute(update);
    assert.deepEqual(sent.map(event => [event.level, event.message.split('\n')[0]]), [
        ['error', 'Auto-role panel send error:'],
        ['error', 'Auto-role panel update error:']
    ]);
    assert.equal(update.calls.at(-1)[1], 'The auto-role panel could not be updated. Please try again.');
});

test('a panel update replaces only a message that carries an auto-role control', async t => {
    staffAlerts(t);
    const edits = [];
    const message = (components, extra = {}) => ({ id: '123456789012345678', author: { id: 'bot' }, components, embeds: [],
        ...extra, async edit(payload) { edits.push(payload); return this; } });
    const row = (...customIds) => ({ components: customIds.map(customId => ({ customId })) });

    const refused = [
        ['giveaway buttons', message([row('cc_giveaway:enter:1')])],
        ['log embed without controls', message([], { embeds: [{ title: 'Region Roles' }] })],
        ['plain bot message', message([], { content: 'Welcome!' })],
        ['link buttons only', message([row(null, null)])]
    ];
    for (const [label, target] of refused) {
        const interaction = updateRequest(async () => target);
        await new AutoRoles({ adminRoleID: 'admin' }).execute(interaction);
        assert.equal(interaction.calls.at(-1)[1],
            'That message is not an auto-role panel, so this command cannot update it. Check the message ID.', label);
    }
    const member = updateRequest(async () => message([], { author: { id: 'member' } }));
    await new AutoRoles({ adminRoleID: 'admin' }).execute(member);
    assert.equal(member.calls.at(-1)[1], 'That message was not sent by this bot, so this command cannot update it.');
    assert.equal(edits.length, 0);

    for (const components of [
        [row('cc:auto_roles:guild_roles:button:pvp', null)],
        [row('cc:auto_roles:region_roles:select')],
        [row('cc:auto_roles:color_roles:select:0'), row('cc:auto_roles:color_roles:page:1', 'cc:auto_roles:color_roles:clear')]
    ]) {
        const panel = updateRequest(async () => message(components));
        await new AutoRoles({ adminRoleID: 'admin' }).execute(panel);
        assert.match(panel.calls.at(-1)[1], /^Updated \*\*/u, JSON.stringify(components));
    }
    assert.equal(edits.length, 3, 'button, dropdown and color-role panels are updated');
});

test('a panel configured for reactions is sent with buttons, because no handler reads panel reactions', async () => {
    const panel = autoRolePanelConfig({ ...findAutoRolePanel('guild_roles'), mode: 'reactions' });
    assert.equal(panel.safeMode, 'buttons');
    const sent = [];
    await sendAutoRolePanel({ async send(payload) { sent.push(payload); return { id: 'panel', async react() { assert.fail('no reactions'); } }; } }, panel);
    const customIds = sent[0].components.flatMap(row => row.toJSON().components.map(component => component.custom_id));
    assert.ok(customIds.length > 0);
    assert.ok(customIds.every(id => id.startsWith('cc:auto_roles:guild_roles:button:')), customIds.join());
});
