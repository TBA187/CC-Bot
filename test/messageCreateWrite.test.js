const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection, PermissionFlagsBits } = require('discord.js');

const messageCreate = require('../events/messageCreate.js');

function fixture(content, role = 'member-role', config = {}) {
    const calls = [];
    const sentMessage = { id: 'sent-message', url: 'https://discord.com/channels/guild/channel/sent-message' };
    const message = {
        content,
        guild: { id: 'guild' },
        author: { id: 'author', username: 'Member', displayName: 'Guild Member', bot: false },
        member: { roles: { cache: new Collection([[role, { id: role }]]) } },
        attachments: new Collection(),
        mentions: { members: new Collection(), roles: new Collection() },
        channel: {
            id: 'channel',
            permissionsFor: () => ({ has: () => false }),
            send: async payload => {
                calls.push(['send', payload]);
                return sentMessage;
            }
        },
        client: {
            channels: {
                fetch: async id => {
                    calls.push(['fetch-log', id]);
                    return { send: async payload => calls.push(['send-log', payload]) };
                }
            }
        },
        reply: async payload => calls.push(['reply', payload]),
        delete: async () => calls.push(['delete'])
    };
    return {
        calls, message, sentMessage,
        config: {
            leaderRoleID: 'leader-role', adminRoleID: 'admin-role', officerRoleID: 'officer-role',
            ignoredLogChannels: [], ...config
        }
    };
}

test('write commands require an exact lowercase name followed by whitespace or end of input', async () => {
    for (const prefix of ['!', '?']) {
        for (const suffix of ['r hello', 'Anything', '-h hidden', '_extra text', '! text', '. text']) {
            const state = fixture(`${prefix}write${suffix}`);
            await messageCreate.execute(state.message, state.config);
            assert.deepEqual(state.calls, [], `${prefix}write${suffix} must not execute`);
        }
        for (const content of [`${prefix}Write text`, `${prefix}WRITE text`, ` ${prefix}write text`]) {
            const state = fixture(content);
            await messageCreate.execute(state.message, state.config);
            assert.deepEqual(state.calls, [], `${content} must retain existing case/prefix handling`);
        }
        for (const separator of [' ', '\t', '\n', '\r\n', '  ']) {
            const state = fixture(`${prefix}write${separator}first line\nsecond line`, 'officer-role');
            await messageCreate.execute(state.message, state.config);
            assert.deepEqual(state.calls, [['send', { content: 'first line\nsecond line', files: [] }]]);
        }
        const state = fixture(`${prefix}write`, 'officer-role');
        state.message.attachments.set('image', { url: 'https://example.test/image.png' });
        await messageCreate.execute(state.message, state.config);
        assert.deepEqual(state.calls, [['send', { content: null, files: ['https://example.test/image.png'] }]]);
    }
});

test('regular write commands retain member attribution and omit it for Leader, Admin and Officer', async () => {
    for (const prefix of ['!', '?']) {
        for (const role of ['member-role', 'leader-role', 'admin-role', 'officer-role']) {
            const state = fixture(`${prefix}write Message\nwith two lines`, role);
            state.message.attachments.set('first', { url: 'https://example.test/first.png' });
            state.message.attachments.set('second', { url: 'https://example.test/second.png' });
            await messageCreate.execute(state.message, state.config);
            const member = role === 'member-role';
            assert.deepEqual(state.calls, [['send', {
                content: 'Message\nwith two lines' + (member ? '\n\n-# - Message created by <@author>' : ''),
                files: ['https://example.test/first.png', 'https://example.test/second.png'],
                ...(member && { allowedMentions: { parse: ['users'], roles: [] } })
            }]]);
        }
        const state = fixture(`${prefix}write`);
        await messageCreate.execute(state.message, state.config);
        assert.equal(state.calls[0][1].content, '-# - Message created by <@author>');
    }
});

test('members cannot use the bot to ping @everyone or roles they may not mention themselves', async () => {
    for (const role of ['member-role', 'leader-role', 'admin-role', 'officer-role']) {
        const state = fixture('?write @everyone @here <@&open> <@&locked> <@friend>', role);
        state.message.mentions.roles.set('open', { id: 'open', mentionable: true });
        state.message.mentions.roles.set('locked', { id: 'locked', mentionable: false });
        await messageCreate.execute(state.message, state.config);
        assert.deepEqual(state.calls[0][1].allowedMentions,
            role === 'member-role' ? { parse: ['users'], roles: ['open'] } : undefined, role);
    }
});

test('a member who may mention everyone in the channel can do so through the bot', async () => {
    const state = fixture('?write @everyone');
    state.message.channel.permissionsFor = member => ({ has: permission => member === state.message.member && permission === PermissionFlagsBits.MentionEveryone });
    await messageCreate.execute(state.message, state.config);
    assert.equal(state.calls[0][0], 'send');
    assert.equal('allowedMentions' in state.calls[0][1], false);
});

test('a text that Discord would refuse is answered with the number of characters to remove', async () => {
    const line = '\n\n-# - Message created by <@author>';
    for (const [role, limit] of [['member-role', 2000 - line.length], ['officer-role', 2000]]) {
        // An emoji counts as one character.
        const fits = fixture(`?write ${'🪶'.repeat(limit)}`, role);
        await messageCreate.execute(fits.message, fits.config);
        assert.equal(fits.calls[0][0], 'send', role);
        const tooLong = fixture(`?write ${'a'.repeat(limit + 7)}`, role);
        await messageCreate.execute(tooLong.message, tooLong.config);
        assert.equal(tooLong.calls.length, 1, role);
        assert.equal(tooLong.calls[0][0], 'reply');
        assert.match(tooLong.calls[0][1].content, /\*\*7\*\* characters too long/u);
    }
});

