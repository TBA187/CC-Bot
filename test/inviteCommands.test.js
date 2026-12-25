// Checks /invites: access, options, private panels, forms, live leaderboard buttons, routing and event listeners.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    ButtonStyle, ChannelType, Collection, ComponentType, Events, MessageFlags, ModalSubmitFields, embedLength,
    GuildMemberFlagsBitField, PermissionFlagsBits, UserFlags, UserFlagsBitField
} = require('discord.js');
const InvitesCommand = require('../commands/invites.js');
const { register } = require('../events/invites.js');
const { createInteractionHandler } = require('../app/interactionRouter.js');
const { InviteError } = require('../features/invites/errors.js');
const { formatDt, parseUtcDatetime, utcText } = require('../features/invites/dates.js');
const { LEADERBOARD_FOOTER, LIVE_LEADERBOARD_FOOTER, referralCounts } = require('../features/invites/render.js');
const {
    CASE_REVIEW_PREFIX, LIVE_REFRESH_ID, LIVE_SHOW_MORE_ID, caseReviewComponents, componentCustomIds, liveLeaderboardComponents
} = require('../features/invites/components.js');
const { ENDED_TEXT, PanelSessions, allowed, checkOwnedPanel, parseFormId } = require('../features/invites/panels.js');
const { configEmbed, exclusionModal, settingsModal } = require('../features/invites/configPanel.js');
const { leaderboardSession, renderLeaderboard } = require('../features/invites/leaderboards.js');
const { renderReview, reviewEntries, reviewPage } = require('../features/invites/review.js');
const {
    parseBoardEnd, parseBoardStart, parseExclusionIds, parseInviteRange, parseRequiredRoles
} = require('../features/invites/parsing.js');
const { trackerSettings } = require('../features/invites/risk.js');
const { DiscordEditPacer } = require('../utils/discordEditPacer.js');
const { emptyState } = require('../features/invites/store.js');
const { InviteTracker } = require('../features/invites/tracking.js');

const GUILD_ID = '111';

const ALERT_CHANNEL_ID = '222';

const OWNER_ID = '4242';

const BOT_ID = '999';

const ROLES = Object.freeze({ leader: '5', admin: '1', officer: '2' });

// A recording async stand-in: `calls` keeps the arguments, and the implementation can be replaced.
function stub(implementation = () => undefined) {
    const fn = (...args) => {
        fn.calls.push(args);
        return fn.implementation(...args);
    };
    fn.calls = [];
    fn.implementation = implementation;
    fn.resolves = value => {
        fn.implementation = async () => value;
        return fn;
    };
    fn.rejects = error => {
        fn.implementation = async () => {
            throw error;
        };
        return fn;
    };
    fn.last = () => fn.calls.at(-1);
    return fn;
}

function recordingConsole() {
    return { log: stub(), warn: stub(), error: stub() };
}

function discordError(status, message = 'Discord error') {
    return Object.assign(new Error(message), { status, code: status === 404 ? 10008 : status === 403 ? 50001 : 0 });
}

function notFound(message = 'Unknown Message') {
    return discordError(404, message);
}

function forbidden(message = 'Missing Access') {
    return discordError(403, message);
}

class MemoryInviteStore {
    constructor() {
        this.available = false;
        this.useMysql = false;
        this.pendingMysql = false;
        this.closed = 0;
        this.state = emptyState();
        this.state.history_complete = true;
    }

    async load() {
        return structuredClone(this.state);
    }

    async save(state) {
        this.state = structuredClone(state);
        return structuredClone(state);
    }

    async close() {
        this.closed += 1;
    }
}

let lastJoinTime = 0;

// Returns the current time, always later than the previous call. Join IDs include the join time, so two simulated
// joins at the same millisecond would be treated as one join; waiting keeps every value a real clock reading.
function uniqueNow() {
    let now = Date.now();
    while (now <= lastJoinTime) now = Date.now();
    lastJoinTime = now;
    return new Date(now);
}

function roleCache(...roleIds) {
    return new Collection(roleIds.map(roleId => [String(roleId), { id: String(roleId) }]));
}

function member(userId, guild, { ageDays = 365, joined = null, avatar = true, spammer = false, pending = false } = {}) {
    const now = uniqueNow();
    return {
        id: String(userId), guild, pending, avatar: null,
        joinedAt: joined ?? now,
        roles: { cache: roleCache() },
        flags: new GuildMemberFlagsBitField(0),
        user: {
            id: String(userId), username: `trainer${userId}`, bot: false, avatar: avatar ? 'custom' : null,
            createdAt: new Date(now.getTime() - ageDays * 86_400_000),
            flags: new UserFlagsBitField(spammer ? UserFlags.Spammer : 0)
        }
    };
}

function setRoles(target, ...roleIds) {
    target.roles = { cache: roleCache(...roleIds) };
}

function collectionOf(items, key = item => item.code) {
    return new Collection(items.map(item => [key(item), item]));
}

function liveBoard(tracker) {
    return Object.values(tracker.data.leaderboards)[0];
}

function storedBoard(tracker) {
    return Object.values(tracker.store.state.leaderboards)[0];
}

function guildFixture() {
    const members = new Collection();
    const permissions = { manageGuild: true, viewAuditLog: true };
    const guild = {
        id: GUILD_ID,
        vanityURLCode: null,
        memberCountOverride: null,
        get memberCount() {
            return this.memberCountOverride ?? members.size;
        },
        permissions,
        auditEntries: [],
        members: {
            cache: members,
            me: { permissions: { has: flag => (flag === PermissionFlagsBits.ManageGuild ? permissions.manageGuild
                : flag === PermissionFlagsBits.ViewAuditLog ? permissions.viewAuditLog : false) } },
            fetch: stub(async () => members)
        },
        roles: { cache: new Collection() },
        channels: { cache: new Collection([['333', { id: '333' }]]) },
        invites: { fetch: stub(async () => new Collection()) },
        fetchVanityData: stub(async () => null),
        fetchAuditLogs: stub(async ({ type }) => ({
            entries: new Collection(guild.auditEntries.filter(entry => entry.action === type).map(entry => [entry.id, entry]))
        }))
    };
    guild.setInvites = list => guild.invites.fetch.resolves(collectionOf(list));
    guild.addMember = target => {
        members.set(target.id, target);
        return target;
    };
    guild.addRole = (id, name = `Role ${id}`) => {
        const role = { id: String(id), name };
        guild.roles.cache.set(role.id, role);
        return role;
    };
    return guild;
}

function trackerFixture({ consoleObject = recordingConsole() } = {}) {
    const guild = guildFixture();
    const client = {
        user: { id: BOT_ID },
        guilds: { cache: new Collection([[GUILD_ID, guild]]) },
        channels: { cache: new Collection(), fetch: stub(async () => null) }
    };
    const tracker = new InviteTracker({
        client, guildId: GUILD_ID, alertChannelId: ALERT_CHANNEL_ID, alertUserId: OWNER_ID, consoleObject,
        alertPacer: new DiscordEditPacer({ routeDelayMs: 0, sameMessageDelayMs: 0 })
    });
    tracker.store = new MemoryInviteStore();
    tracker.data = structuredClone(tracker.store.state);
    tracker.ready = true;
    tracker.initialized = true;
    tracker.needBaseline = false;
    tracker.data.snapshot_at = new Date(Date.now() - 10_000).toISOString();
    tracker.data.settings = {};
    return { tracker, client, guild, console: consoleObject };
}

// Records a matched referral for `userId`, credited to `owner`, as the tracker would after attribution.
function addReferral(tracker, guild, userId, { owner = 900, ...options } = {}) {
    const target = guild.addMember(member(userId, guild, options));
    tracker.join(target, new Date().toISOString());
    const record = tracker.data.sessions[tracker.data.members[String(userId)].current_session];
    Object.assign(record, { attribution: 'matched', inviter_id: String(owner), invite_code: 'abc' });
    // A recorded referral is always saved, which tells live boards that their totals may have changed.
    tracker.revision += 1;
    return record;
}

function messageFixture({ id = '555', channel = null } = {}) {
    return { id, channel, channelId: channel?.id, content: '', embeds: [], components: [], author: { id: BOT_ID },
        edit: stub(async () => undefined), delete: stub(async () => undefined) };
}

// A text channel whose single message is returned by fetches and sends; `history` lists earlier bot messages.
function channelFixture(guild, { id = ALERT_CHANNEL_ID, messageId = '555' } = {}) {
    const channel = { id, guild, guildId: guild.id, name: null, history: [] };
    const message = messageFixture({ id: messageId, channel });
    channel.send = stub(async () => message);
    channel.fetchMessage = stub(async () => message);
    channel.messages = {
        fetch: (query) => (typeof query === 'string' ? channel.fetchMessage(query)
            : Promise.resolve(new Collection(channel.history.map(item => [item.id, item]))))
    };
    return { channel, message };
}

// Makes every channel lookup return this channel, as the tests of one live board expect.
function useChannel(client, channel) {
    client.channels.cache = { get: () => channel };
}

const { admin: ADMIN, officer: OFFICER, leader: LEADER } = ROLES;
// A role without staff access, such as a member role.
const TRAINEE = '3';
const COMPETITION_ROLE = '100000000000000001';
const OTHER_ROLE = '100000000000000002';
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const KINDS = Object.freeze({ [ComponentType.Button]: 'button', [ComponentType.StringSelect]: 'string',
    [ComponentType.UserSelect]: 'user', [ComponentType.RoleSelect]: 'role' });

function baseInteraction({ role = null, userId = '777', guildId = GUILD_ID, channel = null, message = null } = {}) {
    const roleIds = role === null ? [] : [String(role)];
    const interaction = {
        id: '1', guildId, user: { id: String(userId) }, channel, channelId: channel?.id ?? null, message,
        member: { id: String(userId), roles: { cache: new Collection(roleIds.map(id => [id, { id }])) } },
        deferred: false, replied: false,
        isAutocomplete: () => false, isChatInputCommand: () => false, isCommand: () => false, isButton: () => false,
        isStringSelectMenu: () => false, isUserSelectMenu: () => false, isChannelSelectMenu: () => false,
        isRoleSelectMenu: () => false, isModalSubmit: () => false, isMessageContextMenuCommand: () => false,
        reply: stub(async () => {
            interaction.replied = true;
        }),
        deferReply: stub(async () => {
            interaction.deferred = true;
        }),
        deferUpdate: stub(async () => {
            interaction.deferred = true;
        }),
        editReply: stub(async () => undefined),
        followUp: stub(async () => undefined),
        showModal: stub(async () => {
            interaction.replied = true;
        }),
        respond: stub(async () => undefined)
    };
    return interaction;
}

function slash(subcommand, { strings = {}, user = null, member: target = user, channelOption = null, ...options } = {}) {
    const interaction = baseInteraction(options);
    Object.assign(interaction, {
        commandName: 'invites', isChatInputCommand: () => true, isCommand: () => true,
        options: {
            getSubcommand: () => subcommand,
            getString: name => strings[name] ?? null,
            getUser: name => (name === 'member' ? user : null),
            getMember: name => (name === 'member' ? target : null),
            getChannel: name => (name === 'channel' ? channelOption : null)
        }
    });
    return interaction;
}

function autocomplete(value, options = {}) {
    const interaction = baseInteraction(options);
    Object.assign(interaction, { commandName: 'invites', isAutocomplete: () => true, options: {
        getSubcommand: () => 'perm', getFocused: () => ({ name: 'board', value }) } });
    return interaction;
}

function componentInteraction(customId, { kind = 'button', values, fields, ...options } = {}) {
    const interaction = baseInteraction(options);
    Object.assign(interaction, {
        customId, values, fields,
        isButton: () => kind === 'button', isStringSelectMenu: () => kind === 'string', isUserSelectMenu: () => kind === 'user',
        isRoleSelectMenu: () => kind === 'role', isModalSubmit: () => kind === 'modal'
    });
    return interaction;
}

// The fields Discord submits for a modal: every input inside its labels, with typed values or the prefilled ones.
function submittedFields(modalJson, values = {}) {
    const components = modalJson.components.filter(item => item.type === ComponentType.Label).map(label => {
        const input = label.component;
        if (input.type === ComponentType.TextInput) {
            return { type: label.type, component: { type: input.type, customId: input.custom_id,
                value: String(values[input.custom_id] ?? input.value ?? '') } };
        }
        const ids = (values[input.custom_id] ?? []).map(String);
        return { type: label.type, component: { type: input.type, customId: input.custom_id, values: ids,
            users: new Collection(ids.map(id => [id, { id }])) } };
    });
    return new ModalSubmitFields(components);
}

const lastEdit = interaction => interaction.editReply.last()?.[0];
const lastFollowUp = interaction => interaction.followUp.last()?.[0];
const lastReply = interaction => interaction.reply.last()?.[0];
const rowsOf = payload => (payload?.components ?? []).map(row => (typeof row.toJSON === 'function' ? row.toJSON() : row));
const controlsOf = payload => rowsOf(payload).flatMap(row => row.components);
const control = (payload, action) => controlsOf(payload).find(item => item.custom_id?.endsWith(`:${action}`)) ?? null;
const controlByLabel = (payload, label) => controlsOf(payload).find(item => item.label === label) ?? null;
const field = (embed, name) => embed.data.fields?.find(item => item.name === name)?.value;
const fieldStarting = (embed, prefix) => embed.data.fields?.find(item => item.name.startsWith(prefix));
const selectedMode = payload => control(payload, 'mode')?.options?.find(option => option.default)?.value;
const hasHistory = tracker => Object.hasOwn(tracker.data, 'configuration_history');

// Follows one private panel: the latest screen it shows, and the controls and forms used on it.
class Driver {
    constructor(command, payload = null) {
        this.command = command;
        this.payload = payload;
        this.token = null;
    }

    async run(interaction) {
        const before = new Set(this.command.sessions.sessions.keys());
        await this.command.execute(interaction);
        this.token = [...this.command.sessions.sessions.keys()].find(token => !before.has(token)) ?? null;
        this.payload = lastEdit(interaction) ?? null;
        return interaction;
    }

    get session() {
        const id = controlsOf(this.payload).map(item => item.custom_id).find(value => value?.startsWith('invites:p:'));
        const token = this.token ?? id?.split(':')[3] ?? null;
        return token ? this.command.sessions.get(token) : null;
    }

    get embed() {
        return this.payload?.embeds?.[0] ?? null;
    }

    async use(action, { values, ...options } = {}) {
        const item = control(this.payload, action);
        assert.ok(item, `The panel has no ${action} control.`);
        const click = componentInteraction(item.custom_id, { kind: KINDS[item.type], values, ...options });
        await (item.type === ComponentType.Button ? this.command.handleButton(click) : this.command.handleSelect(click));
        this.payload = lastEdit(click) ?? this.payload;
        return click;
    }

    async submit(modal, values = {}, options = {}) {
        const json = modal.toJSON();
        const click = componentInteraction(json.custom_id, { kind: 'modal', fields: submittedFields(json, values), ...options });
        await this.command.handleModal(click);
        this.payload = lastEdit(click) ?? this.payload;
        return click;
    }
}

function setup() {
    const fixture = trackerFixture();
    const command = new InvitesCommand({
        client: fixture.client, invites: { tracker: fixture.tracker }, guildId: GUILD_ID, leaderRoleID: LEADER,
        adminRoleID: ADMIN, officerRoleID: OFFICER, logChannelID: ALERT_CHANNEL_ID
    });
    return { ...fixture, command, context: command.context };
}

function boardSetup() {
    const fixture = setup();
    const { channel, message } = channelFixture(fixture.guild);
    useChannel(fixture.client, channel);
    return { ...fixture, channel, message };
}

function boardListing(context, state) {
    return configEmbed(context, state).data.fields
        .filter(item => item.name.startsWith('Live leaderboards') || item.name === '\u200b').map(item => item.value).join('');
}

async function runCommand(command, interaction) {
    await command.execute(interaction);
    return interaction;
}

function rejectsWith(work, pattern, label) {
    assert.throws(work, error => error instanceof InviteError && pattern.test(error.message), label);
}

// Two inviters, of whom only 900 holds the competition role.
function addCompetitors({ tracker, guild }) {
    guild.addRole(COMPETITION_ROLE, 'Contributor');
    guild.addRole(OTHER_ROLE, 'Service Elite Provider');
    const holder = guild.addMember(member(900, guild));
    const outsider = guild.addMember(member(901, guild));
    setRoles(holder, COMPETITION_ROLE);
    addReferral(tracker, guild, 10, { owner: 900 });
    addReferral(tracker, guild, 11, { owner: 901 });
    return { holder, outsider };
}

test('one command group holds rank, leaderboard, review, config and perm and is limited to servers', () => {
    const json = new InvitesCommand({}).data.toJSON();
    assert.equal(json.name, 'invites');
    assert.deepEqual(json.options.map(option => option.name).sort(), ['config', 'leaderboard', 'perm', 'rank', 'review']);
    assert.ok(json.options.every(option => option.type === 1));
    assert.equal(json.dm_permission, false);
});

