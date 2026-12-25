'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const { Collection, ChannelType, DiscordAPIError, HTTPError, MessageFlags } = require('discord.js');
const Giveaways = require('../commands/giveaways');
const { resolveRequiredRoleIds, resolveGiveawayPings, giveawayAutocomplete, handleGiveawayButton } = require('../events/giveaways');

test('a long prize with emojis never ends in half a character in the giveaway picker', async () => {
    const records = Array.from({ length: 4 }, (_, index) => ({ giveaway_id: `long-${index}`, status: 'active', winners_total: 1,
        host_text: 'H'.repeat(index), prize: '🎉'.repeat(120), ends_at: '2026-12-31T00:00:00.000Z' }));
    const choices = await giveawayAutocomplete({ options: { getFocused: () => '' } },
        { giveawayStore: { listGiveaways: async () => records } }, { status: 'active' });
    assert.equal(choices.length, 4);
    for (const { name } of choices) {
        assert.ok(name.length <= 100 && name.length >= 98);
        assert.ok(name.isWellFormed());
    }
});

test('a member who lost the required role can leave a giveaway but not join it again', async () => {
    const giveaway = { giveaway_id: 'roles', guild_id: 'guild', channel_id: 'channel', message_id: null, prize: 'Prize', winners_total: 1,
        status: 'active', ends_at: new Date(Date.now() + 3_600_000).toISOString(), required_role_ids: ['123456789012345678'] };
    let entry = { giveaway_id: 'roles', user_id: 'member', joined_at: '2026-12-24T00:00:00.000Z', left_at: null };
    const store = {
        getByMessageId: async () => ['roles', giveaway], getGiveaway: async () => ({ ...giveaway }),
        getEntry: async () => (entry ? { ...entry } : null), saveEntry: async (_id, _user, saved) => { entry = saved; }
    };
    const click = async () => {
        const answers = [];
        const member = { id: 'member', displayName: 'Member', roles: { cache: { some: () => false } }, user: { id: 'member' } };
        const interaction = { customId: 'cc_giveaway:join_leave', message: { id: 'message' }, member, user: { id: 'member' }, client: {},
            guild: { id: 'guild', members: { cache: new Map([['member', member]]), fetch: async () => member } },
            deferReply: async () => { }, editReply: async answer => answers.push(answer), followUp: async answer => answers.push(answer) };
        await handleGiveawayButton(interaction, { giveawayStore: store });
        return answers;
    };
    await click();
    assert.ok(entry.left_at, 'the entry ends, so the member cannot win any more');
    const [answer] = await click();
    assert.match(answer, /You need one of these roles to enter/);
    assert.ok(entry.left_at);
});
const { createInteractionHandler } = require('../app/interactionRouter.js');

const guildId = '1148499020038295582';
const roles = Array.from({ length: 97 }, (_, index) => ({
    id: String(1000000000000000000n + BigInt(index)), name: `Role ${index}`, position: 97 - index, mentionable: index === 70
}));
const guild = { id: guildId, roles: { cache: new Collection(roles.map(role => [role.id, role])) } };
const userId = '291142291073269761';
let fixtureNumber = 0;

function fixture() {
    let record;
    const published = [], refreshed = [], replies = [];
    const message = { id: `mention-message-${++fixtureNumber}`, channelId: 'channel',
        url: 'https://discord.com/channels/1/2/3', async edit(payload) { refreshed.push(payload); return message; } };
    const channel = { type: ChannelType.GuildText, send() {}, messages: { async fetch() { return message; } } };
    const client = { channels: { cache: { get: () => channel } } };
    const store = {
        async createGiveaway(value) { record = structuredClone(value); return record; },
        async updateGiveaway(_id, updates) { record = { ...record, ...structuredClone(updates) }; return record; },
        async getGiveaway() { return structuredClone(record); },
        async listEntries() { return []; }
    };
    const command = new Giveaways({ giveawayStore: store, officerRoleID: roles[0].id });
    const interaction = (values = {}) => ({
        client, guild, guildId, channelId: 'channel', channel,
        user: { id: userId, username: 'Host', toString: () => `<@${userId}>` },
        member: { roles: { cache: new Collection([[roles[0].id, roles[0]]]) } },
        deferred: false, replied: false,
        options: {
            getString(name) { assert.notEqual(name, 'name'); return values[name] ?? null; },
            getInteger: name => values[name] ?? null,
            getAttachment: () => null,
            getBoolean: name => values[name] ?? null
        },
        async deferReply(options) { this.deferred = true; this.ephemeral = Boolean(options?.flags); },
        async reply(payload) { replies.push(payload); },
        async editReply(payload) { published.push(payload); },
        async fetchReply() { return message; },
        async followUp(payload) { replies.push(payload); }
    });
    return { command, store, interaction, published, refreshed, replies,
        get record() { return record; } };
}

