// Report translation provider and quota incidents in the log channel, with delays, delivery retries and recovery replies.
'use strict';

const { EmbedBuilder } = require('discord.js');
const { DiagnosticIncidents } = require('../../utils/diagnosticIncidents.js');
const { FOOTER_TEXT } = require('./branding.js');

const WARNING_COLOR = 0xE67E22;
const RECOVERY_COLOR = 0x57F287;

function discordTime(ms) {
    return Number.isFinite(ms) ? `<t:${Math.floor(ms / 1000)}:F>` : null;
}

function alertFields(fields) {
    return (Array.isArray(fields) ? fields : [])
        .filter(([name, value]) => name && value !== undefined && value !== null && String(value).trim())
        .slice(0, 25)
        .map(([name, value]) => ({ name: String(name).slice(0, 256), value: String(value).slice(0, 1024), inline: false }));
}

class TranslationAlerts {
    constructor({ client, channelId, ownerId, guildId = null, now = () => Date.now(), schedule = setTimeout,
        cancel = clearTimeout, retryMs = 30_000 }) {
        this.client = client;
        this.channelId = channelId ? String(channelId) : '';
        this.ownerId = ownerId ? String(ownerId) : '';
        this.guildId = guildId ? String(guildId) : '';
        this.stopped = false;
        this.incidents = new DiagnosticIncidents({ send: event => this.send(event), now, schedule, cancel, retryMs });
    }

    // Alerts reported before the bot is ready wait here until start().
    start() {
        if (!this.stopped) this.incidents.start();
    }

    // A recovered report closes the incident; a warning that never went out is dropped without a message.
    report({ key, title, description, delay = 0, recoverable = true, fields = [], alertTitle = null, recovered = false }) {
        if (this.stopped || !key || !this.channelId) return;
        const id = String(key);
        if (recovered) {
            this.incidents.recover({ key: id });
            return;
        }
        this.incidents.fail({
            key: id,
            delayMs: Math.max(0, Number(delay) || 0),
            title: title || 'Translation service',
            description: description || '',
            fields,
            alertTitle,
            recoverable: recoverable !== false
        });
    }

    payload(event) {
        const recovery = event.status === 'recovered';
        const title = String(event.title || 'Translation service');
        const at = Date.parse(event.timestamp);
        const durationMs = Number(event.durationMs);
        const detectedAt = recovery && Number.isFinite(durationMs) ? at - durationMs : at;
        let description;
        if (!recovery) description = String(event.description || '');
        else if (event.replyTo) description = 'The affected service has reported recovery.';
        else description = 'This outage ended before its warning could be sent. The affected service has reported recovery.';

        const embed = new EmbedBuilder()
            .setColor(recovery ? RECOVERY_COLOR : WARNING_COLOR)
            .setTitle((recovery ? `Recovered: ${title}` : (event.alertTitle || `Warning: ${title}`)).slice(0, 256))
            .setFooter({ text: `${FOOTER_TEXT} • ${title}`.slice(0, 256) })
            .setTimestamp();
        if (description) embed.setDescription(description.slice(0, 3500));
        const fields = recovery ? [] : alertFields(event.fields);
        if (fields.length) {
            embed.addFields(fields);
        } else {
            const firstDetected = discordTime(detectedAt);
            if (firstDetected) embed.addFields({ name: 'First detected', value: firstDetected, inline: true });
            if (recovery && Number.isFinite(durationMs)) {
                const seconds = Math.max(0, Math.floor(durationMs / 1000));
                embed.addFields({ name: 'Duration', value: `${Math.floor(seconds / 60)}m ${seconds % 60}s`, inline: true });
            } else if (!recovery) {
                embed.addFields({ name: 'Details', value: 'Check the console or monthly log for diagnostics.', inline: false });
            }
        }

        const payload = { embeds: [embed], ...(event.nonce ? { nonce: event.nonce, enforceNonce: true } : {}) };
        if (recovery) {
            payload.allowedMentions = { parse: [], repliedUser: false };
            if (event.replyTo) payload.reply = { messageReference: String(event.replyTo), failIfNotExists: false };
        } else if (this.ownerId) {
            payload.content = `<@${this.ownerId}>`;
            payload.allowedMentions = { parse: [], users: [this.ownerId] };
        } else {
            payload.allowedMentions = { parse: [] };
        }
        return payload;
    }

    async send(event) {
        const channel = this.client.channels.cache?.get?.(this.channelId) ?? await this.client.channels.fetch(this.channelId);
        if (!channel?.isTextBased?.() || typeof channel.send !== 'function'
            || (this.guildId && String(channel.guildId ?? '') !== this.guildId)) {
            throw new Error('The translation alert channel is not available in this server.');
        }
        return channel.send(this.payload(event));
    }

    stop() {
        this.stopped = true;
        this.incidents.stop();
    }
}

module.exports = { TranslationAlerts };