test('access separates members, other roles, Officers, Admins and the guild leader', () => {
    const { access } = setup().context;
    assert.equal(allowed(access, baseInteraction()), true);
    assert.equal(allowed(access, baseInteraction({ role: TRAINEE }), { staff: true }), false);
    assert.equal(allowed(access, baseInteraction({ role: OFFICER }), { staff: true }), true);
    assert.equal(allowed(access, baseInteraction({ role: OFFICER }), { admin: true }), false);
    assert.equal(allowed(access, baseInteraction({ role: ADMIN }), { admin: true }), true);
    assert.equal(allowed(access, baseInteraction({ role: LEADER }), { admin: true }), true);
    assert.equal(allowed(access, baseInteraction({ role: LEADER }), { staff: true }), true);
    assert.equal(allowed(access, baseInteraction({ role: ADMIN, guildId: '222' }), { admin: true }), false);
    assert.equal(allowed(access, { ...baseInteraction(), member: null }), false);
});

test('the guild leader can use the Admin and staff commands, and other roles cannot', async () => {
    const f = boardSetup();
    for (const subcommand of ['config', 'review']) {
        const interaction = await runCommand(f.command, slash(subcommand, { role: LEADER }));
        assert.equal(interaction.reply.calls.length, 0, subcommand);
        assert.equal(interaction.deferReply.calls.length, 1, subcommand);
    }
    await runCommand(f.command, slash('perm', { role: LEADER, channel: f.channel }));
    assert.equal(f.channel.send.calls.length, 1);
    for (const subcommand of ['review', 'config', 'perm']) {
        const refused = await runCommand(f.command, slash(subcommand, { role: TRAINEE, channel: f.channel }));
        assert.equal(refused.reply.calls.length, 1, subcommand);
        assert.equal(lastReply(refused).flags, MessageFlags.Ephemeral);
        assert.equal(refused.deferReply.calls.length, 0, subcommand);
    }
    assert.equal(f.channel.send.calls.length, 1);
});

test('rank is private and disables mentions', async () => {
    const f = setup();
    addReferral(f.tracker, f.guild, 123);
    const interaction = await runCommand(f.command, slash('rank', { userId: '900' }));
    assert.equal(interaction.deferReply.calls[0][0].flags, MessageFlags.Ephemeral);
    const payload = lastEdit(interaction);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    assert.ok(payload.embeds[0].data.description.includes('regular'));
});

test('rank still shows the normal credit of a member hidden from leaderboards', async () => {
    const f = setup();
    addReferral(f.tracker, f.guild, 123);
    f.tracker.data.settings.excluded_members = ['900'];
    const { description } = lastEdit(await runCommand(f.command, slash('rank', { userId: '900' }))).embeds[0].data;
    assert.ok(description.includes('<@900>'));
    assert.ok(description.includes('**1 invite.**'));
    assert.ok(description.includes('0 fake'));
});

test('rank asks for the member picker when the selected user is not in the server', async () => {
    const f = setup();
    const interaction = await runCommand(f.command, slash('rank', { user: { id: '123' }, member: null }));
    assert.equal(interaction.reply.calls.length, 1);
    assert.ok(lastReply(interaction).content.includes('member picker'));
    assert.equal(lastReply(interaction).flags, MessageFlags.Ephemeral);
    assert.equal(interaction.deferReply.calls.length, 0);
});

test('a filtered leaderboard pages only the visible rows', () => {
    const f = setup();
    for (let index = 0; index < 21; index++) addReferral(f.tracker, f.guild, 5000 + index, { owner: 9000 + index });
    f.tracker.data.settings.excluded_members = ['9000'];
    const session = leaderboardSession(f.context, '777', null, null, new Date());
    session.page = 1;
    const first = renderLeaderboard(f.context, session, f.tracker.data);
    assert.equal(session.page, 0);
    assert.deepEqual(first.components, []);
    assert.ok(!first.embeds[0].data.description.includes('<@9000>'));
    assert.ok(first.embeds[0].data.description.includes('**20.**'));
    addReferral(f.tracker, f.guild, 6000, { owner: 9999 });
    const buttons = controlsOf(renderLeaderboard(f.context, session, f.tracker.data));
    assert.deepEqual(buttons.map(item => [item.label, item.emoji?.name]), [['Previous', '◀️'], ['Next', '▶️']]);
    assert.equal(buttons[0].disabled, true);
    assert.equal(buttons[1].disabled, false);
});

test('review refuses ordinary members before reading invite data', async () => {
    const f = setup();
    f.tracker.read = stub(async () => f.tracker.data);
    const interaction = await runCommand(f.command, slash('review'));
    assert.equal(interaction.reply.calls.length, 1);
    assert.equal(lastReply(interaction).flags, MessageFlags.Ephemeral);
    assert.equal(interaction.deferReply.calls.length, 0);
    assert.equal(f.tracker.read.calls.length, 0);
});

test('review opens the cases needing review for staff, privately', async () => {
    const f = setup();
    const driver = new Driver(f.command);
    const interaction = await driver.run(slash('review', { role: OFFICER }));
    assert.equal(interaction.deferReply.calls[0][0].flags, MessageFlags.Ephemeral);
    assert.equal(driver.session.kind, 'review');
    assert.equal(driver.session.mode, 'suspicious');
    assert.equal(selectedMode(driver.payload), 'suspicious');
});

test('reviewing a member opens their join history, also after they left the server', async () => {
    const f = setup();
    const driver = new Driver(f.command);
    await driver.run(slash('review', { role: OFFICER, user: { id: '123' }, member: null }));
    assert.equal(driver.session.mode, 'history');
    assert.equal(selectedMode(driver.payload), 'history');
});

test('config and perm are for Admins only', async () => {
    for (const subcommand of ['config', 'perm']) {
        const f = setup();
        const interaction = await runCommand(f.command, slash(subcommand, { role: OFFICER }));
        assert.equal(interaction.reply.calls.length, 1, subcommand);
        assert.equal(interaction.deferReply.calls.length, 0, subcommand);
    }
});

test('an Admin perm posts the live board and returns its link privately', async () => {
    const f = setup();
    const { channel } = channelFixture(f.guild);
    const interaction = await runCommand(f.command, slash('perm', { role: ADMIN, channel }));
    assert.equal(channel.send.calls.length, 1);
    assert.equal(interaction.deferReply.calls[0][0].flags, MessageFlags.Ephemeral);
    assert.ok(lastEdit(interaction).content.includes('/111/222/555'));
    assert.deepEqual(lastEdit(interaction).allowedMentions, { parse: [] });
});

test('perm names the missing permissions, and the board appears once they are there', async () => {
    const f = boardSetup();
    const { implementation } = f.channel.send;
    f.channel.send.rejects(forbidden('Missing Permissions'));
    const interaction = await runCommand(f.command, slash('perm', { role: ADMIN, channel: f.channel }));
    const { content } = lastEdit(interaction);
    for (const text of ['<#222>', 'Send Messages, Embed Links', '/invites config']) assert.ok(content.includes(text), text);
    const [waiting] = f.tracker.liveLeaderboards();
    await assert.rejects(f.tracker.updateLeaderboard(waiting.publication_id), /Send Messages, Embed Links/);
    assert.equal(waiting.message_id, null);
    f.channel.send.implementation = implementation;
    await f.tracker.refreshLeaderboard();
    assert.deepEqual(f.tracker.liveLeaderboards().map(board => board.message_id), ['555']);
});

test('perm in another channel posts another board', async () => {
    const f = boardSetup();
    await f.tracker.publishLeaderboard(f.channel, '777');
    const { channel: other } = channelFixture(f.guild, { id: '333', messageId: '666' });
    const interaction = await runCommand(f.command, slash('perm', { role: ADMIN, channel: other }));
    assert.equal(other.send.calls.length, 1);
    const { content } = lastEdit(interaction);
    for (const text of ['Live leaderboard ready', 'All Time', '/111/333/666']) assert.ok(content.includes(text), text);
    assert.equal(Object.keys(f.tracker.data.leaderboards).length, 2);
});

test('perm reads a channel option that Discord sent without the cached channel', async () => {
    const f = setup();
    const { channel: other } = channelFixture(f.guild, { id: '333', messageId: '666' });
    f.client.channels.cache = new Collection([['333', other]]);
    const interaction = await runCommand(f.command, slash('perm', { role: ADMIN, channelOption: { id: '333' } }));
    assert.equal(other.send.calls.length, 1);
    assert.ok(lastEdit(interaction).content.includes('/111/333/666'));
});

test('the perm board option updates the selected board and its start time', async () => {
    const f = boardSetup();
    f.channel.name = 'invites';
    const board = await f.tracker.publishLeaderboard(f.channel, '777');
    const interaction = await runCommand(f.command, slash('perm', { role: ADMIN, channel: f.channel,
        strings: { start_time: '7 Days', board: board.publication_id } }));
    const { content } = lastEdit(interaction);
    for (const text of ['Live leaderboard updated (', '#invites — Since ', '/111/222/555']) assert.ok(content.includes(text), text);
    const start = parseUtcDatetime(liveBoard(f.tracker).since);
    assert.ok(Math.abs(Date.now() - start.getTime() - 7 * DAY) < MINUTE);
    assert.equal(f.channel.send.calls.length, 1);
    const search = autocomplete('INVITES', { role: ADMIN });
    await f.command.handleAutocomplete(search);
    const [choices] = search.respond.last();
    assert.deepEqual(choices.map(choice => choice.value), [board.publication_id]);
    assert.equal(choices[0].name, `#invites — Since ${utcText(start)} · updates continuously`);
    const officer = autocomplete('', { role: OFFICER });
    await f.command.handleAutocomplete(officer);
    assert.deepEqual(officer.respond.last()[0], []);
});

test('a board start accepts a time ago, a UTC time, now or all time', () => {
    const now = new Date(Date.UTC(2026, 10, 25, 12));
    const expected = Date.UTC(2026, 10, 20, 18);
    const cases = [
        ['7 Days', now - 7 * DAY], ['12h', now - 12 * HOUR], ['2 weeks ago', now - 14 * DAY], ['30m', now - 30 * MINUTE],
        ['5m', now - 5 * MINUTE], ['5mo', Date.UTC(2026, 5, 25, 12)], ['1mo', Date.UTC(2026, 9, 25, 12)],
        ['1y', Date.UTC(2025, 10, 25, 12)], ['2026-11-20 18:00', expected], ['2026-11-20T18:00:00Z', expected],
        ['2026-11-20 18:00 UTC', expected], ['2026-11-20T20:00+02:00', expected], ['2026-11-5', Date.UTC(2026, 10, 5)],
        ['all', null], [' All Time ', null], ['now', now.getTime()], [' Now ', now.getTime()]
    ];
    for (const [value, start] of cases) assert.equal(parseBoardStart(value, { now })?.getTime() ?? null, start, value);
    for (const [value, error] of [['tomorrow', /past time like `30m`/], ['2026-12-01', /in the past/], ['0 days', /more than zero/]]) {
        rejectsWith(() => parseBoardStart(value, { now }), error, value);
    }
});

test('a board end accepts a time from now, a UTC time or never', () => {
    const now = new Date(Date.UTC(2026, 10, 25, 12));
    const expected = Date.UTC(2026, 11, 1, 18);
    const cases = [
        ['7d', now.getTime() + 7 * DAY], ['in 2 weeks', now.getTime() + 14 * DAY], ['5m', now.getTime() + 5 * MINUTE],
        ['5mo', Date.UTC(2027, 3, 25, 12)], ['1mo', Date.UTC(2026, 11, 25, 12)], ['2026-12-01 18:00', expected],
        ['2026-12-01 18:00 UTC', expected], ['2026-12-5', Date.UTC(2026, 11, 5)], ['2026-12-1 18:00 UTC', expected],
        ['2026-12-01T20:00+02:00', expected], ['never', null], [' None ', null]
    ];
    for (const [value, end] of cases) assert.equal(parseBoardEnd(value, { now })?.getTime() ?? null, end, value);
    for (const [value, error] of [['soon', /time from now like `12h`/], ['2026-11-20 18:00', /in the future/], ['0h', /more than zero/]]) {
        rejectsWith(() => parseBoardEnd(value, { now }), error, value);
    }
});

test('a perm end time is saved, confirmed and shown as a date range in the configuration', async () => {
    const f = boardSetup();
    f.channel.name = 'invites';
    const interaction = await runCommand(f.command, slash('perm', { role: ADMIN, channel: f.channel,
        strings: { start_time: '7d', end_time: '2w' } }));
    const board = liveBoard(f.tracker);
    const start = parseUtcDatetime(board.since), end = parseUtcDatetime(board.until);
    assert.ok(Math.abs(end.getTime() - Date.now() - 14 * DAY) < MINUTE);
    assert.ok(lastEdit(interaction).content.includes(`\n- It ends automatically ${formatDt(end, 'f')} (${formatDt(end, 'R')}) `
        + 'and then shows its final standings'));
    const live = f.channel.send.last()[0].embeds[0];
    assert.equal(live.data.title, undefined);
    assert.ok(live.data.description.startsWith(
        `### Crow Control Invites Leaderboard\u2002∙\u2002${formatDt(start, 'd')} — ${formatDt(end, 'd')}\n`));
    assert.ok(!live.data.description.includes('### Rankings'));
    let listing = boardListing(f.context, f.tracker.data);
    assert.ok(listing.includes(`  - **Date range:** ${formatDt(start, 'f')} to ${formatDt(end, 'f')} (ends ${formatDt(end, 'R')})`));
    const startText = utcText(start), endText = utcText(end);
    assert.ok(listing.includes(`- **\\#invites — Since \`${startText}\` until \`${endText}\`**\n`
        + '  - **Live Leaderboard:** https://discord.com/channels/111/222/555\n  - **Date range:** '));
    assert.ok(!listing.includes('update continuously'));
    const search = autocomplete('', { role: ADMIN });
    await f.command.handleAutocomplete(search);
    assert.deepEqual(search.respond.last()[0].map(choice => choice.name), [`#invites — Since ${startText} until ${endText}`]);
    const never = await runCommand(f.command, slash('perm', { role: ADMIN, channel: f.channel,
        strings: { end_time: 'never', board: board.publication_id } }));
    assert.equal(liveBoard(f.tracker).until, null);
    assert.equal(liveBoard(f.tracker).since, board.since);
    listing = boardListing(f.context, f.tracker.data);
    assert.ok(!listing.includes('Date range'));
    assert.ok(!lastEdit(never).content.includes('ends automatically'));
});

test('perm without a board never changes an existing board in the channel', async () => {
    const f = boardSetup();
    addReferral(f.tracker, f.guild, 123, { joined: new Date(Date.now() - 30 * DAY) });
    const existing = await f.tracker.publishLeaderboard(f.channel, '777');
    f.channel.send.resolves(messageFixture({ id: '556', channel: f.channel }));
    const interaction = await runCommand(f.command, slash('perm', { role: ADMIN, channel: f.channel, strings: { end_time: '20s' } }));
    const boards = () => f.tracker.data.leaderboards;
    assert.equal(Object.keys(boards()).length, 2);
    assert.equal(boards()[existing.publication_id].until, null);
    assert.equal(boards()[existing.publication_id].message_id, '555');
    assert.equal(f.channel.send.calls.length, 2);
    assert.ok(lastEdit(interaction).content.includes('/111/222/556'));
    const created = Object.values(boards()).find(item => item.message_id === '556');
    const cutoff = formatDt(parseUtcDatetime(created.until), 's');
    const embed = f.channel.send.last()[0].embeds[0];
    assert.equal(embed.data.description.split('\n')[0], `### Crow Control Invites Leaderboard\u2002∙\u2002Until ${cutoff}`);
    assert.ok(embed.data.description.includes('<@900>'));
    const end = new Date(Date.now() + 30 * DAY).toISOString();
    await runCommand(f.command, slash('perm', { role: ADMIN, channel: f.channel, strings: { end_time: end } }));
    await runCommand(f.command, slash('perm', { role: ADMIN, channel: f.channel, strings: { end_time: end } }));
    assert.equal(Object.keys(boards()).length, 3);
});

test('perm refuses to move a selected board to another channel', async () => {
    const f = boardSetup();
    const board = await f.tracker.publishLeaderboard(f.channel, '777');
    const other = { id: '333', guild: f.guild, guildId: f.guild.id, send: stub() };
    const interaction = await runCommand(f.command, slash('perm', { role: ADMIN, channelOption: other,
        strings: { board: board.publication_id } }));
    assert.match(lastEdit(interaction).content, /cannot move/);
    assert.equal(other.send.calls.length, 0);
});

test('a perm description and required roles limit who the board shows', async () => {
    const f = boardSetup();
    addCompetitors(f);
    const interaction = await runCommand(f.command, slash('perm', { role: ADMIN, channel: f.channel,
        strings: { description: 'Tag competition', required_roles: `<@&${COMPETITION_ROLE}>` } }));
    const embed = f.channel.send.last()[0].embeds[0];
    assert.equal(embed.data.title, undefined);
    assert.ok(embed.data.description.startsWith('### Crow Control Invites Leaderboard\nTag competition\n### Rankings\n**1.** 🥇 <@900>'));
    assert.ok(!embed.data.description.includes('<@901>'));
    assert.ok(lastEdit(interaction).content.includes(`any of these roles: <@&${COMPETITION_ROLE}>`));
    const listing = boardListing(f.context, f.tracker.data);
    assert.ok(listing.includes(`  - **Required roles:** <@&${COMPETITION_ROLE}>`));
    assert.ok(!listing.includes('Tag competition'));
    const search = autocomplete('', { role: ADMIN });
    await f.command.handleAutocomplete(search);
    assert.ok(search.respond.last()[0][0].name.includes(' · @Contributor'));
    // Invites are still counted for members the board does not show.
    assert.equal(referralCounts(f.tracker.data, 901).regular, 1);
});