test('create and edit expose title and manual mention fields while giveaway search keeps autocomplete', () => {
    const command = new Giveaways({ giveawayStore: {} });
    for (const name of ['create', 'edit']) {
        const options = command.data.toJSON().options.find(option => option.name === name).options;
        assert.ok(options.some(option => option.name === 'title'));
        assert.ok(!options.some(option => option.name === 'name'));
        for (const optionName of ['ping_roles', 'required_role']) {
            const option = options.find(option => option.name === optionName);
            assert.ok(!option.autocomplete);
            assert.equal(option.max_length, 1000);
        }
    }
    assert.equal(command.data.toJSON().options.find(option => option.name === 'edit').options[0].autocomplete, true);
});

test('manual pings accept many roles throughout the guild and both member mention formats without duplicates', () => {
    const selected = [roles[0], roles[35], roles[70], roles[96]];
    const input = [...selected.map(role => `<@&${role.id}>`), `<@${userId}>`, `<@!${userId}>`, `<@&${roles[96].id}>`].join(', ');
    assert.ok(input.length > 100);
    assert.deepEqual(resolveGiveawayPings(guild, input), { roleIds: selected.map(role => role.id), userIds: [userId] });
    assert.deepEqual(resolveGiveawayPings(guild, `<@${userId}>, <@!${userId}>`), { roleIds: [], userIds: [userId] });
    assert.deepEqual(resolveGiveawayPings(guild, ''), { roleIds: [], userIds: [] });
    assert.deepEqual(resolveGiveawayPings(guild, 'Role 96, Role 35'), { roleIds: [roles[96].id, roles[35].id], userIds: [] });
});

test('role and member mentions accept whitespace, punctuation or no separator without dropping recipients', () => {
    const selected = [roles[0], roles[35], roles[96]];
    const roleMentions = selected.map(role => `<@&${role.id}>`);
    const roleIds = selected.map(role => role.id);
    for (const separator of [' ', '  ', '\t', '\n', ', ', '; ', '|', '']) {
        assert.deepEqual(resolveRequiredRoleIds(guild, roleMentions.join(separator)), roleIds);
        assert.deepEqual(resolveGiveawayPings(guild, roleMentions.join(separator)), { roleIds, userIds: [] });
        const mixed = [roleMentions[0], `<@${userId}>`, roleMentions[1], `<@!${userId}>`, roleMentions[2]].join(separator);
        assert.deepEqual(resolveGiveawayPings(guild, mixed), { roleIds, userIds: [userId] });
        assert.throws(() => resolveRequiredRoleIds(guild, mixed), /Only roles/u);
    }
});

test('required roles stay role-only and ping inputs reject malformed or unintended mentions', () => {
    assert.deepEqual(resolveRequiredRoleIds(guild, `<@&${roles[70].id}>, <@&${roles[96].id}>`), [roles[70].id, roles[96].id]);
    assert.throws(() => resolveRequiredRoleIds(guild, `<@${userId}>`), /Only roles/u);
    for (const input of ['@everyone', '@here', '<#123456789012345678>', '<@bad>', '<@99999999999999999999>', 'Missing Role']) {
        assert.throws(() => resolveGiveawayPings(guild, input));
    }
    // ping_roles accepts members, so a malformed member mention is reported as one rather than as a missing role.
    for (const input of ['<@bad>', '<@!>', `<@&${roles[0].id}> <@12345>`]) {
        assert.throws(() => resolveGiveawayPings(guild, input), /^Error: Please select a valid member with @\.$/u);
    }
    assert.throws(() => resolveRequiredRoleIds(guild, '<@bad>'), /is not a role! Only roles are accepted!/u);
    assert.throws(() => resolveGiveawayPings(null, `<@${userId}>`), /inside a server/u);
    const shortNames = { id: guildId, roles: { cache: new Collection(roles.map((role, index) => [role.id, { ...role, name: `R${index}` }])) } };
    assert.throws(() => resolveGiveawayPings(shortNames, roles.map((_, index) => `R${index}`).join(',')), /Too many/u);
    assert.throws(() => resolveRequiredRoleIds(shortNames, roles.slice(0, 50).map((_, index) => `R${index}`).join(',')), /Too many required/u);
});

