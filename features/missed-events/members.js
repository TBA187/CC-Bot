// Welcomes and logs members who joined, and logs members who left, without the bot receiving the event.
'use strict';

const { AuditLogEvent, SnowflakeUtil } = require('discord.js');
const { fetchGuildMemberRoster } = require('../../utils/guildMemberRoster.js');
const { auditActor, buildMemberAuditPayload, inlineCode } = require('../../utils/memberAuditEmbeds.js');
const { runPart } = require('../../utils/retryingTask.js');
const { temporaryFailure } = require('../../utils/networkErrors.js');
const { buildMemberJoinPayload } = require('../../events/memberJoinLogs.js');
const { findModerationAuditEntry } = require('../../events/memberExit.js');
const welcome = require('../../events/guildMemberAdd.js');

// More joins than this in one gap are a raid or a very long absence, so nobody is pinged.
const MAX_WELCOMES = 25;
const MAX_LISTED = 25;
// A join is recorded before its messages are sent, so a killed bot can leave a recorded join without them.
const INTERRUPTED_JOIN_MS = 5 * 60_000;

async function describeDeparture(guild, entry) {
    const user = await guild.client.users.fetch(entry.userId).catch(() => null);
    const name = `<@${entry.userId}>${user ? ` (${inlineCode(user.username)})` : ''}`;
    let failure = null;
    for (const [type, kind] of [[AuditLogEvent.MemberBanAdd, 'banned'], [AuditLogEvent.MemberKick, 'kicked']]) {
        const audit = await findModerationAuditEntry(guild, type, entry.userId, { attempts: 1, notBefore: entry.lastJoinedAt ?? 0,
            onUnavailable: error => { failure = error; } });
        if (temporaryFailure(failure)) throw failure;
        if (audit) return { kind, at: audit.createdTimestamp, line: `- ${name} was ${kind} by ${auditActor(audit.executor)}` };
    }
    return { kind: failure ? 'unknown' : 'left', at: entry.noticedAt, line: `- ${name} left` };
}

function summaryPayload(guild, title, lines, total, color) {
    if (total > lines.length) lines.push(`- …and ${total - lines.length} more`);
    const payload = buildMemberAuditPayload({ authorName: title, member: { id: guild.client.user.id, user: guild.client.user },
        actionHeading: 'The bot was offline or had lost its connection to Discord.', extraLines: lines, color,
        showUserDetails: false, memberCount: guild.memberCount });
    payload.embeds[0].setFooter({ text: 'Crow Control', iconURL: 'attachment://cc_logo.webp' });
    return payload;
}

// Joins from right before the bot was last online whose welcome or log message is missing in its channel.
async function interruptedJoins(guild, members, config, onlineAt) {
    const since = onlineAt - INTERRUPTED_JOIN_MS;
    const joined = [...members.values()].filter(member => member.joinedTimestamp > since && member.joinedTimestamp <= onlineAt + INTERRUPTED_JOIN_MS);
    if (!joined.length) return [];
    const mentionedIn = async channelId => {
        const messages = await guild.channels.cache.get(channelId)?.messages.fetch({ limit: 100, cache: false,
            after: String(SnowflakeUtil.generate({ timestamp: since })) }).catch(error => { if (temporaryFailure(error)) throw error; });
        // In a channel that cannot be read, a second announcement would be worse than a missing one.
        if (!messages) return () => true;
        const own = [...messages.values()].filter(message => message.author.id === guild.client.user.id)
            .map(({ content, embeds, components }) => JSON.stringify([content, embeds, components]));
        return member => own.some(text => text.includes(member.id));
    };
    const [welcomed, logged] = [await mentionedIn(config.welcomeChannelID), await mentionedIn(config.logChannelID)];
    return joined.map(member => ({ userId: member.id, welcomed: welcomed(member), logged: logged(member),
        context: { rejoined: false, joinedAt: member.joinedTimestamp, departure: null, unban: null, kind: 'new' } }))
        .filter(entry => !entry.welcomed || !entry.logged);
}

