// Feed member, invite, message deletion and gateway events to invite tracking.
'use strict';

const { Events } = require('discord.js');

function register(client, config) {
    const tracker = config.invites?.tracker;
    if (!tracker) return;
    const guildId = String(config.guildId ?? '');
    const inGuild = id => String(id ?? '') === guildId;
    const stopping = () => Boolean(config.shutdownSignal?.aborted);
    const run = (label, work) => {
        if (stopping()) return;
        try {
            Promise.resolve(work()).catch(error => console.error(`[CC LOG] Invite ${label} failed:`, error));
        } catch (error) {
            console.error(`[CC LOG] Invite ${label} failed:`, error);
        }
    };

    client.on(Events.GuildMemberAdd, member => {
        if (inGuild(member.guild?.id)) tracker.enqueue('join', member);
    });
    // With the GuildMember partial this also arrives for members who were not cached.
    client.on(Events.GuildMemberRemove, member => {
        if (inGuild(member.guild?.id)) tracker.enqueue('leave', member.id);
    });
    client.on(Events.GuildMemberUpdate, (before, after) => {
        if (inGuild(after.guild?.id)) tracker.enqueue('update', after);
    });
    client.on(Events.InviteCreate, invite => {
        if (invite.guild && inGuild(invite.guild.id)) tracker.enqueue('create', invite);
    });
    client.on(Events.InviteDelete, invite => {
        if (invite.guild && inGuild(invite.guild.id)) tracker.enqueue('delete', invite);
    });
    client.on(Events.MessageDelete, message => {
        if (inGuild(message.guildId)) run('board cleanup', () => tracker.removeDeletedLeaderboard(message.channelId, [message.id]));
    });
    client.on(Events.MessageBulkDelete, (messages, channel) => {
        if (inGuild(channel?.guildId ?? channel?.guild?.id)) {
            run('board cleanup', () => tracker.removeDeletedLeaderboard(channel.id, [...messages.keys()]));
        }
    });
    client.on(Events.ChannelDelete, channel => {
        if (inGuild(channel.guildId ?? channel.guild?.id)) run('board cleanup', () => tracker.removeDeletedLeaderboard(channel.id));
    });
    // Missed events are replayed after a resume; a new session needs a fresh baseline of invite counts.
    client.on(Events.ShardDisconnect, () => tracker.gatewayDisconnected());
    client.on(Events.ShardReconnecting, () => tracker.gatewayDisconnected());
    client.on(Events.ShardReady, () => tracker.gatewayReady());
    // An outage on Discord's side withholds the server's events although the connection stays up.
    client.on(Events.GuildUnavailable, guild => { if (inGuild(guild.id)) tracker.gatewayDisconnected(); });
    client.on(Events.GuildAvailable, guild => { if (inGuild(guild.id)) tracker.gatewayReady(); });
    client.on(Events.ShardResume, () => tracker.gatewayResumed());
}

module.exports = { register };