test('title and explicit role/member pings are saved and rendered on create, then updated without repinging', async () => {
    const f = fixture();
    await f.command.create(f.interaction({ duration: '24h', winners: 1, prize: 'Coin Capsule', title: ' Capsule giveaway ',
        ping_roles: `<@&${roles[96].id}> <@${userId}>`, required_role: `<@&${roles[70].id}>` }));
    assert.equal(f.record.name, 'Capsule giveaway');
    assert.deepEqual(f.record.ping_role_ids, [roles[96].id]);
    assert.deepEqual(f.record.ping_user_ids, [userId]);
    assert.deepEqual(f.record.required_role_ids, [roles[70].id]);
    assert.equal(f.published[0].embeds[0].toJSON().title, 'Capsule giveaway');
    assert.ok(f.published[0].content.includes(`<@&${roles[96].id}> <@${userId}>`));
    assert.deepEqual(f.published[0].allowedMentions, { parse: [], roles: [roles[96].id], users: [userId] });

    const otherUser = '291142291073269762';
    await f.command.edit(f.interaction({ giveaway: f.record.giveaway_id, title: ' Updated capsule giveaway ',
        ping_roles: `<@!${otherUser}>`, required_role: `<@&${roles[35].id}> <@&${roles[96].id}>` }));
    assert.equal(f.record.name, 'Updated capsule giveaway');
    assert.deepEqual(f.record.ping_role_ids, []);
    assert.deepEqual(f.record.ping_user_ids, [otherUser]);
    assert.deepEqual(f.record.required_role_ids, [roles[35].id, roles[96].id]);
    assert.equal(f.refreshed[0].embeds[0].toJSON().title, 'Updated capsule giveaway');
    assert.ok(f.refreshed[0].content.includes(`<@${otherUser}>`));
    assert.deepEqual(f.refreshed[0].allowedMentions, { parse: [] });
});

test('selected recipients are mentioned in the first response, before the giveaway is saved', async () => {
    const f = fixture();
    const interaction = f.interaction({ duration: '24h', winners: 1, prize: 'Prize',
        ping_roles: `<@&${roles[96].id}> <@${userId}>` });
    const responses = [];
    interaction.deferReply = async () => assert.fail('A deferred reply cannot notify the recipients');
    interaction.reply = async payload => { responses.push([payload, f.record]); };
    await f.command.create(interaction);

    const allowedMentions = { parse: [], roles: [roles[96].id], users: [userId] };
    const content = `<@&${roles[96].id}> <@${userId}>\n**🎉  Active Giveaway!  🎉**`;
    assert.deepEqual(responses, [[{ content, allowedMentions }, undefined]]);
    assert.equal(f.published.length, 1);
    assert.equal(f.published[0].content, content);
    assert.deepEqual(f.published[0].allowedMentions, allowedMentions);
    assert.equal(f.published[0].components[0].toJSON().components[0].custom_id, 'cc_giveaway:join_leave');
});

test('a giveaway without recipients keeps the loading response', async () => {
    const f = fixture();
    const interaction = f.interaction({ duration: '24h', winners: 1, prize: 'Prize' });
    let deferrals = 0;
    interaction.deferReply = async () => { deferrals++; };
    interaction.reply = async () => assert.fail('Nobody is mentioned');
    await f.command.create(interaction);
    assert.equal(deferrals, 1);
    assert.equal(f.published[0].content, '**🎉  Active Giveaway!  🎉**');
    assert.deepEqual(f.published[0].allowedMentions, { parse: [], roles: [], users: [] });
});

test('an invalid giveaway is rejected privately and mentions nobody', async () => {
    for (const values of [{ ping_roles: '@everyone' }, { ping_roles: 'Missing Role' },
        { duration: 'soon', ping_roles: `<@${userId}>` }, { color: 'nothing', ping_roles: `<@${userId}>` }]) {
        const f = fixture();
        const interaction = f.interaction({ duration: '24h', winners: 1, prize: 'Prize', ...values });
        interaction.deferReply = async () => assert.fail('An invalid giveaway must not be acknowledged publicly');
        await f.command.create(interaction);
        assert.equal(f.replies.length, 1);
        assert.equal(f.replies[0].flags, MessageFlags.Ephemeral);
        assert.equal(f.record, undefined);
        assert.deepEqual(f.published, []);
    }
});

