// Lists the server changes of a time span without events for the staff, from Discord's audit log.
'use strict';

const { AuditLogEvent, PermissionFlagsBits, SnowflakeUtil } = require('discord.js');
const { auditActor, inlineCode } = require('../../utils/memberAuditEmbeds.js');
const { isBlockedLogChannel } = require('../../utils/logHelpers.js');
const { summaryPayload } = require('./members.js');

const PAGE_SIZE = 100;
const MAX_LINES_LENGTH = 3_500;
const MAX_MESSAGES = 10;

const change = (entry, key) => entry.changes?.find(item => item.key === key);
const nameOf = entry => inlineCode(entry.target?.name ?? change(entry, 'name')?.old ?? change(entry, 'name')?.new ?? entry.targetId ?? 'unknown');
const text = value => (value === undefined || value === null || value === '' ? 'none' : inlineCode(value));
const user = entry => `<@${entry.targetId}>`;
const channel = entry => `<#${entry.targetId}> (${nameOf(entry)})`;
const inviteCode = entry => inlineCode(entry.target?.code ?? change(entry, 'code')?.new ?? change(entry, 'code')?.old ?? 'unknown');

// For example: name `old` ➜ `new`, topic. Long and structured values are only named.
function changesOf(entry) {
    const parts = (entry.changes ?? []).filter(({ key }) => !key.startsWith('$')).map(({ key, old, new: next }) => {
        const label = key.replaceAll('_', ' ');
        const short = [old, next].every(value => value === undefined || value === null || (typeof value !== 'object' && String(value).length <= 60));
        return short ? `${label} ${text(old)} ➜ ${text(next)}` : label;
    });
    return parts.length ? `: ${parts.join(', ')}` : '';
}

function overwriteTarget(entry) {
    const { extra } = entry;
    if (!extra?.id) return '';
    return ` for ${extra.user || extra.displayName ? `<@${extra.id}>` : `<@&${extra.id}>`}`;
}

function memberUpdate(entry) {
    const parts = [], nick = change(entry, 'nick'), timeout = change(entry, 'communication_disabled_until');
    if (nick) parts.push(`changed the nickname of ${user(entry)}: ${text(nick.old)} ➜ ${text(nick.new)}`);
    if (timeout) {
        const until = timeout.new && Math.floor(Date.parse(timeout.new) / 1000);
        parts.push(until ? `timed out ${user(entry)} until <t:${until}:f>` : `removed the timeout of ${user(entry)}`);
    }
    return parts.join(' and ');
}

function memberRoles(entry) {
    const roles = key => (change(entry, key)?.new ?? []).map(({ id }) => `<@&${id}>`).join(', ');
    const [added, removed] = [roles('$add'), roles('$remove')];
    return [added && `gave ${added} to ${user(entry)}`, removed && `removed ${removed} from ${user(entry)}`].filter(Boolean).join(' and ');
}

const permissions = entry => `changed the permissions of ${channel(entry)}${overwriteTarget(entry)}`;
const CHANNEL_EVENTS = new Map([
    [AuditLogEvent.ChannelCreate, entry => `created the channel ${channel(entry)}`],
    [AuditLogEvent.ChannelUpdate, entry => `changed the channel ${channel(entry)}${changesOf(entry)}`],
    [AuditLogEvent.ChannelDelete, entry => `deleted the channel ${nameOf(entry)}`],
    [AuditLogEvent.ChannelOverwriteCreate, permissions],
    [AuditLogEvent.ChannelOverwriteUpdate, permissions],
    [AuditLogEvent.ChannelOverwriteDelete, permissions],
    [AuditLogEvent.ThreadCreate, entry => `created the thread ${channel(entry)}`],
    [AuditLogEvent.ThreadUpdate, entry => `changed the thread ${channel(entry)}${changesOf(entry)}`],
    [AuditLogEvent.ThreadDelete, entry => `deleted the thread ${nameOf(entry)}`]
]);
const THREAD_EVENTS = new Set([AuditLogEvent.ThreadCreate, AuditLogEvent.ThreadUpdate, AuditLogEvent.ThreadDelete]);
const OTHER_EVENTS = new Map([
    [AuditLogEvent.RoleCreate, entry => `created the role <@&${entry.targetId}> (${nameOf(entry)})`],
    [AuditLogEvent.RoleUpdate, entry => `changed the role <@&${entry.targetId}>${changesOf(entry)}`],
    [AuditLogEvent.RoleDelete, entry => `deleted the role ${nameOf(entry)}`],
    [AuditLogEvent.MemberRoleUpdate, memberRoles],
    [AuditLogEvent.MemberUpdate, memberUpdate],
    [AuditLogEvent.MemberBanRemove, entry => `unbanned ${user(entry)}`],
    [AuditLogEvent.InviteCreate, entry => `created the invite ${inviteCode(entry)}`],
    [AuditLogEvent.InviteDelete, entry => `deleted the invite ${inviteCode(entry)}`],
    [AuditLogEvent.WebhookCreate, entry => `created the webhook ${nameOf(entry)}`],
    [AuditLogEvent.WebhookUpdate, entry => `changed the webhook ${nameOf(entry)}`],
    [AuditLogEvent.WebhookDelete, entry => `deleted the webhook ${nameOf(entry)}`],
    [AuditLogEvent.IntegrationCreate, entry => `added the integration ${nameOf(entry)}`],
    [AuditLogEvent.IntegrationUpdate, entry => `changed the integration ${nameOf(entry)}`],
    [AuditLogEvent.IntegrationDelete, entry => `removed the integration ${nameOf(entry)}`],
    [AuditLogEvent.BotAdd, entry => `added the bot ${user(entry)}`]
]);

