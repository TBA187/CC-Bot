// Welcomes and logs members who joined, and logs members who left, without the bot receiving the event.
'use strict';

const { AuditLogEvent } = require('discord.js');
const { fetchGuildMemberRoster } = require('../../utils/guildMemberRoster.js');
const { auditActor, buildMemberAuditPayload, inlineCode } = require('../../utils/memberAuditEmbeds.js');
const { runPart } = require('../../utils/retryingTask.js');
const { buildMemberJoinPayload } = require('../../events/memberJoinLogs.js');
const { findModerationAuditEntry } = require('../../events/memberExit.js');
const welcome = require('../../events/guildMemberAdd.js');

// More joins than this in one gap are a raid or a long absence, so nobody is pinged.
const MAX_WELCOMES = 10;
const MAX_LISTED = 25;

async function describeDeparture(guild, entry) {
    const user = await guild.client.users.fetch(entry.userId).catch(() => null);
    const name = `<@${entry.userId}>${user ? ` (${inlineCode(user.username)})` : ''}`;
    for (const [type, kind] of [[AuditLogEvent.MemberBanAdd, 'banned'], [AuditLogEvent.MemberKick, 'kicked']]) {
        const audit = await findModerationAuditEntry(guild, type, entry.userId, { attempts: 1, notBefore: entry.lastJoinedAt ?? 0 });
        if (audit) return { kind, at: audit.createdTimestamp, line: `- ${name} was ${kind} by ${auditActor(audit.executor)}` };
    }
    return { kind: 'left', at: entry.noticedAt, line: `- ${name} left` };
}

function summaryPayload(guild, title, lines, total, color) {
    if (total > lines.length) lines.push(`- …and ${total - lines.length} more`);
    const payload = buildMemberAuditPayload({ authorName: title, member: { id: guild.client.user.id, user: guild.client.user },
        actionHeading: 'The bot was offline or had lost its connection to Discord.', extraLines: lines, color,
        showUserDetails: false, memberCount: guild.memberCount });
    payload.embeds[0].setFooter({ text: 'Crow Control', iconURL: 'attachment://cc_logo.webp' });
    return payload;
}

async function announceJoins(guild, joined, channel, config, consoleObject) {
    if (joined.length > MAX_WELCOMES) {
        const lines = joined.slice(0, MAX_LISTED).map(({ member }) => `- <@${member.id}> (${inlineCode(member.user.username)}) joined`);
        await runPart('Log of missed joins', () => channel?.send(
            summaryPayload(guild, 'Members Joined While the Bot Was Away 🎉', lines, joined.length, 0x2ECC71)), consoleObject);
        joined.length = 0;
    }
    while (joined.length) {
        const [entry] = joined, { member, context } = entry;
        if (!entry.welcomed) await runPart(`Missed welcome of ${member.id}`, () => welcome.sendWelcome(member, config), consoleObject);
        entry.welcomed = true;
        await runPart(`Log of missed join ${member.id}`, () => channel?.send(buildMemberJoinPayload(member, context, config)), consoleObject);
        joined.shift();
    }
}

async function announceDepartures(guild, left, channel, history, consoleObject) {
    if (!left.length) return;
    const departures = [];
    for (const entry of left.slice(0, MAX_LISTED)) departures.push({ entry, ...await describeDeparture(guild, entry) });
    await runPart('Log of missed departures', () => channel?.send(summaryPayload(guild, 'Members Left While the Bot Was Away 👋',
        departures.map(({ line }) => line), left.length, 0x95A5A6)), consoleObject);
    for (const { entry, kind, at } of departures) {
        history.recordDeparture({ id: entry.userId, guild, joinedTimestamp: entry.lastJoinedAt }, kind, at);
    }
    left.length = 0;
}

// The open lists keep joins and departures until they are announced, because the history reports each one only once.
async function catchUpMembers(guild, config, { open = { joined: [], left: [] }, consoleObject = console } = {}) {
    const history = config.memberHistory;
    const members = await fetchGuildMemberRoster(guild, { signal: config.shutdownSignal });
    if (!history || config.shutdownSignal?.aborted) return;
    const { joined, left } = history.seedMembers(members);
    const noticedAt = Date.now();
    open.joined.push(...joined);
    open.left.push(...left.map(entry => ({ ...entry, noticedAt })));
    if (!open.joined.length && !open.left.length) {
        consoleObject.log('[CC LOG] Member catch-up: nobody joined or left unnoticed.');
        return;
    }
    if (joined.length || left.length) {
        consoleObject.log(`[CC LOG] Member catch-up: ${joined.length} joined and ${left.length} left while the bot received no events.`);
    }
    const channel = guild.channels.cache.get(config.logChannelID);
    await announceJoins(guild, open.joined, channel, config, consoleObject);
    await announceDepartures(guild, open.left, channel, history, consoleObject);
}

module.exports = { catchUpMembers };