test('a giveaway that cannot be saved or published keeps no announcement or Enter button, and only a pinged reply shows why', async t => {
    const logged = [];
    t.mock.method(console, 'error', (...args) => { logged.push(args); });
    const webhook = 'https://discord.com/api/v10/webhooks/1/interaction-token/messages/@original';
    const publishErrors = {
        network: () => Object.assign(new Error('other side closed'), { code: 'ECONNRESET', url: webhook }),
        discord: () => new DiscordAPIError({ code: 50035, message: 'Invalid Form Body' }, 50035, 400, 'PATCH', webhook, {}),
        'Discord outage': () => new HTTPError(502, 'Bad Gateway', 'PATCH', webhook, {}),
        'missing permission': () => new DiscordAPIError({ code: 50013, message: 'Missing Permissions' }, 50013, 403, 'PATCH', webhook, {}),
        'publish and delete': () => new DiscordAPIError({ code: 50035, message: 'Invalid Form Body' }, 50035, 400, 'PATCH', webhook, {})
    };
    const saved = 'The giveaway could not be saved. Please try again.';
    const published = 'The giveaway could not be published. Please try again.';
    const discordError = 'Discord returned an error while creating the giveaway.';
    const expected = { save: saved, 'store read': published, network: published, discord: discordError, 'Discord outage': discordError,
        'missing permission': 'Missing permission to post in this channel.', 'publish and delete': discordError, 'message ID': saved };
    for (const ping_roles of [null, `<@&${roles[96].id}> <@${userId}>`]) {
        for (const failure of Object.keys(expected)) {
            const f = fixture();
            const interaction = f.interaction({ duration: '24h', winners: 1, prize: 'Prize', ping_roles });
            const shown = {};
            const followUps = [];
            let edits = 0;
            let deleted = false;
            Object.assign(interaction, {
                commandName: 'giveaway', isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false,
                isUserSelectMenu: () => false, isChannelSelectMenu: () => false, isRoleSelectMenu: () => false, isModalSubmit: () => false,
                isMessageContextMenuCommand: () => false, isChatInputCommand: () => true,
                async reply(payload) { Object.assign(shown, payload); this.replied = true; },
                async deleteReply() { deleted = true; },
                async followUp(payload) { followUps.push(payload); },
                async editReply(payload) {
                    Object.assign(shown, payload);
                    if (publishErrors[failure] && ++edits === 1) throw publishErrors[failure]();
                }
            });
            interaction.options.getSubcommand = () => 'create';
            if (failure === 'save') f.store.createGiveaway = async () => { throw new Error('disk full'); };
            if (failure === 'store read') f.store.listEntries = async () => { throw new Error('Lock wait timeout exceeded'); };
            if (failure === 'publish and delete') f.store.updateGiveaway = async () => { throw new Error('disk full'); };
            if (failure === 'message ID') {
                const update = f.store.updateGiveaway;
                f.store.updateGiveaway = async (id, changes) => { if (changes.message_id) throw new Error('disk full'); return update(id, changes); };
            }
            await createInteractionHandler({
                lifecycle: { stopping: false }, interactionDiagnostics: { track() {}, describe: () => 'failed' },
                commandMap: new Map([['giveaway', f.command]]), botDiagnostics: { secrets: [] }, consoleObject: { error() {} }
            })(interaction);
            await new Promise(resolve => setImmediate(resolve));

            const label = `${failure}, ${ping_roles ? 'pinged' : 'not pinged'}`;
            assert.equal(f.record?.status, failure === 'save' ? undefined : failure === 'publish and delete' ? 'active' : 'deleted', label);
            if (ping_roles) {
                assert.equal(deleted, false, label);
                assert.deepEqual(followUps, [], label);
                assert.equal(shown.content, expected[failure], label);
                assert.ok(!shown.components?.length, label);
                assert.ok(!shown.embeds?.length, label);
            } else {
                assert.equal(deleted, true, label);
                assert.equal(followUps.length, 1, label);
                assert.equal(followUps[0].flags, MessageFlags.Ephemeral, label);
                assert.equal(followUps[0].content, expected[failure], label);
            }
        }
    }
    assert.equal(logged.length, 18);
    assert.equal(logged.filter(([line]) => /stays active without its message; it could not be marked deleted:$/u.test(line)).length, 2,
        'a record that could not be removed after a failed publish is reported');
    assert.doesNotMatch(inspect(logged), /interaction-token/u);
});