test('the existing hidden flag is staff-only and deletes the source only after publication', async () => {
    for (const prefix of ['!', '?']) {
        for (const role of ['member-role', 'leader-role', 'admin-role', 'officer-role']) {
            const state = fixture(`${prefix}write -h Hidden\nmessage`, role);
            await messageCreate.execute(state.message, state.config);
            if (role === 'member-role') {
                assert.deepEqual(state.calls, [['reply', {
                    content: '### ❌  You do not have permission to use the hidden flag (-h)!'
                }]]);
            } else {
                assert.deepEqual(state.calls, [['send', { content: 'Hidden\nmessage', files: [] }], ['delete']]);
            }
        }
        for (const content of ['-h', '-hello', '-h\ttext', '-h\ntext']) {
            const state = fixture(`${prefix}write ${content}`);
            await messageCreate.execute(state.message, state.config);
            assert.deepEqual(state.calls, [['send', {
                content: `${content}\n\n-# - Message created by <@author>`, files: [],
                allowedMentions: { parse: ['users'], roles: [] }
            }]]);
        }
    }
});

test('write publication keeps message.client audit delivery, hidden labels and ignored destinations', async () => {
    for (const hidden of [false, true]) {
        const state = fixture(`!write ${hidden ? '-h ' : ''}Logged text`, 'officer-role', { logChannelID: 'log-channel' });
        await messageCreate.execute(state.message, state.config);
        assert.deepEqual(state.calls.map(([type]) => type), hidden
            ? ['send', 'delete', 'fetch-log', 'send-log']
            : ['send', 'fetch-log', 'send-log']);
        assert.equal(state.calls.find(([type]) => type === 'fetch-log')[1], 'log-channel');
        const payload = state.calls.at(-1)[1];
        const embed = payload.embeds[0].toJSON();
        assert.equal(embed.title, `💻 \u2002\`?write${hidden ? ' -h' : ''}\` command used!`);
        assert.equal(embed.fields.find(field => field.name === 'Message ID').value, '`sent-message`');
        assert.equal(embed.fields.find(field => field.name === 'Message Link').value, `[Jump to message ↗️](${state.sentMessage.url})`);
        assert.equal(embed.fields.at(-1).value, '```text\nLogged text\n```');
        assert.equal(embed.footer.text, 'Crow Control Logs');
        assert.equal(payload.files[0].name, 'cc_logo.webp');
    }
    const state = fixture('?write text', 'officer-role', { logChannelID: 'log-channel', ignoredLogChannels: ['channel'] });
    await messageCreate.execute(state.message, state.config);
    assert.deepEqual(state.calls.map(([type]) => type), ['send']);
});

test('welcome prefix commands are limited to Leaders, Admins and Officers', async () => {
    for (const prefix of ['!', '?']) {
        for (const role of ['leader-role', 'admin-role', 'officer-role']) {
            const state = fixture(`${prefix}welcome <@new-member>`, role);
            state.message.mentions.members.set('new-member', { id: 'new-member' });
            await messageCreate.execute(state.message, state.config);
            assert.equal(state.calls[0][0], 'send');
            assert.match(state.calls[0][1], /Welcome to Crow Control, <@new-member>/);
            assert.match(state.calls[0][1], /<#1469101041189523657>/);
            state.calls.length = 0;
            state.message.mentions.members.clear();
            await messageCreate.execute(state.message, state.config);
            assert.deepEqual(state.calls, [['reply', { content: '### ❌  Please mention a user to welcome!' }]]);
        }
        const state = fixture(`${prefix}welcome <@new-member>`);
        state.message.mentions.members.set('new-member', { id: 'new-member' });
        await messageCreate.execute(state.message, state.config);
        assert.deepEqual(state.calls, [['reply', { content: '### ❌  No permission!' }]]);
    }
});

test('prefix commands ignore bots, direct messages and messages without a member', async () => {
    for (const mutation of [
        message => { message.author.bot = true; },
        message => { message.guild = null; },
        message => { message.member = null; }
    ]) {
        const state = fixture('!write text');
        mutation(state.message);
        await messageCreate.execute(state.message, state.config);
        assert.deepEqual(state.calls, []);
    }
});

test('long write commands split audit log content across continuation fields without cutting code blocks', async () => {
    const longBody = Array.from({ length: 40 }, (_, index) => `Line ${index}: announcement \`\`\`code\`\`\` entry.`).join('\n');
    const state = fixture(`!write ${longBody}`, 'officer-role', { logChannelID: 'log-channel' });

    await messageCreate.execute(state.message, state.config);

    const logPayloads = state.calls.filter(([type]) => type === 'send-log').map(([, payload]) => payload);
    assert.equal(logPayloads.length, 1);
    const fields = logPayloads[0].embeds[0].toJSON().fields.filter(field => field.name.startsWith('📝 Message Content'));
    assert.ok(fields.length > 1);
    assert.equal(fields[0].name, '📝 Message Content');
    assert.equal(fields[1].name, '📝 Message Content (continued)');
    for (const field of fields) {
        assert.ok(field.value.length <= 1024);
        assert.equal((field.value.match(/```/g) || []).length % 2, 0);
    }
});
