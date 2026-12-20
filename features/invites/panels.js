// Access checks, private panel sessions and embed helpers shared by the invite command and its panels.
'use strict';

const { randomBytes } = require('node:crypto');
const { EmbedBuilder, MessageFlags } = require('discord.js');
const { memberHasAnyRole } = require('./helpers.js');
const { INVITE_COLOR, brandEmbed } = require('./render.js');
const { clip } = require('./text.js');

const INVITE_INTERACTION_TIMEOUT_MS = 900_000;
const MAX_PANEL_SESSIONS = 200;
const PANEL_PREFIX = 'invites:p:';
const FORM_PREFIX = 'invites:f:';
const SETTINGS_PREFIX = 'invites:s:';
const NO_MENTIONS = Object.freeze({ parse: [] });
// Panel kinds in custom IDs, so an expired panel can still be named in the reply.
const PANEL_KINDS = Object.freeze({ review: 'r', config: 'c', leaderboard: 'l', preview: 'v' });
const ENDED_TEXT = Object.freeze({
    r: 'This panel has ended. Run `/invites config` or `/invites review` again.',
    c: 'This panel has ended. Run `/invites config` or `/invites review` again.',
    l: 'This leaderboard has ended. Run `/invites leaderboard` again.',
    v: 'This leaderboard preview has ended. Select **Show More** on the leaderboard again.'
});

// Members of the configured server may use invite commands; staff are the guild leader, Admins and Officers,
// and Admin commands are for the guild leader and Admins.
function inviteAccess(config = {}) {
    const ids = values => values.filter(Boolean).map(String);
    return {
        guildId: String(config.guildId ?? ''),
        staffRoleIds: ids([config.leaderRoleID, config.adminRoleID, config.officerRoleID]),
        adminRoleIds: ids([config.leaderRoleID, config.adminRoleID])
    };
}

function allowed(access, interaction, { staff = false, admin = false } = {}) {
    if (String(interaction?.guildId ?? '') !== access.guildId || !interaction?.member) return false;
    if (admin) return memberHasAnyRole(interaction.member, access.adminRoleIds);
    if (staff) return memberHasAnyRole(interaction.member, access.staffRoleIds);
    return true;
}

function makeEmbed(title, description = '') {
    const embed = new EmbedBuilder().setTitle(clip(title, 256)).setColor(INVITE_COLOR);
    const body = clip(description, 4000);
    if (body) embed.setDescription(body);
    return brandEmbed(embed);
}

// Labels the status line shown above a redrawn panel.
function updateNotice(content) {
    return content ? `**Update:** ${content}` : null;
}

function setFooter(embed, text) {
    embed.setFooter({ text: clip(text, 2048), iconURL: embed.data.footer?.icon_url });
    return embed;
}

// Private feedback for a component or modal: a follow-up once the interaction was acknowledged.
async function privateReply(interaction, content) {
    const payload = { content, allowedMentions: NO_MENTIONS, flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) return interaction.followUp(payload);
    return interaction.reply(payload);
}

// In-memory state of private panels. A panel lasts 15 minutes after its last use, as long as a Discord interaction
// token; each new screen of a panel gets a new sequence number, so controls from a replaced screen are refused.
class PanelSessions {
    constructor({ limit = MAX_PANEL_SESSIONS, timeoutMs = INVITE_INTERACTION_TIMEOUT_MS, now = () => Date.now() } = {}) {
        this.limit = limit;
        this.timeoutMs = timeoutMs;
        this.now = now;
        this.sessions = new Map();
    }

    create(kind, fields) {
        this.prune();
        const token = randomBytes(6).toString('base64url');
        const session = { kind, token, seq: 1, forms: new Map(), nextForm: 1, ...fields, expiresAt: this.now() + this.timeoutMs };
        this.sessions.set(token, session);
        while (this.sessions.size > this.limit) this.sessions.delete(this.sessions.keys().next().value);
        return session;
    }

    get(token) {
        const session = this.sessions.get(token);
        if (!session) return null;
        if (this.now() >= session.expiresAt) {
            this.sessions.delete(token);
            return null;
        }
        return session;
    }

    touch(session) {
        session.expiresAt = this.now() + this.timeoutMs;
    }

    advance(session) {
        session.seq += 1;
        return session.seq;
    }

    end(session) {
        this.sessions.delete(session.token);
    }

    prune() {
        const now = this.now();
        for (const [token, session] of this.sessions) if (now >= session.expiresAt) this.sessions.delete(token);
    }

    clear() {
        this.sessions.clear();
    }
}

function panelId(session, action) {
    return `${PANEL_PREFIX}${PANEL_KINDS[session.kind]}:${session.token}:${session.seq}:${action}`;
}

function parsePanelId(customId) {
    const [kind, token, seq, action, ...rest] = String(customId).slice(PANEL_PREFIX.length).split(':');
    return { kind, token, seq: Number(seq), action, argument: rest.join(':') };
}

function formId(session, form) {
    const id = session.nextForm++;
    session.forms.set(id, { ...form, seq: session.seq });
    return `${FORM_PREFIX}${PANEL_KINDS[session.kind]}:${session.token}:${id}`;
}

function parseFormId(customId) {
    const [kind, token, id] = String(customId).slice(FORM_PREFIX.length).split(':');
    return { kind, token, id: Number(id) };
}

// The checks of a private panel that belongs to one staff member or Admin.
async function checkOwnedPanel(access, interaction, session, seq) {
    if (!session || session.seq !== seq) {
        await privateReply(interaction, ENDED_TEXT[session ? PANEL_KINDS[session.kind] : 'r']);
        return false;
    }
    if (interaction.user.id !== session.ownerId || !allowed(access, interaction, { staff: true, admin: Boolean(session.admin) })) {
        await privateReply(interaction, 'This panel belongs to its requester and requires current staff access.');
        return false;
    }
    return true;
}

module.exports = {
    INVITE_INTERACTION_TIMEOUT_MS,
    PANEL_PREFIX,
    FORM_PREFIX,
    SETTINGS_PREFIX,
    NO_MENTIONS,
    PANEL_KINDS,
    ENDED_TEXT,
    inviteAccess,
    allowed,
    makeEmbed,
    updateNotice,
    setFooter,
    privateReply,
    PanelSessions,
    panelId,
    parsePanelId,
    formId,
    parseFormId,
    checkOwnedPanel
};