test('members without a staff role can ping members and roles that everyone can mention', async () => {
    const f = fixture();
    const interaction = f.interaction({ duration: '24h', winners: 1, prize: 'Prize',
        ping_roles: `<@&${roles[70].id}> <@${userId}>` });
    interaction.member.roles.cache.clear();
    await f.command.create(interaction);
    assert.deepEqual(f.replies[0].allowedMentions, { parse: [], roles: [roles[70].id], users: [userId] });
    assert.deepEqual(f.record.ping_role_ids, [roles[70].id]);
    assert.deepEqual(f.record.ping_user_ids, [userId]);
});

test('a role that not everyone can mention is refused privately to members and accepted from leaders, admins and Officers', async () => {
    const restricted = `<@&${roles[70].id}> <@&${roles[96].id}> <@${userId}>`;
    for (const ping_roles of [restricted, 'Role 70, Role 96', roles[96].id]) {
        const f = fixture();
        const interaction = f.interaction({ duration: '24h', winners: 1, prize: 'Prize', ping_roles });
        interaction.member.roles.cache.clear();
        interaction.deferReply = async () => assert.fail('A refused ping must not be acknowledged publicly');
        await f.command.create(interaction);
        assert.deepEqual(f.replies, [{ content: '**Role 96** can only be pinged by Officers!\n- Select members, or roles that everyone can mention.',
            flags: MessageFlags.Ephemeral }]);
        assert.equal(f.record, undefined);
        assert.deepEqual(f.published, []);
    }
    for (const [key, role] of [['leaderRoleID', roles[1]], ['adminRoleID', roles[2]], ['officerRoleID', roles[3]]]) {
        const f = fixture();
        f.command.config[key] = role.id;
        const interaction = f.interaction({ duration: '24h', winners: 1, prize: 'Prize', ping_roles: restricted });
        interaction.member.roles.cache = new Collection([[role.id, role]]);
        await f.command.create(interaction);
        assert.deepEqual(f.record.ping_role_ids, [roles[70].id, roles[96].id], key);
    }
});

test('a refused list of many long role names fits in one reply', async () => {
    const f = fixture();
    const named = roles.slice(0, 60).map((role, index) => ({ ...role, name: `${index} ${'x'.repeat(96)}` }));
    const interaction = f.interaction({ duration: '24h', winners: 1, prize: 'Prize',
        ping_roles: named.map(role => `<@&${role.id}>`).join('') });
    interaction.guild = { id: guildId, roles: { cache: new Collection(named.map(role => [role.id, role])) } };
    interaction.member.roles.cache.clear();
    await f.command.create(interaction);
    assert.match(f.replies[0].content, / and 50 more can only be pinged by Officers!/u);
    assert.ok(f.replies[0].content.length <= 2000);
    assert.equal(f.record, undefined);
});

test('refused role names are escaped and a long list stays within one reply', async () => {
    const f = fixture();
    const named = roles.slice(0, 40).map((role, index) => ({ ...role, mentionable: false,
        name: index === 0 ? '**VIP**_members' : '_'.repeat(100) }));
    const interaction = f.interaction({ duration: '24h', winners: 1, prize: 'Prize', ping_roles: named.map(role => `<@&${role.id}>`).join('') });
    interaction.guild = { id: guildId, roles: { cache: new Collection(named.map(role => [role.id, role])) } };
    interaction.member.roles.cache.clear();
    await f.command.create(interaction);
    const { content } = f.replies[0];
    assert.ok(content.startsWith('**\\*\\*VIP\\*\\*\\_members, '), content.slice(0, 40));
    assert.match(content, / and \d+ more can only be pinged by Officers!/u);
    assert.ok(content.length <= 2000, String(content.length));
    assert.equal(f.record, undefined);
});

test('clearing pings removes both role and member recipients and blank edit fields preserve existing recipients', async () => {
    const f = fixture();
    await f.command.create(f.interaction({ duration: '24h', winners: 1, prize: 'Prize', ping_roles: `<@${userId}>` }));
    await f.store.updateGiveaway(f.record.giveaway_id, { message_id: null, ping_role_ids: [roles[96].id] });
    await f.command.edit(f.interaction({ giveaway: f.record.giveaway_id, title: 'New title' }));
    assert.deepEqual(f.record.ping_role_ids, [roles[96].id]);
    assert.deepEqual(f.record.ping_user_ids, [userId]);
    await f.command.edit(f.interaction({ giveaway: f.record.giveaway_id, remove_ping_roles: true }));
    assert.deepEqual(f.record.ping_role_ids, []);
    assert.deepEqual(f.record.ping_user_ids, []);
});