const WEBHOOK_EVENTS = new Set([AuditLogEvent.WebhookCreate, AuditLogEvent.WebhookUpdate, AuditLogEvent.WebhookDelete]);

// The channels that a change belongs to. The live log leaves the changes in ignored channels out.
function channelsOf(entry) {
    if (WEBHOOK_EVENTS.has(entry.action)) return [entry.target?.channelId];
    // A thread is left out together with its channel. Discord no longer names the channel of a deleted thread.
    if (THREAD_EVENTS.has(entry.action)) return [entry.targetId, entry.target?.parentId];
    return CHANNEL_EVENTS.has(entry.action) ? [entry.targetId] : [];
}

// The live log leaves out a channel that the owner created as private, if the configuration says so.
function hiddenCreation(entry, guild, config) {
    if (entry.action !== AuditLogEvent.ChannelCreate || config.ignoreLogPrivateChannelCreate !== 1 || entry.executorId !== config.ownerID) return false;
    const overwrites = change(entry, 'permission_overwrites')?.new ?? [];
    return overwrites.length === 1 && overwrites[0].id === guild.id && Boolean(BigInt(overwrites[0].deny ?? 0) & PermissionFlagsBits.ViewChannel);
}

function describe(entry, guild, config) {
    // The bot's own changes are results of commands and features that report them.
    if (entry.executorId === guild.client.user.id || hiddenCreation(entry, guild, config)) return null;
    if (channelsOf(entry).some(id => isBlockedLogChannel(id, config.ignoredLogChannels))) return null;
    const what = (CHANNEL_EVENTS.get(entry.action) ?? OTHER_EVENTS.get(entry.action))?.(entry);
    return what ? `- <t:${Math.floor(entry.createdTimestamp / 1000)}:t> ${auditActor(entry.executor)} ${what}` : null;
}

async function auditEntries(guild, since, until) {
    const entries = [];
    for (let after = String(SnowflakeUtil.generate({ timestamp: since })); ;) {
        const page = [...(await guild.fetchAuditLogs({ limit: PAGE_SIZE, after })).entries.values()]
            .sort((first, second) => (BigInt(first.id) > BigInt(second.id) ? 1 : -1));
        entries.push(...page.filter(entry => entry.createdTimestamp < until));
        if (page.length < PAGE_SIZE || page.at(-1).createdTimestamp >= until) return entries;
        after = page.at(-1).id;
    }
}

// Kicks, bans and departures are listed by the member catch-up. onProgress receives the time up to which everything is listed.
async function catchUpLogs(guild, config, { since, until, onProgress = () => {}, consoleObject = console }) {
    const channel = guild.channels.cache.get(config.logChannelID);
    if (!channel?.isTextBased()) return;
    const lines = (await auditEntries(guild, since, until))
        .map(entry => ({ at: entry.createdTimestamp, line: describe(entry, guild, config) })).filter(({ line }) => line);
    consoleObject.log(`[CC LOG] Log catch-up: ${lines.length || 'no'} server change(s) found in the audit log.`);
    const messages = [];
    let length = 0;
    for (const entry of lines) {
        length += entry.line.length + 1;
        if (!messages.length || length > MAX_LINES_LENGTH) {
            messages.push([]);
            length = entry.line.length;
        }
        messages.at(-1).push(entry);
    }
    const shown = messages.slice(0, MAX_MESSAGES), hidden = messages.slice(MAX_MESSAGES).flat().length;
    for (const [index, part] of shown.entries()) {
        if (config.shutdownSignal?.aborted) return;
        const next = shown[index + 1];
        await channel.send(summaryPayload(guild, 'Server Changes While the Bot Was Away 🛠️', part.map(({ line }) => line),
            part.length + (next ? 0 : hidden), 0x3498DB));
        if (next) onProgress(next[0].at - 1);
    }
}

module.exports = { catchUpLogs };