async function announceJoins(guild, joined, members, channel, config, consoleObject) {
    if (joined.items.length > MAX_WELCOMES) {
        const lines = joined.items.slice(0, MAX_LISTED).map(({ userId }) => {
            const name = members.get(userId)?.user.username;
            return `- <@${userId}>${name ? ` (${inlineCode(name)})` : ''} joined`;
        });
        await runPart('Log of missed joins', () => channel?.send(
            summaryPayload(guild, 'Members Joined While the Bot Was Away 🎉', lines, joined.items.length, 0x2ECC71)), consoleObject);
        joined.clear();
    }
    await joined.run(async (entry, save) => {
        const member = members.get(entry.userId);
        // Someone who left again meanwhile is listed with the departures.
        if (!member) return;
        if (!entry.welcomed) await runPart(`Missed welcome of ${member.id}`, () => welcome.sendWelcome(member, config), consoleObject);
        entry.welcomed = true;
        save();
        if (!entry.logged) await runPart(`Log of missed join ${member.id}`, () => channel?.send(buildMemberJoinPayload(member, entry.context, config)), consoleObject);
    });
}

async function announceDepartures(guild, left, channel, history, consoleObject) {
    if (!left.items.length) return;
    const departures = [];
    for (const entry of left.items.slice(0, MAX_LISTED)) departures.push({ entry, ...await describeDeparture(guild, entry) });
    await runPart('Log of missed departures', () => channel?.send(summaryPayload(guild, 'Members Left While the Bot Was Away 👋',
        departures.map(({ line }) => line), left.items.length, 0x95A5A6)), consoleObject);
    for (const { entry, kind, at } of departures) {
        history.recordDeparture({ id: entry.userId, guild, joinedTimestamp: entry.lastJoinedAt }, kind, at);
    }
    left.clear();
}

// The queues keep joins and departures until they are announced, because the history reports each one only once.
// onlineAt is the last time the bot was online before this process, for the first catch-up after a start.
async function catchUpMembers(guild, config, { joined, left, onlineAt = null, consoleObject = console }) {
    const history = config.memberHistory;
    // The last run on another host has announced members whom the local copy does not know.
    if (history?.awaitsMysql) {
        throw Object.assign(new Error('The member history was not read from MySQL yet.'), { code: 'DATABASE_UNAVAILABLE' });
    }
    const members = await fetchGuildMemberRoster(guild, { signal: config.shutdownSignal });
    if (!history || config.shutdownSignal?.aborted) return;
    const changes = history.seedMembers(members), noticedAt = Date.now();
    joined.add(...changes.joined.map(({ member, context }) => ({ userId: member.id, context })));
    left.add(...changes.left.map(entry => ({ ...entry, noticedAt })));
    if (changes.joined.length || changes.left.length) {
        consoleObject.log(`[CC LOG] Member catch-up: ${changes.joined.length} joined and ${changes.left.length} left while the bot received no events.`);
    }
    if (onlineAt) {
        const known = new Set(joined.items.map(({ userId }) => userId));
        const interrupted = (await interruptedJoins(guild, members, config, onlineAt)).filter(({ userId }) => !known.has(userId));
        joined.add(...interrupted);
        if (interrupted.length) consoleObject.log(`[CC LOG] Member catch-up: the last stop interrupted the messages for ${interrupted.length} join(s).`);
    }
    if (!joined.items.length && !left.items.length) {
        consoleObject.log('[CC LOG] Member catch-up: nobody joined or left unnoticed.');
        return;
    }
    const channel = guild.channels.cache.get(config.logChannelID);
    await announceJoins(guild, joined, members, channel, config, consoleObject);
    await announceDepartures(guild, left, channel, history, consoleObject);
}

module.exports = { catchUpMembers, summaryPayload };