test('member mentions do not bypass Officer-only required roles', async () => {
    const f = fixture();
    const interaction = f.interaction({ duration: '24h', winners: 1, prize: 'Prize', required_role: `<@&${roles[96].id}>` });
    interaction.member.roles.cache.clear();
    await f.command.create(interaction);
    assert.equal(f.record, undefined);
    assert.match(f.replies[0].content, /Officer-only/u);
});

test('giveaway autocomplete answers from known giveaways when the MySQL lookup is slow', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const lookups = [];
    const store = {
        listGiveaways(status, { cachedOnly = false } = {}) {
            lookups.push([status, cachedOnly]);
            return cachedOnly ? Promise.resolve([{ giveaway_id: 'g1', prize: 'Shiny', host_text: 'Staff' }]) : new Promise(() => {});
        }
    };
    const pending = giveawayAutocomplete({ options: { getFocused: () => '' } }, { giveawayStore: store }, { status: 'active' });
    t.mock.timers.tick(1500);
    const choices = await pending;
    assert.deepEqual(lookups, [['active', false], ['active', true]]);
    assert.deepEqual(choices.map(choice => choice.value), ['g1']);
});

const autocompleteRecord = (id, prize) => ({ giveaway_id: id, prize, host_text: 'Staff' });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const autocompleteKeystroke = (store, status) =>
    giveawayAutocomplete({ options: { getFocused: () => '' } }, { giveawayStore: store }, { status });

test('keystrokes share one pending MySQL lookup, and the next keystroke after it settles starts a fresh one', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let mysqlLookups = 0, release;
    const store = {
        listGiveaways(status, { cachedOnly = false } = {}) {
            if (cachedOnly) return Promise.resolve([autocompleteRecord('cached', 'Cached')]);
            mysqlLookups++;
            return mysqlLookups === 1 ? new Promise(resolve => { release = resolve; })
                : Promise.resolve([autocompleteRecord('fresh', 'Fresh')]);
        }
    };
    for (let keystroke = 0; keystroke < 3; keystroke++) {
        const pending = autocompleteKeystroke(store, 'active');
        t.mock.timers.tick(1500);
        assert.deepEqual((await pending).map(choice => choice.value), ['cached']);
    }
    assert.equal(mysqlLookups, 1);
    release([autocompleteRecord('late', 'Late')]);
    await nextTurn();
    assert.deepEqual((await autocompleteKeystroke(store, 'active')).map(choice => choice.value), ['fresh']);
    assert.equal(mysqlLookups, 2);
});

test('a shared lookup that rejects after its keystrokes were answered is never an unhandled rejection', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));
    let mysqlLookups = 0, fail;
    const store = {
        listGiveaways(status, { cachedOnly = false } = {}) {
            if (cachedOnly) return Promise.resolve([]);
            mysqlLookups++;
            return new Promise((resolve, reject) => { fail = reject; });
        }
    };
    const pending = autocompleteKeystroke(store, 'all');
    t.mock.timers.tick(1500);
    assert.deepEqual(await pending, []);
    fail(new Error('MySQL lookup failed after the answer'));
    for (let turn = 0; turn < 3; turn++) await nextTurn();
    assert.deepEqual(unhandled, []);
    const next = autocompleteKeystroke(store, 'all');
    t.mock.timers.tick(1500);
    await next;
    assert.equal(mysqlLookups, 2, 'A settled lookup is cleared, so the next keystroke starts a new one');
});

test('giveaway autocomplete still works and stale role autocomplete requests receive an empty response', async () => {
    const command = new Giveaways({ giveawayStore: { async listGiveaways() { return []; } } });
    for (const name of ['giveaway', 'ping_roles', 'required_role']) {
        let response;
        await command.handleAutocomplete({ commandName: 'giveaway',
            options: { getSubcommand: () => 'edit', getFocused: withMetadata => withMetadata ? { name, value: 'missing' } : 'missing' },
            async respond(choices) { response = choices; } });
        assert.deepEqual(response, []);
    }
});
