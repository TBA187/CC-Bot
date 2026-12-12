// Accept role-panel requests before channel fetches or color image preparation.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Collection, DiscordAPIError, Events, HTTPError, MessageFlags, PermissionsBitField } = require('discord.js');
const sharp = require('sharp');
const AutoRoles = require('../commands/auto_roles.js');
const { autoRolePanelConfig, buildComponentsForPanel, findAutoRolePanel, getPresetColorRoles, handleAutoRoleButton,
    handleAutoRoleSelect, handleAutoRoleModal, isPresetColorRole, register, ACTIVE_COLOR_PREVIEWS, COLOR_ROLE_PRESETS,
    syncMemberColorRoleName, sendAutoRolePanel } = require('../events/auto_roles.js');
const userUpdatesLogger = require('../events/userUpdatesLogger.js');
const { ColorRoleStore } = require('../utils/colorRoleStore.js');
const { ColorRoleLifecycle } = require('../utils/colorRoleLifecycle.js');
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

function createColorHarness(t, { features = ['ENHANCED_ROLE_COLORS'], presetAnchorPos = 80, customAnchorPos = 90 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-color-roles-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, 'color_roles.json');
    const store = new ColorRoleStore({ filePath });
    const guildId = '1148499020038295582';
    const presetAnchorId = '1520941592708386886';
    const customAnchorId = '1520940617335574528';
    const roles = new Collection();
    const members = new Collection();
    let nextRoleId = 900000000000000001n;

    function makeRole({ id, name, position = 1, permissions = 0n, hoist = false, mentionable = false, managed = false, colors = null }) {
        const role = {
            id: String(id),
            name,
            position,
            permissions: new PermissionsBitField(permissions),
            hoist,
            mentionable,
            managed,
            colors: colors ?? { primaryColor: 0, secondaryColor: null, tertiaryColor: null },
            guild: null,
            comparePositionTo(other) {
                return this.position - other.position;
            },
            toString() {
                return `<@&${this.id}>`;
            },
            async edit(patch) {
                if (patch.name !== undefined) this.name = patch.name;
                if (patch.colors !== undefined) {
                    this.colors = {
                        primaryColor: patch.colors.primaryColor
                            ? Number.parseInt(String(patch.colors.primaryColor).replace(/^#/, ''), 16)
                            : 0,
                        secondaryColor: patch.colors.secondaryColor
                            ? Number.parseInt(String(patch.colors.secondaryColor).replace(/^#/, ''), 16)
                            : null,
                        tertiaryColor: null
                    };
                }
                return this;
            },
            async delete() {
                roles.delete(this.id);
                for (const m of members.values()) m.roles.cache.delete(this.id);
            }
        };
        role.guild = guild;
        return role;
    }

    const botTopRole = { id: '999', name: 'Bot', position: 100 };
    const guild = {
        id: guildId,
        available: true,
        features,
        roles: {
            cache: roles,
            async fetch(id) {
                if (id) return roles.get(String(id)) ?? null;
                return roles;
            },
            async create(options) {
                const id = String(nextRoleId++);
                const role = makeRole({
                    id,
                    name: options.name,
                    position: 1,
                    permissions: options.permissions ?? 0n,
                    hoist: Boolean(options.hoist),
                    mentionable: Boolean(options.mentionable),
                    colors: options.colors ? {
                        primaryColor: Number.parseInt(String(options.colors.primaryColor).replace(/^#/, ''), 16),
                        secondaryColor: options.colors.secondaryColor
                            ? Number.parseInt(String(options.colors.secondaryColor).replace(/^#/, ''), 16)
                            : null,
                        tertiaryColor: null
                    } : undefined
                });
                roles.set(id, role);
                return role;
            },
            async edit(id, patch) {
                const role = roles.get(String(id));
                if (!role) throw Object.assign(new Error('Unknown Role'), { code: 10011 });
                return role.edit(patch);
            },
            async setPosition(id, position) {
                const role = roles.get(String(id));
                if (role) {
                    role.position = position;
                }
                return role;
            }
        },
        members: {
            cache: members,
            me: {
                permissions: new PermissionsBitField([PermissionsBitField.Flags.ManageRoles]),
                roles: { highest: botTopRole }
            },
            async fetchMe() {
                return this.me;
            },
            async fetch(arg) {
                const id = typeof arg === 'string' ? arg : arg?.user;
                const member = members.get(String(id));
                if (!member) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
                return member;
            }
        }
    };

    const presetAnchor = makeRole({ id: presetAnchorId, name: 'Preset Anchor', position: presetAnchorPos });
    const customAnchor = makeRole({ id: customAnchorId, name: 'Custom Anchor', position: customAnchorPos });
    roles.set(presetAnchorId, presetAnchor);
    roles.set(customAnchorId, customAnchor);

    function addMember(id, username, { globalName = null, nickname = null, roleIds = [] } = {}) {
        const user = { id: String(id), username, globalName, tag: username };
        const roleCache = new Collection();
        for (const roleId of roleIds) {
            const r = roles.get(String(roleId));
            if (r) roleCache.set(r.id, r);
        }
        const member = {
            id: String(id),
            user,
            nickname,
            guild,
            roles: {
                cache: roleCache,
                async add(roleOrId) {
                    const roleId = typeof roleOrId === 'string' ? roleOrId : roleOrId.id;
                    const r = roles.get(String(roleId));
                    if (r) roleCache.set(r.id, r);
                },
                async remove(roleOrId) {
                    const roleId = typeof roleOrId === 'string' ? roleOrId : roleOrId.id;
                    roleCache.delete(String(roleId));
                }
            }
        };
        members.set(member.id, member);
        return member;
    }

    const colorOptions = {
        guildId,
        colorRoleStore: store,
        colorRoleAnchorID: presetAnchorId,
        customColorRoleAnchorID: customAnchorId
    };

    function makeInteraction(member, customId) {
        const replies = [];
        return {
            id: `int-${member.id}-${Date.now()}`,
            customId,
            guildId,
            channelId: '1184121209609269409',
            guild,
            user: member.user,
            member,
            replies,
            async deferReply(payload) { this.deferred = true; replies.push(['deferReply', payload]); },
            async deferUpdate() { this.deferred = true; replies.push(['deferUpdate']); },
            async editReply(payload) { replies.push(['editReply', payload]); },
            async reply(payload) { this.replied = true; replies.push(['reply', payload]); },
            async update(payload) { this.replied = true; replies.push(['update', payload]); }
        };
    }

    return {
        dir, filePath, store, guild, roles, members,
        presetAnchorId, customAnchorId, colorOptions, makeRole, addMember, makeInteraction
    };
}

test('saved personal color roles are tracked in JSON and unsaved matching server roles are untouched', async t => {
    const h = createColorHarness(t);
    const serverRole = h.makeRole({ id: '700', name: 'kaasfondue', position: 10 });
    h.roles.set(serverRole.id, serverRole);
    const member = h.addMember('296447098298171393', 'kaasfondue', { roleIds: [serverRole.id] });

    // Even with a matching server role below the custom anchor, unsaved roles are never renamed or deleted.
    member.nickname = 'Fondue';
    assert.equal(await syncMemberColorRoleName(member, member.user, h.colorOptions), false);
    assert.equal(serverRole.name, 'kaasfondue');

    await handleAutoRoleButton(h.makeInteraction(member, 'cc:auto_roles:color_roles:clear'), null, h.colorOptions);
    assert.equal(h.roles.has(serverRole.id), true);
    assert.equal(member.roles.cache.has(serverRole.id), true);

    await handleAutoRoleButton(h.makeInteraction(member, 'cc:auto_roles:color_roles:apply:solid:112233:none'), null, h.colorOptions);
    const savedId = h.store.getCustomRoleId(member.id);
    assert.ok(savedId);
    assert.notEqual(savedId, serverRole.id);
    assert.equal(h.roles.has(serverRole.id), true);
    assert.equal(member.roles.cache.has(serverRole.id), true);
    assert.equal(h.roles.get(savedId).name, 'Fondue');
    assert.equal(h.roles.get(savedId).colors.primaryColor, 0x112233);

    // Recoloring reuses the saved role ID, and nickname/global-name changes rename only the saved role.
    await handleAutoRoleButton(h.makeInteraction(member, 'cc:auto_roles:color_roles:apply:solid:445566:none'), null, h.colorOptions);
    assert.equal(h.store.getCustomRoleId(member.id), savedId);
    assert.equal(h.roles.get(savedId).colors.primaryColor, 0x445566);

    member.nickname = 'NewNick';
    assert.equal(await syncMemberColorRoleName(member, member.user, h.colorOptions), true);
    assert.equal(h.roles.get(savedId).name, 'NewNick');

    // Global display name update via userUpdatesLogger renames when the member has no server nickname.
    member.nickname = null;
    const oldUser = { ...member.user };
    member.user.globalName = 'GlobalFondue';
    await userUpdatesLogger.handleUserUpdate(oldUser, member.user, {
        client: { guilds: { cache: new Collection([[h.guild.id, h.guild]]) } },
        guildId: h.guild.id,
        colorRoleStore: h.store
    });
    assert.equal(h.roles.get(savedId).name, 'GlobalFondue');

    // Persisted file can be read by a fresh store instance after restart.
    const reloaded = new ColorRoleStore({ filePath: h.filePath });
    assert.equal(reloaded.getCustomRoleId(member.id), savedId);
});

test('personal color roles given permissions or managed status are protected and corrupt stores preserve backups', async t => {
    const warnings = [];
    t.mock.method(console, 'warn', text => warnings.push(text));
    const h = createColorHarness(t);
    const member = h.addMember('296447098298171393', 'kaasfondue');

    await handleAutoRoleButton(h.makeInteraction(member, 'cc:auto_roles:color_roles:apply:solid:112233:none'), null, h.colorOptions);
    const oldId = h.store.getCustomRoleId(member.id);
    const oldRole = h.roles.get(oldId);
    oldRole.permissions = new PermissionsBitField([PermissionsBitField.Flags.ManageMessages]);

    assert.equal(await syncMemberColorRoleName(member, member.user, h.colorOptions), false);
    await handleAutoRoleButton(h.makeInteraction(member, 'cc:auto_roles:color_roles:apply:solid:AABBCC:none'), null, h.colorOptions);
    const newId = h.store.getCustomRoleId(member.id);
    assert.notEqual(newId, oldId);
    assert.equal(h.roles.has(oldId), true);
    assert.ok(warnings.some(text => /given permissions or became managed/.test(text)));

    // Corrupt store throws JSON_STORE_CORRUPT and keeps a .corrupt-* backup.
    const corruptPath = path.join(h.dir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{');
    const corruptStore = new ColorRoleStore({ filePath: corruptPath });
    assert.throws(() => corruptStore.load(), error => error.code === 'JSON_STORE_CORRUPT');
    assert.ok(fs.readdirSync(h.dir).some(name => name.startsWith('corrupt.json.corrupt-')));

    // Failed save after role creation cleans up the newly created Discord role.
    t.mock.method(console, 'error', () => {});
    const brokenFile = path.join(h.dir, 'not-a-dir');
    fs.writeFileSync(brokenFile, 'x');
    const failingStore = new ColorRoleStore({ filePath: path.join(brokenFile, 'color_roles.json') });
    const countBefore = h.roles.size;
    const failedInteraction = h.makeInteraction(member, 'cc:auto_roles:color_roles:apply:solid:123456:none');
    await handleAutoRoleButton(
        failedInteraction,
        null,
        { ...h.colorOptions, colorRoleStore: failingStore }
    );
    assert.equal(h.roles.size, countBefore);
    assert.match(failedInteraction.replies.at(-1)[1].content, /Role update failed/);
});

test('black (#000000 and "black") is applied as #000001 for solid and gradient color roles', async t => {
    const h = createColorHarness(t);
    const member = h.addMember('296447098298171393', 'kaasfondue');

    const modalSolid = h.makeInteraction(member, 'cc:auto_roles:color_roles:modal_submit:solid');
    modalSolid.fields = { getTextInputValue: () => 'black' };
    t.mock.method(sharp.prototype, 'toBuffer', async () => Buffer.from('preview'));
    await handleAutoRoleModal(modalSolid);
    const confirmCustomId = modalSolid.replies.at(-1)[1].components[0].toJSON().components[0].custom_id;
    assert.equal(confirmCustomId, 'cc:auto_roles:color_roles:apply:solid:000000:none');

    await handleAutoRoleButton(h.makeInteraction(member, confirmCustomId), null, h.colorOptions);
    const roleId = h.store.getCustomRoleId(member.id);
    assert.equal(h.roles.get(roleId).colors.primaryColor, 1);

    await handleAutoRoleButton(h.makeInteraction(member, 'cc:auto_roles:color_roles:apply:gradient:000000:FF0000'), null, h.colorOptions);
    assert.equal(h.roles.get(roleId).colors.primaryColor, 1);
    assert.equal(h.roles.get(roleId).colors.secondaryColor, 0xFF0000);

    await handleAutoRoleButton(h.makeInteraction(member, 'cc:auto_roles:color_roles:apply:gradient:112233:000000'), null, h.colorOptions);
    assert.equal(h.roles.get(roleId).colors.primaryColor, 0x112233);
    assert.equal(h.roles.get(roleId).colors.secondaryColor, 1);
});

test('preset color roles show every preset, adopt matching roles, create missing ones under colorRoleAnchorID, and protect them on Clear', async t => {
    assert.equal(COLOR_ROLE_PRESETS.every(preset => !preset.roleId), true);
    const h = createColorHarness(t);
    const savedSunset = h.makeRole({ id: '777', name: '🌇 Sunset', position: 70 });
    h.roles.set(savedSunset.id, savedSunset);
    h.store.setPresetRoleId('sunset', savedSunset.id);

    // Every preset is shown in the dropdown without hardcoded role IDs.
    const components = buildComponentsForPanel(findAutoRolePanel('color_roles'));
    const optionValues = components[0].toJSON().components[0].options.map(opt => opt.value);
    assert.deepEqual(optionValues, COLOR_ROLE_PRESETS.map(p => p.id));

    // Saved preset role ID survives restart (fresh ColorRoleStore on the same file) and is reused without creating a duplicate.
    const restartedStore = new ColorRoleStore({ filePath: h.filePath });
    const restartedOptions = { ...h.colorOptions, colorRoleStore: restartedStore };
    const member1 = h.addMember('101', 'alice');
    await handleAutoRoleButton(h.makeInteraction(member1, 'cc:auto_roles:color_roles:apply:preset:sunset:none'), null, restartedOptions);
    assert.equal(member1.roles.cache.has(savedSunset.id), true);

    // Unsaved preset adopts a matching plain role by name and colors instead of duplicating it, and removes the previous preset.
    const rosePreset = COLOR_ROLE_PRESETS.find(p => p.id === 'rose');
    const matchingRose = h.makeRole({
        id: '888',
        name: rosePreset.name,
        position: 50,
        colors: { primaryColor: 0xED4245, secondaryColor: null, tertiaryColor: null }
    });
    h.roles.set(matchingRose.id, matchingRose);
    await handleAutoRoleButton(h.makeInteraction(member1, 'cc:auto_roles:color_roles:apply:preset:rose:none'), null, restartedOptions);
    assert.equal(restartedStore.getPresetRoleId('rose'), '888');
    assert.equal(member1.roles.cache.has('888'), true);
    assert.equal(member1.roles.cache.has(savedSunset.id), false);
    assert.equal(h.roles.has(savedSunset.id), true);

    // Sync test harness store back with restartedStore before continuing on h.colorOptions.
    h.store.state = null;

    // Uncreated preset (ice) is created once on demand even under concurrent Confirms, under colorRoleAnchorID.
    const member2 = h.addMember('102', 'bob');
    const rolesCountBefore = h.roles.size;
    await Promise.all([
        handleAutoRoleButton(h.makeInteraction(member1, 'cc:auto_roles:color_roles:apply:preset:ice:none'), null, h.colorOptions),
        handleAutoRoleButton(h.makeInteraction(member2, 'cc:auto_roles:color_roles:apply:preset:ice:none'), null, h.colorOptions)
    ]);
    assert.equal(h.roles.size, rolesCountBefore + 1);
    const createdIceId = h.store.getPresetRoleId('ice');
    assert.ok(createdIceId);
    const iceRole = h.roles.get(createdIceId);
    assert.equal(iceRole.name, 'Ice');
    assert.equal(iceRole.colors.primaryColor, 0x7DD3FC);
    assert.equal(iceRole.permissions.bitfield, 0n);
    assert.equal(iceRole.position, 79);
    assert.equal(member1.roles.cache.has(createdIceId), true);
    assert.equal(member2.roles.cache.has(createdIceId), true);

    // Created/saved preset roles are treated as presets everywhere: removed on Clear and never deleted.
    assert.equal(isPresetColorRole(iceRole, h.store), true);
    assert.ok(getPresetColorRoles(h.guild, h.store).some(r => r.id === createdIceId));
    await handleAutoRoleButton(h.makeInteraction(member1, 'cc:auto_roles:color_roles:clear'), null, h.colorOptions);
    assert.equal(member1.roles.cache.has(createdIceId), false);
    assert.equal(h.roles.has(createdIceId), true);

    // Gradient preset without ENHANCED_ROLE_COLORS does not create a role.
    const noGradient = createColorHarness(t, { features: [] });
    const memberNoGrad = noGradient.addMember('103', 'charlie');
    const reply = noGradient.makeInteraction(memberNoGrad, 'cc:auto_roles:color_roles:apply:preset:cyber:none');
    await handleAutoRoleButton(reply, null, noGradient.colorOptions);
    assert.match(reply.replies.at(-1)[1].content, /Gradient colors are not available/);
    assert.equal(noGradient.store.getPresetRoleId('cyber'), null);
});

test('ColorRoleLifecycle deletes unused personal roles on leave, manual removal, and sweeps after roster load', async t => {
    const h = createColorHarness(t);
    const client = new EventEmitter();
    client.isReady = () => false;
    client.guilds = { cache: new Collection([[h.guild.id, h.guild]]) };

    const controller = new AbortController();
    t.after(() => controller.abort());
    let rosterCalls = 0;

    const alice = h.addMember('101', 'alice');
    const bob = h.addMember('102', 'bob');
    await handleAutoRoleButton(h.makeInteraction(alice, 'cc:auto_roles:color_roles:apply:solid:112233:none'), null, h.colorOptions);
    await handleAutoRoleButton(h.makeInteraction(bob, 'cc:auto_roles:color_roles:apply:solid:445566:none'), null, h.colorOptions);
    const aliceRoleId = h.store.getCustomRoleId(alice.id);
    const bobRoleId = h.store.getCustomRoleId(bob.id);

    const lifecycle = new ColorRoleLifecycle({
        client,
        guildId: h.guild.id,
        store: h.store,
        manageableRoleError: async (_guild, role) => role.position >= 100 ? 'too high' : null,
        signal: controller.signal,
        schedule: () => ({ unref() {} }),
        cancel: () => {},
        fetchRoster: async () => {
            rosterCalls++;
            return h.members;
        }
    });

    // Departed member's personal role is deleted once roster confirms no one else holds it.
    h.members.delete(alice.id);
    await lifecycle.handleMemberRemove(alice);
    assert.equal(rosterCalls, 1);
    assert.equal(h.roles.has(aliceRoleId), false);
    assert.equal(h.store.getCustomRoleId(alice.id), null);

    // If another member also holds the role, manual removal does NOT delete it.
    const carol = h.addMember('103', 'carol', { roleIds: [bobRoleId] });
    const oldBob = { ...bob, roles: { cache: new Collection([[bobRoleId, h.roles.get(bobRoleId)]]) } };
    bob.roles.cache.delete(bobRoleId);
    await lifecycle.handleMemberUpdate(oldBob, bob);
    assert.equal(h.roles.has(bobRoleId), true);
    assert.equal(h.store.getCustomRoleId(bob.id), bobRoleId);

    // Once Carol no longer holds it, a sweep deletes it.
    carol.roles.cache.delete(bobRoleId);
    await lifecycle.sweep();
    assert.equal(rosterCalls, 2);
    assert.equal(h.roles.has(bobRoleId), false);
    assert.equal(h.store.getCustomRoleId(bob.id), null);

    // Deleting a preset or custom role manually forgets it from the store.
    await handleAutoRoleButton(h.makeInteraction(carol, 'cc:auto_roles:color_roles:apply:preset:ice:none'), null, h.colorOptions);
    const iceRoleId = h.store.getPresetRoleId('ice');
    await lifecycle.handleRoleDeleted({ id: iceRoleId, guild: h.guild });
    assert.equal(h.store.getPresetRoleId('ice'), null);
});

test('ColorRoleLifecycle aborts cleanly and does not delete roles if roster load fails', async t => {
    t.mock.method(console, 'error', () => {});
    const h = createColorHarness(t);
    const client = new EventEmitter();
    client.isReady = () => true;
    client.guilds = { cache: new Collection([[h.guild.id, h.guild]]) };

    const member = h.addMember('101', 'alice');
    await handleAutoRoleButton(h.makeInteraction(member, 'cc:auto_roles:color_roles:apply:solid:112233:none'), null, h.colorOptions);
    const roleId = h.store.getCustomRoleId(member.id);
    h.members.delete(member.id);

    let cleared = 0;
    const lifecycle = new ColorRoleLifecycle({
        client,
        guildId: h.guild.id,
        store: h.store,
        manageableRoleError: async () => null,
        schedule: () => ({ id: 1, unref() {} }),
        cancel: () => { cleared++; },
        fetchRoster: async () => { throw new Error('Discord unavailable'); }
    });

    await lifecycle.sweep({ startup: true });
    assert.equal(h.roles.has(roleId), true);
    assert.equal(h.store.getCustomRoleId(member.id), roleId);

    lifecycle.start();
    lifecycle.stop();
    assert.equal(cleared, 1);
});

test('register wires color role lifecycle listeners on the client', t => {
    const h = createColorHarness(t);
    const client = new EventEmitter();
    client.isReady = () => false;
    const controller = new AbortController();
    t.after(() => controller.abort());
    const config = {
        client,
        guildId: h.guild.id,
        colorRoleStore: h.store,
        colorRoleAnchorID: h.presetAnchorId,
        customColorRoleAnchorID: h.customAnchorId,
        shutdownSignal: controller.signal
    };
    register(client, config);
    assert.ok(config.colorRoleLifecycle);
    assert.equal(client.listenerCount(Events.GuildMemberRemove), 1);
    assert.equal(client.listenerCount(Events.GuildMemberUpdate), 1);
    assert.equal(client.listenerCount(Events.GuildRoleDelete), 1);
});

test('cross-guild nickname updates and foreign panel interactions do not touch main-guild personal color roles', async t => {
    const h = createColorHarness(t);
    const member = h.addMember('296447098298171393', 'kaasfondue', { nickname: 'MainName' });
    await handleAutoRoleButton(h.makeInteraction(member, 'cc:auto_roles:color_roles:apply:solid:112233:none'), null, h.colorOptions);
    const savedId = h.store.getCustomRoleId(member.id);
    assert.ok(savedId);

    const foreignGuild = {
        id: '999999999999999999',
        features: ['ENHANCED_ROLE_COLORS'],
        channels: {
            cache: new Collection(),
            async fetch() {
                assert.fail('foreign guild member update must not fetch main guild log channel');
            }
        },
        roles: {
            cache: new Collection(),
            async fetch() {
                return null;
            }
        },
        members: { cache: new Collection() }
    };
    const oldForeign = {
        id: member.id,
        user: { ...member.user },
        nickname: 'Before',
        avatar: null,
        guild: foreignGuild,
        displayAvatarURL: () => 'https://example.com/avatar.png'
    };
    const newForeign = { ...oldForeign, nickname: 'After' };
    foreignGuild.members.cache.set(member.id, newForeign);

    await userUpdatesLogger.handleGuildMemberUpdate(oldForeign, newForeign, {
        guildId: h.guild.id,
        logChannelID: 'log',
        colorRoleStore: h.store
    });
    assert.equal(h.store.getCustomRoleId(member.id), savedId);
    assert.equal(h.roles.get(savedId).name, 'MainName');

    assert.equal(await syncMemberColorRoleName(newForeign, newForeign.user, h.colorOptions), false);
    assert.equal(h.store.getCustomRoleId(member.id), savedId);

    for (const customId of [
        'cc:auto_roles:color_roles:apply:preset:ice:none',
        'cc:auto_roles:color_roles:apply:solid:445566:none',
        'cc:auto_roles:color_roles:clear'
    ]) {
        const foreignInteraction = h.makeInteraction(newForeign, customId);
        foreignInteraction.guild = foreignGuild;
        foreignInteraction.guildId = foreignGuild.id;
        await handleAutoRoleButton(foreignInteraction, null, h.colorOptions);
        assert.match(foreignInteraction.replies.at(-1)[1].content, /only works inside the server/);
    }
    assert.equal(h.store.getCustomRoleId(member.id), savedId);

    // Main-guild nickname update still renames the saved role.
    const oldMain = { ...member, nickname: 'MainName', avatar: null, displayAvatarURL: () => 'https://example.com/a.png' };
    member.displayAvatarURL = () => 'https://example.com/a.png';
    member.nickname = 'UpdatedMain';
    await userUpdatesLogger.handleGuildMemberUpdate(oldMain, member, {
        guildId: h.guild.id,
        logChannelID: null,
        colorRoleStore: h.store
    });
    assert.equal(h.roles.get(savedId).name, 'UpdatedMain');
});

test('transient guild.roles.fetch errors preserve saved preset and custom role IDs while 10011 forgets deleted roles', async t => {
    const errors = [];
    const warnings = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));
    t.mock.method(console, 'warn', (...args) => warnings.push(args));

    const h = createColorHarness(t);
    const member = h.addMember('101', 'alice');
    await handleAutoRoleButton(h.makeInteraction(member, 'cc:auto_roles:color_roles:apply:solid:112233:none'), null, h.colorOptions);
    const customId = h.store.getCustomRoleId(member.id);

    const sunsetRole = h.makeRole({ id: '777', name: 'Sunset Gradient', position: 60 });
    h.roles.set(sunsetRole.id, sunsetRole);
    h.store.setPresetRoleId('sunset', sunsetRole.id);

    const transientError = new HTTPError(503, 'Service Unavailable', 'GET', 'https://discord.com/api/v10/guilds/1/roles', {});
    const originalFetch = h.guild.roles.fetch;
    const uncachedGuild = {
        ...h.guild,
        roles: {
            ...h.guild.roles,
            cache: new Collection(),
            async fetch() {
                throw transientError;
            }
        }
    };
    const uncachedMember = { ...member, guild: uncachedGuild };

    await assert.rejects(syncMemberColorRoleName(uncachedMember, member.user, h.colorOptions), err => err === transientError);
    assert.equal(h.store.getCustomRoleId(member.id), customId);

    const applyPresetInteraction = h.makeInteraction(uncachedMember, 'cc:auto_roles:color_roles:apply:preset:sunset:none');
    applyPresetInteraction.guild = uncachedGuild;
    await handleAutoRoleButton(applyPresetInteraction, null, h.colorOptions);
    assert.match(applyPresetInteraction.replies.at(-1)[1].content, /Role update failed/);
    assert.equal(h.store.getPresetRoleId('sunset'), sunsetRole.id);

    const createCalledBefore = errors.length;
    const roseInteraction = h.makeInteraction(uncachedMember, 'cc:auto_roles:color_roles:apply:preset:rose:none');
    roseInteraction.guild = uncachedGuild;
    await handleAutoRoleButton(roseInteraction, null, h.colorOptions);
    assert.equal(h.store.getPresetRoleId('rose'), null);
    assert.equal(errors.length, createCalledBefore + 1);

    const lifecycle = new ColorRoleLifecycle({
        client: new EventEmitter(),
        guildId: h.guild.id,
        store: h.store,
        manageableRoleError: async () => null,
        fetchRoster: async () => h.members
    });
    await assert.rejects(lifecycle.deleteIfUnused(uncachedGuild, member.id), err => err === transientError);
    assert.equal(h.store.getCustomRoleId(member.id), customId);

    // Anchor lookup remains best-effort on transient fetch error when creating a personal color role.
    const bob = h.addMember('102', 'bob');
    h.roles.delete(h.customAnchorId);
    h.guild.roles.fetch = async id => {
        if (String(id) === h.customAnchorId) throw transientError;
        return originalFetch.call(h.guild.roles, id);
    };
    const bobInteraction = h.makeInteraction(bob, 'cc:auto_roles:color_roles:apply:solid:445566:none');
    await handleAutoRoleButton(bobInteraction, null, h.colorOptions);
    assert.ok(h.store.getCustomRoleId(bob.id));
    assert.match(bobInteraction.replies.at(-1)[1].content, /staff may need to adjust the role position/);
    assert.ok(warnings.some(args => String(args[0]).includes('Custom Color Roles anchor')));

    // Unknown Role (10011) forgets the missing custom role in both auto_roles and ColorRoleLifecycle.
    const missingRoleError = Object.assign(new Error('Unknown Role'), { code: 10011 });
    h.roles.delete(customId);
    h.guild.roles.fetch = async id => {
        if (String(id) === customId) throw missingRoleError;
        return originalFetch.call(h.guild.roles, id);
    };
    const result = await lifecycle.deleteIfUnused(h.guild, member.id);
    assert.equal(result.status, 'forgotten');
    assert.equal(h.store.getCustomRoleId(member.id), null);

    h.store.setCustomRoleId(bob.id, '999999999999999999');
    h.guild.roles.cache.delete('999999999999999999');
    h.guild.roles.fetch = async () => {
        throw missingRoleError;
    };
    assert.equal(await syncMemberColorRoleName(bob, bob.user, h.colorOptions), false);
    assert.equal(h.store.getCustomRoleId(bob.id), null);
});

test('deleteCustomColorRole loads roster via ColorRoleLifecycle when needed and defers only when roster load fails', async t => {
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => warnings.push(args));

    const h = createColorHarness(t);
    const client = new EventEmitter();
    client.isReady = () => true;
    client.guilds = { cache: new Collection([[h.guild.id, h.guild]]) };

    const alice = h.addMember('101', 'alice');
    const carol = h.addMember('103', 'carol');
    await handleAutoRoleButton(h.makeInteraction(alice, 'cc:auto_roles:color_roles:apply:solid:112233:none'), null, h.colorOptions);
    await handleAutoRoleButton(h.makeInteraction(carol, 'cc:auto_roles:color_roles:apply:solid:445566:none'), null, h.colorOptions);
    const aliceRoleId = h.store.getCustomRoleId(alice.id);
    const carolRoleId = h.store.getCustomRoleId(carol.id);

    // Bob holds Alice's personal role, but is not in guild.members.cache yet before roster load.
    const uncachedBob = h.addMember('102', 'bob', { roleIds: [aliceRoleId] });
    h.members.delete(uncachedBob.id);
    const fullRoster = new Collection([
        [alice.id, alice],
        [uncachedBob.id, uncachedBob],
        [carol.id, carol]
    ]);

    const controller = new AbortController();
    t.after(() => controller.abort());
    let failRoster = true;
    let rosterCalls = 0;
    const lifecycle = new ColorRoleLifecycle({
        client,
        guildId: h.guild.id,
        store: h.store,
        manageableRoleError: async () => null,
        signal: controller.signal,
        fetchRoster: async () => {
            rosterCalls += 1;
            if (failRoster) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
            return fullRoster;
        }
    });
    const options = { ...h.colorOptions, colorRoleLifecycle: lifecycle };

    // When roster load fails on first Clear/switch, keep Carol's role safely in the store until roster can load.
    await handleAutoRoleButton(h.makeInteraction(carol, 'cc:auto_roles:color_roles:clear'), null, options);
    assert.equal(carol.roles.cache.has(carolRoleId), false);
    assert.equal(h.roles.has(carolRoleId), true);
    assert.equal(h.store.getCustomRoleId(carol.id), carolRoleId);
    assert.equal(lifecycle.rosterLoaded, false);

    // Once roster load works (even starting with 0 saved roles on startup), switching loads roster on demand:
    // Alice's shared role (held by uncached Bob) is preserved, and unused Carol role deletes immediately after Clear/switch.
    failRoster = false;
    await handleAutoRoleButton(h.makeInteraction(alice, 'cc:auto_roles:color_roles:apply:preset:ice:none'), null, options);
    assert.equal(lifecycle.rosterLoaded, true);
    assert.equal(alice.roles.cache.has(aliceRoleId), false);
    assert.equal(h.roles.has(aliceRoleId), true);
    assert.equal(h.store.getCustomRoleId(alice.id), aliceRoleId);

    // Re-apply and clear Carol immediately deletes her unused role without waiting for the 10-minute sweep.
    const dave = h.addMember('104', 'dave');
    await handleAutoRoleButton(h.makeInteraction(dave, 'cc:auto_roles:color_roles:apply:solid:778899:none'), null, options);
    const daveRoleId = h.store.getCustomRoleId(dave.id);
    await handleAutoRoleButton(h.makeInteraction(dave, 'cc:auto_roles:color_roles:clear'), null, options);
    assert.equal(h.roles.has(daveRoleId), false);
    assert.equal(h.store.getCustomRoleId(dave.id), null);

    // Scheduled sweep cleans up Carol's previously deferred role while keeping Alice's shared role.
    await lifecycle.sweep();
    assert.equal(h.roles.has(aliceRoleId), true);
    assert.equal(h.roles.has(carolRoleId), false);
    assert.equal(h.store.getCustomRoleId(carol.id), null);
    assert.ok(rosterCalls >= 2);
    assert.ok(warnings.some(args => String(args[0]).includes('Could not load member roster')));
});

test('ColorRoleLifecycle catches corrupt store errors cleanly and applyPresetColorRole/clear handle blocked roles', async t => {
    const errors = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));

    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));

    const h = createColorHarness(t);
    const client = new EventEmitter();
    client.isReady = () => false;
    client.guilds = { cache: new Collection([[h.guild.id, h.guild]]) };

    const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-corrupt-lifecycle-'));
    t.after(() => fs.rmSync(brokenDir, { recursive: true, force: true }));
    const corruptPath = path.join(brokenDir, 'color_roles.json');
    fs.writeFileSync(corruptPath, '{');
    const corruptStore = new ColorRoleStore({ filePath: corruptPath });

    const controller = new AbortController();
    t.after(() => controller.abort());
    const config = {
        client,
        guildId: h.guild.id,
        colorRoleStore: corruptStore,
        shutdownSignal: controller.signal
    };
    register(client, config);
    const lifecycle = config.colorRoleLifecycle;
    lifecycle.schedule = () => ({ unref() {} });

    const member101 = h.addMember('101', 'alice');
    const member102 = h.addMember('102', 'ben');

    // First call triggers real JSON_STORE_CORRUPT from disk and logs through failureStreak without rejecting.
    await lifecycle.handleRoleDeleted({ id: '777', guild: h.guild });
    assert.equal(errors.length, 1);

    // Subsequent listener errors on member handlers also log through failureStreak cleanly.
    const persistentCorruptError = Object.assign(new Error('Corrupt JSON'), { code: 'JSON_STORE_CORRUPT' });
    corruptStore.state = null;
    t.mock.method(corruptStore, 'getCustomRoleId', () => { throw persistentCorruptError; });
    await lifecycle.handleMemberRemove(member101);
    await lifecycle.handleMemberUpdate({ ...member102, partial: true }, member102);
    assert.equal(errors.length, 3);

    // Client listeners attached by register() catch even unexpected rejections.
    t.mock.method(lifecycle, 'handleRoleDeleted', async () => { throw new Error('unexpected role hook error'); });
    t.mock.method(lifecycle, 'handleMemberRemove', async () => { throw new Error('unexpected remove hook error'); });
    t.mock.method(lifecycle, 'handleMemberUpdate', async () => { throw new Error('unexpected update hook error'); });
    client.emit(Events.GuildRoleDelete, { id: '778', guild: h.guild });
    client.emit(Events.GuildMemberRemove, member101);
    client.emit(Events.GuildMemberUpdate, member102, member102);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(unhandled.length, 0);
    assert.equal(errors.length, 6);
    errors.length = 0;

    // Fresh isolated harness after register() verified corrupt store handling.
    const h2 = createColorHarness(t);
    const bob = h2.addMember('102', 'bob');
    await handleAutoRoleButton(h2.makeInteraction(bob, 'cc:auto_roles:color_roles:apply:solid:112233:none'), null, h2.colorOptions);
    const bobRoleId = h2.store.getCustomRoleId(bob.id);
    const bobRole = h2.roles.get(bobRoleId);

    // Simulate a saved personal color role that was moved above the bot's top role and is no longer worn.
    bob.roles.cache.delete(bobRoleId);
    bobRole.position = 150;
    const presetReply = h2.makeInteraction(bob, 'cc:auto_roles:color_roles:apply:preset:ice:none');
    await handleAutoRoleButton(presetReply, null, h2.colorOptions);
    const presetText = presetReply.replies.at(-1)[1].content;
    assert.match(presetText, /You have been assigned the/);
    assert.match(presetText, /The bot role must be higher than/);
    assert.match(presetText, /previous custom color role could not be deleted/);
    assert.equal(errors.length, 0);

    // When a held role is above the bot's top role, manageableRoleError runs before member.roles.remove.
    const removeCalls = [];
    const carol = h2.addMember('103', 'carol');
    await handleAutoRoleButton(h2.makeInteraction(carol, 'cc:auto_roles:color_roles:apply:preset:ice:none'), null, h2.colorOptions);
    const iceId = h2.store.getPresetRoleId('ice');
    const iceRole = h2.roles.get(iceId);
    const originalRemove = carol.roles.remove;
    carol.roles.remove = async (...args) => {
        removeCalls.push(args);
        return originalRemove(...args);
    };
    iceRole.position = 150;

    const clearReply = h2.makeInteraction(carol, 'cc:auto_roles:color_roles:clear');
    await handleAutoRoleButton(clearReply, null, h2.colorOptions);
    assert.equal(removeCalls.length, 0);
    assert.match(clearReply.replies.at(-1)[1].content, /The bot role must be higher than/);
    assert.equal(carol.roles.cache.has(iceId), true);

    const switchReply = h2.makeInteraction(carol, 'cc:auto_roles:color_roles:apply:preset:rose:none');
    await handleAutoRoleButton(switchReply, null, h2.colorOptions);
    assert.equal(removeCalls.length, 0);
    assert.match(switchReply.replies.at(-1)[1].content, /You have been assigned the/);
    assert.match(switchReply.replies.at(-1)[1].content, /The bot role must be higher than/);
    assert.match(switchReply.replies.at(-1)[1].content, /previous color role could not be removed/);
    assert.equal(errors.length, 0);
});

test('AutoRoles forwards colorOptions on select/modal paths, rejects DMs and foreign guilds on preview/modal/page controls, and prunes expired previews', async t => {
    const h = createColorHarness(t);
    const command = new AutoRoles({
        adminRoleID: 'admin',
        guildId: h.guild.id,
        colorRoleStore: h.store,
        colorRoleAnchorID: h.presetAnchorId,
        customColorRoleAnchorID: h.customAnchorId
    });
    const render = t.mock.method(sharp.prototype, 'toBuffer', async () => Buffer.from('preview'));
    const member = h.addMember('101', 'alice');
    const foreignGuild = { id: '999999999999999999', features: ['ENHANCED_ROLE_COLORS'] };

    // AutoRoles.handleSelect and AutoRoles.handleModal forward guildId via colorOptions and reject foreign guilds.
    const foreignSelect = h.makeInteraction(member, 'cc:auto_roles:color_roles:select:0');
    foreignSelect.values = ['ice'];
    foreignSelect.guild = foreignGuild;
    foreignSelect.guildId = foreignGuild.id;
    assert.equal(await command.handleSelect(foreignSelect), true);
    assert.match(foreignSelect.replies.at(-1)[1].content, /only works inside the server/);

    const foreignModal = h.makeInteraction(member, 'cc:auto_roles:color_roles:modal_submit:solid');
    foreignModal.fields = { getTextInputValue: () => '#5865F2' };
    foreignModal.guild = foreignGuild;
    foreignModal.guildId = foreignGuild.id;
    assert.equal(await command.handleModal(foreignModal), true);
    assert.match(foreignModal.replies.at(-1)[1].content, /only works inside the server/);

    // Button controls (page, modal, random, dismiss) also reject DMs (guild: null) and wrong guilds cleanly.
    const modalSpy = [];
    for (const badGuild of [null, foreignGuild]) {
        for (const customId of [
            'cc:auto_roles:color_roles:page:1',
            'cc:auto_roles:color_roles:modal:solid',
            'cc:auto_roles:color_roles:modal:gradient',
            'cc:auto_roles:color_roles:random:solid',
            'cc:auto_roles:color_roles:dismiss'
        ]) {
            const badInteraction = h.makeInteraction(member, customId);
            badInteraction.guild = badGuild;
            badInteraction.guildId = badGuild?.id ?? null;
            badInteraction.showModal = async payload => { modalSpy.push(payload); };
            badInteraction.message = { edit: async () => { assert.fail('panel must not refresh when blocked'); } };
            await handleAutoRoleButton(badInteraction, null, h.colorOptions);
            assert.match(badInteraction.replies.at(-1)[1].content, /only works inside the server/);
        }
    }
    assert.equal(modalSpy.length, 0);
    assert.equal(render.mock.calls.length, 0);

    // Expired ACTIVE_COLOR_PREVIEWS entries are pruned when a new preview is recorded.
    ACTIVE_COLOR_PREVIEWS.clear();
    t.after(() => ACTIVE_COLOR_PREVIEWS.clear());
    let fakeNow = Date.parse('2026-12-12T00:00:00.000Z');
    t.mock.method(Date, 'now', () => fakeNow);

    const preview1 = h.makeInteraction(member, 'cc:auto_roles:color_roles:select:0');
    preview1.values = ['ice'];
    preview1.message = { edit: async () => {} };
    await command.handleSelect(preview1);
    assert.equal(ACTIVE_COLOR_PREVIEWS.has(`${h.guild.id}:${member.id}`), true);

    fakeNow += 15 * 60 * 1000;
    const bob = h.addMember('102', 'bob');
    const preview2 = h.makeInteraction(bob, 'cc:auto_roles:color_roles:select:0');
    preview2.values = ['ice'];
    preview2.message = { edit: async () => {} };
    await command.handleSelect(preview2);

    assert.equal(ACTIVE_COLOR_PREVIEWS.has(`${h.guild.id}:${member.id}`), false);
    assert.equal(ACTIVE_COLOR_PREVIEWS.has(`${h.guild.id}:${bob.id}`), true);
});

test('guild.available === false preserves color roles, raw 50013 during cleanup keeps partial-success feedback, and invalid apply checks guild first', async t => {
    const errors = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));

    const h = createColorHarness(t);
    const alice = h.addMember('101', 'alice');
    await handleAutoRoleButton(h.makeInteraction(alice, 'cc:auto_roles:color_roles:apply:solid:112233:none'), null, h.colorOptions);
    await handleAutoRoleButton(h.makeInteraction(alice, 'cc:auto_roles:color_roles:apply:preset:ice:none'), null, h.colorOptions);
    await handleAutoRoleButton(h.makeInteraction(alice, 'cc:auto_roles:color_roles:apply:solid:112233:none'), null, h.colorOptions);
    const customId = h.store.getCustomRoleId(alice.id);
    const iceId = h.store.getPresetRoleId('ice');

    // Simulate unavailable guild outage.
    h.guild.available = false;
    const lifecycle = new ColorRoleLifecycle({
        client: new EventEmitter(),
        guildId: h.guild.id,
        store: h.store,
        manageableRoleError: async () => null,
        fetchRoster: async () => h.members
    });
    assert.deepEqual(await lifecycle.deleteIfUnused(h.guild, alice.id), { status: 'stopped' });
    await lifecycle.handleRoleDeleted({ id: iceId, guild: h.guild });
    assert.equal(h.store.getCustomRoleId(alice.id), customId);
    assert.equal(h.store.getPresetRoleId('ice'), iceId);
    assert.equal(await syncMemberColorRoleName(alice, alice.user, h.colorOptions), false);

    for (const customIdAction of [
        'cc:auto_roles:color_roles:apply:preset:ice:none',
        'cc:auto_roles:color_roles:apply:solid:445566:none',
        'cc:auto_roles:color_roles:clear'
    ]) {
        const i = h.makeInteraction(alice, customIdAction);
        await handleAutoRoleButton(i, null, h.colorOptions);
        assert.match(i.replies.at(-1)[1].content, /Try again shortly/);
    }
    assert.equal(h.store.getCustomRoleId(alice.id), customId);
    h.guild.available = true;

    // Invalid apply custom ID in foreign guild or DM reports server-only message first.
    for (const badGuild of [null, { id: '999999999999999999' }]) {
        const invalidApply = h.makeInteraction(alice, 'cc:auto_roles:color_roles:apply:solid:invalidhex:none');
        invalidApply.guild = badGuild;
        invalidApply.guildId = badGuild?.id ?? null;
        await handleAutoRoleButton(invalidApply, null, h.colorOptions);
        assert.match(invalidApply.replies.at(-1)[1].content, /only works inside the server/);
    }

    // Raw 50013 during old-role removal or custom-role delete returns partial-success warning without console.error.
    const iceRole = h.roles.get(iceId);
    alice.roles.cache.set(iceId, iceRole);
    const originalRemove = alice.roles.remove;
    alice.roles.remove = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    const presetPartial = h.makeInteraction(alice, 'cc:auto_roles:color_roles:apply:preset:rose:none');
    await handleAutoRoleButton(presetPartial, null, h.colorOptions);
    assert.match(presetPartial.replies.at(-1)[1].content, /You have been assigned the/);
    assert.match(presetPartial.replies.at(-1)[1].content, /previous color role could not be removed/);

    alice.roles.remove = originalRemove;
    const customRole = h.roles.get(customId);
    customRole.delete = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    const clearPartial = h.makeInteraction(alice, 'cc:auto_roles:color_roles:clear');
    await handleAutoRoleButton(clearPartial, null, h.colorOptions);
    assert.match(clearPartial.replies.at(-1)[1].content, /custom role could not be deleted/);
    assert.equal(errors.length, 0);
});
