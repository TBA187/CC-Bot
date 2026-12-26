'use strict';

const { DiscordAPIError, HTTPError } = require('discord.js');

// What the REST client throws once the bot has logged out, so work that a stop cuts off ends with it.
const LOGGED_OUT = 'Expected token to be set for this request, but none was present';

function networkErrorCode(error) {
    const seen = new Set();
    let name;
    for (let current = error; current && !seen.has(current) && seen.size < 8; current = current.cause) {
        seen.add(current);
        if (typeof current.code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,59}$/u.test(current.code)) return current.code;
        if (current.name && current.name !== 'Error') name = current.name;
    }
    return /^[A-Za-z][A-Za-z0-9_]{0,59}$/u.test(name || '') ? name : 'UNKNOWN';
}

function isTransientDiscordError(error) {
    return /^(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/u.test(networkErrorCode(error))
        || (Number(error?.status) >= 500 && Number(error?.status) <= 599);
}

function isTransientGatewayError(error) {
    const message = String(error?.message || '');
    return isTransientDiscordError(error)
        || message === 'Opening handshake has timed out'
        || /^Unexpected server response: (?:429|5\d{2})$/u.test(message);
}

// Discord, network and MySQL outages have their own delayed connection alerts, so a failure they cause
// can stay in the console. Work that the end of the bot cuts off is completed after the next start.
function temporaryFailure(error) {
    return isTransientDiscordError(error) || Number(error?.status) === 429 || error?.message === LOGGED_OUT
        || ['AbortError', 'TimeoutError'].includes(error?.name)
        || ['DATABASE_UNAVAILABLE', 'GUILD_UNAVAILABLE', 'PROTOCOL_CONNECTION_LOST'].includes(error?.code);
}

// During an outage, Discord reports a server without its channels and members. Work that needs them has to wait.
function requireAvailable(guild) {
    if (!guild || guild.available === false) throw Object.assign(new Error('The server is not available.'), { code: 'GUILD_UNAVAILABLE' });
    return guild;
}

function availableGuild(client, guildId) { return requireAvailable(client.guilds.cache.get(guildId)); }

// Names the cause by HTTP status or error code only. Error text can contain an interaction URL with its token.
function failureLabel(error) {
    const status = Number(error?.status);
    return status >= 400 && status <= 599 ? `HTTP ${status}` : networkErrorCode(error);
}

// Whether Discord answered the request with an error. Network failures and local errors have no answer from Discord.
function isDiscordApiError(error) {
    return error instanceof DiscordAPIError || error instanceof HTTPError;
}

module.exports = { availableGuild, requireAvailable, networkErrorCode, isTransientDiscordError, isTransientGatewayError, temporaryFailure, failureLabel, isDiscordApiError };
