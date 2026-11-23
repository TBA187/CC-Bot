// Check the /welcome reply and the join message: acknowledgement, mentions and images.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { MessageFlags } = require('discord.js');
const Welcome = require('../commands/welcome.js');
const guildMemberAdd = require('../events/guildMemberAdd.js');

const MEMBER_ID = '123456789012345678';
const CONFIG = { leaderRoleID: 'leader', adminRoleID: 'admin', officerRoleID: 'officer' };

function member(guild) {
    return { id: MEMBER_ID, guild, user: { username: 'NewMember' },
        displayAvatarURL: () => 'https://example.com/avatar.png' };
}

function interaction(target, role = 'officer') {
    const calls = [];
    const i = { calls, user: { id: 'caller' }, member: { roles: [role] }, guild: { memberCount: 42 },
        options: { getMember: () => target } };
    for (const name of ['reply', 'deferReply', 'editReply', 'followUp']) i[name] = async payload => { calls.push([name, payload]); };
    return i;
}

test('/welcome answers with one public reply that uploads nothing and notifies only the member', async () => {
    const i = interaction(member());
    await new Welcome(CONFIG).execute(i);
    assert.deepEqual(i.calls.map(call => call[0]), ['reply']);
    const payload = i.calls[0][1];
    assert.equal(payload.files, undefined);
    assert.equal(payload.flags, undefined);
    assert.ok(payload.content.includes(`<@${MEMBER_ID}>`));
    assert.deepEqual(payload.allowedMentions, { users: [MEMBER_ID] });
    const embed = payload.embeds[0].toJSON();
    assert.doesNotMatch(JSON.stringify(embed), /attachment:\/\//u);
    assert.match(embed.footer.icon_url, /^https:\/\//u);
    assert.match(embed.footer.text, /42 members/u);
});

test('/welcome is limited to Leaders, Admins and Officers', async () => {
    for (const role of ['leader', 'admin', 'officer']) {
        const i = interaction(member(), role);
        await new Welcome(CONFIG).execute(i);
        assert.ok(i.calls[0][1].embeds, role);
    }
    for (const config of [CONFIG, {}]) {
        const i = interaction(member(), 'member');
        i.options.getMember = () => assert.fail('The selected member must not be read.');
        await new Welcome(config).execute(i);
        assert.deepEqual(i.calls, [['reply', { content: '### ❌  No permission!', flags: MessageFlags.Ephemeral }]]);
    }
});

test('/welcome rejects a user who is not in the server privately', async () => {
    const i = interaction(null);
    await new Welcome(CONFIG).execute(i);
    assert.deepEqual(i.calls.map(call => call[0]), ['reply']);
    assert.equal(i.calls[0][1].flags, MessageFlags.Ephemeral);
    assert.equal(i.calls[0][1].embeds, undefined);
});

test('the join message attaches its banner from any working directory and notifies only the member', async t => {
    const sent = [];
    const channel = { isTextBased: () => true, send: async payload => { sent.push(payload); } };
    const guild = { memberCount: 42, channels: { cache: new Map([['welcome', channel]]) } };
    t.mock.method(process, 'cwd', () => 'elsewhere');
    await guildMemberAdd.execute(member(guild), { welcomeChannelID: 'welcome' });
    assert.equal(sent.length, 1);
    const [payload] = sent;
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    assert.deepEqual(payload.allowedMentions, { users: [MEMBER_ID] });
    const images = [...JSON.stringify(payload.components.map(item => item.toJSON())).matchAll(/attachment:\/\/([\w.]+)/gu)].map(match => match[1]);
    assert.deepEqual(images, payload.files.map(file => file.name));
    assert.ok(fs.existsSync(payload.files[0].attachment));

    await guildMemberAdd.execute(member(guild), { welcomeChannelID: 'missing' });
    assert.equal(sent.length, 1);
});