test('a live board follows role changes', async () => {
    const f = boardSetup();
    const { holder, outsider } = addCompetitors(f);
    await f.tracker.publishLeaderboard(f.channel, '777', { requiredRoles: [COMPETITION_ROLE] });
    const redraw = async target => {
        f.tracker.enqueue('update', target);
        await f.tracker.step();
        f.tracker.boardRetry.clear();
        await f.tracker.refreshLeaderboard();
        return f.message.edit.last()[0].embeds[0].data.description;
    };
    setRoles(holder);
    assert.ok((await redraw(holder)).includes('No leaderboard data yet'));
    setRoles(outsider, COMPETITION_ROLE);
    const description = await redraw(outsider);
    assert.ok(description.includes('<@901>'));
    assert.ok(!description.includes('<@900>'));
});

test('perm without options adds no board settings', async () => {
    const f = boardSetup();
    addCompetitors(f);
    const interaction = await runCommand(f.command, slash('perm', { role: ADMIN, channel: f.channel }));
    const { description } = f.channel.send.last()[0].embeds[0].data;
    assert.ok(description.includes('<@900>'));
    assert.ok(description.includes('<@901>'));
    assert.ok(!boardListing(f.context, f.tracker.data).includes('Required roles'));
    assert.ok(!lastEdit(interaction).content.includes('any of these roles'));
});

test('perm changes board settings only when their options are given', async () => {
    const f = boardSetup();
    addCompetitors(f);
    const board = await f.tracker.publishLeaderboard(f.channel, '777', { description: 'Tag competition',
        requiredRoles: [COMPETITION_ROLE] });
    await runCommand(f.command, slash('perm', { role: ADMIN, strings: { board: board.publication_id } }));
    assert.equal(liveBoard(f.tracker).description, 'Tag competition');
    assert.deepEqual(liveBoard(f.tracker).required_roles, [COMPETITION_ROLE]);
    await runCommand(f.command, slash('perm', { role: ADMIN,
        strings: { board: board.publication_id, description: 'none', required_roles: 'all' } }));
    assert.equal(liveBoard(f.tracker).description, null);
    assert.equal(liveBoard(f.tracker).required_roles, null);
    assert.ok(f.message.edit.last()[0].embeds[0].data.description.includes('<@901>'));
});

test('boards with different settings are kept apart', async () => {
    const f = boardSetup();
    const first = await f.tracker.publishLeaderboard(f.channel, '777');
    const limited = await f.tracker.publishLeaderboard(f.channel, '777', { requiredRoles: ['1', '2'] });
    const again = await f.tracker.publishLeaderboard(f.channel, '777', { requiredRoles: ['2', '1'] });
    assert.notEqual(first.publication_id, limited.publication_id);
    assert.equal(again.publication_id, limited.publication_id);
});

test('an ended board waits for the member list and keeps its settings', async () => {
    const f = boardSetup();
    addCompetitors(f);
    await f.tracker.publishLeaderboard(f.channel, '777', { description: 'Tag competition', requiredRoles: [COMPETITION_ROLE],
        until: new Date(Date.now() + DAY) });
    // The end falls after both joins, and the clock moves past it before the board is checked.
    liveBoard(f.tracker).until = uniqueNow().toISOString();
    uniqueNow();
    f.tracker.boardRetry.clear();
    f.tracker.gatewayDisconnected();
    await f.tracker.refreshLeaderboard();
    assert.equal(f.message.edit.calls.length, 0);
    assert.ok(Object.keys(f.tracker.data.leaderboards).length);
    f.tracker.gatewaySuspended = false;
    f.guild.memberCountOverride = f.guild.members.cache.size + 1;
    const fetches = f.guild.members.fetch.calls.length;
    await f.tracker.refreshLeaderboard();
    assert.equal(f.guild.members.fetch.calls.length, fetches + 1);
    const final = f.message.edit.last()[0].embeds[0];
    assert.equal(final.data.title, undefined);
    const { description } = final.data;
    assert.ok(description.startsWith('### Crow Control Invites Leaderboard\u2002∙\u2002Until <t:'));
    assert.ok(description.includes('>\nTag competition\n### Final Rankings\n'));
    assert.ok(!description.includes('This leaderboard displays'));
    assert.ok(!description.includes('no longer being updated'));
    assert.ok(description.includes('<@900>'));
    assert.ok(!description.includes('<@901>'));
    assert.deepEqual(f.tracker.data.leaderboards, {});
});

test('required roles are read from mentions, IDs or names', () => {
    const f = setup();
    addCompetitors(f);
    const [first, second] = [COMPETITION_ROLE, OTHER_ROLE];
    for (const entry of [`<@&${first}> <@&${second}>`, `<@&${first}><@&${second}>`, `${first}, ${second}`,
        '@contributor @Service Elite Provider', `<@&${first}>, Service Elite Provider, <@&${first}>`]) {
        assert.deepEqual(parseRequiredRoles(entry, f.guild), [first, second], entry);
    }
    for (const entry of ['all', '@everyone', 'All']) assert.deepEqual(parseRequiredRoles(entry, f.guild), [], entry);
    for (const entry of ['Unknown role', '<@&100000000000000999>', '<@123456789012345678>', ',', '']) {
        assert.throws(() => parseRequiredRoles(entry, f.guild), InviteError, entry);
    }
});

test('the configuration continues a long board list in another field', async () => {
    const f = boardSetup();
    const roles = Array.from({ length: 10 }, (_, number) => String(100000000000000100n + BigInt(number)));
    for (const role of roles) f.guild.addRole(role, `Role ${role.slice(-2)}`);
    for (let number = 0; number < 3; number++) {
        await f.tracker.publishLeaderboard(f.channel, '777', { description: `Board ${number} ${'x'.repeat(200)}`, requiredRoles: roles });
    }
    const embed = configEmbed(f.context, f.tracker.data);
    const listing = boardListing(f.context, f.tracker.data);
    assert.equal(listing.split('**Required roles:**').length - 1, 3);
    assert.ok(embed.data.fields.every(item => item.value.length <= 1024));
    assert.ok(embedLength(embed.data) <= 6000);
    assert.ok(listing.includes('Unregister live board'));
});

test('the configuration removes a deleted board instead of showing a stale link', async () => {
    const f = boardSetup();
    await f.tracker.publishLeaderboard(f.channel, '777');
    f.channel.fetchMessage.rejects(notFound());
    const driver = new Driver(f.command);
    await driver.run(slash('config', { role: ADMIN }));
    const boards = fieldStarting(driver.embed, 'Live leaderboards');
    assert.ok(boards.name.endsWith('(0/3)'));
    assert.ok(!boards.value.includes('discord.com/channels'));
    assert.equal(controlByLabel(driver.payload, 'Unregister live board').disabled, true);
});

test('the configuration keeps Unregister when Discord permissions prevent checking a board', async () => {
    const f = boardSetup();
    await f.tracker.publishLeaderboard(f.channel, '777');
    f.channel.fetchMessage.rejects(forbidden());
    const driver = new Driver(f.command);
    await driver.run(slash('config', { role: ADMIN }));
    assert.equal(controlByLabel(driver.payload, 'Unregister live board').disabled, false);
    assert.ok(fieldStarting(driver.embed, 'Live leaderboards').value.includes('permissions'));
    assert.ok(Object.keys(f.tracker.data.leaderboards).length);
});

test('leaderboard access is checked before the times are read', async () => {
    const f = setup();
    f.tracker.data.settings.leaderboard_public = false;
    const interaction = await runCommand(f.command, slash('leaderboard', { strings: { start_time: 'invalid' } }));
    assert.ok(lastEdit(interaction).content.includes('limited to staff'));
});

test('the invite range accepts past durations and UTC date and time bounds', () => {
    const now = new Date(Date.UTC(2026, 2, 31, 12));
    const at = value => (value === null ? null : value.getTime());
    const range = (start, end) => parseInviteRange(start, end, { now }).map(at);
    for (const [start, end] of [[null, null], ['', ''], ['   ', '   '], ['all', 'now'], [' All Time ', ' Now '], ['alltime', null]]) {
        assert.deepEqual(range(start, end), [null, null], `${start} ${end}`);
    }
    const ago = ms => now.getTime() - ms;
    const lastMonth = Date.UTC(2026, 1, 28, 12), lastYear = Date.UTC(2025, 2, 31, 12);
    for (const [value, expected] of [
        ['1m', ago(MINUTE)], ['30m', ago(30 * MINUTE)], ['1h', ago(HOUR)], ['12h', ago(12 * HOUR)], ['1d', ago(DAY)],
        ['7d', ago(7 * DAY)], ['1w', ago(7 * DAY)], ['2w', ago(14 * DAY)], ['1mo', lastMonth],
        ['3mo', Date.UTC(2025, 11, 31, 12)], ['1y', lastYear], ['1d 12h', ago(36 * HOUR)], ['1.5h', ago(90 * MINUTE)],
        ['7 days', ago(7 * DAY)], ['last 7d', ago(7 * DAY)], ['past 2w', ago(14 * DAY)], ['7 days ago', ago(7 * DAY)],
        ['week', ago(7 * DAY)], ['month', lastMonth], ['last month', lastMonth], ['day', ago(DAY)], ['year', lastYear]
    ]) {
        assert.deepEqual(range(value, null), [expected, null], value);
        assert.deepEqual(range(null, value), [null, expected], value);
    }
    const expected = Date.UTC(2026, 2, 20, 18), midnight = Date.UTC(2026, 2, 5);
    for (const [value, parsed] of [['2026-03-20 18:00', expected], ['2026-03-20 18:00 UTC', expected],
        ['2026-3-20T20:00+02:00', expected], ['2026-3-5', midnight], ['2026-03-5', midnight]]) {
        assert.deepEqual(range(value, 'now'), [parsed, null], value);
        assert.deepEqual(range(null, value), [null, parsed], value);
    }
    assert.deepEqual(range('1mo', '2026-03-20 18:00'), [lastMonth, expected]);
    assert.deepEqual(range('2026-03-01 00:00', '2026-04-15 00:00'), [Date.UTC(2026, 2, 1), Date.UTC(2026, 3, 15)]);
    for (const [start, end, error] of [
        ['tomorrow', null, /^Start time:/], ['now', null, /^Start time:/], ['2026-04-01 00:00', null, /in the past/],
        ['0d', null, /more than zero/], ['0.5mo', null, /whole months/], ['99999999999999d', null, /supported date range/],
        [null, 'soon', /^End time:/], [null, '2026-2-30', /^End time:/], [null, '0001-01-01T00:00+01:00', /^End time:/],
        [null, 'none', /^End time:/], [null, '0m', /more than zero/], ['1w', '1mo', /after the start time/],
        ['1w', '2026-03-20 18:00', /after the start time/], ['7d', '2026-03-24 12:00', /after the start time/]
    ]) {
        rejectsWith(() => parseInviteRange(start, end, { now }), error, `${start} ${end}`);
    }
});

test('the leaderboard filters by start and end time and keeps the range on its pages', async () => {
    const f = setup();
    const now = Date.now();
    addReferral(f.tracker, f.guild, 101, { owner: 900, joined: new Date(now - 40 * DAY) });
    addReferral(f.tracker, f.guild, 102, { owner: 901, joined: new Date(now - 12 * HOUR) });
    addReferral(f.tracker, f.guild, 103, { owner: 902, joined: new Date(now - 20 * MINUTE) });
    const board = async (strings = {}) => {
        const driver = new Driver(f.command);
        await driver.run(slash('leaderboard', { strings }));
        return driver;
    };
    let driver = await board();
    assert.deepEqual([driver.session.since, driver.session.until], [null, null]);
    assert.equal(driver.embed.data.title, undefined);
    assert.equal(driver.embed.data.description.split('\n')[0], '### Invites Leaderboard');
    assert.ok(!driver.embed.data.description.includes('### Rankings'));
    for (const owner of ['<@900>', '<@901>', '<@902>']) assert.ok(driver.embed.data.description.includes(owner), owner);
    driver = await board({ start_time: 'all', end_time: 'now' });
    assert.deepEqual([driver.session.since, driver.session.until], [null, null]);
    const recentCutoff = new Date(now - HOUR).toISOString();
    for (const [start, end, present, absent] of [
        ['1mo', null, ['<@901>', '<@902>'], ['<@900>']],
        [null, new Date(now - 2 * DAY).toISOString(), ['<@900>'], ['<@901>', '<@902>']],
        ['1d', recentCutoff, ['<@901>'], ['<@900>', '<@902>']]
    ]) {
        driver = await board({ ...(start ? { start_time: start } : {}), ...(end ? { end_time: end } : {}) });
        const { since, until } = driver.session;
        const { description, title } = driver.embed.data;
        assert.equal(title, undefined);
        assert.ok(!description.includes('### Rankings'));
        const period = end === null ? `Since ${formatDt(since, 'd')}`
            : start === null ? `Until ${formatDt(until, 'd')}` : `${formatDt(since, 's')} — ${formatDt(until, 's')}`;
        assert.equal(description.split('\n')[0], `### Invites Leaderboard\u2002∙\u2002${period}`);
        for (const owner of present) assert.ok(description.includes(owner), owner);
        for (const owner of absent) assert.ok(!description.includes(owner), owner);
    }
    for (let index = 0; index < 25; index++) {
        addReferral(f.tracker, f.guild, 2000 + index, { owner: 3000 + index, joined: new Date(now - 6 * HOUR) });
    }
    driver = await board({ start_time: '1d', end_time: recentCutoff });
    await driver.use('next');
    let edited = driver.embed.data.description;
    assert.ok(edited.startsWith(`### Invites Leaderboard\u2002∙\u2002${formatDt(driver.session.since, 's')} — `
        + `${formatDt(driver.session.until, 's')}\n`));
    assert.ok(!edited.includes('<@900>'));
    assert.ok(!edited.includes('<@902>'));
    driver = await board({ start_time: '1d' });
    const heading = driver.embed.data.description.split('\n')[0];
    addReferral(f.tracker, f.guild, 1111, { owner: 9001, joined: new Date(driver.session.now.getTime() + 1000) });
    await driver.use('next');
    edited = driver.embed.data.description;
    assert.equal(edited.split('\n')[0], heading);
    assert.ok(edited.endsWith('-# Showing 7 / 27 members'));
});

test('an invalid leaderboard range gets private feedback without an error log', async t => {
    const f = setup();
    const errors = t.mock.method(console, 'error', () => {});
    const warnings = t.mock.method(console, 'warn', () => {});
    const interaction = await runCommand(f.command, slash('leaderboard', { strings: { start_time: 'invalid' } }));
    assert.equal(interaction.deferReply.calls[0][0].flags, MessageFlags.Ephemeral);
    assert.match(lastEdit(interaction).content, /^Start time:/);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(warnings.mock.callCount(), 0);
});

test('rank and leaderboard count relative and absolute cutoffs', async t => {
    const f = setup();
    const now = Date.UTC(2026, 11, 12, 6, 28);
    // Joins are recorded before the clock is mocked: the fixtures keep join times increasing with the real clock.
    for (const [index, joined] of [Date.UTC(2026, 9, 25), now - 3 * DAY, now - 2 * MINUTE].entries()) {
        addReferral(f.tracker, f.guild, 101 + index, { joined: new Date(joined) });
    }
    f.tracker.data.baseline_at = '2026-10-25T00:00:00.000Z';
    t.mock.timers.enable({ apis: ['Date'], now });
    try {
        for (const [start, end, total] of [['5m', null, 1], ['5mo', null, 3], [null, '2026-12-12 06:23', 2], [null, '5m', 2],
            ['1w', '5m', 1], [null, '2026-12-5', 1], [null, '2026-07-12 06:28', 0], [null, '5mo', 0]]) {
            const strings = { ...(start ? { start_time: start } : {}), ...(end ? { end_time: end } : {}) };
            const boardRun = await runCommand(f.command, slash('leaderboard', { strings }));
            const rankRun = await runCommand(f.command, slash('rank', { strings, userId: '900' }));
            const [boardText, rankText] = [boardRun, rankRun].map(item => lastEdit(item).embeds[0].data.description);
            const label = `${start} ${end}`;
            if (total) {
                const count = `<@900> • **${total} ${total === 1 ? 'invite' : 'invites'}.**`;
                assert.ok(boardText.includes(count), label);
                assert.ok(rankText.includes(count), label);
            } else {
                const cutoff = formatDt(new Date(Date.UTC(2026, 6, 12, 6, 28)), 'd');
                for (const description of [boardText, rankText]) {
                    assert.ok(description.includes(`Until ${cutoff}\n-# No invite history was recorded before this cutoff.`), label);
                    assert.ok(!description.includes(' — '), label);
                }
                assert.ok(!boardText.includes('<@900>'), label);
                assert.ok(rankText.includes('<@900> • **0 invites.**'), label);
            }
        }
    } finally {
        t.mock.timers.reset();
    }
});

