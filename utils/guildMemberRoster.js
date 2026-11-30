// Share paginated guild member loads while keeping caller cancellation independent.
'use strict';

const { Collection, Routes, makeURLSearchParams } = require('discord.js');
const { abortable, throwIfAborted } = require('./abortable.js');

const pendingRosters = new WeakMap();
const rosterUserFields = new WeakMap();
const PAGE_SIZE = 1000;

async function listCompleteRoster(guild, signal) {
    const members = new Collection();
    const fields = new Map();
    let after;
    while (true) {
        throwIfAborted(signal);
        // REST uses discord.js's HTTP rate-limit queue, avoiding gateway opcode 8.
        // The raw page is read here, as GuildMemberManager#list does, because
        // discord.js stores an omitted primary_guild as null, the same as "no tag".
        const page = await guild.client.rest.get(Routes.guildMembers(guild.id),
            { query: makeURLSearchParams({ limit: PAGE_SIZE, after }) });
        throwIfAborted(signal);
        if (!Array.isArray(page)) throw new Error('The guild member list response was not a list.');
        for (const data of page) {
            const member = guild.members._add(data, true);
            members.set(member.id, member);
            fields.set(member.id, data.user && Object.hasOwn(data.user, 'primary_guild')
                ? { primary_guild: data.user.primary_guild } : {});
        }
        if (page.length < PAGE_SIZE) {
            rosterUserFields.set(members, fields);
            return members;
        }
        let next = 0n;
        for (const data of page) {
            const id = String(data.user?.id ?? '');
            if (!/^\d+$/u.test(id)) throw new Error('The guild member list contains an invalid pagination ID.');
            if (BigInt(id) > next) next = BigInt(id);
        }
        if (next <= BigInt(after ?? '0')) {
            throw new Error('The full guild member list could not be loaded: pagination did not advance.');
        }
        after = next.toString();
    }
}

async function fetchGuildMemberRoster(guild, { signal } = {}) {
    throwIfAborted(signal);
    let request = pendingRosters.get(guild);
    if (!request) {
        request = { controller: new AbortController(), consumers: 0 };
        request.promise = Promise.resolve().then(() => listCompleteRoster(guild, request.controller.signal))
            .finally(() => {
                if (pendingRosters.get(guild) === request) pendingRosters.delete(guild);
            });
        pendingRosters.set(guild, request);
    }
    request.consumers++;
    // One cancelled caller must not interrupt another feature's member load.
    return abortable(request.promise, { signal }).finally(() => {
        if (--request.consumers === 0) {
            request.controller.abort();
            if (pendingRosters.get(guild) === request) pendingRosters.delete(guild);
        }
    });
}

// Returns { primary_guild } exactly as the roster page sent it, {} when the
// page omitted the field, or undefined when the roster has no such member.
function rosterUserPrimaryGuild(roster, userId) {
    return rosterUserFields.get(roster)?.get(String(userId));
}

module.exports = { fetchGuildMemberRoster, rosterUserPrimaryGuild };