test('rank and leaderboard refuse future durations privately', async () => {
    for (const subcommand of ['rank', 'leaderboard']) {
        const f = setup();
        const interaction = await runCommand(f.command, slash(subcommand, { strings: { end_time: 'in 5mo' } }));
        assert.match(lastEdit(interaction).content, /End time: enter `now` or a UTC datetime/, subcommand);
        assert.equal(interaction.deferReply.calls[0][0].flags, MessageFlags.Ephemeral);
    }
});

test('rank filters by start and end time, keeps detail visibility and checks the times before reading data', async () => {
    const f = setup();
    const now = Date.now();
    addReferral(f.tracker, f.guild, 101, { owner: 900, joined: new Date(now - 40 * DAY) });
    addReferral(f.tracker, f.guild, 102, { owner: 900, joined: new Date(now - 12 * HOUR) });
    const pendingRecent = addReferral(f.tracker, f.guild, 103, { owner: 900, joined: new Date(now - HOUR) });
    f.tracker.data.members['103'].screening_pending = false;
    pendingRecent.screening_pending = true;
    f.tracker.incident('pending-103', 'member', [pendingRecent], ['Flagged'], 60);
    const rank = async options => lastEdit(await runCommand(f.command, slash('rank', options))).embeds[0];
    const all = await rank({ userId: '900' });
    assert.equal(all.data.title, undefined);
    assert.ok(all.data.description.startsWith('### Invites\n<@900> • **2 invites.**'));
    assert.equal(field(all, 'Attributed unique members'), '3');
    const day = await rank({ userId: '900', strings: { start_time: '2d' } });
    assert.match(day.data.description, /^### Invites\u2002∙\u2002Since <t:\d+:d>\n<@900> • \*\*1 invite\.\*\*/u);
    assert.equal(field(day, 'Attributed unique members'), '2');
    assert.ok(field(day, 'Pending').includes('1 pending referral'));
    const until = await rank({ userId: '900', strings: { end_time: new Date(now - 2 * DAY).toISOString() } });
    assert.match(until.data.description, /^### Invites\u2002∙\u2002Until <t:\d+:d>\n<@900> • \*\*1 invite\.\*\*/u);
    assert.equal(field(until, 'Attributed unique members'), '1');
    const window = { start_time: '1d', end_time: new Date(now - 2 * HOUR).toISOString() };
    const other = await rank({ userId: '888', user: { id: '900' }, strings: window });
    assert.match(other.data.description, /^### Invites\u2002∙\u2002<t:\d+:s> — <t:\d+:s>\n<@900> • \*\*1 invite\.\*\*/u);
    assert.deepEqual(other.data.fields ?? [], []);
    const staff = await rank({ userId: '888', role: OFFICER, user: { id: '900' }, strings: window });
    assert.equal(field(staff, 'Attributed unique members'), '1');
    assert.equal(field(staff, 'Pending'), 'No pending referrals.');
    f.tracker.read = stub(async () => f.tracker.data);
    const bad = await runCommand(f.command, slash('rank', { userId: '900',
        strings: { start_time: '1d', end_time: new Date(now - 2 * DAY).toISOString() } }));
    assert.match(lastEdit(bad).content, /after the start time/);
    assert.equal(f.tracker.read.calls.length, 0);
});

test('leaderboard page buttons check member access again after it changes', async () => {
    const f = setup();
    for (let index = 0; index < 25; index++) addReferral(f.tracker, f.guild, 5000 + index, { owner: 7000 + index });
    const driver = new Driver(f.command);
    await driver.run(slash('leaderboard'));
    assert.equal((await driver.use('next')).editReply.calls.length, 1);
    f.tracker.data.settings.leaderboard_public = false;
    const refused = await driver.use('previous');
    assert.equal(refused.editReply.calls.length, 0);
    assert.match(lastFollowUp(refused).content, /limited to staff/);
    assert.equal(lastFollowUp(refused).flags, MessageFlags.Ephemeral);
});

test('a leaderboard page button is acknowledged before invite data is read', async () => {
    const f = setup();
    for (let index = 0; index < 25; index++) addReferral(f.tracker, f.guild, 5000 + index, { owner: 7000 + index });
    const driver = new Driver(f.command);
    await driver.run(slash('leaderboard'));
    const click = componentInteraction(control(driver.payload, 'next').custom_id);
    const read = f.tracker.read.bind(f.tracker);
    f.tracker.read = async () => {
        assert.equal(click.deferUpdate.calls.length, 1);
        return read();
    };
    await f.command.handleButton(click);
    assert.equal(click.deferUpdate.calls.length, 1);
    assert.equal(click.editReply.calls.length, 1);
});

test('a leaderboard limited to staff answers a member privately after acknowledging the button', async () => {
    const f = setup();
    for (let index = 0; index < 25; index++) addReferral(f.tracker, f.guild, 5000 + index, { owner: 7000 + index });
    const session = leaderboardSession(f.context, '777', null, null, new Date());
    const payload = renderLeaderboard(f.context, session, f.tracker.data);
    f.tracker.data.settings.leaderboard_public = false;
    const click = componentInteraction(control(payload, 'next').custom_id);
    await f.command.handleButton(click);
    assert.equal(click.deferUpdate.calls.length, 1);
    assert.equal(click.reply.calls.length, 0);
    assert.equal(click.followUp.calls.length, 1);
    assert.equal(lastFollowUp(click).flags, MessageFlags.Ephemeral);
});

test('live board buttons are acknowledged and check current leaderboard access', async () => {
    const f = setup();
    const { channel } = channelFixture(f.guild);
    f.tracker.refreshLiveBoard = stub(async () => {});
    const click = (options = {}) => componentInteraction(LIVE_REFRESH_ID, { channel, message: { id: '555' }, ...options });
    const memberClick = click();
    await f.command.handleButton(memberClick);
    assert.equal(memberClick.deferUpdate.calls.length, 1);
    assert.equal(f.tracker.refreshLiveBoard.calls.length, 1);
    f.tracker.data.settings.leaderboard_public = false;
    const refused = click();
    await f.command.handleButton(refused);
    assert.match(lastFollowUp(refused).content, /limited to staff/);
    assert.equal(f.tracker.refreshLiveBoard.calls.length, 1);
    await f.command.handleButton(click({ role: OFFICER }));
    assert.equal(f.tracker.refreshLiveBoard.calls.length, 2);
    const outsider = click({ guildId: '222' });
    await f.command.handleButton(outsider);
    assert.equal(outsider.deferUpdate.calls.length, 0);
    assert.equal(lastReply(outsider).flags, MessageFlags.Ephemeral);
    assert.equal(f.tracker.refreshLiveBoard.calls.length, 2);
});

async function showMore(f, channel, messageId = '555', options = {}) {
    const click = componentInteraction(LIVE_SHOW_MORE_ID, { channel, message: { id: messageId }, ...options });
    await f.command.handleButton(click);
    return click;
}

test('Show More opens a private paged copy of a live board', async () => {
    const f = boardSetup();
    for (let index = 0; index < 25; index++) addReferral(f.tracker, f.guild, 10000 + index, { owner: 20000 + index });
    await f.tracker.publishLeaderboard(f.channel, '777', { description: 'Tag competition' });
    const preview = lastFollowUp(await showMore(f, f.channel));
    assert.equal(preview.flags, MessageFlags.Ephemeral);
    assert.deepEqual(preview.allowedMentions, { parse: [] });
    const [embed] = preview.embeds;
    assert.equal(embed.data.footer.text, `${LIVE_LEADERBOARD_FOOTER}  •  Page 1/2`);
    assert.ok(embed.data.description.includes('### Rankings'));
    assert.ok(embed.data.description.endsWith('\n\n-# Showing 20 / 25 members'));
    const buttons = controlsOf(preview);
    assert.deepEqual(buttons.map(item => [item.label, item.emoji?.name]), [['Previous', '◀️'], ['Next', '▶️']]);
    assert.equal(buttons[0].disabled, true);
    assert.equal(buttons[1].disabled, false);
    const driver = new Driver(f.command, preview);
    await driver.use('next');
    const second = driver.embed;
    assert.equal(second.data.footer.text, `${LIVE_LEADERBOARD_FOOTER}  •  Page 2/2`);
    assert.ok(second.data.description.includes('**21.**'));
    assert.ok(second.data.description.endsWith('\n\n-# Showing 5 / 25 members'));
    assert.ok(!second.data.description.includes('Page '));
    assert.equal(control(driver.payload, 'next').disabled, true);
    const ids = controlsOf(driver.payload).map(item => item.custom_id);
    assert.ok(!ids.includes(LIVE_SHOW_MORE_ID));
    assert.ok(!ids.includes(LIVE_REFRESH_ID));
});

test('Show More on an ended board opens its final standings privately', async () => {
    const f = boardSetup();
    const now = Date.now();
    for (let index = 0; index < 25; index++) {
        addReferral(f.tracker, f.guild, 10000 + index, { owner: 20000 + index, joined: new Date(now - HOUR + index * 1000) });
    }
    const board = await f.tracker.publishLeaderboard(f.channel, '777');
    await f.tracker.unregisterLeaderboard('777', board.publication_id);
    const final = f.message.edit.last()[0];
    assert.deepEqual(componentCustomIds(final.components), [LIVE_SHOW_MORE_ID]);
    f.tracker.data = structuredClone(f.tracker.store.state);
    f.tracker.data.settings.excluded_members = Array.from({ length: 25 }, (_, index) => String(20000 + index));
    const preview = lastFollowUp(await showMore(f, f.channel));
    assert.equal(preview.flags, MessageFlags.Ephemeral);
    assert.equal(preview.embeds[0].data.footer.text, `${LEADERBOARD_FOOTER}  •  Page 1/2`);
    assert.equal(preview.embeds[0].data.description, final.embeds[0].data.description);
    const driver = new Driver(f.command, preview);
    await driver.use('next');
    assert.ok(driver.embed.data.description.includes('**25.** <@20024>'));
    assert.ok(driver.embed.data.description.endsWith('-# Showing 5 / 25 members'));
});

test('Show More explains a message that is not a known board', async () => {
    const f = setup();
    const { channel } = channelFixture(f.guild);
    const click = await showMore(f, channel, '999');
    assert.equal(click.followUp.calls.length, 1);
    assert.ok(lastFollowUp(click).content.includes('no longer available'));
    assert.equal(lastFollowUp(click).flags, MessageFlags.Ephemeral);
});

test('a private preview answers only the member who opened it', async () => {
    const f = boardSetup();
    for (let index = 0; index < 25; index++) addReferral(f.tracker, f.guild, 10000 + index, { owner: 20000 + index });
    await f.tracker.publishLeaderboard(f.channel, '777');
    const driver = new Driver(f.command, lastFollowUp(await showMore(f, f.channel)));
    const stranger = await driver.use('next', { userId: '888' });
    assert.equal(stranger.deferUpdate.calls.length, 0);
    assert.equal(lastReply(stranger).flags, MessageFlags.Ephemeral);
    assert.match(lastReply(stranger).content, /belongs to its requester/);
    const owner = await driver.use('next');
    assert.equal(owner.editReply.calls.length, 1);
});

test('live board buttons have the expected layout, and Refresh reports a refusal privately', async () => {
    const ids = components => componentCustomIds(components);
    const persistent = controlsOf({ components: liveLeaderboardComponents() });
    assert.deepEqual(persistent.map(item => item.custom_id), [LIVE_SHOW_MORE_ID, LIVE_REFRESH_ID]);
    assert.deepEqual([persistent[0].label, persistent[0].style], ['Show More', ButtonStyle.Success]);
    assert.deepEqual([persistent[1].label, persistent[1].emoji.name, persistent[1].style], ['Refresh', '🔄', ButtonStyle.Primary]);
    assert.deepEqual(ids(liveLeaderboardComponents({ pageCount: 1 })), [LIVE_REFRESH_ID]);
    assert.deepEqual(ids(liveLeaderboardComponents({ pageCount: 2 })), [LIVE_SHOW_MORE_ID, LIVE_REFRESH_ID]);
    assert.deepEqual(ids(liveLeaderboardComponents({ pageCount: 2, ended: true })), [LIVE_SHOW_MORE_ID]);
    assert.deepEqual(liveLeaderboardComponents({ pageCount: 1, ended: true }), []);
    const f = setup();
    const { channel } = channelFixture(f.guild);
    f.tracker.refreshLiveBoard = stub(async () => {
        throw new InviteError('Wait a moment.');
    });
    const click = componentInteraction(LIVE_REFRESH_ID, { channel, message: { id: '555' } });
    await f.command.handleButton(click);
    assert.deepEqual(f.tracker.refreshLiveBoard.calls, [[channel, '555']]);
    const reply = lastFollowUp(click);
    assert.equal(reply.flags, MessageFlags.Ephemeral);
    assert.deepEqual(reply.allowedMentions, { parse: [] });
    assert.equal(reply.content, 'Wait a moment.');
});

test('the review panel checks the role and owner of every control', async () => {
    const f = setup();
    const driver = new Driver(f.command);
    await driver.run(slash('review', { role: OFFICER }));
    const owner = await driver.use('mode', { role: OFFICER, values: ['history'] });
    assert.equal(owner.deferUpdate.calls.length, 1);
    for (const options of [{ role: null }, { role: OFFICER, userId: '888' }]) {
        const refused = await driver.use('mode', { ...options, values: ['incidents'] });
        assert.equal(refused.deferUpdate.calls.length, 0);
        assert.match(lastReply(refused).content, /belongs to its requester/);
        assert.equal(lastReply(refused).flags, MessageFlags.Ephemeral);
    }
    assert.equal(driver.session.mode, 'history');
});

test('the configuration panel refuses an Admin whose role was removed', async () => {
    const f = setup();
    const driver = new Driver(f.command);
    await driver.run(slash('config', { role: ADMIN }));
    const refused = await driver.use('refresh', { role: OFFICER });
    assert.equal(refused.deferUpdate.calls.length, 0);
    assert.match(lastReply(refused).content, /belongs to its requester/);
});

test('a settings form checks the Admin role again before saving', async () => {
    const f = setup();
    const submit = await new Driver(f.command).submit(settingsModal('detection', '777', trackerSettings({})), {}, { role: OFFICER });
    assert.equal(submit.deferReply.calls.length, 0);
    assert.equal(lastReply(submit).flags, MessageFlags.Ephemeral);
    assert.equal(hasHistory(f.tracker), false);
});

test('the threshold form has no retention setting', () => {
    const json = settingsModal('detection', '777', trackerSettings({ retention_hours: 24 })).toJSON();
    const ids = json.components.filter(item => item.type === ComponentType.Label).map(item => item.component.custom_id);
    assert.deepEqual(ids, ['young_days', 'burst_count', 'burst_seconds', 'young_ratio']);
});

function routerFor(command, consoleObject = recordingConsole()) {
    return createInteractionHandler({
        lifecycle: { stopping: false }, commandMap: new Map([['invites', command]]), botDiagnostics: { secrets: [] },
        appConfig: {}, forumFeedbackButton: async () => false, giveawayButton: async () => false,
        interactionDiagnostics: { track() {}, errorReason: () => 'expired', canAcknowledge: () => true,
            describe: (target, reason) => `[CC LOG] Discord interaction ${reason}: ${target.customId || target.commandName}.` },
        consoleObject
    });
}

test('an unexpected error reaches the router, which logs it once and hides its details', async () => {
    const f = setup();
    f.tracker.read = async () => {
        throw new Error('private database connection detail');
    };
    const consoleObject = recordingConsole();
    const interaction = slash('review', { role: OFFICER });
    await routerFor(f.command, consoleObject)(interaction);
    assert.equal(consoleObject.error.calls.length, 1);
    assert.equal(lastEdit(interaction).content, '⚠️ Something went wrong!');
    assert.ok(!JSON.stringify(interaction.editReply.calls).includes('private database'));
});

test('validation feedback reaches the member once through the router, without an error log', async () => {
    const f = setup();
    const consoleObject = recordingConsole();
    const interaction = slash('perm', { role: ADMIN, strings: { end_time: 'soon' } });
    await routerFor(f.command, consoleObject)(interaction);
    assert.equal(interaction.editReply.calls.length, 1);
    assert.match(lastEdit(interaction).content, /time from now/);
    assert.equal(interaction.followUp.calls.length, 0);
    assert.equal(interaction.reply.calls.length, 0);
    assert.equal(consoleObject.error.calls.length, 0);
    assert.equal(consoleObject.warn.calls.length, 0);
});

test('feedback that can no longer be delivered is logged without raising', async t => {
    const f = setup();
    const logs = t.mock.method(console, 'log', () => {});
    const interaction = slash('perm', { role: ADMIN, strings: { start_time: 'tomorrow' } });
    interaction.editReply = stub(async () => {
        throw Object.assign(new Error('Unknown Webhook'), { code: 10015 });
    });
    await f.command.execute(interaction);
    assert.equal(interaction.editReply.calls.length, 1);
    assert.equal(logs.mock.callCount(), 1);
});

test('the router sends invite buttons, every kind of select and forms to the invites command', async () => {
    const calls = [];
    const record = kind => async interaction => {
        calls.push([kind, interaction.customId]);
        return true;
    };
    const handler = routerFor({ handleButton: record('button'), handleSelect: record('select'), handleModal: record('modal') });
    for (const [kind, customId] of [['button', `${CASE_REVIEW_PREFIX}case1`], ['button', LIVE_SHOW_MORE_ID],
        ['button', LIVE_REFRESH_ID], ['string', 'invites:p:r:token:1:mode'], ['user', 'invites:p:c:token:2:members'],
        ['role', 'invites:p:c:token:2:roles'], ['modal', 'invites:f:r:token:1'], ['modal', 'invites:s:detection:777']]) {
        await handler(componentInteraction(customId, { kind }));
    }
    assert.deepEqual(calls, [['button', `${CASE_REVIEW_PREFIX}case1`], ['button', LIVE_SHOW_MORE_ID], ['button', LIVE_REFRESH_ID],
        ['select', 'invites:p:r:token:1:mode'], ['select', 'invites:p:c:token:2:members'], ['select', 'invites:p:c:token:2:roles'],
        ['modal', 'invites:f:r:token:1'], ['modal', 'invites:s:detection:777']]);
});

test('panel sessions expire 15 minutes after their last use and stay within their limit', () => {
    let now = 0;
    const sessions = new PanelSessions({ limit: 2, now: () => now });
    const first = sessions.create('review', { ownerId: '777' });
    now = 14 * MINUTE;
    sessions.touch(first);
    now = 28 * MINUTE;
    assert.equal(sessions.get(first.token), first);
    now = 29 * MINUTE;
    assert.equal(sessions.get(first.token), null);
    const [a, b, c] = [sessions.create('config', {}), sessions.create('config', {}), sessions.create('config', {})];
    assert.equal(sessions.get(a.token), null);
    assert.equal(sessions.get(b.token), b);
    assert.equal(sessions.get(c.token), c);
});

test('expired panels and forms explain how to open them again', async () => {
    const f = setup();
    for (const kind of ['r', 'c', 'l', 'v']) {
        const click = componentInteraction(`invites:p:${kind}:missing:1:next`, { role: ADMIN });
        await f.command.handleButton(click);
        assert.equal(lastReply(click).content, ENDED_TEXT[kind], kind);
        assert.equal(lastReply(click).flags, MessageFlags.Ephemeral);
    }
    const driver = new Driver(f.command);
    await driver.run(slash('review', { role: OFFICER }));
    f.command.sessions.now = () => Date.now() + 16 * MINUTE;
    const late = await driver.use('mode', { role: OFFICER, values: ['history'] });
    assert.equal(lastReply(late).content, ENDED_TEXT.r);
    assert.equal(late.deferUpdate.calls.length, 0);
    const form = componentInteraction('invites:f:r:missing:1', { kind: 'modal', role: OFFICER, fields: new ModalSubmitFields([]) });
    await f.command.handleModal(form);
    assert.match(lastReply(form).content, /Run `\/invites review` again/);
    const unknown = componentInteraction('invites:unknown', { role: ADMIN });
    await f.command.handleButton(unknown);
    assert.equal(lastReply(unknown).content, 'This control is no longer available.');
    f.command.stop();
    assert.equal(f.command.sessions.sessions.size, 0);
});

async function press(driver, action, role = OFFICER) {
    const click = await driver.use(action, { role });
    assert.equal(click.deferUpdate.calls.length, 1, action);
    return driver.embed;
}

async function openForm(driver, action, role = OFFICER) {
    const click = await driver.use(action, { role });
    assert.equal(click.showModal.calls.length, 1, action);
    return click.showModal.last()[0];
}

async function startPanel(f, memberId = null) {
    const driver = new Driver(f.command);
    const user = memberId === null ? null : { id: String(memberId) };
    const interaction = await driver.run(slash('review', { role: OFFICER, user, member: null }));
    assert.equal(interaction.deferReply.calls[0][0].flags, MessageFlags.Ephemeral);
    assert.deepEqual(driver.payload.allowedMentions, { parse: [] });
    return driver;
}

function assertMode(driver, mode) {
    assert.equal(driver.session.mode, mode);
    assert.equal(selectedMode(driver.payload), mode);
}

async function selectMode(driver, mode) {
    const click = await driver.use('mode', { role: OFFICER, values: [mode] });
    assert.equal(click.deferUpdate.calls.length, 1);
    assert.equal(click.editReply.calls.length, 1);
    assert.deepEqual(lastEdit(click).allowedMentions, { parse: [] });
    assertMode(driver, mode);
    return driver.embed;
}

async function openJoin(driver, recordId) {
    await driver.use('join', { role: OFFICER, values: [recordId] });
    return driver.embed;
}

function riskyGroup(f) {
    const first = addReferral(f.tracker, f.guild, 123, { spammer: true });
    const second = addReferral(f.tracker, f.guild, 456, { spammer: true });
    f.tracker.incident('group', 'cohort', [first, second], ['Suspicious joining group.'], 60);
    return [first, second];
}

test('an empty review panel keeps the mode list and the shown page in step', async () => {
    const f = setup();
    addReferral(f.tracker, f.guild, 123, { avatar: false });
    f.tracker.evaluate();
    const driver = await startPanel(f);
    assertMode(driver, 'suspicious');
    assert.equal(driver.embed.data.title, 'Needs review');
    assert.ok(driver.embed.data.description.includes('No cases need a staff decision.'));
    assert.ok(!control(driver.payload, 'mode').options.some(option => option.value === 'invited'));
    assert.equal(control(driver.payload, 'approve'), null);
    for (const [mode, title] of [['history', 'Join details'], ['incidents', 'All cases'], ['suspicious', 'Needs review'],
        ['history', 'Join details']]) {
        assert.equal((await selectMode(driver, mode)).data.title, title, mode);
    }
});

test('a member review lists referrals and opens one for review', async () => {
    const f = setup();
    const record = addReferral(f.tracker, f.guild, 123);
    const driver = await startPanel(f, 900);
    assertMode(driver, 'history');
    assert.equal(driver.embed.data.title, 'Join history');
    const embed = await selectMode(driver, 'invited');
    assert.equal(embed.data.title, 'Referrals');
    assert.ok(embed.data.description.includes('<@123>'));
    assert.equal(control(driver.payload, 'approve'), null);
    assert.deepEqual(control(driver.payload, 'join').options.map(option => option.value), [record.id]);
    const joined = await openJoin(driver, record.id);
    assert.equal(joined.data.title, 'Join details');
    assert.ok(joined.data.description.includes(record.id));
    assert.equal(control(driver.payload, 'approve').label, 'Approve join');
    assert.equal(control(driver.payload, 'mode'), null);
    assert.equal((await press(driver, 'back')).data.title, 'Referrals');
    assertMode(driver, 'invited');
});

test('review pages show one entry each, and a mode change returns to the first page', async () => {
    const f = setup();
    for (const userId of [123, 456, 789]) addReferral(f.tracker, f.guild, userId);
    const driver = await startPanel(f);
    await selectMode(driver, 'history');
    assert.equal(control(driver.payload, 'previous').disabled, true);
    assert.equal(control(driver.payload, 'next').disabled, false);
    const embed = await press(driver, 'next');
    assert.equal(driver.session.page, 1);
    assertMode(driver, 'history');
    assert.ok(embed.data.footer.text.includes('Join history · 2 of 3'));
    await press(driver, 'previous');
    assert.equal(driver.session.page, 0);
    await press(driver, 'next');
    await selectMode(driver, 'incidents');
    assert.equal(driver.session.page, 0);
    assert.equal(control(driver.payload, 'previous'), null);
    assert.equal(control(driver.payload, 'next'), null);
    await selectMode(driver, 'history');
    assert.equal(driver.session.page, 0);
    assert.equal(control(driver.payload, 'next').disabled, false);
});

test('a redrawn review panel moves back to the last page that still exists', async () => {
    const f = setup();
    for (const userId of [123, 456]) addReferral(f.tracker, f.guild, userId);
    const driver = await startPanel(f);
    await selectMode(driver, 'history');
    const { session } = driver;
    session.page = 1;
    f.tracker.data.sessions = {};
    const rendered = renderReview(session, f.tracker.data);
    assert.equal(session.page, 0);
    assert.equal(session.mode, 'history');
    const ids = controlsOf(rendered).map(item => item.custom_id ?? '');
    assert.ok(!ids.some(id => id.endsWith(':previous') || id.endsWith(':next')));
    assert.ok(rendered.embeds[0].data.description.includes('No matching join records.'));
});

test('a counted low-risk referral is join history and never an open case', () => {
    const f = setup();
    const record = addReferral(f.tracker, f.guild, 123, { ageDays: 365, avatar: false });
    f.tracker.evaluate();
    assert.equal(f.tracker.data.sessions[record.id].score, 5);
    assert.deepEqual(f.tracker.data.incidents, {});
    for (const mode of ['suspicious', 'incidents']) {
        const { embed } = reviewPage(f.tracker.data, null, mode);
        assert.ok(embed.data.description.includes('No'), mode);
        assert.ok(!embed.data.fields?.length, mode);
    }
    const { embed } = reviewPage(f.tracker.data, 123, 'history');
    assert.ok(embed.data.description.includes(record.id));
    assert.ok(field(embed, 'Referral').includes('Counted'));
});

test('Needs review lists the cases that need a decision, and All cases keeps the history', () => {
    const f = setup();
    const unknown = addReferral(f.tracker, f.guild, 123);
    Object.assign(unknown, { attribution: 'unknown', inviter_id: null });
    const inferred = addReferral(f.tracker, f.guild, 456);
    inferred.attribution = 'inferred';
    const risky = addReferral(f.tracker, f.guild, 789, { spammer: true });
    const reviewed = addReferral(f.tracker, f.guild, 1011, { spammer: true });
    f.tracker.incident('unknown', 'attribution', [unknown], ['No usage match.'], 0);
    f.tracker.incident('inferred', 'attribution', [inferred], ['Confirm the inferred source.'], 0);
    f.tracker.incident('risky', 'member', [risky], ['Spam flag.'], 60);
    f.tracker.incident('reviewed', 'member', [reviewed], ['Spam flag.'], 60);
    f.tracker.data.incidents.reviewed.status = 'approve';
    assert.deepEqual(new Set(reviewEntries(f.tracker.data, null, 'suspicious')), new Set(['inferred', 'risky']));
    assert.deepEqual(new Set(reviewEntries(f.tracker.data, null, 'incidents')), new Set(['unknown', 'inferred', 'risky', 'reviewed']));
});

test('a group decided join by join leaves the queue but keeps its case history', async () => {
    const f = setup();
    const [first, second] = riskyGroup(f);
    await f.tracker.review(first.id, 'approve', 'Account verified manually.', '777');
    assert.deepEqual(reviewEntries(f.tracker.data, null, 'suspicious'), ['group']);
    await f.tracker.review(second.id, 'exclude', 'Confirmed duplicate account.', '777');
    assert.deepEqual(reviewEntries(f.tracker.data, null, 'suspicious'), []);
    assert.deepEqual(reviewEntries(f.tracker.data, null, 'incidents'), ['group']);
});

test('a member filter leaves out unrelated cases', () => {
    const f = setup();
    const first = addReferral(f.tracker, f.guild, 123, { spammer: true });
    const second = addReferral(f.tracker, f.guild, 456, { spammer: true });
    f.tracker.incident('first', 'member', [first], ['Spam flag.'], 60);
    f.tracker.incident('second', 'member', [second], ['Spam flag.'], 60);
    assert.deepEqual(reviewEntries(f.tracker.data, 123, 'suspicious'), ['first']);
});

test('a case decision applies to every join and the queue moves on', async () => {
    const f = setup();
    const [first, second] = riskyGroup(f);
    const driver = await startPanel(f);
    assert.ok(driver.embed.data.title.includes('Staff review needed'));
    assert.ok(driver.embed.data.fields[0].value.includes('`group`'));
    assert.equal(control(driver.payload, 'approve').label, 'Approve case');
    assert.equal(control(driver.payload, 'exclude').label, 'Exclude case');
    assert.equal(control(driver.payload, 'correct'), null);
    assert.deepEqual(new Set(control(driver.payload, 'join').options.map(option => option.value)), new Set([first.id, second.id]));
    const modal = await openForm(driver, 'exclude');
    assert.ok(modal.toJSON().components[0].content.includes('all 2 joins'));
    const submit = await driver.submit(modal, { reason: 'Confirmed coordinated abuse.' }, { role: OFFICER });
    for (const record of [first, second]) {
        const { review } = f.tracker.data.sessions[record.id];
        assert.deepEqual([review.decision, review.reason, review.actor_id], ['exclude', 'Confirmed coordinated abuse.', '777']);
    }
    assert.equal(submit.deferUpdate.calls.length, 1);
    const edited = lastEdit(submit);
    assert.ok(edited.content.includes('All 2 joins in case `group` excluded'));
    assert.ok(edited.embeds[0].data.description.includes('No cases need a staff decision.'));
    assert.deepEqual(edited.allowedMentions, { parse: [] });
    assert.equal(control(driver.payload, 'approve'), null);
});

test('a join opened from a case is decided alone, and Back returns to the case', async () => {
    const f = setup();
    const [first, second] = riskyGroup(f);
    const driver = await startPanel(f);
    const embed = await openJoin(driver, first.id);
    assert.equal(embed.data.title, 'Join details');
    assert.ok(embed.data.footer.text.includes(`Join ${first.id}`));
    assert.equal(control(driver.payload, 'mode'), null);
    const submit = await driver.submit(await openForm(driver, 'approve'), { reason: 'Account verified manually.' }, { role: OFFICER });
    assert.equal(f.tracker.data.sessions[first.id].review.decision, 'approve');
    assert.equal(f.tracker.data.sessions[second.id].review, undefined);
    assert.ok(lastEdit(submit).content.includes(`Join \`${first.id}\` approved`));
    const back = await press(driver, 'back');
    assert.ok(back.data.title.includes('Staff review needed'));
    assertMode(driver, 'suspicious');
});

test('staff can correct an unknown inviter with the member picker', async () => {
    const f = setup();
    const record = addReferral(f.tracker, f.guild, 123);
    Object.assign(record, { attribution: 'unknown', inviter_id: null, invite_code: null });
    const driver = await startPanel(f, 123);
    assert.equal(control(driver.payload, 'correct').label, 'Correct inviter');
    const modal = await openForm(driver, 'correct');
    assert.equal(modal.toJSON().title, 'Correct inviter');
    const submit = await driver.submit(modal, { reason: 'Inviter confirmed in the ticket log.', inviter: ['901'] }, { role: OFFICER });
    const saved = f.tracker.data.sessions[record.id];
    assert.equal(saved.inviter_id, '901');
    assert.equal(saved.attribution, 'staff_corrected');
    assert.equal(saved.review_history.at(-1).actor_id, '777');
    assert.ok(lastEdit(submit).content.includes('<@901>'));
    assert.deepEqual(lastEdit(submit).allowedMentions, { parse: [] });
});

test('a self-invite correction is refused privately', async () => {
    const f = setup();
    const record = addReferral(f.tracker, f.guild, 123);
    Object.assign(record, { attribution: 'unknown', inviter_id: null });
    const driver = await startPanel(f, 123);
    const submit = await driver.submit(await openForm(driver, 'correct'), { reason: 'Claimed to invite themselves.', inviter: ['123'] },
        { role: OFFICER });
    assert.ok(lastFollowUp(submit).content.includes('inviting themselves'));
    assert.equal(lastFollowUp(submit).flags, MessageFlags.Ephemeral);
    assert.deepEqual(f.tracker.data.sessions[record.id].review_history ?? [], []);
});

test('a rejoin page opens the original referral instead of correcting it', async () => {
    const f = setup();
    const original = addReferral(f.tracker, f.guild, 123);
    const current = structuredClone(original);
    Object.assign(current, { id: 'later-join', joined_at: new Date(parseUtcDatetime(original.joined_at).getTime() + HOUR).toISOString() });
    f.tracker.data.sessions[current.id] = current;
    f.tracker.data.members['123'].current_session = current.id;
    const driver = await startPanel(f, 123);
    assert.ok(driver.embed.data.description.includes('later-join'));
    assert.equal(control(driver.payload, 'correct'), null);
    const embed = await press(driver, 'original');
    assert.ok(embed.data.description.includes(original.id));
    assert.equal(control(driver.payload, 'correct').label, 'Correct inviter');
    assert.ok((await press(driver, 'back')).data.description.includes('later-join'));
});

test('an outdated or repeated form is refused without saving', async () => {
    const f = setup();
    const record = addReferral(f.tracker, f.guild, 123, { spammer: true });
    f.tracker.incident('risky', 'member', [record], ['Spam flag.'], 60);
    let driver = await startPanel(f);
    const stale = await openForm(driver, 'approve');
    await f.tracker.review('risky', 'exclude', 'Another reviewer excluded it.', '888');
    const submit = await driver.submit(stale, { reason: 'Approving after an outdated look.' }, { role: OFFICER });
    const saved = f.tracker.data.sessions[record.id];
    assert.equal(saved.review.decision, 'exclude');
    assert.equal(saved.review_history.length, 1);
    assert.ok(lastEdit(submit).content.includes('nothing was saved'));
    driver = await startPanel(f, 123);
    const form = await openForm(driver, 'approve');
    await driver.submit(form, { reason: 'Account verified manually.' }, { role: OFFICER });
    const repeated = await driver.submit(form, { reason: 'Account verified manually.' }, { role: OFFICER });
    assert.ok(lastEdit(repeated).content.includes('nothing was saved'));
    assert.equal(f.tracker.data.sessions[record.id].review_history.length, 2);
});

test('a review form checks its requester, staff access and active panel again', async () => {
    const f = setup();
    const record = addReferral(f.tracker, f.guild, 123, { spammer: true });
    f.tracker.incident('risky', 'member', [record], ['Spam flag.'], 60);
    const driver = await startPanel(f);
    const modal = await openForm(driver, 'approve');
    for (const options of [{ role: null }, { role: OFFICER, userId: '888' }]) {
        const submit = await driver.submit(modal, { reason: 'Account verified manually.' }, options);
        assert.equal(submit.reply.calls.length, 1);
        assert.equal(submit.deferUpdate.calls.length, 0);
    }
    f.command.sessions.end(driver.session);
    const ended = await driver.submit(modal, { reason: 'Account verified manually.' }, { role: OFFICER });
    assert.equal(ended.reply.calls.length, 1);
    assert.deepEqual(f.tracker.data.sessions[record.id].review_history ?? [], []);
});

test('an invalid review reason is refused privately and saves nothing', async () => {
    const f = setup();
    const record = addReferral(f.tracker, f.guild, 123, { spammer: true });
    f.tracker.incident('risky', 'member', [record], ['Spam flag.'], 60);
    const driver = await startPanel(f);
    const submit = await driver.submit(await openForm(driver, 'exclude'), { reason: '  ok  ' }, { role: OFFICER });
    assert.ok(lastFollowUp(submit).content.includes('5 and 500'));
    assert.equal(lastFollowUp(submit).flags, MessageFlags.Ephemeral);
    assert.deepEqual(f.tracker.data.sessions[record.id].review_history ?? [], []);
});

test('an inviter pattern case shows account creation and keeps credit until staff exclude a join', async () => {
    const f = setup();
    const records = [201, 202, 203].map(userId => addReferral(f.tracker, f.guild, userId, { ageDays: 2 }));
    f.tracker.evaluate();
    const driver = await startPanel(f);
    assert.equal(driver.embed.data.title, 'Unusual referrals from one inviter · Staff review needed');
    const joins = field(driver.embed, 'Joins');
    assert.equal(joins.split('· created <t:').length - 1, 3);
    assert.equal(joins.split('2 days old at join').length - 1, 3);
    assert.ok(field(driver.embed, 'Next step').includes('These referrals still count'));
    assert.ok(field(driver.embed, 'Next step').includes('**Trusted inviters**'));
    assert.ok(driver.embed.data.description.includes('3 of 3 referrals credited to <@900> within 24 hours'));
    assert.ok(driver.embed.data.description.includes('3 accounts credited to <@900> within 30 days were created within 24 hours'));
    const embed = await openJoin(driver, records[0].id);
    assert.ok(field(embed, 'Referral').includes('Counted'));
    assert.ok(field(embed, 'Open cases with this join').includes('Unusual referrals from one inviter'));
    await driver.submit(await openForm(driver, 'exclude'), { reason: 'Alternate account of the inviter.' }, { role: OFFICER });
    const counts = referralCounts(f.tracker.data, 900);
    assert.deepEqual([counts.qualified, counts.fake], [2, 1]);
});

test('review opens the join history of a member who left', async () => {
    const f = setup();
    const record = addReferral(f.tracker, f.guild, 123);
    f.tracker.enqueue('leave', '123');
    await f.tracker.step();
    assert.equal(f.tracker.data.members['123'].present, false);
    const driver = await startPanel(f, 123);
    assertMode(driver, 'history');
    assert.ok(driver.embed.data.description.includes(record.id));
    assert.ok(field(driver.embed, 'Referral').includes('Not counted — member left'));
    assert.ok(!field(driver.embed, 'Dates').includes('No departure recorded'));
});

test('a large case stays within Discord limits', async () => {
    const f = setup();
    const records = Array.from({ length: 30 }, (_, index) => addReferral(f.tracker, f.guild, 5000 + index, { spammer: true }));
    f.tracker.incident('raid', 'cohort', records, ['Join burst.'], 60);
    const driver = await startPanel(f);
    assert.ok(embedLength(driver.embed.data) <= 6000);
    assert.ok(driver.embed.data.fields.every(item => item.value.length <= 1024));
    assert.ok(field(driver.embed, 'Joins').includes('…and'));
    assert.equal(control(driver.payload, 'join').options.length, 25);
    assert.ok(rowsOf(driver.payload).length <= 5);
});

test('turned-off risk detection is explained on cases and join pages', async () => {
    const f = setup();
    const [first] = riskyGroup(f);
    f.tracker.data.settings.detection_enabled = false;
    const driver = await startPanel(f);
    assert.ok(field(driver.embed, 'Next step').includes('Risk detection is turned off, so these referrals count unless staff exclude them.'));
    const embed = await openJoin(driver, first.id);
    assert.equal(field(embed, 'Risk checks for this join'), 'Risk detection is turned off in `/invites config`, so joins are '
        + 'not checked for risk and risk scores do not hold referral credit.');
    assert.ok(!embed.data.fields.some(item => item.name.startsWith('Risk checks for this join:')));
});

function caseFixture() {
    const f = setup();
    const record = addReferral(f.tracker, f.guild, 123, { spammer: true });
    f.tracker.incident('r123-1', 'member', [record], ['Spam flag.'], 60);
    return f;
}

async function clickCase(f, caseId = 'r123-1', role = OFFICER) {
    const [button] = controlsOf({ components: caseReviewComponents(caseId) });
    assert.equal(button.custom_id, CASE_REVIEW_PREFIX + caseId);
    const click = componentInteraction(button.custom_id, { role });
    await f.command.handleButton(click);
    return { click, driver: new Driver(f.command, lastEdit(click) ?? null) };
}

test("an alert's Review button opens the case privately for staff, also on a newly started bot", async () => {
    const f = caseFixture();
    const { click, driver } = await clickCase(f);
    assert.deepEqual(click.deferReply.calls, [[{ flags: MessageFlags.Ephemeral }]]);
    const sent = lastEdit(click);
    assert.deepEqual(sent.allowedMentions, { parse: [] });
    assert.deepEqual(driver.session.focus, [['case', 'r123-1']]);
    assert.ok(sent.embeds[0].data.footer.text.includes('Case r123-1'));
    assert.equal(control(sent, 'approve').label, 'Approve case');
    const embed = await press(driver, 'back');
    assert.equal(driver.session.mode, 'suspicious');
    assert.ok(embed.data.title.includes('Staff review needed'));
});

test("an alert's Review button refuses members and explains missing cases", async () => {
    const f = caseFixture();
    const { click: memberClick } = await clickCase(f, 'r123-1', null);
    assert.equal(memberClick.reply.calls.length, 1);
    assert.equal(memberClick.deferReply.calls.length, 0);
    const { click: missing } = await clickCase(f, 'r999-1');
    assert.ok(lastEdit(missing).content.includes('no longer available'));
    assert.equal(missing.deferReply.calls[0][0].flags, MessageFlags.Ephemeral);
});

async function openConfig(f, role = ADMIN) {
    const driver = new Driver(f.command);
    await driver.run(slash('config', { role }));
    return driver;
}

async function confirmation(f) {
    await f.tracker.publishLeaderboard(f.channel, '777');
    const driver = await openConfig(f);
    await driver.use('unregister', { role: ADMIN });
    return driver;
}

function staleClick(f, payload, action) {
    return componentInteraction(control(payload, action).custom_id, { role: ADMIN });
}

test('configuration buttons are grey, with the current access emoji and label', async () => {
    for (const [enabled, emoji] of [[true, '✅'], [false, '❌']]) {
        const f = boardSetup();
        f.tracker.data.settings.leaderboard_public = enabled;
        const driver = await openConfig(f);
        assert.deepEqual(rowsOf(driver.payload).map(row => row.components.map(item => item.label)), [
            ['Edit thresholds', 'Edit inviter pattern', 'Edit exclusions', 'Leaderboard access'],
            ['Risk detection', 'Trusted inviters', 'Unregister live board', 'Refresh']]);
        assert.ok(controlsOf(driver.payload).filter(item => item.label !== 'Refresh').every(item => item.style === ButtonStyle.Secondary));
        const refresh = controlByLabel(driver.payload, 'Refresh');
        assert.deepEqual([refresh.style, refresh.emoji.name], [ButtonStyle.Success, '🔄']);
        assert.equal(controlByLabel(driver.payload, 'Leaderboard access').emoji.name, emoji);
        assert.ok(field(driver.embed, 'Access and exclusions').includes(
            `**Member leaderboard access:** **${enabled ? 'Enabled' : 'Disabled'}** ${emoji}`));
    }
});

test('the Risk detection button turns the checks off and on, explains the change and records who made it', async () => {
    const f = boardSetup();
    const driver = await openConfig(f);
    assert.equal(controlByLabel(driver.payload, 'Risk detection').emoji.name, '✅');
    const on = field(driver.embed, 'Risk detection');
    assert.ok(on.includes('**Status:** **Enabled** ✅'));
    assert.ok(on.includes('join bursts, risky joins (Discord spam flags, young accounts, names blocked by AutoMod), inviter patterns '
        + 'and rapid departures'));
    assert.ok(on.includes('Invite counting keeps running whether risk detection is on or off.'));
    assert.ok(on.includes('-# - **Risk detection:** turn these checks and their alerts on or off'));
    const refused = await driver.use('detection', { role: OFFICER });
    assert.equal(refused.deferUpdate.calls.length, 0);
    assert.equal(trackerSettings(f.tracker.data.settings).detection_enabled, true);
    let click = await driver.use('detection', { role: ADMIN });
    assert.equal(f.tracker.store.state.settings.detection_enabled, false);
    assert.equal(controlByLabel(driver.payload, 'Risk detection').emoji.name, '❌');
    const off = field(driver.embed, 'Risk detection');
    for (const text of ['**Status:** **Disabled** ❌', 'Join bursts, risky joins, inviter patterns and rapid departures are not checked',
        'risk scores do not hold referral credit', 'Invite counting and inviter confirmations keep running',
        'cases opened earlier stay in `/invites review`', 'Turning risk detection back on checks every recorded join again.']) {
        assert.ok(off.includes(text), text);
    }
    assert.match(lastEdit(click).content, /^\*\*Update:\*\* Risk detection is off\..*invite counting continues\.$/u);
    assert.deepEqual(lastEdit(click).allowedMentions, { parse: [] });
    click = await driver.use('detection', { role: ADMIN });
    assert.equal(f.tracker.store.state.settings.detection_enabled, true);
    assert.equal(controlByLabel(driver.payload, 'Risk detection').emoji.name, '✅');
    assert.equal(lastEdit(click).content, '**Update:** Risk detection is on. Every recorded join is checked again.');
    const history = Object.values(f.tracker.store.state.configuration_history);
    assert.equal(history.length, 2);
    assert.ok(history.every(entry => entry.actor_id === '777'));
});

test('the configuration shows inviter pattern limits and opens their form', async () => {
    const f = boardSetup();
    const thresholds = field(configEmbed(f.context, f.tracker.data), 'Thresholds');
    assert.ok(thresholds.includes('**Inviter pattern:** 3 young referrals in 24 hours, 5 in 7 days or 10 in 30 days'));
    assert.ok(thresholds.includes('**Inviter pattern:** 3 referred accounts created within 24 hours of each other'));
    assert.ok(thresholds.includes('**Trusted inviters:** 0 (not checked for inviter patterns)'));
    const driver = await openConfig(f);
    const json = (await openForm(driver, 'pattern', ADMIN)).toJSON();
    assert.equal(json.title, 'Inviter pattern check');
    const inputs = json.components.filter(item => item.type === ComponentType.Label);
    assert.deepEqual(Object.fromEntries(inputs.map(item => [item.component.custom_id, item.component.value])),
        { inviter_day_count: '3', inviter_week_count: '5', inviter_month_count: '10', inviter_cluster_count: '3' });
    assert.ok(json.components.length <= 5);
    assert.ok(inputs.every(item => item.description.length <= 100 && item.label.length <= 45));
});

test('settings forms save only their own numbers and name an invalid field', async () => {
    const f = boardSetup();
    const driver = new Driver(f.command);
    await driver.submit(settingsModal('pattern', '777', trackerSettings(f.tracker.data.settings)),
        { inviter_day_count: '4', inviter_week_count: '6', inviter_month_count: '12', inviter_cluster_count: '5' }, { role: ADMIN });
    const saved = trackerSettings(f.tracker.data.settings);
    assert.deepEqual(['inviter_day_count', 'inviter_week_count', 'inviter_month_count', 'inviter_cluster_count', 'young_days']
        .map(key => saved[key]), [4, 6, 12, 5, 7]);
    for (const [group, key, value, expected] of [
        ['pattern', 'inviter_day_count', '1', 'Young referrals within 24 hours must be a whole number from 2 to 100'],
        ['pattern', 'inviter_week_count', 'many', 'Young referrals within 7 days must be a whole number from 2 to 500'],
        ['pattern', 'inviter_cluster_count', '0', 'Accounts created within 24 hours must be a whole number from 2 to 100'],
        ['detection', 'young_days', '', 'Young account age in days must be a whole number from 1 to 365']
    ]) {
        const submit = await driver.submit(settingsModal(group, '777', saved), { [key]: value }, { role: ADMIN });
        assert.ok(lastEdit(submit).content.includes(expected), key);
        assert.equal(submit.deferReply.calls[0][0].flags, MessageFlags.Ephemeral);
        assert.deepEqual(trackerSettings(f.tracker.data.settings), saved);
    }
});

async function openTrusted(f) {
    const driver = await openConfig(f);
    const click = await driver.use('trusted', { role: ADMIN });
    assert.deepEqual(lastEdit(click).allowedMentions, { parse: [] });
    assert.equal(driver.embed.data.title, 'Trusted inviters');
    return driver;
}

async function pickTrusted(driver, ...userIds) {
    const click = await driver.use('trusted', { role: ADMIN, values: userIds.map(String) });
    assert.equal(click.deferUpdate.calls.length, 1);
    return click;
}

const defaultIds = (payload, action) => (control(payload, action).default_values ?? []).map(value => value.id);

test('the trusted inviters panel saves picker changes and returns to the front page', async () => {
    const f = boardSetup();
    for (const userId of [900, 901]) f.guild.addMember(member(userId, f.guild));
    const driver = await openTrusted(f);
    assert.ok(driver.embed.data.description.includes('No trusted inviters.'));
    assert.ok(driver.embed.data.description.includes('Burst, risk and rapid-departure checks still apply'));
    assert.equal(control(driver.payload, 'remove_unavailable'), null);
    const before = driver.payload;
    const click = await pickTrusted(driver, 900, 901);
    assert.equal(lastEdit(click).content, '**Update:** Trusted inviters saved.');
    assert.deepEqual(f.tracker.store.state.settings.trusted_inviters, ['900', '901']);
    assert.ok(driver.embed.data.description.includes('**Trusted inviters (2/25)**\n<@900>\n<@901>'));
    assert.deepEqual(defaultIds(driver.payload, 'trusted'), ['900', '901']);
    const stale = staleClick(f, before, 'front');
    await f.command.handleButton(stale);
    assert.equal(lastReply(stale).content, ENDED_TEXT.c);
    await pickTrusted(driver, 901);
    assert.deepEqual(f.tracker.store.state.settings.trusted_inviters, ['901']);
    await driver.use('front', { role: ADMIN });
    assert.equal(driver.embed.data.title, 'Invite tracker configuration');
    assert.ok(field(driver.embed, 'Thresholds').includes('**Trusted inviters:** 1 (not checked for inviter patterns)'));
});

test('trusted members who left stay until removed explicitly', async () => {
    const f = boardSetup();
    f.guild.addMember(member(900, f.guild));
    await f.tracker.updateTrustedInviters(['900', '950'], [], '777');
    const driver = await openTrusted(f);
    assert.ok(driver.embed.data.description.includes('Unavailable member · `950`'));
    assert.deepEqual(defaultIds(driver.payload, 'trusted'), ['900']);
    await pickTrusted(driver);
    assert.deepEqual(f.tracker.store.state.settings.trusted_inviters, ['950']);
    await driver.use('remove_unavailable', { role: ADMIN });
    assert.deepEqual(f.tracker.store.state.settings.trusted_inviters, []);
    assert.ok(driver.embed.data.description.includes('No trusted inviters.'));
    assert.equal(control(driver.payload, 'remove_unavailable'), null);
});

test('the trusted inviter limit is explained and the saved list is shown again', async () => {
    const f = boardSetup();
    await f.tracker.updateTrustedInviters(Array.from({ length: 20 }, (_, index) => String(5000 + index)), [], '777');
    for (let userId = 6000; userId < 6006; userId++) f.guild.addMember(member(userId, f.guild));
    const driver = await openTrusted(f);
    const click = await pickTrusted(driver, 6000, 6001, 6002, 6003, 6004, 6005);
    assert.ok(lastEdit(click).content.includes('At most 25 trusted inviters can be set'));
    assert.equal(f.tracker.store.state.settings.trusted_inviters.length, 20);
    assert.ok(driver.embed.data.description.includes('(20/25)'));
    assert.deepEqual(defaultIds(driver.payload, 'trusted'), []);
});

test('the trusted inviters panel belongs to the requesting Admin', async () => {
    const f = boardSetup();
    const { session } = await openTrusted(f);
    for (const [options, expected] of [[{ role: ADMIN }, true], [{ role: OFFICER }, false], [{ role: ADMIN, userId: '888' }, false]]) {
        assert.equal(await checkOwnedPanel(f.context.access, baseInteraction(options), session, session.seq), expected);
    }
});

test('the access toggle updates the setting, button and embed both ways', async () => {
    const f = boardSetup();
    const driver = await openConfig(f);
    for (const [expected, emoji] of [[false, '❌'], [true, '✅']]) {
        const click = await driver.use('access', { role: ADMIN });
        assert.equal(f.tracker.store.state.settings.leaderboard_public, expected);
        assert.equal(controlByLabel(driver.payload, 'Leaderboard access').emoji.name, emoji);
        const response = lastEdit(click);
        assert.ok(field(response.embeds[0], 'Access and exclusions').includes(emoji));
        assert.equal(response.content, null);
        assert.deepEqual(response.allowedMentions, { parse: [] });
    }
});

test('Refresh shows access and registration changes made elsewhere', async () => {
    const f = boardSetup();
    const driver = await openConfig(f);
    assert.equal(controlByLabel(driver.payload, 'Unregister live board').disabled, true);
    await f.tracker.publishLeaderboard(f.channel, '777');
    f.tracker.data.settings.leaderboard_public = false;
    await driver.use('refresh', { role: ADMIN });
    assert.equal(controlByLabel(driver.payload, 'Leaderboard access').emoji.name, '❌');
    assert.equal(controlByLabel(driver.payload, 'Unregister live board').disabled, false);
});

test('Refresh removes the link of a deleted board and turns off Unregister', async () => {
    const f = boardSetup();
    await f.tracker.publishLeaderboard(f.channel, '777');
    const driver = await openConfig(f);
    f.channel.fetchMessage.rejects(notFound());
    await driver.use('refresh', { role: ADMIN });
    assert.equal(controlByLabel(driver.payload, 'Unregister live board').disabled, true);
    const boards = fieldStarting(driver.embed, 'Live leaderboards');
    assert.ok(boards.name.endsWith('(0/3)'));
    assert.ok(!boards.value.includes('discord.com/channels'));
});

test('/invites config turns off Unregister only when no board is registered', async () => {
    const f = boardSetup();
    let driver = await openConfig(f);
    assert.equal(controlByLabel(driver.payload, 'Unregister live board').disabled, true);
    assert.ok(field(driver.embed, 'Live leaderboards registered for automatic updates (0/3)').startsWith(
        '- None. Use `/invites perm` to post a live leaderboard.\n**Button to manage `Live leaderboards:`**'));
    await f.tracker.publishLeaderboard(f.channel, '777');
    driver = new Driver(f.command);
    const interaction = await driver.run(slash('config', { role: ADMIN }));
    assert.equal(controlByLabel(driver.payload, 'Unregister live board').disabled, false);
    assert.equal(interaction.deferReply.calls[0][0].flags, MessageFlags.Ephemeral);
});

test('Unregister asks for confirmation without changing the registration', async () => {
    const f = boardSetup();
    const driver = await confirmation(f);
    const buttons = controlsOf(driver.payload);
    assert.deepEqual(buttons.map(item => [item.label, item.style]), [['Unregister', ButtonStyle.Danger],
        ['Unregister & Delete', ButtonStyle.Danger], ['Keep', ButtonStyle.Success], ['Back', ButtonStyle.Secondary]]);
    assert.equal(buttons[3].emoji.name, '⬅️');
    const { description } = driver.embed.data;
    for (const text of ['**Unregister** stops automatic updates',
        'final standings for the dates it covered, without the **Refresh** button',
        'deletes the leaderboard message: https://discord.com/channels/111/222/555\n', '**Keep** changes nothing', 'Invite counts',
        'Deleting the leaderboard message yourself also unregisters it automatically']) {
        assert.ok(description.includes(text), text);
    }
    assert.ok(Object.keys(f.tracker.store.state.leaderboards).length);
    assert.equal(hasHistory(f.tracker), false);
});

test('several boards are listed, and one is chosen before the confirmation', async () => {
    const f = boardSetup();
    f.channel.name = 'invites';
    const first = await f.tracker.publishLeaderboard(f.channel, '777');
    f.tracker.data.leaderboards[first.publication_id].created_at = '2000-01-01T00:00:00.000Z';
    const { channel: other } = channelFixture(f.guild, { id: '333', messageId: '666' });
    const second = await f.tracker.publishLeaderboard(other, '777', { since: new Date(Date.UTC(2026, 10, 18, 12)) });
    const embed = configEmbed(f.context, f.tracker.data);
    assert.equal(field(embed, 'Live leaderboards registered for automatic updates (2/3)'), [
        '- **\\#invites — All Time**\n  - **Live Leaderboard:** https://discord.com/channels/111/222/555\n',
        '  - Invite counts for this leaderboard update continuously!\n\n',
        '- **\\#invites — Since `2026-11-18 12:00 UTC`**\n',
        '  - **Live Leaderboard:** https://discord.com/channels/111/333/666\n',
        '  - Invite counts for this leaderboard update continuously!\n',
        '**Button to manage `Live leaderboards:`**\n',
        '-# - **Unregister live board:** stop a live leaderboard from updating, or delete it'].join(''));
    const sections = Object.fromEntries(embed.data.fields.map(item => [item.name, item.value]));
    assert.ok(sections.Thresholds.includes('review.\n**Buttons to manage `Thresholds:`**\n-# - **Edit thresholds:** '));
    assert.ok(sections.Thresholds.includes('\n-# - **Trusted inviters:** skip '));
    assert.ok(sections['Access and exclusions'].includes(' roles\n**Buttons to manage `Access and exclusions:`**\n-# - **Edit exclusions:** '));
    assert.ok(sections['Storage and attribution'].startsWith('- '));
    assert.ok(sections['Tracking coverage'].startsWith('- **Join records:** '));
    assert.equal(embed.data.fields.at(-1).name, 'Refresh Button');
    assert.equal(Object.hasOwn(sections, 'Buttons'), false);
    const driver = await openConfig(f);
    await driver.use('unregister', { role: ADMIN });
    assert.deepEqual(control(driver.payload, 'board').options.map(option => [option.label, option.value]), [
        ['#invites — All Time · updates continuously', first.publication_id],
        ['#invites — Since 2026-11-18 12:00 UTC · updates continuously', second.publication_id]]);
    await driver.use('board', { role: ADMIN, values: [second.publication_id] });
    assert.equal(driver.session.view.publicationId, second.publication_id);
    assert.ok(driver.embed.data.description.includes('Since `2026-11-18 12:00 UTC`'));
    const click = await driver.use('unregister', { role: ADMIN });
    assert.deepEqual(Object.keys(f.tracker.store.state.leaderboards), [first.publication_id]);
    assert.ok(lastEdit(click).content.startsWith('**Update:** '));
});

test('Back returns from a confirmation to the screen it came from', async () => {
    const f = boardSetup();
    const first = await f.tracker.publishLeaderboard(f.channel, '777');
    let driver = await openConfig(f);
    await driver.use('unregister', { role: ADMIN });
    const back = await driver.use('back', { role: ADMIN });
    assert.equal(driver.session.view.type, 'front');
    assert.equal(lastEdit(back).content, null);
    const { channel: other } = channelFixture(f.guild, { id: '333', messageId: '666' });
    await f.tracker.publishLeaderboard(other, '777');
    driver = await openConfig(f);
    await driver.use('unregister', { role: ADMIN });
    await driver.use('board', { role: ADMIN, values: [first.publication_id] });
    await driver.use('back', { role: ADMIN });
    assert.equal(driver.session.view.type, 'picker');
    assert.equal(Object.keys(f.tracker.store.state.leaderboards).length, 2);
    assert.equal(hasHistory(f.tracker), false);
});

test('a stale configuration panel with no registered board explains that nothing changed', async () => {
    const f = boardSetup();
    await f.tracker.publishLeaderboard(f.channel, '777');
    const driver = await openConfig(f);
    f.tracker.data.leaderboards = {};
    const click = await driver.use('unregister', { role: ADMIN });
    assert.ok(lastEdit(click).content.includes('No live leaderboard is registered'));
    assert.equal(driver.session.view.type, 'front');
    assert.equal(controlByLabel(driver.payload, 'Unregister live board').disabled, true);
    assert.equal(hasHistory(f.tracker), false);
});

test('Keep leaves the board and invite records unchanged', async () => {
    const f = boardSetup();
    const record = addReferral(f.tracker, f.guild, 123);
    const driver = await confirmation(f);
    const { publication_id: publicationId } = liveBoard(f.tracker);
    const click = await driver.use('keep', { role: ADMIN });
    assert.ok(lastEdit(click).content.includes('Kept'));
    assert.equal(driver.session.view.type, 'front');
    assert.equal(controlByLabel(driver.payload, 'Unregister live board').disabled, false);
    assert.equal(liveBoard(f.tracker).publication_id, publicationId);
    assert.ok(Object.hasOwn(f.tracker.data.sessions, record.id));
    assert.equal(hasHistory(f.tracker), false);
});

test('Unregister removes the registration once and keeps the counts and the message', async () => {
    const f = boardSetup();
    const record = addReferral(f.tracker, f.guild, 123);
    const driver = await confirmation(f);
    const click = await driver.use('unregister', { role: ADMIN });
    assert.ok(lastEdit(click).content.includes('final standings'));
    assert.equal(driver.session.view.type, 'front');
    assert.equal(controlByLabel(driver.payload, 'Unregister live board').disabled, true);
    assert.deepEqual(f.tracker.store.state.leaderboards ?? {}, {});
    assert.ok(Object.hasOwn(f.tracker.store.state.sessions, record.id));
    const history = Object.values(f.tracker.store.state.configuration_history);
    assert.equal(history.length, 1);
    assert.equal(history[0].actor_id, '777');
    const final = f.message.edit.last()[0];
    assert.equal(final.embeds[0].data.title, undefined);
    assert.ok(final.embeds[0].data.description.startsWith('### Crow Control Invites Leaderboard\u2002∙\u2002Until <t:'));
    assert.ok(!final.embeds[0].data.description.includes('no longer being updated'));
    assert.deepEqual(final.components, []);
    assert.equal(f.message.delete.calls.length, 0);
});

test('Unregister & Delete removes the board message', async () => {
    const f = boardSetup();
    const driver = await confirmation(f);
    const click = await driver.use('unregister_delete', { role: ADMIN });
    assert.equal(f.message.delete.calls.length, 1);
    assert.equal(f.message.edit.calls.length, 0);
    assert.deepEqual(f.tracker.store.state.leaderboards ?? {}, {});
    assert.equal(Object.values(f.tracker.store.state.configuration_history)[0].reason, 'admin_unregistered_and_deleted');
    assert.ok(lastEdit(click).content.includes('message deleted'));
});

test('Unregister & Delete reports a message that is already gone or cannot be reached', async () => {
    for (const [failure, expected] of [[notFound(), 'already been deleted'], [forbidden(), 'could not be deleted']]) {
        const f = boardSetup();
        const driver = await confirmation(f);
        f.channel.fetchMessage.rejects(failure);
        const click = await driver.use('unregister_delete', { role: ADMIN });
        assert.ok(lastEdit(click).content.includes(expected), expected);
        assert.deepEqual(f.tracker.data.leaderboards ?? {}, {});
    }
});

test('a confirmation checks its owner and current Admin access', async () => {
    const f = boardSetup();
    const { session } = await confirmation(f);
    for (const [options, expected] of [[{ role: ADMIN }, true], [{ role: OFFICER }, false], [{ role: ADMIN, userId: '888' }, false],
        [{ role: LEADER }, true]]) {
        assert.equal(await checkOwnedPanel(f.context.access, baseInteraction(options), session, session.seq), expected);
    }
});

test('an old confirmation cannot unregister a replacement board', async () => {
    const f = boardSetup();
    const driver = await confirmation(f);
    await f.tracker.unregisterLeaderboard('888', liveBoard(f.tracker).publication_id);
    const board = await f.tracker.publishLeaderboard(f.channel, '888');
    const click = await driver.use('unregister', { role: ADMIN });
    assert.equal(storedBoard(f.tracker).publication_id, board.publication_id);
    assert.equal(Object.keys(f.tracker.data.configuration_history).length, 1);
    assert.ok(lastEdit(click).content.includes('No registration was removed'));
});

test('a confirmation cannot be accepted after Keep', async () => {
    const f = boardSetup();
    const driver = await confirmation(f);
    const confirm = driver.payload;
    await driver.use('keep', { role: ADMIN });
    const late = staleClick(f, confirm, 'unregister');
    await f.command.handleButton(late);
    assert.equal(late.deferUpdate.calls.length, 0);
    assert.equal(lastReply(late).content, ENDED_TEXT.c);
    assert.equal(lastReply(late).flags, MessageFlags.Ephemeral);
    assert.ok(Object.keys(f.tracker.data.leaderboards).length);
});

test('accepting a confirmation twice adds one audit entry', async () => {
    const f = boardSetup();
    const driver = await confirmation(f);
    const confirm = driver.payload;
    await driver.use('unregister', { role: ADMIN });
    const again = staleClick(f, confirm, 'unregister');
    await f.command.handleButton(again);
    assert.equal(Object.keys(f.tracker.data.configuration_history).length, 1);
    assert.equal(lastReply(again).content, ENDED_TEXT.c);
});

test('simultaneous clicks on one confirmation unregister once', async () => {
    const f = boardSetup();
    const driver = await confirmation(f);
    const clicks = [staleClick(f, driver.payload, 'unregister'), staleClick(f, driver.payload, 'unregister')];
    await Promise.all(clicks.map(click => f.command.handleButton(click)));
    assert.equal(Object.keys(f.tracker.data.configuration_history).length, 1);
    const refused = clicks.filter(click => click.deferUpdate.calls.length === 0);
    assert.equal(refused.length, 1);
    assert.match(lastReply(refused[0]).content, /already ended/);
});

async function openExclusions(f, page = 0) {
    const driver = await openConfig(f);
    await driver.use('exclusions', { role: ADMIN });
    for (let index = 0; index < page; index++) await driver.use('next', { role: ADMIN });
    return driver;
}

test('Edit exclusions changes the panel in place instead of opening a form', async () => {
    const f = boardSetup();
    const driver = await openConfig(f);
    const front = driver.payload;
    const click = await driver.use('exclusions', { role: ADMIN });
    assert.equal(click.deferUpdate.calls.length, 1);
    assert.equal(click.showModal.calls.length, 0);
    assert.equal(driver.embed.data.title, 'Leaderboard exclusions');
    assert.deepEqual(lastEdit(click).allowedMentions, { parse: [] });
    const stale = staleClick(f, front, 'refresh');
    await f.command.handleButton(stale);
    assert.equal(lastReply(stale).content, ENDED_TEXT.c);
});

test('exclusions use native pickers, grey ID buttons and a Back button on the last row', async () => {
    const f = boardSetup();
    const driver = await openExclusions(f);
    const rows = rowsOf(driver.payload);
    const [members] = rows[0].components;
    const [roles] = rows[1].components;
    assert.deepEqual([members.type, roles.type], [ComponentType.UserSelect, ComponentType.RoleSelect]);
    assert.deepEqual([members.min_values, members.max_values, roles.min_values, roles.max_values], [0, 25, 0, 25]);
    assert.ok(controlsOf(driver.payload).filter(item => item.type === ComponentType.Button)
        .every(item => item.style === ButtonStyle.Secondary));
    assert.deepEqual(rows[2].components.map(item => item.label), ['Member IDs', 'Role IDs']);
    const [back] = rows.at(-1).components;
    assert.deepEqual([back.label, back.emoji.name], ['Back to frontpage', '⬅️']);
    assert.equal(rows.length, 4);
});

test('empty exclusion lists say so, and the page keeps the branding', async () => {
    const f = boardSetup();
    const { embed } = await openExclusions(f);
    assert.equal(embed.data.fields[0].value, 'No members excluded.');
    assert.equal(embed.data.fields[1].value, 'No roles excluded.');
    assert.ok(embed.data.description.includes('/invites rank'));
    assert.equal(embed.data.color, 0x5865F2);
    assert.ok(embed.data.timestamp);
    assert.ok(embed.data.footer.icon_url);
});

test('exclusion lists show current and unavailable members and roles', async () => {
    const f = boardSetup();
    f.guild.addMember(member(900, f.guild));
    f.guild.addRole('444');
    Object.assign(f.tracker.data.settings, { excluded_members: ['900', '950'], excluded_roles: ['444', '499'] });
    const driver = await openExclusions(f);
    const [members, roles] = driver.embed.data.fields.map(item => item.value);
    assert.ok(members.includes('<@900>'));
    assert.ok(members.includes('Unavailable member · `950`'));
    assert.ok(roles.includes('<@&444>'));
    assert.ok(roles.includes('Unavailable role · `499`'));
    assert.deepEqual(defaultIds(driver.payload, 'members'), ['900']);
    assert.deepEqual(defaultIds(driver.payload, 'roles'), ['444']);
});

test('every entry of a long exclusion list can be reached through its pages within embed limits', async () => {
    const f = boardSetup();
    const members = Array.from({ length: 101 }, (_, index) => String(100000000000000000n + BigInt(index)));
    const roles = Array.from({ length: 81 }, (_, index) => String(200000000000000000n + BigInt(index)));
    Object.assign(f.tracker.data.settings, { excluded_members: members, excluded_roles: roles });
    const driver = await openExclusions(f);
    const shownMembers = [], shownRoles = [];
    for (let page = 0; page < 6; page++) {
        if (page) await driver.use('next', { role: ADMIN });
        const { embed } = driver;
        assert.ok(embedLength(embed.data) <= 6000);
        assert.ok(embed.data.fields.every(item => item.value.length <= 1024));
        assert.equal(driver.session.view.pageCount, 6);
        assert.equal(rowsOf(driver.payload).at(-1).components[0].label, 'Back to frontpage');
        shownMembers.push(embed.data.fields[0].value);
        shownRoles.push(embed.data.fields[1].value);
    }
    assert.ok(members.every(id => shownMembers.join('\n').includes(`\`${id}\``)));
    assert.ok(roles.every(id => shownRoles.join('\n').includes(`\`${id}\``)));
});

test('the member picker applies only its own changes and keeps unavailable entries', async () => {
    const f = boardSetup();
    for (const userId of [900, 901, 902]) f.guild.addMember(member(userId, f.guild));
    Object.assign(f.tracker.data.settings, { excluded_members: ['900', '901', '950'], excluded_roles: ['444'] });
    const driver = await openExclusions(f);
    const before = driver.payload;
    await driver.use('members', { role: ADMIN, values: ['900', '902'] });
    const { settings } = f.tracker.store.state;
    assert.deepEqual(settings.excluded_members, ['900', '902', '950']);
    assert.deepEqual(settings.excluded_roles, ['444']);
    assert.equal(driver.embed.data.title, 'Leaderboard exclusions');
    const stale = staleClick(f, before, 'front');
    await f.command.handleButton(stale);
    assert.equal(lastReply(stale).content, ENDED_TEXT.c);
});

test('the role picker adds and removes roles without overwriting member IDs', async () => {
    const f = boardSetup();
    for (const roleId of ['444', '445', '446']) f.guild.addRole(roleId);
    Object.assign(f.tracker.data.settings, { excluded_members: ['900'], excluded_roles: ['444', '445', '499'] });
    const driver = await openExclusions(f);
    const click = await driver.use('roles', { role: ADMIN, values: ['444', '446'] });
    assert.equal(click.isRoleSelectMenu(), true);
    const { settings } = f.tracker.store.state;
    assert.deepEqual(settings.excluded_roles, ['444', '446', '499']);
    assert.deepEqual(settings.excluded_members, ['900']);
});

test('clearing the selection of one page keeps the entries of other pages', async () => {
    const f = boardSetup();
    const identifiers = Array.from({ length: 26 }, (_, index) => String(1000 + index));
    for (const identifier of identifiers) f.guild.addMember(member(identifier, f.guild));
    f.tracker.data.settings.excluded_members = identifiers;
    const driver = await openExclusions(f);
    assert.equal(defaultIds(driver.payload, 'members').length, 20);
    await driver.use('members', { role: ADMIN, values: [] });
    assert.deepEqual(f.tracker.store.state.settings.excluded_members, identifiers.slice(20));
});

test('the picker keeps entries another Admin added after the page opened', async () => {
    const f = boardSetup();
    f.guild.addMember(member(900, f.guild));
    f.tracker.data.settings.excluded_members = ['900'];
    const driver = await openExclusions(f);
    await f.tracker.updateLeaderboardExclusions('excluded_members', ['950'], [], '888');
    await driver.use('members', { role: ADMIN, values: [] });
    assert.deepEqual(f.tracker.store.state.settings.excluded_members, ['950']);
});

test('the ID buttons open separate member and role forms', async () => {
    const f = boardSetup();
    const driver = await openExclusions(f);
    for (const [action, key, title] of [['member_ids', 'excluded_members', 'Leaderboard member IDs'],
        ['role_ids', 'excluded_roles', 'Leaderboard role IDs']]) {
        const json = (await openForm(driver, action, ADMIN)).toJSON();
        assert.equal(json.title, title);
        const { token, id } = parseFormId(json.custom_id);
        assert.equal(f.command.sessions.get(token).forms.get(id).key, key);
    }
});

test('both ID forms explain excluding and stopping exclusions', async () => {
    const f = boardSetup();
    const { session } = await openExclusions(f);
    for (const key of ['excluded_members', 'excluded_roles']) {
        const json = exclusionModal(session, key).toJSON();
        assert.deepEqual(json.components.map(item => item.type), [ComponentType.TextDisplay, ComponentType.Label, ComponentType.Label]);
        const [intro, add, remove] = json.components;
        for (const text of ['Enter numeric Discord IDs', 'Leave a box empty to skip that action', 'commas or newlines']) {
            assert.ok(intro.content.includes(text), text);
        }
        assert.equal(add.label, 'Discord IDs to exclude');
        assert.equal(remove.label, 'Discord IDs to stop excluding');
        assert.ok(add.description.includes('Invites Leaderboard'));
        assert.ok(remove.description.includes('can still hide'));
        assert.ok([add, remove].every(item => item.description.length <= 100));
        assert.deepEqual([add.component.required, remove.component.required], [false, false]);
    }
});

test('ID forms read the inputs inside their labels before saving', async () => {
    for (const [key, action, previous, selected] of [['excluded_members', 'member_ids', '900', '901'],
        ['excluded_roles', 'role_ids', '444', '445']]) {
        const f = boardSetup();
        f.tracker.data.settings[key] = [previous];
        const driver = await openExclusions(f);
        const submit = await driver.submit(await openForm(driver, action, ADMIN), { add: selected, remove: previous }, { role: ADMIN });
        assert.deepEqual(f.tracker.store.state.settings[key], [selected], key);
        assert.equal(submit.editReply.calls.length, 1);
    }
});

test('an ID form adds and removes IDs and updates the open page', async () => {
    const f = boardSetup();
    f.tracker.data.settings.excluded_members = ['900'];
    const driver = await openExclusions(f);
    const submit = await driver.submit(await openForm(driver, 'member_ids', ADMIN), { add: '901, 902\n903', remove: '900' },
        { role: ADMIN });
    assert.deepEqual(f.tracker.store.state.settings.excluded_members, ['901', '902', '903']);
    assert.equal(submit.deferUpdate.calls.length, 1);
    assert.equal(driver.embed.data.title, 'Leaderboard exclusions');
    assert.ok(lastEdit(submit).content.includes('Leaderboard exclusions saved.'));
    assert.equal(submit.followUp.calls.length, 0);
});

test('invalid or conflicting ID form input is refused privately and keeps the settings', async () => {
    for (const [additions, removals] of [['bad-id', ''], ['900', '900'], ['', '']]) {
        const f = boardSetup();
        const driver = await openExclusions(f);
        const submit = await driver.submit(await openForm(driver, 'role_ids', ADMIN), { add: additions, remove: removals },
            { role: ADMIN });
        assert.equal(lastFollowUp(submit).flags, MessageFlags.Ephemeral, `${additions} ${removals}`);
        assert.equal(submit.editReply.calls.length, 0);
        assert.equal(hasHistory(f.tracker), false);
    }
});

test('an ID form checks the Admin, its owner and the open screen before saving', async () => {
    for (const [options, change] of [[{ role: OFFICER }, null], [{ role: ADMIN, userId: '888' }, null], [{ role: ADMIN }, 'ended'],
        [{ role: ADMIN }, 'replaced']]) {
        const f = boardSetup();
        const driver = await openExclusions(f);
        const modal = await openForm(driver, 'member_ids', ADMIN);
        if (change === 'ended') f.command.sessions.end(driver.session);
        if (change === 'replaced') await driver.use('front', { role: ADMIN });
        const submit = await driver.submit(modal, { add: '900' }, options);
        assert.equal(submit.deferUpdate.calls.length, 0, String(change));
        assert.equal(lastReply(submit).flags, MessageFlags.Ephemeral);
        assert.equal(hasHistory(f.tracker), false);
    }
});

test('exclusion page controls need the original Admin and refuse an ended page', async () => {
    const f = boardSetup();
    const driver = await openExclusions(f);
    const { session } = driver;
    for (const [options, expected] of [[{ role: ADMIN }, true], [{ role: OFFICER }, false], [{ role: ADMIN, userId: '888' }, false]]) {
        assert.equal(await checkOwnedPanel(f.context.access, baseInteraction(options), session, session.seq), expected);
    }
    f.command.sessions.end(session);
    const ended = staleClick(f, driver.payload, 'front');
    await f.command.handleButton(ended);
    assert.equal(lastReply(ended).content, ENDED_TEXT.c);
});

test('Back to frontpage shows a fresh front page in the same message without changing settings', async () => {
    const f = boardSetup();
    const driver = await openExclusions(f);
    const before = driver.payload;
    const click = await driver.use('front', { role: ADMIN });
    assert.equal(driver.embed.data.title, 'Invite tracker configuration');
    assert.equal(click.followUp.calls.length, 0);
    assert.equal(hasHistory(f.tracker), false);
    const stale = staleClick(f, before, 'front');
    await f.command.handleButton(stale);
    assert.equal(lastReply(stale).content, ENDED_TEXT.c);
});

test('Next and Previous replace the exclusion page', async () => {
    const f = boardSetup();
    f.tracker.data.settings.excluded_members = Array.from({ length: 25 }, (_, index) => String(1000 + index));
    const driver = await openExclusions(f);
    await driver.use('next', { role: ADMIN });
    assert.equal(driver.session.view.page, 1);
    assert.ok(driver.embed.data.footer.text.endsWith('Page 2/2'));
    await driver.use('previous', { role: ADMIN });
    assert.equal(driver.session.view.page, 0);
});

test('the ID reader removes duplicates and refuses invalid Discord IDs', () => {
    assert.deepEqual(parseExclusionIds('900, 0900\n901'), new Set(['900', '901']));
    for (const value of ['0', '-1', '<@900>', 'abc', '١٢٣', String(2n ** 64n)]) {
        assert.throws(() => parseExclusionIds(value), InviteError, value);
    }
});

test('the command data marks staff and Admin subcommands only where they are required', () => {
    const json = new InvitesCommand({}).data.toJSON();
    for (const option of json.options) {
        if (['config', 'perm'].includes(option.name)) assert.ok(option.description.endsWith('(Admin)'), option.name);
        else if (option.name === 'review') assert.ok(option.description.endsWith('(Officer)'), option.name);
        else assert.ok(!/\((?:Admin|Officer|Staff)\)/u.test(option.description), option.name);
        assert.ok(option.description.length <= 100, option.name);
    }
    assert.ok(!json.options.some(option => option.name === 'show'));
});

test('every invite option has a helpful description', () => {
    const json = new InvitesCommand({}).data.toJSON();
    const descriptions = new Map();
    for (const subcommand of json.options) {
        for (const option of subcommand.options ?? []) {
            const label = `${subcommand.name}:${option.name}`;
            assert.notEqual(option.description, '…', label);
            assert.ok(option.description.length >= 10 && option.description.length <= 100, label);
            descriptions.set(label, option.description);
        }
    }
    assert.deepEqual([...descriptions.keys()].sort(), ['leaderboard:end_time', 'leaderboard:start_time', 'perm:board', 'perm:channel',
        'perm:description', 'perm:end_time', 'perm:required_roles', 'perm:start_time', 'rank:end_time', 'rank:member',
        'rank:start_time', 'review:member']);
    const perm = json.options.find(item => item.name === 'perm');
    assert.deepEqual(perm.options.map(item => item.name), ['channel', 'description', 'start_time', 'end_time', 'required_roles', 'board']);
    assert.deepEqual(perm.options.find(item => item.name === 'channel').channel_types, [ChannelType.GuildText, ChannelType.GuildAnnouncement]);
    assert.equal(perm.options.find(item => item.name === 'board').autocomplete, true);
    assert.ok(descriptions.get('perm:start_time').includes("'now'"));
    assert.ok(descriptions.get('review:member').includes('people who left'));
    for (const name of ['leaderboard', 'rank']) {
        const subcommand = json.options.find(item => item.name === name);
        assert.ok(descriptions.get(`${name}:start_time`).includes('1mo'));
        assert.equal(descriptions.get(`${name}:end_time`),
            "Count up to 'now' (default), a time ago (1m, 1d, 1w, 1mo, 1y), or UTC datetime (2026-12-01 18:00).");
        for (const option of ['start_time', 'end_time']) {
            assert.ok(descriptions.get(`${name}:${option}`).includes('UTC datetime'));
            assert.equal(subcommand.options.find(item => item.name === option).choices, undefined);
        }
    }
});

function listenerFixture({ shutdownSignal = null } = {}) {
    const f = setup();
    const handlers = new Map();
    const pending = [];
    const remove = f.tracker.removeDeletedLeaderboard.bind(f.tracker);
    f.tracker.removeDeletedLeaderboard = (...args) => {
        const result = remove(...args);
        pending.push(result);
        return result;
    };
    register({ on: (event, handler) => handlers.set(event, handler) }, { invites: { tracker: f.tracker }, guildId: GUILD_ID,
        shutdownSignal });
    return { ...f, handlers, pending };
}

test('a departure is queued without the member cache', () => {
    const f = listenerFixture();
    f.handlers.get(Events.GuildMemberRemove)({ id: '123', guild: { id: GUILD_ID }, partial: true });
    const [event] = f.tracker.drain();
    assert.deepEqual(event.slice(0, 2), ['leave', '123']);
});

test('events from other servers are ignored', () => {
    const f = listenerFixture();
    f.handlers.get(Events.GuildMemberAdd)({ id: '1', guild: { id: '222' } });
    f.handlers.get(Events.GuildMemberRemove)({ id: '1', guild: { id: '222' } });
    f.handlers.get(Events.GuildMemberUpdate)({}, { id: '1', guild: { id: '222' } });
    f.handlers.get(Events.InviteCreate)({ code: 'abc', guild: { id: '222' } });
    f.handlers.get(Events.InviteDelete)({ code: 'abc', guild: null });
    assert.deepEqual(f.tracker.drain(), []);
});

test('a resumed session keeps its baseline, but a new session and an outage of the server alone replace it', () => {
    const f = listenerFixture();
    f.tracker.needBaseline = false;
    f.handlers.get(Events.ShardDisconnect)();
    assert.deepEqual([f.tracker.gatewaySuspended, f.tracker.needBaseline], [true, false]);
    f.handlers.get(Events.ShardResume)();
    assert.deepEqual([f.tracker.gatewaySuspended, f.tracker.needBaseline], [false, false]);
    f.handlers.get(Events.ShardReconnecting)();
    assert.equal(f.tracker.gatewaySuspended, true);
    f.handlers.get(Events.ShardReady)();
    assert.deepEqual([f.tracker.gatewaySuspended, f.tracker.needBaseline], [false, true]);
    f.tracker.needBaseline = false;
    f.handlers.get(Events.GuildUnavailable)({ id: '222' });
    assert.equal(f.tracker.gatewaySuspended, false);
    f.handlers.get(Events.GuildUnavailable)({ id: GUILD_ID });
    assert.deepEqual([f.tracker.gatewaySuspended, f.tracker.needBaseline], [true, false]);
    f.handlers.get(Events.GuildAvailable)({ id: GUILD_ID });
    assert.deepEqual([f.tracker.gatewaySuspended, f.tracker.needBaseline], [false, true]);
});

test('single, bulk and channel deletions unregister the matching board', async () => {
    for (const [event, args] of [
        [Events.MessageDelete, [{ guildId: GUILD_ID, channelId: '222', id: '555' }]],
        [Events.MessageBulkDelete, [new Collection([['444', {}], ['555', {}]]), { id: '222', guildId: GUILD_ID }]],
        [Events.ChannelDelete, [{ id: '222', guildId: GUILD_ID }]]
    ]) {
        const f = listenerFixture();
        const { channel } = channelFixture(f.guild);
        await f.tracker.publishLeaderboard(channel, '777');
        f.handlers.get(event)(...args);
        await Promise.all(f.pending);
        assert.deepEqual(f.tracker.store.state.leaderboards ?? {}, {}, event);
    }
});

test('deletions in other servers leave the registration alone', async () => {
    const f = listenerFixture();
    const { channel } = channelFixture(f.guild);
    await f.tracker.publishLeaderboard(channel, '777');
    f.handlers.get(Events.MessageDelete)({ guildId: '222', channelId: '222', id: '555' });
    f.handlers.get(Events.MessageBulkDelete)(new Collection([['555', {}]]), { id: '222', guildId: '222' });
    f.handlers.get(Events.ChannelDelete)({ id: '222', guildId: '222' });
    assert.equal(f.pending.length, 0);
    assert.ok(Object.keys(f.tracker.data.leaderboards).length);
});

test('board cleanup does not start once shutdown has begun', async () => {
    const f = listenerFixture({ shutdownSignal: { aborted: true } });
    const { channel } = channelFixture(f.guild);
    await f.tracker.publishLeaderboard(channel, '777');
    f.handlers.get(Events.MessageDelete)({ guildId: GUILD_ID, channelId: '222', id: '555' });
    assert.equal(f.pending.length, 0);
    assert.ok(Object.keys(f.tracker.data.leaderboards).length);
});
