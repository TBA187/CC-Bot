// Store giveaway entries, serialize draws, and recover pending Discord deliveries.
const {
    ActionRowBuilder,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags,
    PermissionFlagsBits,
    RESTJSONErrorCodes,
    SnowflakeUtil,
    escapeMarkdown
} = require('discord.js');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { brandingImageURL } = require('../config.json');
const { IMAGE_EXTENSIONS, downloadDiscordFile, messageFileLink } = require('../features/message-builder/draft.js');
const { abortable } = require('../utils/abortable.js');
const { DiscordEditPacer } = require('../utils/discordEditPacer.js');
const { fitsOneMessage } = require('../utils/embedSplit.js');
const { FailureStreak } = require('../utils/failureStreak.js');
const { privateFeedback } = require('../utils/interactionFeedback.js');
const { readJsonObject, writeJsonIfChanged } = require('../utils/jsonFile.js');
const { availableGuild, isTransientDiscordError, networkErrorCode } = require('../utils/networkErrors.js');
const { parseRelativeDuration, addRelativeDuration } = require('../utils/durations.js');
const { runPart } = require('../utils/retryingTask.js');

const DEFAULT_GIVEAWAY_COLOR = '#39FF14';
const GIVEAWAY_ACTIVE = 'active';
const GIVEAWAY_ENDED = 'ended';
const GIVEAWAY_DELETED = 'deleted';
const GIVEAWAY_STATUSES = new Set([GIVEAWAY_ACTIVE, GIVEAWAY_ENDED, GIVEAWAY_DELETED]);
const DEFAULT_GIVEAWAY_TITLE = 'Crow Control Giveaway  🎉';
const DEFAULT_GIVEAWAY_TITLE_URL = brandingImageURL;
const GIVEAWAY_FOOTER_TEXT = 'All winners are selected completely at random!';
const GIVEAWAY_BUTTON_ID = 'cc_giveaway:join_leave';
const GIVEAWAY_PARTICIPANTS_BUTTON_ID = 'cc_giveaway:participants';
const GIVEAWAY_PAGE_PREFIX = 'cc_giveaway:page';
const GIVEAWAY_WINNERS_PREFIX = 'cc_giveaway:winners';
const MAX_WINNERS = 500;
// Also sets how long ended giveaways keep their entries and draws in the JSON recovery cache.
const GIVEAWAY_REROLL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const GIVEAWAY_REROLL_EXPIRED_MESSAGE = 'The 7-day reroll window for that giveaway has expired.';
const GIVEAWAY_LIST_PAGE_SIZE = 10;
// Prizes are shown in full if a page of the list fits into one embed, and otherwise cut to one of these lengths.
const GIVEAWAY_LIST_PRIZE_LENGTHS = [Infinity, 100, 50, 20];
const PARTICIPANTS_PAGE_SIZE = 30;
const RESTRICTED_ROLE_NAME_LIMIT = 10;
const RESTRICTED_ROLE_NAMES_LENGTH = 1500;
const WINNER_INLINE_LIMIT = 25;
const WINNERS_PAGE_SIZE = 50;
const WINNER_NOTIFICATION_BATCH_SIZE = 100;
const WINNER_PAGINATION_TTL_MS = 5 * 60 * 1000;
const PAGINATION_SESSION_TTL_MS = 15 * 60 * 1000;
// Each session keeps its rendered pages in memory until it expires.
const MAX_PAGINATION_SESSIONS = 100;
const STORAGE_VERSION = 2;
const GIVEAWAY_END_PACING_MS = 1000;
const GIVEAWAY_EDIT_DELAY_MS = 1500;
const GIVEAWAY_SAME_MESSAGE_EDIT_DELAY_MS = 6500;
const JSON_SOURCES = {
    MYSQL_FALLBACK: 'mysql_fallback',
    JSON_ONLY: 'json_only'
};
const DEFAULT_DATA_FILE = path.join(process.cwd(), 'data', 'giveaways.json');
const LOGO_PATH = path.join(process.cwd(), 'images', 'cc_logo.webp');
const LOGO_ATTACHMENT_URL = 'attachment://cc_logo.webp';
const GIVEAWAY_THUMBNAIL_MAX_BYTES = 10 * 1024 * 1024;
const GIVEAWAY_THUMBNAIL_CONTENT_TYPES = { 'image/avif': '.avif', 'image/gif': '.gif', 'image/jpeg': '.jpg', 'image/png': '.png',
    'image/webp': '.webp' };
const GIVEAWAY_THUMBNAIL_READ_ERROR = 'The thumbnail could not be read. Please upload it again.';
const GIVEAWAY_RECOVERY_SWEEP_MS = 60 * 60 * 1000;
// Announcements and paced edits can delay the message update of a change by this long.
const GIVEAWAY_UPDATE_MARGIN_MS = 10 * 60 * 1000;
const GIVEAWAY_MIN_RETRY_MS = 60 * 1000;
const GIVEAWAY_CLOCK_RETRY_MS = 2 * 1000;
const GIVEAWAY_END_LEASE_SECONDS = 300;
const GIVEAWAY_ANNOUNCEMENT_HISTORY_LIMIT = 5000;
const GIVEAWAY_ANNOUNCEMENT_HISTORY_TIMEOUT_MS = 20000;
const GIVEAWAY_AUTOCOMPLETE_LOOKUP_MS = 1500;
const END_REQUEST_FIELDS = ['end_requested_at', 'end_requested_by_id', 'end_requested_by_name'];
const SQL_END_REQUESTED_AT = "CAST(REPLACE(REPLACE(JSON_UNQUOTE(JSON_EXTRACT(giveaways.giveaway_json, '$.end_requested_at')), 'T', ' '), 'Z', '') AS DATETIME(6))";
const SQL_ENTRY_CUTOFF = `LEAST(giveaways.ends_at, COALESCE(${SQL_END_REQUESTED_AT}, giveaways.ends_at))`;
const SQL_PENDING_ANNOUNCEMENT = "giveaways.status = 'ended' AND JSON_UNQUOTE(JSON_EXTRACT(giveaways.giveaway_json, '$.end_announcement_pending')) = 'true'";
const SQL_PENDING_REROLL = "giveaways.status = 'ended' AND NULLIF(JSON_UNQUOTE(JSON_EXTRACT(giveaways.giveaway_json, '$.reroll_announcement.draw_id')), 'null') IS NOT NULL";
const SQL_HAS_END_DRAW = "EXISTS (SELECT 1 FROM giveaway_draws d WHERE d.giveaway_id = giveaways.giveaway_id AND d.draw_type = 'end')";
const SQL_HAS_END_REQUEST = "NULLIF(JSON_UNQUOTE(JSON_EXTRACT(giveaways.giveaway_json, '$.end_requested_at')), 'null') IS NOT NULL";

class GiveawayFinalizationDeferred extends Error {
    constructor(message = 'Giveaway finalization is waiting for shared storage or its claim.') {
        super(message);
        this.code = 'GIVEAWAY_FINALIZATION_DEFERRED';
    }
}

// A date or datetime, with an optional Z, UTC or numeric offset.
const GIVEAWAY_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?\s*(Z|UTC|[+-]\d{2}:?\d{2})?$/iu;
const COLOR_NAMES = {
    red: '#FF0000',
    'dark red': '#8B0000',
    'light red': '#FF7F7F',
    crimson: '#DC143C',
    blue: '#3498DB',
    'dark blue': '#00008B',
    'light blue': '#ADD8E6',
    navy: '#000080',
    'navy blue': '#000080',
    'royal blue': '#4169E1',
    'sky blue': '#87CEEB',
    green: '#2ECC71',
    'neon green': '#39FF14',
    'dark green': '#006400',
    'light green': '#90EE90',
    lime: '#00FF00',
    'lime green': '#32CD32',
    'forest green': '#228B22',
    gold: '#F1C40F',
    yellow: '#FFFF00',
    'light yellow': '#FFFFE0',
    orange: '#E67E22',
    'dark orange': '#FF8C00',
    'light orange': '#FFD580',
    purple: '#9B59B6',
    'dark purple': '#4B0082',
    'light purple': '#C084FC',
    violet: '#8A2BE2',
    pink: '#E91E63',
    'hot pink': '#FF69B4',
    'light pink': '#FFB6C1',
    white: '#FFFFFF',
    black: '#000000',
    gray: '#95A5A6',
    grey: '#95A5A6',
    'dark gray': '#2F3136',
    'dark grey': '#2F3136',
    'light gray': '#D3D3D3',
    'light grey': '#D3D3D3',
    silver: '#C0C0C0',
    teal: '#1ABC9C',
    'dark teal': '#008080',
    'light teal': '#7FDBDA',
    cyan: '#00FFFF',
    aqua: '#00FFFF',
    brown: '#8B4513',
    maroon: '#800000'
};

const PAGINATION_SESSIONS = new Map();
// Giveaway ID -> reason last logged for an announcement that is still waiting for delivery.
const GIVEAWAY_DELIVERY_ALERTS = new Map();
// The scheduler retries due giveaways every minute; an unexpected failure alerts once until it succeeds.
const GIVEAWAY_SCHEDULER_FAILURES = new FailureStreak();
const GIVEAWAY_REFRESHES = new Map();
// Waits before a redraw is repeated that a temporary problem defeated. Otherwise an ended giveaway could keep its button.
const GIVEAWAY_REDRAW_DELAYS_MS = [15_000, 60_000, 300_000, 900_000];
// Giveaway ID -> thumbnail saved by /giveaway edit whose file the giveaway message does not hold yet.
const GIVEAWAY_THUMBNAIL_UPLOADS = new Map();
const GIVEAWAY_EDIT_PACER = new DiscordEditPacer({ routeDelayMs: GIVEAWAY_EDIT_DELAY_MS,
    sameMessageDelayMs: GIVEAWAY_SAME_MESSAGE_EDIT_DELAY_MS });

function parseStorageMode(value) {
    const mode = String(value || 'auto').toLowerCase();
    return ['auto', 'mysql', 'json'].includes(mode) ? mode : 'auto';
}

function normalizeStatus(status) {
    const normalized = String(status || GIVEAWAY_ACTIVE).trim().toLowerCase();
    return GIVEAWAY_STATUSES.has(normalized) ? normalized : GIVEAWAY_ACTIVE;
}

function utcNowIso() {
    return new Date().toISOString();
}

function makeGiveawayId() {
    return `giveaway_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function makeDrawId(giveawayId, drawType) {
    if (drawType === 'end') return `${giveawayId}:end`;
    return `${giveawayId}:${drawType}:${Date.now()}:${crypto.randomBytes(3).toString('hex')}`;
}

function normalizeColorName(value) {
    return String(value || '').trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
}

function parseColor(value) {
    if (value === null || value === undefined || String(value).trim() === '') {
        return DEFAULT_GIVEAWAY_COLOR;
    }

    const colorName = normalizeColorName(value);
    if (COLOR_NAMES[colorName]) {
        return COLOR_NAMES[colorName];
    }

    let hex = String(value).trim();
    if (hex.startsWith('#')) hex = hex.slice(1);
    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
        return `#${hex.toUpperCase()}`;
    }

    throw new Error('Color must be a hex code like `#FF0000` or a supported color name like `dark red`.');
}

function colorInt(colorHex) {
    return Number.parseInt(parseColor(colorHex).replace('#', ''), 16);
}

function parseGiveawayEndTime(value, { now = new Date() } = {}) {
    const text = String(value || '').trim();
    if (!text) {
        throw new Error('Duration is required.');
    }

    const duration = parseRelativeDuration(text.replace(/^in\s+/iu, ''));
    if (duration) return addRelativeDuration(now, duration);

    const parsed = parseGiveawayDateTime(text);
    if (!parsed) {
        throw new Error('Use a relative time like `5h 30m`, `2w` or `1mo`, or a datetime like `2026-07-01 18:30`.');
    }
    if (parsed <= now) {
        throw new Error('Giveaway end time must be in the future.');
    }
    return parsed;
}

// A date and time without an offset is UTC, never the host's timezone. Text that
// is not an ISO-style date, or date and time, is refused.
function parseGiveawayDateTime(text) {
    const match = GIVEAWAY_DATETIME_RE.exec(text);
    if (!match) return null;
    const [year, month, day, hour = 0, minute = 0, second = 0] = match.slice(1, 7).map(part => Number(part ?? 0));
    const millisecond = Number((match[7] || '').padEnd(3, '0') || 0);
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, millisecond);
    // Date rolls invalid fields over (February 30 becomes March 2); refuse them instead.
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
        || date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second) return null;
    const zone = (match[8] || '').toUpperCase();
    let offsetMinutes = 0;
    if (zone && zone !== 'Z' && zone !== 'UTC') {
        const [, sign, hours, minutes] = /^([+-])(\d{2}):?(\d{2})$/u.exec(zone);
        if (Number(hours) > 23 || Number(minutes) > 59) return null;
        offsetMinutes = (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
    }
    return new Date(date.getTime() - offsetMinutes * 60_000);
}

function parseDate(value) {
    if (!value) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    const text = String(value).replace(' ', 'T');
    const withZone = /z$/i.test(text) || /[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text}Z`;
    const parsed = new Date(withZone);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function mysqlDate(value = new Date()) {
    const date = parseDate(value) || new Date();
    return date.toISOString().slice(0, 19).replace('T', ' ');
}

function mysqlDateOrNull(value) {
    const date = parseDate(value);
    return date ? mysqlDate(date) : null;
}

function normalizeGiveawayDescription(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/\\n/g, '\n').trim();
}

function normalizeRoleIds(values) {
    return [...new Set((values || []).map(String).filter(Boolean))];
}

function giveawayRequiredRoleIds(giveaway) {
    return normalizeRoleIds(giveaway.required_role_ids);
}

function userHasRequiredRole(member, requiredRoleIds) {
    const required = new Set(normalizeRoleIds(requiredRoleIds));
    if (!required.size) return true;
    return member.roles.cache.some(role => required.has(role.id));
}

function activeEntries(entries) {
    return entries.filter(entry => !entry.left_at);
}

function chooseWinners(entries, winnerCount, excludedUserIds = new Set()) {
    const excluded = new Set([...excludedUserIds].map(String));
    const active = activeEntries(entries);
    const eligible = active.filter(entry => !excluded.has(String(entry.user_id)));
    const needed = Math.min(Number(winnerCount), active.length);
    if (needed <= 0) return [];

    const selected = sample(eligible, Math.min(needed, eligible.length));
    if (selected.length < needed) {
        const previousWinners = active.filter(entry => excluded.has(String(entry.user_id)));
        selected.push(...sample(previousWinners, Math.min(needed - selected.length, previousWinners.length)));
    }
    return selected;
}

// Discord answers who an entrant is now, because the member cache can miss a departure or a role change.
async function canStillWin(guild, userId, requiredRoleIds) {
    try {
        return userHasRequiredRole(await guild.members.fetch({ user: userId, force: true }), requiredRoleIds);
    } catch (err) {
        if ([RESTJSONErrorCodes.UnknownMember, RESTJSONErrorCodes.UnknownUser].includes(err?.code)) return false;
        throw err;
    }
}

// Draws until there are enough winners who are still in the server with a required role, or no entrant is left.
async function drawWinners(client, giveaway, entries, winnerCount, excludedUserIds) {
    const winners = [], skippedUserIds = [];
    let open = activeEntries(entries);
    if (!open.length) return { winners, skippedUserIds };
    try {
        const guild = availableGuild(client, String(giveaway.guild_id));
        // Nobody can have a role that was deleted, so it is not required any more.
        const requiredRoleIds = giveawayRequiredRoleIds(giveaway).filter(roleId => guild.roles.cache.has(roleId));
        while (winners.length < winnerCount && open.length) {
            const drawn = chooseWinners(open, winnerCount - winners.length, excludedUserIds);
            const canWin = await Promise.all(drawn.map(entry => canStillWin(guild, String(entry.user_id), requiredRoleIds)));
            for (const [index, entry] of drawn.entries()) {
                if (canWin[index]) winners.push(entry);
                else skippedUserIds.push(String(entry.user_id));
            }
            open = open.filter(entry => !drawn.includes(entry));
        }
    } catch (err) {
        if (isUnexpectedDeliveryError(err)) throw err;
        // The scheduler repeats the draw. A member who can no longer win must not be drawn meanwhile.
        throw new GiveawayFinalizationDeferred(`Discord did not confirm who can still win (${deliveryFailureReason(err)}). Please try again shortly.`);
    }
    if (skippedUserIds.length) {
        console.log(`[CC LOG] The draw of giveaway ${giveaway.giveaway_id} skipped ${skippedUserIds.length} entrant(s) who left the server`
            + ` or have no required role: ${skippedUserIds.slice(0, 20).join(', ')}${skippedUserIds.length > 20 ? ', …' : ''}`);
    }
    return { winners, skippedUserIds };
}

function sample(items, count) {
    const pool = [...items];
    const picked = [];
    while (pool.length && picked.length < count) {
        const index = crypto.randomInt(pool.length);
        picked.push(pool.splice(index, 1)[0]);
    }
    return picked;
}

function roleMentions(roleIds) {
    return normalizeRoleIds(roleIds).map(roleId => `<@&${roleId}>`).join(' ');
}

function messageLink(giveaway) {
    if (!giveaway.guild_id || !giveaway.channel_id || !giveaway.message_id) return null;
    return `https://discord.com/channels/${giveaway.guild_id}/${giveaway.channel_id}/${giveaway.message_id}`;
}

function logoFile() {
    if (!fs.existsSync(LOGO_PATH)) return null;
    return new AttachmentBuilder(LOGO_PATH, { name: 'cc_logo.webp' });
}

// A slash-command upload belongs to no message and its signed link expires, so the giveaway message carries its own
// copy and the embed refers to it by name. The upload ID keeps names unique, so a message that still shows the
// previous thumbnail never holds a different file under the new name.
function giveawayThumbnailUpload(attachment) {
    let extension = path.extname(String(attachment.name || '')).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(extension)) {
        extension = GIVEAWAY_THUMBNAIL_CONTENT_TYPES[String(attachment.contentType || '').split(';')[0].trim().toLowerCase()];
    }
    if (!extension) throw new Error('The thumbnail must be an image file (PNG, JPG, GIF, WebP or AVIF).');
    if (Number(attachment.size || 0) > GIVEAWAY_THUMBNAIL_MAX_BYTES) throw new Error('The thumbnail must be 10 MB or smaller.');
    return { attachment, name: `giveaway-thumbnail-${attachment.id}${extension}` };
}

async function readGiveawayThumbnail(upload) {
    let failure;
    for (const url of [upload.attachment.url, upload.attachment.proxyURL]) {
        if (!url) continue;
        try {
            return await downloadDiscordFile(url, GIVEAWAY_THUMBNAIL_MAX_BYTES);
        } catch (err) {
            failure ??= err;
        }
    }
    const reason = failure ? `${failure.message}${failure.cause?.code ? ` (${failure.cause.code})` : ''}` : 'no download link';
    console.warn(`[CC LOG] Giveaway thumbnail ${upload.attachment.id} could not be read: ${reason}`);
    throw failure || new Error('The thumbnail has no download link.');
}

function giveawayThumbnailFile(upload) {
    return new AttachmentBuilder(upload.data, { name: upload.name });
}

function attachmentReferenceName(url) {
    const text = String(url || '');
    return text.startsWith('attachment://') ? text.slice('attachment://'.length) : null;
}

// Registered before the record is saved, so every redraw that reads the new thumbnail name can send its file.
function registerGiveawayThumbnailUpload(giveawayId, { name, data }) {
    const upload = { name, data, status: 'pending' };
    GIVEAWAY_THUMBNAIL_UPLOADS.set(String(giveawayId), upload);
    return upload;
}

function settleGiveawayThumbnailUpload(giveawayId, upload, status) {
    if (!upload) return;
    upload.status = status;
    if (GIVEAWAY_THUMBNAIL_UPLOADS.get(String(giveawayId)) === upload) GIVEAWAY_THUMBNAIL_UPLOADS.delete(String(giveawayId));
}

function discardGiveawayThumbnailUpload(giveawayId, upload = GIVEAWAY_THUMBNAIL_UPLOADS.get(String(giveawayId))) {
    settleGiveawayThumbnailUpload(giveawayId, upload, 'discarded');
}

// Discord leaves a file shown only inside an embed out of message.attachments and returns it as a signed link
// under the message's channel, so that link shows which of its own files the giveaway message still holds.
function heldThumbnailFile(message, name) {
    if ([...(message?.attachments?.values?.() || [])].some(file => file.name === name)) return name;
    const link = messageFileLink(message?.embeds?.[0]?.thumbnail?.url, message?.channelId || message?.channel?.id);
    return link?.available ? link.filename : null;
}

// An edit that stops referring to a file shown only inside the embed makes Discord show that file below the
// message, so a thumbnail the message does not hold falls back to the file it still shows, or to the logo.
async function redrawThumbnail(giveaway, message, channel) {
    const name = attachmentReferenceName(giveaway.thumbnail_url);
    if (!name) return { giveaway };
    const upload = GIVEAWAY_THUMBNAIL_UPLOADS.get(String(giveaway.giveaway_id));
    if (upload?.name === name) return { giveaway, upload };
    let held = heldThumbnailFile(message, name);
    if (!held) {
        // A cached message can carry a link that was signed before its last update and has since expired.
        const fetched = await channel.messages.fetch({ message: message.id, force: true }).catch(() => null);
        held = fetched ? heldThumbnailFile(fetched, name) : null;
    }
    if (held === name) return { giveaway };
    return { giveaway: { ...giveaway, thumbnail_url: held ? `attachment://${held}` : null } };
}

function toJson(value) {
    return JSON.stringify(value ?? []);
}

function fromJson(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(String(value));
    } catch {
        return fallback;
    }
}

function emptyJsonData(source = JSON_SOURCES.MYSQL_FALLBACK) {
    return {
        version: STORAGE_VERSION,
        source,
        pendingSync: false,
        giveaways: {},
        entries: {},
        draws: {},
        pendingSyncGiveawayIds: [],
        pendingSyncEntryIds: [],
        pendingSyncDrawIds: []
    };
}

function entryKey(giveawayId, userId) {
    return `${giveawayId}:${userId}`;
}

function splitEntryKey(value) {
    const index = String(value).lastIndexOf(':');
    return [String(value).slice(0, index), String(value).slice(index + 1)];
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function sortGiveawaysNewestFirst(giveaways) {
    return [...giveaways].sort((a, b) => {
        const left = `${a.starts_at || ''}:${a.created_at || ''}:${a.giveaway_id || ''}`;
        const right = `${b.starts_at || ''}:${b.created_at || ''}:${b.giveaway_id || ''}`;
        return right.localeCompare(left);
    });
}

function mergeById(idField, ...groups) {
    const merged = new Map();
    for (const group of groups) {
        for (const item of group || []) {
            const id = item?.[idField];
            if (id !== null && id !== undefined) merged.set(String(id), clone(item));
        }
    }
    return [...merged.values()];
}

class KeyedLockPool {
    constructor() {
        this.entries = new Map();
    }

    async run(key, task) {
        const normalizedKey = String(key);
        let entry = this.entries.get(normalizedKey);
        if (!entry) {
            entry = { tail: Promise.resolve(), users: 0 };
            this.entries.set(normalizedKey, entry);
        }

        entry.users += 1;
        const previous = entry.tail;
        let release;
        entry.tail = new Promise(resolve => {
            release = resolve;
        });

        await previous;
        try {
            return await task();
        } finally {
            release();
            entry.users -= 1;
            if (entry.users === 0 && this.entries.get(normalizedKey) === entry) {
                this.entries.delete(normalizedKey);
            }
        }
    }
}

const GIVEAWAY_LOCKS = new KeyedLockPool();

function wait(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function giveawayNeedsRecoveryCache(giveaway, now = new Date()) {
    if (giveaway?.status === GIVEAWAY_ENDED && giveaway.end_announcement_pending) return true;
    if (giveaway?.status === GIVEAWAY_ENDED && giveaway.reroll_announcement?.draw_id) return true;
    if (giveaway?.status === GIVEAWAY_ACTIVE) return true;
    if (giveaway?.status !== GIVEAWAY_ENDED) return false;

    const endedAt = giveawayRerollStart(giveaway);
    return Boolean(endedAt && endedAt.getTime() >= now.getTime() - GIVEAWAY_REROLL_WINDOW_MS);
}

function mergeGiveawaySyncState(localGiveaway, mysqlGiveaway) {
    if (!mysqlGiveaway) return clone(localGiveaway);
    if (!localGiveaway) return clone(mysqlGiveaway);

    const rank = status => {
        if (status === GIVEAWAY_DELETED) return 2;
        if (status === GIVEAWAY_ENDED) return 1;
        return 0;
    };
    const localRank = rank(normalizeStatus(localGiveaway.status));
    const mysqlRank = rank(normalizeStatus(mysqlGiveaway.status));

    // Once MySQL has a final draw/deletion, a stale active fallback must never reopen it.
    if (mysqlRank > localRank || (mysqlRank > 0 && mysqlRank === localRank)) return clone(mysqlGiveaway);
    if (localRank === 2) return { ...clone(mysqlGiveaway), status: GIVEAWAY_DELETED,
        deleted_at: localGiveaway.deleted_at, end_announcement_pending: false, reroll_announcement: null };
    const merged = clone(localGiveaway);
    if (mysqlGiveaway.end_requested_at) {
        for (const field of END_REQUEST_FIELDS) merged[field] = mysqlGiveaway[field] ?? null;
        merged.ends_at = mysqlGiveaway.ends_at;
    }
    return merged;
}

function giveawayEntryCutoff(giveaway) {
    const times = [giveaway.ends_at, giveaway.end_requested_at].map(parseDate).filter(Boolean);
    return times.length ? new Date(Math.min(...times.map(date => date.getTime()))) : null;
}

function eligibleGiveawayEntries(giveaway, entries) {
    const dates = [giveawayEntryCutoff(giveaway), giveaway.status === GIVEAWAY_ENDED ? parseDate(giveaway.ended_at) : null].filter(Boolean);
    const cutoff = dates.length ? new Date(Math.min(...dates.map(date => date.getTime()))) : new Date();
    return entries.filter(entry => (parseDate(entry.joined_at) || cutoff) <= cutoff
        && (!entry.left_at || parseDate(entry.left_at) > cutoff)).map(entry => ({ ...entry, left_at: null }));
}

function endAnnouncementPending(giveaway) {
    return giveaway?.status === GIVEAWAY_ENDED && giveaway.end_announcement_pending === true;
}

function rerollAnnouncementPending(giveaway) {
    return giveaway?.status === GIVEAWAY_ENDED && Boolean(giveaway.reroll_announcement?.draw_id);
}

// The draw insert allows only one end draw per giveaway.
function endDrawForGiveaway(draws) {
    return draws.find(draw => draw.draw_type === 'end') || null;
}

class GiveawayStore {
    constructor({ db, storageMode = process.env.STORAGE_MODE, dataFile = DEFAULT_DATA_FILE } = {}) {
        this.db = db;
        this.storageMode = parseStorageMode(storageMode);
        this.dataFile = dataFile;
        this.tempFile = `${dataFile}.tmp`;
        this.local = emptyJsonData(this.getJsonSource());
        this.cache = {
            giveaways: new Map(),
            entries: new Map(),
            draws: new Map()
        };
        this.queue = Promise.resolve();
        this.queueDepth = 0;
        this.syncPromise = null;
        this.mysqlOutage = false;
        this.jsonRecoveryBlocked = false;
    }

    getJsonSource() {
        return this.storageMode === 'json' ? JSON_SOURCES.JSON_ONLY : JSON_SOURCES.MYSQL_FALLBACK;
    }

    hasMysqlConfig() {
        return Boolean(process.env.DB_HOST && process.env.DB_USER && process.env.DB_NAME);
    }

    canUseMysql() {
        return this.storageMode !== 'json' && this.db && this.hasMysqlConfig();
    }

    noteMysqlFailure(err) {
        if (this.db?.isDatabaseUnavailableError && !this.db.isDatabaseUnavailableError(err)) {
            console.error('[CC LOG] Unexpected MySQL giveaway storage error:', err);
            return;
        }
        if (this.mysqlOutage) return;
        this.mysqlOutage = true;
        const errorCode = this.db?.getErrorCode?.(err) || err?.causeCode || err?.code || err?.message || err;
        console.warn(
            `[CC LOG] MySQL giveaway storage unavailable (${errorCode}). ` +
            'Using the local recovery cache; writes will queue in JSON for synchronization.'
        );
    }

    noteMysqlRestored() {
        if (!this.mysqlOutage) return;
        this.mysqlOutage = false;
        console.log('[CC LOG] MySQL giveaway storage restored; pending JSON data will synchronize automatically.');
    }

    async mysqlQuery(sql, params = [], retries = 1) {
        try {
            // Reads and fixed-ID upserts can be repeated once. Claims cannot.
            const result = await this.db.query(sql, params, retries);
            this.noteMysqlRestored();
            return result;
        } catch (err) {
            this.noteMysqlFailure(err);
            throw err;
        }
    }

    enqueue(task) {
        const run = this.queue.catch(() => { }).then(async () => {
            this.queueDepth++;
            try {
                return await task();
            } finally {
                this.queueDepth--;
            }
        });
        this.queue = run.catch(() => { });
        return run;
    }

    async restore() {
        this.local = this.readJsonStore();
        if (this.storageMode === 'json') {
            this.local.source = JSON_SOURCES.JSON_ONLY;
            this.writeJsonStore();
            return false;
        }

        this.local.source = JSON_SOURCES.MYSQL_FALLBACK;
        if (this.canUseMysql()) {
            await this.syncPending().catch(err => {
                this.noteMysqlFailure(err);
            });
            await this.warmRecoveryCache().catch(err => {
                this.noteMysqlFailure(err);
            });
        }
        this.writeJsonStore();
        return this.canUseMysql();
    }

    readJsonStore() {
        fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
        try {
            const isObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
            const isDictionary = value => isObject(value) && Object.values(value).every(isObject);
            const parsed = readJsonObject(this.dataFile, value =>
                ['giveaways', 'draws'].every(key => value[key] === undefined || isDictionary(value[key]))
                && (value.entries === undefined || isObject(value.entries) && Object.values(value.entries).every(isDictionary))
                && ['pendingSyncGiveawayIds', 'pendingSyncEntryIds', 'pendingSyncDrawIds']
                    .every(key => value[key] === undefined || Array.isArray(value[key])
                        && value[key].every(id => typeof id === 'string')));
            this.jsonRecoveryBlocked = false;
            if (!parsed) return emptyJsonData(this.getJsonSource());
            return {
                ...emptyJsonData(parsed.source || this.getJsonSource()),
                ...parsed,
                version: STORAGE_VERSION
            };
        } catch (err) {
            this.jsonRecoveryBlocked = true;
            console.error('[CC LOG] Failed to read giveaway JSON storage:', err);
            throw err;
        }
    }

    writeJsonStore() {
        this.local.pendingSync = this.hasPendingSync();
        this.writeJsonData(this.local);
    }

    writeJsonData(data) {
        if (this.jsonRecoveryBlocked) throw new Error('Giveaway JSON recovery is paused until its original data is restored.');
        writeJsonIfChanged(this.dataFile, this.tempFile, data);
    }

    hasPendingSync() {
        return Boolean(
            this.local.pendingSyncGiveawayIds?.length ||
            this.local.pendingSyncEntryIds?.length ||
            this.local.pendingSyncDrawIds?.length
        );
    }

    markPending(key, value) {
        const values = new Set(this.local[key] || []);
        values.add(String(value));
        this.local[key] = [...values].sort();
    }

    clearPending(key, value) {
        this.local[key] = (this.local[key] || []).filter(item => String(item) !== String(value));
    }

    cacheGiveaway(giveaway) {
        if (giveaway?.giveaway_id) this.cache.giveaways.set(String(giveaway.giveaway_id), clone(giveaway));
    }

    cacheEntry(entry) {
        if (!entry?.giveaway_id || entry.user_id === null || entry.user_id === undefined) return;
        const giveawayId = String(entry.giveaway_id);
        const userId = String(entry.user_id);
        if (!this.cache.entries.has(giveawayId)) this.cache.entries.set(giveawayId, new Map());
        this.cache.entries.get(giveawayId).set(userId, clone(entry));
    }

    cacheDraw(draw) {
        if (!draw?.giveaway_id || !draw?.draw_id) return;
        const giveawayId = String(draw.giveaway_id);
        const drawId = String(draw.draw_id);
        if (!this.cache.draws.has(giveawayId)) this.cache.draws.set(giveawayId, new Map());
        this.cache.draws.get(giveawayId).set(drawId, clone(draw));
    }

    localSaveGiveaway(giveawayId, giveaway, pendingSync, { authoritative = false } = {}) {
        const saved = { ...clone(giveaway), giveaway_id: giveawayId };
        const current = this.local.giveaways[giveawayId];
        if (!authoritative && current?.end_requested_at) {
            for (const field of END_REQUEST_FIELDS) saved[field] = current[field] ?? null;
            saved.ends_at = current.ends_at;
        }
        this.local.giveaways[giveawayId] = saved;
        if (pendingSync) this.markPending('pendingSyncGiveawayIds', giveawayId);
        this.cacheGiveaway(saved);
        this.writeJsonStore();
        return clone(saved);
    }

    localSaveEntry(giveawayId, userId, entry, pendingSync) {
        const saved = { ...clone(entry), giveaway_id: giveawayId, user_id: String(userId) };
        if (!this.local.entries[giveawayId]) this.local.entries[giveawayId] = {};
        this.local.entries[giveawayId][String(userId)] = saved;
        if (pendingSync) this.markPending('pendingSyncEntryIds', entryKey(giveawayId, userId));
        this.cacheEntry(saved);
        this.writeJsonStore();
        return clone(saved);
    }

    localSaveDraw(drawId, draw, pendingSync, { authoritative = false } = {}) {
        if (draw.draw_type === 'end') {
            const existing = endDrawForGiveaway(Object.values(this.local.draws || {})
                .filter(item => String(item.giveaway_id) === String(draw.giveaway_id)));
            if (existing && !authoritative) return clone(existing);
        }
        const saved = { ...clone(draw), draw_id: drawId };
        this.local.draws[drawId] = saved;
        if (pendingSync) this.markPending('pendingSyncDrawIds', drawId);
        this.cacheDraw(saved);
        this.writeJsonStore();
        return clone(saved);
    }

    async createGiveaway(giveaway) {
        const giveawayId = giveaway.giveaway_id || makeGiveawayId();
        return this.saveGiveaway(giveawayId, { ...giveaway, giveaway_id: giveawayId });
    }

    async requestEnd(giveawayId, actor) {
        return this.enqueue(async () => {
            const current = await this.getGiveawayUnlocked(giveawayId);
            if (!current || current.status !== GIVEAWAY_ACTIVE || current.end_requested_at) return current;
            return this.saveGiveawayUnlocked(giveawayId, { ...current, end_requested_at: utcNowIso(),
                end_requested_by_id: String(actor.id), end_requested_by_name: actor.displayName || actor.username || null });
        });
    }

    async saveGiveaway(giveawayId, giveaway) {
        return this.enqueue(() => this.saveGiveawayUnlocked(giveawayId, giveaway));
    }

    async updateGiveaway(giveawayId, fields, options = {}) {
        return this.enqueue(async () => {
            const giveaway = await this.getGiveawayUnlocked(giveawayId, options);
            if (!giveaway) return null;
            return this.saveGiveawayUnlocked(giveawayId, { ...giveaway, ...fields }, { ...options, expectedFields: fields });
        });
    }

    async saveGiveawayUnlocked(giveawayId, giveaway, { requireMysql = false, claim = null, expectedFields = null } = {}) {
        const saved = { ...clone(giveaway), giveaway_id: giveawayId };
        if (saved.status === GIVEAWAY_DELETED) {
            saved.end_announcement_pending = false;
            saved.reroll_announcement = null;
        }
        if (this.storageMode === 'json') return this.localSaveGiveaway(giveawayId, saved, false);
        try {
            await this.syncPendingNow();
            const confirmed = saved.last_rerolled_at && expectedFields?.last_rerolled_at
                ? await this.mysqlApplyReroll(giveawayId, saved, { claim })
                : await this.mysqlSaveGiveaway(giveawayId, saved, { claim });
            if (!confirmed) throw new GiveawayFinalizationDeferred('The shared giveaway state could not be confirmed.');
            if (requireMysql && expectedFields && !Object.entries(expectedFields).every(([key, value]) =>
                JSON.stringify(confirmed[key]) === JSON.stringify(value))) {
                throw new GiveawayFinalizationDeferred('The shared giveaway write was rejected or superseded.');
            }
            this.clearPending('pendingSyncGiveawayIds', giveawayId);
            return this.localSaveGiveaway(giveawayId, confirmed, false, { authoritative: true });
        } catch (err) {
            if (requireMysql) {
                const confirmed = await this.mysqlGetGiveaway(giveawayId).catch(() => null);
                if (confirmed && expectedFields && Object.entries(expectedFields).every(([key, value]) =>
                    JSON.stringify(confirmed[key]) === JSON.stringify(value))) {
                    this.clearPending('pendingSyncGiveawayIds', giveawayId);
                    return this.localSaveGiveaway(giveawayId, confirmed, false, { authoritative: true });
                }
                throw err;
            }
            this.noteMysqlFailure(err);
            return this.localSaveGiveaway(giveawayId, saved, true);
        }
    }

    async getGiveaway(giveawayId, { requireMysql = false } = {}) {
        return this.getGiveawayUnlocked(giveawayId, { requireMysql });
    }

    async getGiveawayUnlocked(giveawayId, { requireMysql = false } = {}) {
        if (requireMysql && !this.canUseMysql()) throw new Error('MySQL is required to finish a shared giveaway draw.');
        const local = this.local.giveaways[giveawayId];
        if (!requireMysql && local && (this.storageMode === 'json' || (this.local.pendingSyncGiveawayIds || []).includes(giveawayId))) {
            this.cacheGiveaway(local);
            return clone(local);
        }

        if (this.storageMode !== 'json' && this.canUseMysql()) {
            try {
                await this.syncPending();
                const giveaway = await this.mysqlGetGiveaway(giveawayId);
                if (giveaway) this.cacheGiveaway(giveaway);
                return giveaway;
            } catch (err) {
                if (requireMysql) throw err;
                this.noteMysqlFailure(err);
            }
        }

        if (requireMysql) return null;
        const cached = this.cache.giveaways.get(String(giveawayId));
        return cached ? clone(cached) : (local ? clone(local) : null);
    }

    async getByMessageId(messageId) {
        const localEntry = Object.entries(this.local.giveaways).find(([, giveaway]) => String(giveaway.message_id) === String(messageId));
        if (localEntry && (this.storageMode === 'json' || (this.local.pendingSyncGiveawayIds || []).includes(localEntry[0]))) {
            return [localEntry[0], clone(localEntry[1])];
        }

        if (this.storageMode !== 'json' && this.canUseMysql()) {
            try {
                await this.syncPending();
                const result = await this.mysqlGetByMessageId(messageId);
                if (result[1]) this.cacheGiveaway(result[1]);
                return result;
            } catch (err) {
                this.noteMysqlFailure(err);
            }
        }

        for (const [giveawayId, giveaway] of this.cache.giveaways.entries()) {
            if (String(giveaway.message_id) === String(messageId)) return [giveawayId, clone(giveaway)];
        }
        return localEntry ? [localEntry[0], clone(localEntry[1])] : [null, null];
    }

    async listGiveaways(status = GIVEAWAY_ACTIVE, { cachedOnly = false } = {}) {
        let giveaways = [];
        let loadedFromMysql = false;
        if (!cachedOnly && this.storageMode !== 'json' && this.canUseMysql()) {
            try {
                await this.syncPending();
                giveaways = await this.mysqlListGiveaways(status);
                giveaways.forEach(giveaway => this.cacheGiveaway(giveaway));
                loadedFromMysql = true;
            } catch (err) {
                this.noteMysqlFailure(err);
            }
        }

        if (!loadedFromMysql) {
            giveaways = mergeById(
                'giveaway_id',
                Object.values(this.local.giveaways || {}),
                [...this.cache.giveaways.values()]
            );
        }
        giveaways = mergeById('giveaway_id', giveaways, this.pendingGiveaways());
        if (status && status !== 'all') giveaways = giveaways.filter(giveaway => giveaway.status === normalizeStatus(status));
        return sortGiveawaysNewestFirst(giveaways);
    }

    async listDueGiveaways(now = new Date()) {
        let giveaways;
        let confirmedDueIds = new Set();
        if (this.canUseMysql()) {
            try {
                await this.syncPending();
                const [rows] = await this.mysqlQuery(`
                    SELECT giveaway_json FROM giveaways
                    WHERE ((status = ? AND (${SQL_ENTRY_CUTOFF} <= UTC_TIMESTAMP(6) OR ${SQL_HAS_END_DRAW}))
                        OR (${SQL_PENDING_ANNOUNCEMENT}) OR (${SQL_PENDING_REROLL}))
                      AND (end_lease_expires_at IS NULL OR end_lease_expires_at <= UTC_TIMESTAMP(6))
                    ORDER BY ends_at ASC
                `, [GIVEAWAY_ACTIVE]);
                const due = rows.map(row => fromJson(row.giveaway_json, {}));
                confirmedDueIds = new Set(due.map(giveaway => String(giveaway.giveaway_id)));
                giveaways = mergeById('giveaway_id', due, this.pendingGiveaways());
            } catch (err) {
                this.noteMysqlFailure(err);
            }
        }
        if (!giveaways) giveaways = await this.listGiveaways('all');
        return giveaways.filter(giveaway => {
            const cutoff = giveawayEntryCutoff(giveaway);
            const localEnd = endDrawForGiveaway(Object.values(this.local.draws || {}).filter(draw => draw.giveaway_id === giveaway.giveaway_id));
            return endAnnouncementPending(giveaway) || rerollAnnouncementPending(giveaway) || giveaway.status === GIVEAWAY_ACTIVE
                && (confirmedDueIds.has(String(giveaway.giveaway_id)) || localEnd || cutoff && cutoff <= now);
        }).sort((a, b) => (giveawayEntryCutoff(a)?.getTime() || 0) - (giveawayEntryCutoff(b)?.getTime() || 0));
    }

    async nextDueAt() {
        if (this.canUseMysql()) {
            try {
                await this.syncPending();
                const [rows] = await this.mysqlQuery(`
                    SELECT DATE_FORMAT(MIN(CASE
                        WHEN (${SQL_ENTRY_CUTOFF} <= UTC_TIMESTAMP(6) OR (${SQL_PENDING_ANNOUNCEMENT}) OR (${SQL_PENDING_REROLL}) OR ${SQL_HAS_END_DRAW})
                            AND end_lease_expires_at > UTC_TIMESTAMP(6) THEN end_lease_expires_at
                        WHEN (${SQL_PENDING_ANNOUNCEMENT}) OR (${SQL_PENDING_REROLL}) OR ${SQL_HAS_END_DRAW} THEN UTC_TIMESTAMP(6)
                        ELSE ${SQL_ENTRY_CUTOFF} END), '%Y-%m-%dT%H:%i:%s.%fZ') AS due_at
                    FROM giveaways WHERE status = ? OR (${SQL_PENDING_ANNOUNCEMENT}) OR (${SQL_PENDING_REROLL})
                `, [GIVEAWAY_ACTIVE]);
                const dates = [parseDate(rows[0]?.due_at), ...this.pendingGiveaways()
                    .filter(giveaway => giveaway.status === GIVEAWAY_ACTIVE || endAnnouncementPending(giveaway) || rerollAnnouncementPending(giveaway))
                    .map(giveaway => endAnnouncementPending(giveaway) || rerollAnnouncementPending(giveaway) ? new Date() : giveawayEntryCutoff(giveaway))].filter(Boolean);
                return dates.length ? new Date(Math.min(...dates.map(date => date.getTime()))) : null;
            } catch (err) {
                this.noteMysqlFailure(err);
            }
        }
        const active = (await this.listGiveaways('all')).filter(giveaway => giveaway.status === GIVEAWAY_ACTIVE || endAnnouncementPending(giveaway) || rerollAnnouncementPending(giveaway));
        const dates = active.map(giveaway => endAnnouncementPending(giveaway) || rerollAnnouncementPending(giveaway) ? new Date() : giveawayEntryCutoff(giveaway)).filter(Boolean);
        return dates.length ? new Date(Math.min(...dates.map(date => date.getTime()))) : null;
    }

    async claimEnd(giveawayId, { allowEarly = false, allowReroll = false } = {}) {
        if (!this.canUseMysql()) {
            const giveaway = await this.getGiveaway(giveawayId);
            if (!giveaway || !endAnnouncementPending(giveaway) && !rerollAnnouncementPending(giveaway) && !(allowReroll && giveaway.status === GIVEAWAY_ENDED)
                && (giveaway.status !== GIVEAWAY_ACTIVE || !allowEarly && !giveawayHasEnded(giveaway)
                    && !endDrawForGiveaway(await this.listDraws(giveawayId)))) return null;
            return { shared: false, token: null };
        }
        await this.syncPending();
        const token = crypto.randomBytes(16).toString('hex');
        const [result] = await this.mysqlQuery(`
            UPDATE giveaways
            SET end_lease_token = ?,
                end_lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ${GIVEAWAY_END_LEASE_SECONDS} SECOND)
            WHERE giveaway_id = ? AND ((status = ?
              ${allowEarly ? '' : `AND (${SQL_ENTRY_CUTOFF} <= UTC_TIMESTAMP(6) OR ${SQL_HAS_END_DRAW})`})
              OR (${SQL_PENDING_ANNOUNCEMENT}) OR (${SQL_PENDING_REROLL})
              ${allowReroll ? "OR (status = 'ended')" : ''})
              AND (end_lease_expires_at IS NULL OR end_lease_expires_at <= UTC_TIMESTAMP(6))
        `, [token, giveawayId, GIVEAWAY_ACTIVE], 0);
        return result.affectedRows === 1 ? { shared: true, token } : null;
    }

    async releaseEndClaim(giveawayId, claim) {
        if (!claim?.shared || !claim.token) return;
        await this.mysqlQuery(`
            UPDATE giveaways SET end_lease_token = NULL, end_lease_expires_at = NULL
            WHERE giveaway_id = ? AND end_lease_token = ?
        `, [giveawayId, claim.token], 1);
    }

    async renewEndClaim(giveawayId, claim) {
        if (!claim?.shared) return true;
        const [result] = await this.mysqlQuery(`UPDATE giveaways
            SET end_lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ${GIVEAWAY_END_LEASE_SECONDS} SECOND)
            WHERE giveaway_id = ? AND end_lease_token = ? AND end_lease_expires_at > UTC_TIMESTAMP(6)
              AND status IN ('active', 'ended')`, [giveawayId, claim.token], 0);
        return result.affectedRows === 1;
    }

    async saveEntry(giveawayId, userId, entry) {
        return this.enqueue(async () => {
            const saved = { ...clone(entry), giveaway_id: giveawayId, user_id: String(userId) };
            if (this.storageMode === 'json') return this.localSaveEntry(giveawayId, userId, saved, false);
            try {
                await this.syncPendingNow();
                await this.mysqlSaveEntry(giveawayId, userId, saved);
                this.clearPending('pendingSyncEntryIds', entryKey(giveawayId, userId));
                return this.localSaveEntry(giveawayId, userId, saved, false);
            } catch (err) {
                this.noteMysqlFailure(err);
                return this.localSaveEntry(giveawayId, userId, saved, true);
            }
        });
    }

    async getEntry(giveawayId, userId) {
        const local = this.local.entries[giveawayId]?.[String(userId)];
        if (local && (this.storageMode === 'json' || (this.local.pendingSyncEntryIds || []).includes(entryKey(giveawayId, userId)))) {
            this.cacheEntry(local);
            return clone(local);
        }

        if (this.storageMode !== 'json' && this.canUseMysql()) {
            try {
                await this.syncPending();
                const entry = await this.mysqlGetEntry(giveawayId, userId);
                if (entry) this.cacheEntry(entry);
                return entry;
            } catch (err) {
                this.noteMysqlFailure(err);
            }
        }

        const cached = this.cache.entries.get(String(giveawayId))?.get(String(userId));
        return cached ? clone(cached) : (local ? clone(local) : null);
    }

    async listEntries(giveawayId, { activeOnly = false, requireMysql = false } = {}) {
        if (requireMysql && !this.canUseMysql()) throw new Error('MySQL is required to finish a shared giveaway draw.');
        let entries = [];
        let loadedFromMysql = false;
        if (this.storageMode !== 'json' && this.canUseMysql()) {
            try {
                await this.syncPending();
                entries = await this.mysqlListEntries(giveawayId, { activeOnly });
                entries.forEach(entry => this.cacheEntry(entry));
                loadedFromMysql = true;
            } catch (err) {
                if (requireMysql) throw err;
                this.noteMysqlFailure(err);
            }
        }

        if (!loadedFromMysql) {
            entries = mergeById(
                'user_id',
                Object.values(this.local.entries[String(giveawayId)] || {}),
                [...(this.cache.entries.get(String(giveawayId))?.values() || [])]
            );
        }
        if (!requireMysql) entries = mergeById('user_id', entries, this.pendingEntriesForGiveaway(giveawayId));
        if (activeOnly) entries = activeEntries(entries);
        return entries.sort((a, b) => String(a.joined_at || '').localeCompare(String(b.joined_at || '')));
    }

    async saveDraw(drawId, draw, { requireMysql = false, claim = null } = {}) {
        return this.enqueue(async () => {
            const saved = { ...clone(draw), draw_id: drawId };
            if (this.storageMode === 'json') return this.localSaveDraw(drawId, saved, false);
            try {
                await this.syncPendingNow();
                const confirmed = await this.mysqlSaveDraw(drawId, saved, { claim });
                this.clearPending('pendingSyncDrawIds', drawId);
                return this.localSaveDraw(confirmed?.draw_id || drawId, confirmed || saved, false, { authoritative: true });
            } catch (err) {
                if (requireMysql) {
                    const confirmed = draw.draw_type === 'end'
                        ? endDrawForGiveaway(await this.mysqlListDraws(draw.giveaway_id).catch(() => [])) : null;
                    if (confirmed) return this.localSaveDraw(confirmed.draw_id, confirmed, false, { authoritative: true });
                    throw err;
                }
                this.noteMysqlFailure(err);
                return this.localSaveDraw(drawId, saved, true);
            }
        });
    }

    async listDraws(giveawayId, { requireMysql = false } = {}) {
        if (requireMysql && !this.canUseMysql()) throw new Error('MySQL is required to finish a shared giveaway draw.');
        let draws = [];
        let loadedFromMysql = false;
        if (this.storageMode !== 'json' && this.canUseMysql()) {
            try {
                await this.syncPending();
                draws = await this.mysqlListDraws(giveawayId);
                draws.forEach(draw => this.cacheDraw(draw));
                loadedFromMysql = true;
            } catch (err) {
                if (requireMysql) throw err;
                this.noteMysqlFailure(err);
            }
        }
        if (!loadedFromMysql) {
            draws = mergeById(
                'draw_id',
                Object.values(this.local.draws || {}).filter(draw => String(draw.giveaway_id) === String(giveawayId)),
                [...(this.cache.draws.get(String(giveawayId))?.values() || [])]
            );
        }
        if (!requireMysql) draws = mergeById('draw_id', draws, this.pendingDrawsForGiveaway(giveawayId));
        return draws.sort((a, b) => String(a.drawn_at || '').localeCompare(String(b.drawn_at || '')));
    }

    pendingGiveaways() {
        return (this.local.pendingSyncGiveawayIds || [])
            .map(id => this.local.giveaways[id])
            .filter(Boolean)
            .map(clone);
    }

    pendingEntriesForGiveaway(giveawayId) {
        return (this.local.pendingSyncEntryIds || [])
            .map(key => {
                const [id, userId] = splitEntryKey(key);
                return String(id) === String(giveawayId) ? this.local.entries[id]?.[userId] : null;
            })
            .filter(Boolean)
            .map(clone);
    }

    pendingDrawsForGiveaway(giveawayId) {
        return (this.local.pendingSyncDrawIds || [])
            .map(id => this.local.draws[id])
            .filter(draw => draw && String(draw.giveaway_id) === String(giveawayId))
            .map(clone);
    }

    async syncPending() {
        if (this.storageMode === 'json' || !this.canUseMysql()) return false;
        if (this.queueDepth > 0) return this.syncPendingNow();
        if (this.syncPromise) return this.syncPromise;
        this.syncPromise = this.enqueue(() => this.syncPendingNow()).finally(() => {
            this.syncPromise = null;
        });
        return this.syncPromise;
    }

    async syncPendingNow() {
        if (this.storageMode === 'json' || !this.canUseMysql()) return false;
        this.local = this.readJsonStore();
        if (!this.hasPendingSync()) return false;
        this.local.source = JSON_SOURCES.MYSQL_FALLBACK;

        for (const giveawayId of [...(this.local.pendingSyncGiveawayIds || [])]) {
            const localGiveaway = this.local.giveaways[giveawayId];
            if (!localGiveaway) continue;
            if (rerollAnnouncementPending(localGiveaway) && localGiveaway.reroll_announcement.draw) {
                const synced = await this.mysqlSyncPendingReroll(giveawayId, localGiveaway.reroll_announcement);
                if (!synced) throw new GiveawayFinalizationDeferred('Queued reroll synchronization could not be confirmed.');
                this.local.giveaways[giveawayId] = clone(synced);
                this.cacheGiveaway(synced);
                this.clearPending('pendingSyncGiveawayIds', giveawayId);
                continue;
            }
            let giveaway = localGiveaway;
            let confirmedReroll;
            if (giveaway.status === GIVEAWAY_ENDED) {
                const draws = await this.mysqlListDraws(giveawayId);
                if (giveaway.last_rerolled_at) {
                    // A saved reroll can have only its status update queued.
                    // Validate against draw history before applying it narrowly.
                    confirmedReroll = draws.find(draw => draw.draw_type === 'reroll'
                        && draw.drawn_at === giveaway.last_rerolled_at
                        && toJson(draw.winner_user_ids || []) === toJson(giveaway.winner_user_ids || []));
                } else {
                    const confirmedDraw = endDrawForGiveaway(draws);
                    if (confirmedDraw) giveaway = { ...giveaway, winner_user_ids: confirmedDraw.winner_user_ids || [],
                        ended_at: confirmedDraw.drawn_at, end_draw_id: confirmedDraw.draw_id, end_announcement_pending: true };
                }
            }
            giveaway = confirmedReroll ? await this.mysqlApplyReroll(giveawayId, giveaway)
                : await this.mysqlSaveGiveaway(giveawayId, giveaway);
            if (!giveaway) throw new GiveawayFinalizationDeferred('Queued giveaway synchronization could not be confirmed.');
            this.local.giveaways[giveawayId] = clone(giveaway);
            this.cacheGiveaway(giveaway);
            this.clearPending('pendingSyncGiveawayIds', giveawayId);
        }

        for (const key of [...(this.local.pendingSyncEntryIds || [])]) {
            const [giveawayId, userId] = splitEntryKey(key);
            const entry = this.local.entries[giveawayId]?.[userId];
            if (!entry) continue;
            await this.mysqlSaveEntry(giveawayId, userId, entry);
            this.cacheEntry(entry);
            this.clearPending('pendingSyncEntryIds', key);
        }

        for (const drawId of [...(this.local.pendingSyncDrawIds || [])]) {
            const draw = this.local.draws[drawId];
            if (!draw) continue;
            const confirmed = await this.mysqlSaveDraw(drawId, draw);
            if (confirmed?.draw_type === 'reroll') {
                const current = await this.mysqlApplyReroll(confirmed.giveaway_id, { winner_user_ids: confirmed.winner_user_ids,
                    last_rerolled_at: confirmed.drawn_at });
                if (current) { this.local.giveaways[current.giveaway_id] = clone(current); this.cacheGiveaway(current); }
            }
            if (confirmed) {
                if (confirmed.draw_id !== drawId) {
                    delete this.local.draws[drawId];
                    this.cache.draws.get(String(draw.giveaway_id))?.delete(String(drawId));
                }
                this.local.draws[confirmed.draw_id] = clone(confirmed);
                this.cacheDraw(confirmed);
            }
            this.clearPending('pendingSyncDrawIds', drawId);
        }

        this.writeJsonStore();
        return true;
    }

    async warmRecoveryCache() {
        if (this.storageMode === 'json' || !this.canUseMysql()) return false;

        const now = new Date();
        const pendingGiveawayIds = new Set((this.local.pendingSyncGiveawayIds || []).map(String));
        const pendingEntryKeys = new Set((this.local.pendingSyncEntryIds || []).map(String));
        const pendingDrawIds = new Set((this.local.pendingSyncDrawIds || []).map(String));
        const remoteGiveaways = await this.mysqlListGiveaways('all');
        const nextGiveaways = new Map(remoteGiveaways.map(giveaway => [String(giveaway.giveaway_id), clone(giveaway)]));

        // Pending fallback writes take priority over older MySQL data during a recovery.
        for (const giveawayId of pendingGiveawayIds) {
            const giveaway = this.local.giveaways[giveawayId];
            if (giveaway) {
                nextGiveaways.set(
                    giveawayId,
                    mergeGiveawaySyncState(giveaway, nextGiveaways.get(giveawayId))
                );
            }
        }

        const recoveryIds = new Set();
        for (const giveaway of nextGiveaways.values()) {
            if (giveawayNeedsRecoveryCache(giveaway, now)) recoveryIds.add(String(giveaway.giveaway_id));
        }
        for (const key of pendingEntryKeys) recoveryIds.add(splitEntryKey(key)[0]);
        for (const drawId of pendingDrawIds) {
            const draw = this.local.draws[drawId];
            if (draw?.giveaway_id) recoveryIds.add(String(draw.giveaway_id));
        }

        const nextEntries = {};
        const nextDraws = {};
        for (const giveawayId of recoveryIds) {
            const entryMap = new Map(
                (await this.mysqlListEntries(giveawayId)).map(entry => [String(entry.user_id), clone(entry)])
            );
            for (const key of pendingEntryKeys) {
                const [entryGiveawayId, userId] = splitEntryKey(key);
                if (entryGiveawayId !== giveawayId) continue;
                const entry = this.local.entries[entryGiveawayId]?.[userId];
                if (entry) entryMap.set(String(userId), clone(entry));
            }
            if (entryMap.size) nextEntries[giveawayId] = Object.fromEntries(entryMap);

            const drawMap = new Map(
                (await this.mysqlListDraws(giveawayId)).map(draw => [String(draw.draw_id), clone(draw)])
            );
            for (const drawId of pendingDrawIds) {
                const draw = this.local.draws[drawId];
                if (draw && String(draw.giveaway_id) === giveawayId) {
                    drawMap.set(String(drawId), clone(draw));
                }
            }
            for (const draw of drawMap.values()) nextDraws[String(draw.draw_id)] = draw;
        }

        this.local.source = JSON_SOURCES.MYSQL_FALLBACK;
        this.local.giveaways = Object.fromEntries(nextGiveaways);
        this.local.entries = nextEntries;
        this.local.draws = nextDraws;
        this.cache = {
            giveaways: new Map(),
            entries: new Map(),
            draws: new Map()
        };
        nextGiveaways.forEach(giveaway => this.cacheGiveaway(giveaway));
        Object.values(nextEntries).forEach(entries => Object.values(entries).forEach(entry => this.cacheEntry(entry)));
        Object.values(nextDraws).forEach(draw => this.cacheDraw(draw));
        this.writeJsonStore();
        return true;
    }

    async mysqlSaveGiveaway(giveawayId, giveaway, { claim = null } = {}) {
        const incomingStatus = normalizeStatus(giveaway.status);
        const guardParams = [];
        const columns = ['guild_id', 'channel_id', 'message_id', 'name', 'prize', 'host_text', 'host_user_id',
            'created_by_id', 'created_by_name', 'winners_total', 'required_role_id', 'starts_at', 'ends_at',
            'ended_at', 'deleted_at', 'color_hex', 'thumbnail_url', 'winner_user_ids', 'giveaway_json', 'status'];
        const guard = () => {
            if (claim?.shared) {
                guardParams.push(claim.token);
                return "COALESCE(giveaways.end_lease_token, '') <> ? OR giveaways.end_lease_expires_at IS NULL OR giveaways.end_lease_expires_at <= UTC_TIMESTAMP(6) OR giveaways.status NOT IN ('active', 'ended')";
            }
            if (incomingStatus === GIVEAWAY_ACTIVE) return `giveaways.status IN ('ended', 'deleted') OR ${SQL_HAS_END_DRAW}
                OR ${SQL_HAS_END_REQUEST}`;
            if (incomingStatus === GIVEAWAY_ENDED) {
                guardParams.push(giveaway.end_draw_id || '', toJson(giveaway.winner_user_ids || []));
                return `giveaways.status IN ('ended', 'deleted') OR (${SQL_HAS_END_DRAW} AND NOT EXISTS
                    (SELECT 1 FROM giveaway_draws d WHERE d.giveaway_id = giveaways.giveaway_id
                     AND d.draw_type = 'end' AND d.draw_id = ? AND d.winner_user_ids = ?))`;
            }
            return "giveaways.status = 'deleted'";
        };
        // Guard every column against the original row. JSON and status are last.
        const updates = columns.map(column => {
            if (incomingStatus === GIVEAWAY_DELETED && !claim?.shared) {
                if (column === 'status' || column === 'deleted_at') return `${column} = VALUES(${column})`;
                if (column === 'giveaway_json') return `giveaway_json = JSON_SET(giveaways.giveaway_json, '$.status', 'deleted',
                    '$.deleted_at', JSON_EXTRACT(VALUES(giveaway_json), '$.deleted_at'), '$.end_announcement_pending', JSON_EXTRACT('false', '$'),
                    '$.reroll_announcement', JSON_EXTRACT('null', '$'))`;
                return `${column} = giveaways.${column}`;
            }
            let value = `VALUES(${column})`;
            if (column === 'giveaway_json') value = `IF(${SQL_HAS_END_REQUEST},
                JSON_SET(VALUES(giveaway_json), '$.ends_at', JSON_EXTRACT(giveaways.giveaway_json, '$.ends_at'),
                    '$.end_requested_at', JSON_EXTRACT(giveaways.giveaway_json, '$.end_requested_at'),
                    '$.end_requested_by_id', JSON_EXTRACT(giveaways.giveaway_json, '$.end_requested_by_id'),
                    '$.end_requested_by_name', JSON_EXTRACT(giveaways.giveaway_json, '$.end_requested_by_name')), VALUES(giveaway_json))`;
            if (column === 'ends_at') value = `IF(${SQL_HAS_END_REQUEST}, giveaways.ends_at, VALUES(ends_at))`;
            return `${column} = IF(${guard()}, giveaways.${column}, ${value})`;
        }).join(',\n');
        const selectParams = claim?.shared ? [giveawayId, claim.token] : [];
        const values = claim?.shared
            ? `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM giveaways AS claimed
                WHERE claimed.giveaway_id = ? AND claimed.end_lease_token = ?
                  AND claimed.end_lease_expires_at > UTC_TIMESTAMP(6) AND claimed.status IN ('active', 'ended')`
            : 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
        await this.mysqlQuery(`
            INSERT INTO giveaways (
                giveaway_id, guild_id, channel_id, message_id, name, prize,
                host_text, host_user_id, created_by_id, created_by_name,
                winners_total, required_role_id, status, starts_at, ends_at,
                ended_at, deleted_at, color_hex, thumbnail_url,
                winner_user_ids, giveaway_json
            )
            ${values}
            ON DUPLICATE KEY UPDATE ${updates}
        `, [
            giveawayId,
            giveaway.guild_id ?? null,
            giveaway.channel_id,
            giveaway.message_id ?? null,
            giveaway.name ?? null,
            giveaway.prize,
            giveaway.host_text ?? null,
            giveaway.host_user_id ?? null,
            giveaway.created_by_id ?? null,
            giveaway.created_by_name ?? null,
            Number(giveaway.winners_total || 1),
            giveaway.required_role_id ?? null,
            normalizeStatus(giveaway.status),
            mysqlDate(giveaway.starts_at),
            mysqlDate(giveaway.ends_at),
            mysqlDateOrNull(giveaway.ended_at),
            mysqlDateOrNull(giveaway.deleted_at),
            parseColor(giveaway.color_hex),
            giveaway.thumbnail_url ?? null,
            toJson(giveaway.winner_user_ids || []),
            JSON.stringify(giveaway), ...selectParams, ...guardParams
        ]);
        return this.mysqlGetGiveaway(giveawayId);
    }

    async mysqlApplyReroll(giveawayId, giveaway, { claim = null } = {}) {
        const winners = toJson(giveaway.winner_user_ids || []);
        await this.mysqlQuery(`UPDATE giveaways SET winner_user_ids = ?,
            giveaway_json = JSON_SET(giveaway_json, '$.winner_user_ids', JSON_EXTRACT(?, '$'), '$.last_rerolled_at', ?,
                '$.reroll_announcement', JSON_EXTRACT(?, '$'))
            WHERE giveaway_id = ? AND status = 'ended'
              AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(giveaway_json, '$.end_announcement_pending')), 'false') <> 'true'
              AND (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(giveaway_json, '$.reroll_announcement.draw_id')), 'null') IS NULL
                OR JSON_UNQUOTE(JSON_EXTRACT(giveaway_json, '$.reroll_announcement.draw_id')) = ?)
              ${claim?.shared ? 'AND end_lease_token = ? AND end_lease_expires_at > UTC_TIMESTAMP(6)' : 'AND (end_lease_expires_at IS NULL OR end_lease_expires_at <= UTC_TIMESTAMP(6))'}
              AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(giveaway_json, '$.last_rerolled_at')), '') < ?`,
        [winners, winners, giveaway.last_rerolled_at, toJson(giveaway.reroll_announcement || null), giveawayId,
            giveaway.reroll_announcement?.draw_id || '', ...(claim?.shared ? [claim.token] : []), giveaway.last_rerolled_at]);
        return this.mysqlGetGiveaway(giveawayId);
    }

    async mysqlSyncPendingReroll(giveawayId, pending) {
        const draw = pending.draw;
        const existing = await this.mysqlGetGiveaway(giveawayId);
        if (!existing || existing.status !== GIVEAWAY_ENDED) return null;
        if (!existing.reroll_announcement?.draw_id && existing.last_rerolled_at >= draw.drawn_at) return existing;
        if (existing.reroll_announcement?.draw_id && existing.reroll_announcement.draw_id !== pending.draw_id) return null;
        await this.mysqlQuery(`UPDATE giveaways SET giveaway_json = JSON_SET(giveaway_json, '$.reroll_announcement',
            JSON_MERGE_PATCH(JSON_EXTRACT(?, '$'), IF(JSON_TYPE(JSON_EXTRACT(giveaway_json, '$.reroll_announcement')) = 'OBJECT',
                JSON_EXTRACT(giveaway_json, '$.reroll_announcement'), JSON_OBJECT())))
            WHERE giveaway_id = ? AND status = 'ended'
              AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(giveaway_json, '$.end_announcement_pending')), 'false') <> 'true'
              AND (end_lease_expires_at IS NULL OR end_lease_expires_at <= UTC_TIMESTAMP(6))
              AND (NULLIF(JSON_UNQUOTE(JSON_EXTRACT(giveaway_json, '$.reroll_announcement.draw_id')), 'null') IS NULL
                OR JSON_UNQUOTE(JSON_EXTRACT(giveaway_json, '$.reroll_announcement.draw_id')) = ?)
              AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(giveaway_json, '$.last_rerolled_at')), '') <= ?`,
        [toJson(pending), giveawayId, pending.draw_id, draw.drawn_at]);
        let confirmed = await this.mysqlGetGiveaway(giveawayId);
        if (confirmed?.reroll_announcement?.draw_id !== pending.draw_id) {
            return confirmed?.last_rerolled_at >= draw.drawn_at && !confirmed.reroll_announcement?.draw_id ? confirmed : null;
        }
        for (const [index, messageId] of Object.entries(pending.receipts || {})) {
            if (confirmed.reroll_announcement.receipts?.[index] !== messageId) return null;
        }
        await this.mysqlSaveDraw(pending.draw_id, draw);
        if (confirmed.last_rerolled_at !== draw.drawn_at) {
            confirmed = await this.mysqlApplyReroll(giveawayId, { ...confirmed, winner_user_ids: draw.winner_user_ids,
                last_rerolled_at: draw.drawn_at });
        }
        return confirmed?.last_rerolled_at === draw.drawn_at ? confirmed : null;
    }

    async mysqlGetGiveaway(giveawayId) {
        const [rows] = await this.mysqlQuery('SELECT giveaway_json FROM giveaways WHERE giveaway_id = ?', [giveawayId]);
        return rows[0] ? fromJson(rows[0].giveaway_json, null) : null;
    }

    async mysqlGetByMessageId(messageId) {
        const [rows] = await this.mysqlQuery('SELECT giveaway_id, giveaway_json FROM giveaways WHERE message_id = ? LIMIT 1', [messageId]);
        return rows[0] ? [rows[0].giveaway_id, fromJson(rows[0].giveaway_json, null)] : [null, null];
    }

    async mysqlListGiveaways(status) {
        const params = [];
        let sql = 'SELECT giveaway_json FROM giveaways';
        if (status && status !== 'all') {
            sql += ' WHERE status = ?';
            params.push(normalizeStatus(status));
        }
        sql += ' ORDER BY starts_at DESC, created_at DESC';
        const [rows] = await this.mysqlQuery(sql, params);
        return rows.map(row => fromJson(row.giveaway_json, {}));
    }

    async mysqlSaveEntry(giveawayId, userId, entry) {
        await this.mysqlQuery(`
            INSERT INTO giveaway_entries (
                giveaway_id, user_id, user_name, joined_at, left_at, entry_json
            )
            VALUES (?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                user_name = VALUES(user_name),
                joined_at = VALUES(joined_at),
                left_at = VALUES(left_at),
                entry_json = VALUES(entry_json)
        `, [
            giveawayId,
            String(userId),
            entry.user_name ?? null,
            mysqlDate(entry.joined_at),
            mysqlDateOrNull(entry.left_at),
            JSON.stringify(entry)
        ]);
    }

    async mysqlGetEntry(giveawayId, userId) {
        const [rows] = await this.mysqlQuery(
            'SELECT entry_json FROM giveaway_entries WHERE giveaway_id = ? AND user_id = ?',
            [giveawayId, String(userId)]
        );
        return rows[0] ? fromJson(rows[0].entry_json, null) : null;
    }

    async mysqlListEntries(giveawayId, { activeOnly = false } = {}) {
        const sql = activeOnly
            ? 'SELECT entry_json FROM giveaway_entries WHERE giveaway_id = ? AND left_at IS NULL ORDER BY joined_at ASC'
            : 'SELECT entry_json FROM giveaway_entries WHERE giveaway_id = ? ORDER BY joined_at ASC';
        const [rows] = await this.mysqlQuery(sql, [giveawayId]);
        return rows.map(row => fromJson(row.entry_json, {}));
    }

    async mysqlSaveDraw(drawId, draw, { claim = null } = {}) {
        const isEnd = draw.draw_type === 'end';
        const saved = { ...draw, draw_id: isEnd ? makeDrawId(draw.giveaway_id, 'end') : drawId };
        let connection;
        try {
            if (isEnd) {
                connection = await this.db.getConnection();
                await connection.beginTransaction();
                // Lock the parent even under READ COMMITTED. A SELECT in an
                // INSERT alone need not lock it, allowing a new host to claim it.
                const [rows] = await connection.query(`SELECT giveaway_id FROM giveaways
                    WHERE giveaway_id = ? ${claim?.shared
                        ? "AND end_lease_token = ? AND end_lease_expires_at > UTC_TIMESTAMP(6) AND status IN ('active', 'ended')"
                        : 'AND (end_lease_expires_at IS NULL OR end_lease_expires_at <= UTC_TIMESTAMP(6))'} FOR UPDATE`,
                claim?.shared ? [draw.giveaway_id, claim.token] : [draw.giveaway_id]);
                if (!rows.length) throw new GiveawayFinalizationDeferred('The end draw claim could not be confirmed.');
            }
            const query = connection ? connection.query.bind(connection) : this.mysqlQuery.bind(this);
            const guardParams = [];
            if (isEnd) guardParams.push(draw.giveaway_id);
            if (isEnd && claim?.shared) guardParams.push(claim.token);
            const values = isEnd
                ? `SELECT ?, ?, ?, ?, ?, ?, ?, ? FROM giveaways AS claimed
                    LEFT JOIN giveaway_draws AS existing ON existing.giveaway_id = claimed.giveaway_id AND existing.draw_type = 'end'
                    WHERE claimed.giveaway_id = ?
                    ${claim?.shared ? "AND claimed.end_lease_token = ? AND claimed.end_lease_expires_at > UTC_TIMESTAMP(6) AND claimed.status IN ('active', 'ended')"
                        : 'AND (claimed.end_lease_expires_at IS NULL OR claimed.end_lease_expires_at <= UTC_TIMESTAMP(6))'}
                    AND existing.draw_id IS NULL`
                : 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
            const updates = isEnd ? 'draw_id = giveaway_draws.draw_id' : ['giveaway_id', 'drawn_by_id', 'drawn_at',
                'eligible_count', 'winner_user_ids', 'draw_json', 'draw_type']
                .map(column => `${column} = IF(draw_type = 'end', ${column}, VALUES(${column}))`).join(',\n');
            await query(`
                INSERT INTO giveaway_draws (
                    draw_id, giveaway_id, draw_type, drawn_by_id, drawn_at,
                    eligible_count, winner_user_ids, draw_json
                )
                ${values}
                ON DUPLICATE KEY UPDATE ${updates}
            `, [
                saved.draw_id,
                draw.giveaway_id,
                draw.draw_type,
                draw.drawn_by_id ?? null,
                mysqlDate(draw.drawn_at),
                Number(draw.eligible_count || 0),
                toJson(draw.winner_user_ids || []),
                JSON.stringify(saved), ...guardParams
            ]);
            if (!isEnd) return saved;
            const confirmed = endDrawForGiveaway(await this.mysqlListDraws(draw.giveaway_id, { connection }));
            if (!confirmed) throw new GiveawayFinalizationDeferred('The shared end draw could not be confirmed.');
            await connection.commit();
            this.noteMysqlRestored();
            return confirmed;
        } catch (err) {
            if (connection) await connection.rollback().catch(() => {});
            if (!(err instanceof GiveawayFinalizationDeferred)) this.noteMysqlFailure(err);
            throw err;
        } finally {
            connection?.release();
        }
    }

    async mysqlListDraws(giveawayId, { connection = null } = {}) {
        const query = connection ? connection.query.bind(connection) : this.mysqlQuery.bind(this);
        const [rows] = await query(
            'SELECT draw_json FROM giveaway_draws WHERE giveaway_id = ? ORDER BY drawn_at ASC, draw_id ASC',
            [giveawayId]
        );
        return rows.map(row => fromJson(row.draw_json, {}));
    }
}

function createGiveawayStore(options = {}) {
    return new GiveawayStore(options);
}

function buildGiveawayComponents(giveaway, { disabled = false, drawId = null } = {}) {
    if (giveaway.status === GIVEAWAY_DELETED) return [];
    if (giveaway.status === GIVEAWAY_ENDED) {
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(GIVEAWAY_PARTICIPANTS_BUTTON_ID)
                .setLabel('Participants')
                .setEmoji('👥')
                .setStyle(ButtonStyle.Primary)
        );
        if ((giveaway.winner_user_ids || []).length > WINNER_INLINE_LIMIT && drawId) {
            row.addComponents(new ButtonBuilder()
                .setCustomId(`${GIVEAWAY_WINNERS_PREFIX}:${giveaway.giveaway_id}:${winnerDrawKey(drawId)}`)
                .setLabel('View Winners').setEmoji('🏆').setStyle(ButtonStyle.Success));
        }
        return [row];
    }

    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(GIVEAWAY_BUTTON_ID)
                .setLabel('Enter Giveaway')
                .setEmoji('🎉')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(disabled)
        )
    ];
}

// Only a View Winners button after a reroll needs the draw list; the end draw ID is saved on the giveaway.
async function giveawayMessageDraws(store, giveaway) {
    if (giveaway?.status !== GIVEAWAY_ENDED || !(giveaway.winner_user_ids?.length > WINNER_INLINE_LIMIT)
        || !giveaway.last_rerolled_at) return [];
    return store.listDraws(giveaway.giveaway_id);
}

function giveawayMessageDrawId(giveaway, draws) {
    if (!giveaway.last_rerolled_at) return giveaway.end_draw_id || null;
    const draw = draws.find(candidate => candidate.draw_type === 'reroll' && candidate.drawn_at === giveaway.last_rerolled_at
        && JSON.stringify(candidate.winner_user_ids || []) === JSON.stringify(giveaway.winner_user_ids || []));
    return draw?.draw_id || null;
}

function giveawayDescription(giveaway) {
    const host = String(giveaway.host_text || 'Crow Control Team');
    const hostText = /^(?:<@|@)/u.test(host) ? host : `@${host}`;
    const details = `<:man_of_culture:1186287184106496112>\u2002**Host:** ${hostText}\n`
        + `🎁\u2002**Prize:** ${giveaway.prize || 'Unknown'}`;
    const description = normalizeGiveawayDescription(giveaway.description);
    return description ? `${details}\n**Description:**\n${description}` : details;
}

function buildGiveawayEmbed(giveaway, { participantCount = 0 } = {}) {
    const embed = new EmbedBuilder()
        .setTitle(giveawayEmbedTitle(giveaway))
        .setDescription(giveawayDescription(giveaway))
        .setColor(giveawayEmbedColor(giveaway))
        .setTimestamp(new Date());

    if (!customGiveawayName(giveaway)) {
        embed.setURL(DEFAULT_GIVEAWAY_TITLE_URL);
    }

    if (giveaway.status !== GIVEAWAY_ENDED) {
        embed.addFields({ name: '🏆 Winners', value: String(giveaway.winners_total || 1), inline: true });
    }
    embed.addFields({ name: '👥 Participants', value: String(participantCount), inline: true });

    const endsAt = giveaway.status === GIVEAWAY_ENDED ? giveaway.ended_at : giveaway.ends_at;
    const endsFieldName = giveaway.status === GIVEAWAY_ENDED ? '❌ Giveaway ended!' : '⏳ Ends';
    embed.addFields({ name: endsFieldName, value: discordTimestamp(endsAt, 'R') || 'Unknown', inline: true });

    if (giveaway.status === GIVEAWAY_DELETED) {
        embed.addFields({ name: '📌 Status', value: 'Deleted', inline: false });
    }

    const winnerIds = giveaway.winner_user_ids || [];
    if (winnerIds.length) {
        embed.addFields({
            name: winnerFieldName(winnerIds),
            value: winnerIds.length > WINNER_INLINE_LIMIT
                ? `**${winnerIds.length} winners!**`
                : winnerIds.map(userId => `<@${userId}>`).join(', '),
            inline: false
        });
    }

    const requiredRoleIds = giveawayRequiredRoleIds(giveaway);
    if (requiredRoleIds.length) {
        embed.addFields({
            name: requiredRolesFieldName(requiredRoleIds),
            value: roleMentions(requiredRoleIds),
            inline: false
        });
    }

    if (giveaway.thumbnail_url) {
        embed.setThumbnail(giveaway.thumbnail_url);
    } else if (fs.existsSync(LOGO_PATH)) {
        embed.setThumbnail(LOGO_ATTACHMENT_URL);
    }

    applyGiveawayFooter(embed);
    return embed;
}

function customGiveawayName(giveaway) {
    const name = String(giveaway.name || '').trim();
    return name || null;
}

function giveawayEmbedTitle(giveaway) {
    return customGiveawayName(giveaway) || DEFAULT_GIVEAWAY_TITLE;
}

function giveawayEmbedColor(giveaway) {
    if ([GIVEAWAY_ENDED, GIVEAWAY_DELETED].includes(giveaway.status)) {
        return colorInt('#FF0000');
    }
    return colorInt(giveaway.color_hex || DEFAULT_GIVEAWAY_COLOR);
}

function requiredRolesFieldName(roleIds) {
    return `🔒 ${roleIds.length === 1 ? 'Required Role' : 'Required Roles'}`;
}

function winnerFieldName(winnerIds) {
    return `🏆 Winners (${winnerIds.length})`;
}

function giveawayMessageContent(giveaway) {
    if ([GIVEAWAY_ENDED, GIVEAWAY_DELETED].includes(giveaway.status)) {
        return '**🎉  Giveaway Ended!**';
    }

    const lines = [];
    const pingRoleIds = normalizeRoleIds(giveaway.ping_role_ids);
    const pingUserIds = normalizeRoleIds(giveaway.ping_user_ids);
    const mentions = [roleMentions(pingRoleIds), pingUserIds.map(id => `<@${id}>`).join(' ')].filter(Boolean).join(' ');
    if (mentions) lines.push(mentions);
    lines.push('**🎉  Active Giveaway!  🎉**');
    return lines.join('\n');
}

function applyGiveawayFooter(embed) {
    if (fs.existsSync(LOGO_PATH)) {
        embed.setFooter({ text: GIVEAWAY_FOOTER_TEXT, iconURL: LOGO_ATTACHMENT_URL });
    } else {
        embed.setFooter({ text: GIVEAWAY_FOOTER_TEXT });
    }
    return embed;
}

function giveawayPingMentions(giveaway) {
    return { parse: [], roles: normalizeRoleIds(giveaway.ping_role_ids), users: normalizeRoleIds(giveaway.ping_user_ids) };
}

function giveawayPings(giveaway) {
    const allowedMentions = giveawayPingMentions(giveaway);
    return allowedMentions.roles.length > 0 || allowedMentions.users.length > 0;
}

async function acknowledgeGiveawayCreate(interaction, giveaway) {
    // Discord does not notify anyone mentioned in an edit.
    if (giveawayPings(giveaway)) {
        return interaction.reply({ content: giveawayMessageContent(giveaway), allowedMentions: giveawayPingMentions(giveaway) });
    }
    return interaction.deferReply();
}

// A create reply that already pinged members shows them why no giveaway follows. Otherwise the public
// placeholder (or a partly posted giveaway) is removed and only the creator sees the error.
async function giveawayCreateFailed(interaction, giveaway, content) {
    const response = giveawayPings(giveaway)
        ? interaction.editReply({ content, embeds: [], components: [], attachments: [], allowedMentions: { parse: [] } })
        : privateFeedback(interaction, content);
    await response.catch(() => { });
}

async function giveawayPayload(giveaway, config, { thumbnailFile = null } = {}) {
    const entries = await config.giveawayStore.listEntries(giveaway.giveaway_id, { activeOnly: true });
    const draws = await giveawayMessageDraws(config.giveawayStore, giveaway);
    const embed = buildGiveawayEmbed(giveaway, { participantCount: entries.length });
    const files = [logoFile(), thumbnailFile].filter(Boolean);
    const payload = {
        content: giveawayMessageContent(giveaway),
        embeds: [embed],
        components: buildGiveawayComponents(giveaway, { drawId: giveawayMessageDrawId(giveaway, draws) }),
        allowedMentions: giveawayPingMentions(giveaway)
    };
    if (files.length) payload.files = files;
    return payload;
}

async function replyWithGiveawayMessage(interaction, giveaway, config, options) {
    // The create command acknowledges its public reply before saving the giveaway.
    await interaction.editReply(await giveawayPayload(giveaway, config, options));
    return interaction.fetchReply();
}

// The messages of a giveaway whose creation was interrupted: posted is complete, but its ID was not saved any more, and
// pinged only holds the first response, which pings the members before the giveaway is saved.
async function findUnsavedGiveawayMessages(channel, store, giveaway, botId) {
    const after = String(SnowflakeUtil.generate({ timestamp: parseDate(giveaway.starts_at).getTime() - 60_000 }));
    const found = { posted: null, pinged: null };
    for (const message of (await channel.messages.fetch({ after, limit: 100, cache: false })).values()) {
        if (message.author.id !== botId) continue;
        if (JSON.stringify(message.components).includes(`"${GIVEAWAY_BUTTON_ID}"`)) {
            const [knownId] = await store.getByMessageId(message.id);
            if (!knownId) found.posted ??= message;
        } else if (message.content === giveawayMessageContent(giveaway)) found.pinged ??= message;
    }
    return found;
}

// A bot that is killed while it creates a giveaway leaves an active one without a message.
async function publishInterruptedGiveaways(client, config, { startedAt = new Date(Date.now() - process.uptime() * 1000) } = {}) {
    const giveaways = await config.giveawayStore.listGiveaways(GIVEAWAY_ACTIVE);
    for (const giveaway of giveaways.filter(({ message_id: messageId, starts_at: startsAt }) => !messageId && parseDate(startsAt) < startedAt)) {
        await runPart(`Completion of giveaway ${giveaway.giveaway_id}`, () => publishInterruptedGiveaway(client, config, giveaway));
    }
}

async function publishInterruptedGiveaway(client, config, giveaway) {
    const store = config.giveawayStore, giveawayId = giveaway.giveaway_id;
    const channel = await client.channels.fetch(giveaway.channel_id);
    const { posted, pinged } = await findUnsavedGiveawayMessages(channel, store, giveaway, client.user.id);
    let message = posted;
    const updates = {};
    if (!message) {
        if (parseDate(giveaway.ends_at) <= new Date()) {
            await store.updateGiveaway(giveawayId, { status: GIVEAWAY_DELETED, deleted_at: utcNowIso() });
            console.warn(`[CC LOG] Giveaway ${giveawayId} was never posted, and its end has passed. It was deleted.`);
            return;
        }
        // An uploaded thumbnail existed only in the process that was killed.
        if (attachmentReferenceName(giveaway.thumbnail_url)) updates.thumbnail_url = null;
        const payload = await giveawayPayload({ ...giveaway, ...updates }, config);
        message = pinged ? await pinged.edit(payload) : await channel.send(payload);
    }
    await store.updateGiveaway(giveawayId, { ...updates, message_id: message.id });
    if (giveaway.pin_giveaway) await message.pin('Giveaway created with pin enabled').catch(() => {});
    console.log(`[CC LOG] Giveaway ${giveawayId} was interrupted while it was created. It is complete now.`);
}

// Brings the messages of giveaways up to date that changed right before or during a time without events. The bot updates
// a message after it has saved the change, so a kill or an outage can leave an ended giveaway open.
async function updateInterruptedGiveawayMessages(client, config, { since }) {
    const isAffected = giveaway => giveaway.message_id && (giveaway.status === GIVEAWAY_ACTIVE
        || [giveaway.ended_at, giveaway.last_rerolled_at, giveaway.deleted_at].some(at => at && parseDate(at).getTime() >= since - GIVEAWAY_UPDATE_MARGIN_MS));
    for (const giveaway of (await config.giveawayStore.listGiveaways('all')).filter(isAffected)) {
        await runPart(`Message update of giveaway ${giveaway.giveaway_id}`, async () => {
            try {
                const channel = await client.channels.fetch(giveaway.channel_id);
                const message = await channel.messages.fetch({ message: giveaway.message_id, force: true });
                if (giveaway.status === GIVEAWAY_DELETED) await message.delete();
                else await refreshGiveawayMessage(client, config, giveaway);
            } catch (error) {
                if (![RESTJSONErrorCodes.UnknownChannel, RESTJSONErrorCodes.UnknownMessage].includes(error.code)) throw error;
            }
        });
    }
}

function refreshGiveawayMessage(client, config, giveaway, { disabled = null, attempt = 0 } = {}) {
    if (!giveaway?.giveaway_id) return Promise.resolve();

    const giveawayId = String(giveaway.giveaway_id);
    let pending = GIVEAWAY_REFRESHES.get(giveawayId);
    if (!pending) {
        pending = { disabled: null, dirty: false, promise: null };
        GIVEAWAY_REFRESHES.set(giveawayId, pending);
    }

    pending.disabled = pending.disabled === true || disabled === true ? true : disabled;
    pending.dirty = true;
    if (pending.promise) return pending.promise;

    pending.promise = (async () => {
        try {
            while (pending.dirty) {
                pending.dirty = false;
                await refreshGiveawayMessageNow(client, config, giveawayId, { disabled: pending.disabled });
            }
        } catch (error) {
            if (!isTransientDiscordError(error)) throw error;
            const delay = GIVEAWAY_REDRAW_DELAYS_MS[attempt];
            const cause = networkErrorCode(error) || error.status || error.name;
            // Staff are alerted only when the bot gives up.
            (delay ? console.log : console.warn)(`[CC LOG] The message of giveaway ${giveawayId} could not be updated (${cause}).`,
                delay ? `Trying again in ${delay / 1000} seconds.` : 'Its next change updates it.');
            if (delay) {
                setTimeout(() => void refreshGiveawayMessage(client, config, { giveaway_id: giveawayId },
                    { disabled: pending.disabled, attempt: attempt + 1 }).catch(failure => {
                    console.error(`[CC LOG] The message of giveaway ${giveawayId} could not be updated:`, failure);
                }), delay).unref?.();
            }
        } finally {
            GIVEAWAY_REFRESHES.delete(giveawayId);
        }
    })();
    return pending.promise;
}

async function refreshGiveawayMessageNow(client, config, giveawayId, { disabled = null } = {}) {
    const giveaway = await config.giveawayStore.getGiveaway(giveawayId);
    if (!giveaway) discardGiveawayThumbnailUpload(giveawayId);
    if (!giveaway?.message_id) return;
    const channel = await getChannel(client, giveaway.channel_id);
    if (!channel) return;

    let message;
    try {
        message = await channel.messages.fetch(giveaway.message_id);
    } catch (err) {
        if (err?.code === 10008) discardGiveawayThumbnailUpload(giveawayId);
        if (isTransientDiscordError(err)) throw err;
        return;
    }

    let upload = null;
    // Built after the pacing wait. Returning null skips the edit, which then does not delay later edits.
    const payload = async () => {
        upload = null;
        const entries = await config.giveawayStore.listEntries(giveawayId, { activeOnly: true });
        // The entry refresh may have waited behind an end or reroll while edits were paced.
        let current = await config.giveawayStore.getGiveaway(giveawayId);
        const draws = await giveawayMessageDraws(config.giveawayStore, current);
        if (draws.length || current?.last_rerolled_at) {
            current = await config.giveawayStore.getGiveaway(giveawayId);
        }
        if (!current) discardGiveawayThumbnailUpload(giveawayId);
        if (!current || String(current.message_id) !== String(message.id)
            || String(current.channel_id) !== String(giveaway.channel_id)) return null;
        const thumbnail = await redrawThumbnail(current, message, channel);
        upload = thumbnail.upload || null;
        const content = giveawayMessageContent(current);
        const body = {
            // Discord rebuilds a message's mentions when its text is edited, so unchanged text stays out of the edit.
            ...(content === message.content ? {} : { content, allowedMentions: { parse: [] } }),
            embeds: [buildGiveawayEmbed(thumbnail.giveaway, { participantCount: entries.length })],
            components: buildGiveawayComponents(current, { disabled: disabled === true || current.status !== GIVEAWAY_ACTIVE,
                drawId: giveawayMessageDrawId(current, draws) })
        };
        // Files sent without an attachments list replace every file of the message, so the logo goes with them.
        if (upload) body.files = [logoFile(), giveawayThumbnailFile(upload)].filter(Boolean);
        return body;
    };
    try {
        const edited = await GIVEAWAY_EDIT_PACER.edit({ key: `${message.channelId || message.channel?.id || 'unknown'}:${message.id}`,
            load: () => message, payload });
        if (edited && upload) settleGiveawayThumbnailUpload(giveawayId, upload, 'sent');
    } catch (err) {
        if (err?.code === 10008) {
            discardGiveawayThumbnailUpload(giveawayId);
        } else if (upload && Number(err?.status) >= 400 && Number(err?.status) < 500) {
            // A rejected upload would fail every later redraw; network and server errors keep it for the next one.
            settleGiveawayThumbnailUpload(giveawayId, upload, 'rejected');
            console.warn(`[CC LOG] Discord rejected the new thumbnail of giveaway ${giveawayId} (${deliveryFailureReason(err)}). The message keeps its current thumbnail.`);
        } else if (isTransientDiscordError(err)) {
            throw err;
        }
    }
}

async function deleteGiveawayMessage(client, config, giveaway) {
    discardGiveawayThumbnailUpload(giveaway?.giveaway_id);
    if (!giveaway?.message_id) return;
    const channel = await getChannel(client, giveaway.channel_id);
    if (!channel) return;
    try {
        const message = await channel.messages.fetch(giveaway.message_id);
        await message.delete();
    } catch {
        await refreshGiveawayMessage(client, config, giveaway, { disabled: true });
    }
}

function withGiveawayLock(giveawayId, task) {
    return GIVEAWAY_LOCKS.run(giveawayId, task);
}

async function endGiveaway(client, config, giveaway, { actor = null, drawType, winnerCount = null } = {}) {
    return withGiveawayLock(giveaway.giveaway_id, () => claimAndEndGiveawayLocked(
        client,
        config,
        giveaway,
        { actor, drawType, winnerCount }
    ));
}

async function claimAndEndGiveawayLocked(client, config, giveaway, options = {}) {
    if (options.drawType === 'end' && options.actor) {
        giveaway = await config.giveawayStore.requestEnd(String(giveaway.giveaway_id), options.actor) || giveaway;
        wakeGiveawayLoop(client);
    }
    const giveawayId = String(giveaway.giveaway_id);
    const claim = await config.giveawayStore.claimEnd(giveawayId, { allowEarly: Boolean(options.actor || giveaway.end_requested_at),
        allowReroll: options.drawType !== 'end' });
    if (!claim) {
        const current = await config.giveawayStore.getGiveaway(giveawayId, { requireMysql: Boolean(config.giveawayStore.canUseMysql()) });
        if (options.drawType === 'end' && current && current.status !== GIVEAWAY_ACTIVE && !endAnnouncementPending(current)) {
            return [current, (current.winner_user_ids || []).map(String)];
        }
        throw new GiveawayFinalizationDeferred('Another host is finishing this giveaway.');
    }
    let completed = false;
    let writeAttempted = false;
    try {
        const result = await endGiveawayLocked(client, config, giveaway, {
            ...options,
            requireMysql: Boolean(claim.shared),
            endClaim: claim,
            onWriteStart: () => { writeAttempted = true; }
        });
        completed = true;
        return result;
    } finally {
        // A failed read is safe to release; an uncertain draw write keeps the claim until expiry.
        if (completed || !writeAttempted) {
            await config.giveawayStore.releaseEndClaim(giveawayId, claim).catch(err => {
                console.warn(`[CC LOG] Could not release giveaway end claim ${giveawayId}: ${err.code || err.message}`);
            });
        }
    }
}

async function renewGiveawayClaim(store, giveawayId, claim, onWriteStart) {
    if (!claim?.shared) return;
    onWriteStart?.();
    if (!await store.renewEndClaim(giveawayId, claim)) {
        throw new GiveawayFinalizationDeferred('The giveaway claim expired or belongs to another host.');
    }
}

async function publishGiveawayEnd(client, config, giveaway, winnerIds, { requireMysql, endClaim, onWriteStart,
    drawId = giveaway.end_draw_id, skippedCount = 0 }) {
    await renewGiveawayClaim(config.giveawayStore, giveaway.giveaway_id, endClaim, onWriteStart);
    const delivery = await announceGiveawayDraw(client, giveaway, winnerIds, { drawType: 'end', drawId, skippedCount,
        beforeSend: () => renewGiveawayClaim(config.giveawayStore, giveaway.giveaway_id, endClaim, onWriteStart),
        receipts: giveaway.end_notification_receipts, saveReceipt: async (index, message) => {
            await renewGiveawayClaim(config.giveawayStore, giveaway.giveaway_id, endClaim, onWriteStart);
            onWriteStart?.();
            const receipts = { ...(giveaway.end_notification_receipts || {}), [index]: message.id };
            const fields = { end_notification_receipts: receipts };
            if (index === 0) fields.end_notification_first_at = parseDate(message.createdAt)?.toISOString()
                || (Number.isFinite(message.createdTimestamp) && parseDate(new Date(message.createdTimestamp))?.toISOString()) || utcNowIso();
            const saved = await config.giveawayStore.updateGiveaway(giveaway.giveaway_id, fields, { requireMysql, claim: endClaim });
            if (!saved || JSON.stringify(saved.end_notification_receipts) !== JSON.stringify(receipts)) throw new GiveawayFinalizationDeferred('The notification receipt could not be saved.');
            giveaway = saved;
        } });
    if (!delivery) {
        await refreshGiveawayMessage(client, config, giveaway, { disabled: true });
        return giveaway;
    }
    await renewGiveawayClaim(config.giveawayStore, giveaway.giveaway_id, endClaim, onWriteStart);
    onWriteStart?.();
    const confirmed = await config.giveawayStore.updateGiveaway(giveaway.giveaway_id, {
        end_announcement_pending: false, end_announcement_message_id: delivery.id || null,
        end_announced_at: parseDate(giveaway.end_announced_at)?.toISOString()
            || parseDate(giveaway.end_notification_first_at)?.toISOString()
            || parseDate(delivery.createdAt)?.toISOString()
            || (Number.isFinite(delivery.createdTimestamp) && parseDate(new Date(delivery.createdTimestamp))?.toISOString())
            || utcNowIso()
    }, { requireMysql, claim: endClaim });
    if (confirmed?.end_announcement_pending !== false) {
        throw new GiveawayFinalizationDeferred('The giveaway announcement receipt could not be confirmed.');
    }
    resolveGiveawayDeliveryAlert(giveaway.giveaway_id);
    console.log(`[CC LOG] Giveaway ${giveaway.giveaway_id} finalized; initial announcement confirmed.`);
    // Cosmetic edit pacing must not delay the initial announcement or its durable receipt.
    await refreshGiveawayMessage(client, config, confirmed, { disabled: true }).catch(error => {
        console.warn(`[CC LOG] Giveaway ${giveaway.giveaway_id} ended-message refresh failed: ${error.code || 'UNKNOWN'}`);
    });
    return confirmed;
}

async function publishGiveawayReroll(client, config, giveaway, draw, { requireMysql, endClaim, onWriteStart }) {
    const delivery = await announceGiveawayDraw(client, giveaway, draw.winner_user_ids || [], { drawType: 'reroll',
        drawId: draw.draw_id, skippedCount: draw.skipped_count,
        beforeSend: () => renewGiveawayClaim(config.giveawayStore, giveaway.giveaway_id, endClaim, onWriteStart),
        receipts: giveaway.reroll_announcement.receipts, saveReceipt: async (index, message) => {
            await renewGiveawayClaim(config.giveawayStore, giveaway.giveaway_id, endClaim, onWriteStart);
            onWriteStart?.();
            const next = { ...giveaway.reroll_announcement, receipts: { ...(giveaway.reroll_announcement.receipts || {}), [index]: message.id } };
            const saved = await config.giveawayStore.updateGiveaway(giveaway.giveaway_id, { reroll_announcement: next }, { requireMysql, claim: endClaim });
            if (!saved || JSON.stringify(saved.reroll_announcement) !== JSON.stringify(next)) throw new GiveawayFinalizationDeferred('The notification receipt could not be saved.');
            giveaway = saved;
        } });
    if (!delivery) {
        wakeGiveawayLoop(client);
        await refreshGiveawayMessage(client, config, giveaway, { disabled: true }).catch(error => {
            console.warn(`[CC LOG] Giveaway ${giveaway.giveaway_id} rerolled-message refresh failed: ${error.code || 'UNKNOWN'}`);
        });
        return giveaway;
    }
    await renewGiveawayClaim(config.giveawayStore, giveaway.giveaway_id, endClaim, onWriteStart);
    onWriteStart?.();
    // The next reroll's history lookup ignores this announcement and everything before it.
    const lastMessageId = newestSnowflake([...Object.values(giveaway.reroll_announcement?.receipts || {}), delivery.id])
        ?? giveaway.last_reroll_announcement_message_id ?? null;
    const confirmed = await config.giveawayStore.updateGiveaway(giveaway.giveaway_id, { reroll_announcement: null,
        last_reroll_announcement_message_id: lastMessageId }, { requireMysql, claim: endClaim });
    if (!confirmed || confirmed.reroll_announcement !== null) throw new GiveawayFinalizationDeferred('The reroll announcement receipt could not be confirmed.');
    resolveGiveawayDeliveryAlert(giveaway.giveaway_id);
    await refreshGiveawayMessage(client, config, confirmed, { disabled: true }).catch(error => {
        console.warn(`[CC LOG] Giveaway ${giveaway.giveaway_id} rerolled-message refresh failed: ${error.code || 'UNKNOWN'}`);
    });
    return confirmed;
}

async function endGiveawayLocked(client, config, giveaway, { actor = null, drawType, winnerCount = null,
    requireMysql = false, onWriteStart = null, endClaim = null } = {}) {
    const giveawayId = String(giveaway.giveaway_id);
    const current = await config.giveawayStore.getGiveaway(giveawayId, { requireMysql });
    if (!current) {
        if (requireMysql) throw new GiveawayFinalizationDeferred('The shared giveaway could not be found.');
        return [giveaway, []];
    }

    const existingDraws = await config.giveawayStore.listDraws(giveawayId, { requireMysql });
    if (drawType === 'reroll-recovery') {
        if (!rerollAnnouncementPending(current)) return [current, []];
        let draw = existingDraws.find(item => item.draw_id === current.reroll_announcement.draw_id);
        if (!draw && current.reroll_announcement.draw) {
            await renewGiveawayClaim(config.giveawayStore, giveawayId, endClaim, onWriteStart);
            onWriteStart?.();
            draw = await config.giveawayStore.saveDraw(current.reroll_announcement.draw_id, current.reroll_announcement.draw, { requireMysql, claim: endClaim });
        }
        if (!draw) throw new GiveawayFinalizationDeferred('The saved reroll draw could not be found.');
        let recovered = current;
        if (current.last_rerolled_at !== draw.drawn_at || JSON.stringify(current.winner_user_ids || []) !== JSON.stringify(draw.winner_user_ids || [])) {
            await renewGiveawayClaim(config.giveawayStore, giveawayId, endClaim, onWriteStart);
            onWriteStart?.();
            recovered = await config.giveawayStore.updateGiveaway(giveawayId, { last_rerolled_at: draw.drawn_at,
                winner_user_ids: draw.winner_user_ids || [], reroll_announcement: current.reroll_announcement }, { requireMysql, claim: endClaim });
            if (!recovered || recovered.last_rerolled_at !== draw.drawn_at) throw new GiveawayFinalizationDeferred('The reroll result could not be confirmed.');
        }
        return [await publishGiveawayReroll(client, config, recovered, draw, { requireMysql, endClaim, onWriteStart }), draw.winner_user_ids || [], draw];
    }
    if (drawType === 'end') {
        const previousEndDraw = endDrawForGiveaway(existingDraws);
        if (current.status !== GIVEAWAY_ACTIVE && !endAnnouncementPending(current)) {
            return [current, (current.winner_user_ids || previousEndDraw?.winner_user_ids || []).map(String)];
        }

        // If the process stopped after recording the draw, finish that same draw instead of choosing again.
        if (previousEndDraw) {
            const winnerIds = (previousEndDraw.winner_user_ids || []).map(String);
            const endedAt = previousEndDraw.drawn_at || utcNowIso();
            if (endAnnouncementPending(current)) return [await publishGiveawayEnd(client, config, current, winnerIds,
                { requireMysql, endClaim, onWriteStart, drawId: previousEndDraw.draw_id, skippedCount: previousEndDraw.skipped_count }), winnerIds];
            await renewGiveawayClaim(config.giveawayStore, giveawayId, endClaim, onWriteStart);
            onWriteStart?.();
            const recoveredEnd = { status: GIVEAWAY_ENDED, ended_at: endedAt, winner_user_ids: winnerIds,
                end_draw_id: previousEndDraw.draw_id, end_announcement_pending: true };
            const savedRecovery = await config.giveawayStore.updateGiveaway(giveawayId, recoveredEnd, { requireMysql, claim: endClaim });
            if (requireMysql && !savedRecovery) throw new Error(`Giveaway ${giveawayId} disappeared before its end was saved.`);
            const recovered = savedRecovery || { ...current, ...recoveredEnd };
            if (recovered.status !== GIVEAWAY_ENDED) throw new GiveawayFinalizationDeferred('The recovered giveaway end was not saved.');
            return [await publishGiveawayEnd(client, config, recovered, winnerIds,
                { requireMysql, endClaim, onWriteStart, skippedCount: previousEndDraw.skipped_count }), winnerIds];
        }
        if (current.status === GIVEAWAY_ENDED) throw new GiveawayFinalizationDeferred('The saved end draw could not be found.');
    } else if (drawType === 'reroll' && current.status !== GIVEAWAY_ENDED) {
        return [current, (current.winner_user_ids || []).map(String)];
    }
    if (drawType === 'reroll' && endAnnouncementPending(current)) {
        throw new GiveawayFinalizationDeferred('The initial giveaway announcement is still pending.');
    }
    if (drawType === 'reroll' && rerollAnnouncementPending(current)) {
        throw new GiveawayFinalizationDeferred('The previous reroll announcement is still pending. Please wait for it to finish.');
    }
    if (drawType === 'reroll' && !giveawayEndedWithinRerollWindow(current)) {
        throw new GiveawayFinalizationDeferred(GIVEAWAY_REROLL_EXPIRED_MESSAGE);
    }

    const entries = eligibleGiveawayEntries(current,
        await config.giveawayStore.listEntries(giveawayId, { activeOnly: false, requireMysql }));
    const count = winnerCount || Number(current.winners_total || 1);
    const excluded = new Set();
    if (drawType === 'reroll') {
        for (const draw of existingDraws) {
            for (const userId of draw.winner_user_ids || []) excluded.add(String(userId));
        }
        for (const userId of current.winner_user_ids || []) excluded.add(String(userId));
    }

    const { winners, skippedUserIds } = await drawWinners(client, current, entries, count, excluded);
    let winnerIds = winners.map(entry => String(entry.user_id));
    let now = utcNowIso();
    const drawId = makeDrawId(giveawayId, drawType);
    const draw = {
        draw_id: drawId,
        giveaway_id: giveawayId,
        draw_type: drawType,
        drawn_by_id: drawType === 'end' && current.end_requested_at ? current.end_requested_by_id : actor?.id ?? null,
        drawn_by_name: drawType === 'end' && current.end_requested_at ? current.end_requested_by_name : actor?.displayName ?? actor?.username ?? null,
        drawn_at: now,
        eligible_count: activeEntries(entries).length - skippedUserIds.length,
        skipped_count: skippedUserIds.length,
        winner_user_ids: winnerIds
    };
    let rerollAnnouncement = null;
    if (drawType === 'reroll') {
        rerollAnnouncement = { draw_id: drawId, receipts: {}, draw };
        await renewGiveawayClaim(config.giveawayStore, giveawayId, endClaim, onWriteStart);
        onWriteStart?.();
        const reserved = await config.giveawayStore.updateGiveaway(giveawayId, { reroll_announcement: rerollAnnouncement }, { requireMysql, claim: endClaim });
        if (!reserved || reserved.reroll_announcement?.draw_id !== drawId) throw new GiveawayFinalizationDeferred('The reroll could not be reserved.');
        wakeGiveawayLoop(client);
    }
    await renewGiveawayClaim(config.giveawayStore, giveawayId, endClaim, onWriteStart);
    onWriteStart?.();
    const savedDraw = await config.giveawayStore.saveDraw(drawId, draw, { requireMysql, claim: endClaim });
    if (drawType === 'end') {
        if (requireMysql && !savedDraw) throw new GiveawayFinalizationDeferred('The shared end draw could not be confirmed.');
        if (savedDraw) { winnerIds = (savedDraw.winner_user_ids || []).map(String); now = savedDraw.drawn_at || now; }
    }

    const updates = { winner_user_ids: winnerIds };
    if (drawType === 'end') {
        updates.status = GIVEAWAY_ENDED;
        updates.ended_at = now;
        updates.end_draw_id = savedDraw?.draw_id || drawId;
        updates.end_announcement_pending = true;
    } else {
        updates.last_rerolled_at = now;
        updates.reroll_announcement = rerollAnnouncement;
    }

    await renewGiveawayClaim(config.giveawayStore, giveawayId, endClaim, onWriteStart);
    const savedUpdate = await config.giveawayStore.updateGiveaway(giveawayId, updates, { requireMysql, claim: endClaim });
    if (requireMysql && !savedUpdate) throw new Error(`Giveaway ${giveawayId} disappeared before its end was saved.`);
    const updated = savedUpdate || { ...current, ...updates };
    if (drawType === 'end') {
        if (updated.status !== GIVEAWAY_ENDED) throw new GiveawayFinalizationDeferred('The giveaway end was not saved.');
        return [await publishGiveawayEnd(client, config, updated, winnerIds,
            { requireMysql, endClaim, onWriteStart, skippedCount: (savedDraw || draw).skipped_count }), winnerIds];
    }
    const final = await publishGiveawayReroll(client, config, updated, savedDraw || draw,
        { requireMysql, endClaim, onWriteStart });
    return [final, winnerIds, savedDraw || draw];
}

function winnerAnnouncementParts(giveaway, winnerIds, { drawType, skippedCount = 0 }) {
    const summary = drawAnnouncementContent(giveaway, winnerIds, { drawType, skippedCount });
    if (winnerIds.length <= WINNER_INLINE_LIMIT) {
        return [{ content: summary, allowedMentions: { parse: [], users: winnerIds.map(String), roles: [], repliedUser: false } }];
    }
    const parts = [];
    let offset = 0;
    while (offset < winnerIds.length) {
        const prefix = parts.length === 0 ? `${summary}\n\n` : '';
        const batch = [];
        while (offset + batch.length < winnerIds.length && batch.length < WINNER_NOTIFICATION_BATCH_SIZE) {
            const next = [...batch, String(winnerIds[offset + batch.length])];
            const comma = offset + next.length < winnerIds.length ? ',' : '';
            const content = `${prefix}${next.map(id => `<@${id}>`).join(', ')}${comma}`;
            if (content.length > 2000) break;
            batch.push(next.at(-1));
        }
        if (!batch.length) throw new Error('A giveaway winner notification exceeds the Discord message limit.');
        const comma = offset + batch.length < winnerIds.length ? ',' : '';
        const content = `${prefix}${batch.map(id => `<@${id}>`).join(', ')}${comma}`;
        parts.push({ content, allowedMentions: { parse: [], users: batch, roles: [], repliedUser: false } });
        offset += batch.length;
    }
    return parts;
}

function snowflakeValue(value) {
    const text = String(value ?? '');
    return /^\d{1,20}$/u.test(text) ? BigInt(text) : null;
}

function newestSnowflake(values) {
    let newest = null;
    for (const value of values) {
        const parsed = snowflakeValue(value);
        if (parsed !== null && (newest === null || parsed > newest.parsed)) newest = { id: String(value), parsed };
    }
    return newest?.id ?? null;
}

// A reroll is announced only after the previous announcement was confirmed, so its
// messages are always newer than every message saved for earlier announcements.
function previousAnnouncementMessageId(giveaway) {
    return newestSnowflake([giveaway.end_announcement_message_id,
        ...Object.values(giveaway.end_notification_receipts || {}), giveaway.last_reroll_announcement_message_id]);
}

const DISCORD_ERROR_LABELS = { 10003: 'Unknown Channel', 10008: 'Unknown Message', 50001: 'Missing Access', 50013: 'Missing Permissions' };

// Programming errors must surface. Only Discord, network and storage failures leave a delivery pending.
function isUnexpectedDeliveryError(err) {
    return [TypeError, ReferenceError, SyntaxError, RangeError].some(type => err instanceof type)
        && !isTransientDiscordError(err);
}

// Describes a failure by its code or name only; Discord and MySQL errors can carry request payloads.
function deliveryFailureReason(err) {
    if (err instanceof GiveawayFinalizationDeferred) return err.message.replace(/\.$/u, '');
    // Discord JSON error codes start at 10001; smaller numbers are other codes, such as an AbortError's 20.
    const discordCode = Number(err?.code ?? err?.rawError?.code);
    if (Number.isInteger(discordCode) && discordCode >= 10000) {
        return `Discord error ${discordCode}${DISCORD_ERROR_LABELS[discordCode] ? ` ${DISCORD_ERROR_LABELS[discordCode]}` : ''}`;
    }
    const code = networkErrorCode(err);
    const status = Number.isInteger(err?.status) ? ` ${err.status}` : '';
    return `${code === 'UNKNOWN' ? 'Error' : code}${status}`;
}

// Logs once per giveaway and reason. The matching status event in utils/discordDiagnostics.js
// raises a Bot Warning only if the announcement is still pending after 10 minutes.
function noteGiveawayDeliveryPending(giveawayId, reason) {
    const id = String(giveawayId);
    const text = String(reason || 'unknown reason').replace(/\s+/gu, ' ').slice(0, 200);
    if (GIVEAWAY_DELIVERY_ALERTS.get(id) === text) return;
    GIVEAWAY_DELIVERY_ALERTS.set(id, text);
    console.warn(`[CC LOG] Giveaway ${id} winner announcement is pending (${text}). Delivery will retry automatically.`);
}

function resolveGiveawayDeliveryAlert(giveawayId, { deleted = false } = {}) {
    const id = String(giveawayId);
    if (deleted) GIVEAWAY_SCHEDULER_FAILURES.forget(id);
    if (!GIVEAWAY_DELIVERY_ALERTS.delete(id)) return;
    console.log(deleted
        ? `[CC LOG] Giveaway ${id} winner announcement canceled because the giveaway was deleted.`
        : `[CC LOG] Giveaway ${id} winner announcement delivered.`);
}

// Another host or command can finish or delete a giveaway this process saw as pending.
async function reconcileGiveawayDeliveryAlerts(store, checkedIds) {
    for (const giveawayId of [...GIVEAWAY_DELIVERY_ALERTS.keys()]) {
        if (checkedIds.has(giveawayId)) continue;
        let current;
        try {
            current = await store.getGiveaway(giveawayId);
        } catch {
            continue;
        }
        if (!current || current.status === GIVEAWAY_DELETED) resolveGiveawayDeliveryAlert(giveawayId, { deleted: true });
        else if (current.status === GIVEAWAY_ENDED && !endAnnouncementPending(current) && !rerollAnnouncementPending(current)) {
            resolveGiveawayDeliveryAlert(giveawayId);
        }
    }
}

async function getDeliveryChannel(client, channelId) {
    if (!channelId) return { channel: null, reason: 'the giveaway has no channel' };
    try {
        const channel = client.channels.cache.get(String(channelId)) || await client.channels.fetch(String(channelId));
        return channel ? { channel } : { channel: null, reason: 'the giveaway channel is unavailable' };
    } catch (err) {
        if (isUnexpectedDeliveryError(err)) throw err;
        return { channel: null, reason: `the giveaway channel is unavailable: ${deliveryFailureReason(err)}` };
    }
}

async function findGiveawayAnnouncements(client, channel, candidates, drawnAt, { afterMessageId = null } = {}) {
    const matches = new Map();
    const permissions = channel.permissionsFor?.(client.user);
    const missing = permissions ? [[PermissionFlagsBits.ViewChannel, 'View Channel'],
        [PermissionFlagsBits.ReadMessageHistory, 'Read Message History']]
        .filter(([flag]) => !permissions.has(flag)).map(([, label]) => label) : [];
    if (missing.length) {
        return { matches, complete: false, reason: `missing ${missing.join(' and ')} permission${missing.length > 1 ? 's' : ''}` };
    }
    // Allow for clock skew between the host's saved draw time and Discord timestamps.
    const since = (parseDate(drawnAt)?.getTime() ?? -Infinity) - 60000;
    // Within that allowance, identical text from an earlier announcement must not count as this draw's delivery.
    const after = snowflakeValue(afterMessageId);
    const olderThanDraw = message => {
        if (message.createdTimestamp < since) return true;
        const id = snowflakeValue(message.id);
        return after !== null && id !== null && id <= after;
    };
    const startedAt = Date.now();
    let before;
    const cursors = new Set();
    for (let scanned = 0; scanned < GIVEAWAY_ANNOUNCEMENT_HISTORY_LIMIT; scanned += 100) {
        if (Date.now() - startedAt >= GIVEAWAY_ANNOUNCEMENT_HISTORY_TIMEOUT_MS) {
            return { matches, complete: false, reason: 'the message history lookup timed out' };
        }
        let page;
        try {
            page = await channel.messages.fetch({ limit: 100, cache: false, ...(before ? { before } : {}) });
        } catch (err) {
            if (isUnexpectedDeliveryError(err)) throw err;
            return { matches, complete: false, reason: `the message history could not be read: ${deliveryFailureReason(err)}` };
        }
        if (!page?.values) return { matches, complete: false, reason: 'the message history could not be read' };
        const messages = [...page.values()];
        for (const message of messages) {
            if (message.author?.id !== client.user.id || olderThanDraw(message)) continue;
            for (const [index, content] of candidates) {
                if (!matches.has(index) && content === message.content) matches.set(index, message);
            }
        }
        if (matches.size === candidates.size || messages.length < 100 || messages.some(olderThanDraw)) {
            return { matches, complete: true };
        }
        const next = messages.at(-1)?.id;
        if (!next || cursors.has(next)) return { matches, complete: false, reason: 'the message history repeated a page' };
        cursors.add(next);
        before = next;
    }
    // An incomplete lookup cannot establish that sending again is safe.
    return { matches, complete: false,
        reason: `the message history lookup reached its ${GIVEAWAY_ANNOUNCEMENT_HISTORY_LIMIT}-message limit` };
}

async function announceGiveawayDraw(client, giveaway, winnerIds, { drawType, drawId = null, skippedCount = 0, receipts = {},
    saveReceipt = null, beforeSend = null }) {
    const pending = reason => {
        noteGiveawayDeliveryPending(giveaway.giveaway_id, reason);
        return null;
    };
    // A failed announcement leaves the saved draw pending; it never undoes the ended giveaway.
    const failed = err => {
        if (isUnexpectedDeliveryError(err)) throw err;
        return pending(deliveryFailureReason(err));
    };
    if (!drawId) return pending('the saved draw ID is missing');
    const { channel, reason: channelReason } = await getDeliveryChannel(client, giveaway.channel_id);
    if (!channel) return pending(channelReason);
    const drawnAt = drawType === 'end' ? giveaway.ended_at : giveaway.last_rerolled_at;
    const afterMessageId = drawType === 'end' ? null : previousAnnouncementMessageId(giveaway);
    const source = await fetchGiveawayMessage(channel, giveaway);
    const parts = winnerAnnouncementParts(giveaway, winnerIds, { drawType, skippedCount });
    const candidates = new Map(parts.map((part, index) => [index, part.content]).filter(([index]) => !receipts?.[index]));
    const history = candidates.size && client.user?.id && channel.messages?.fetch
        ? await findGiveawayAnnouncements(client, channel, candidates, drawnAt, { afterMessageId })
        : { matches: new Map(), complete: true };
    let firstId = receipts?.[0] || null;
    let firstDelivery = firstId && channel.messages?.fetch
        ? await channel.messages.fetch(firstId).catch(() => null) : null;
    for (const [index, part] of parts.entries()) {
        if (receipts?.[index]) continue;
        const existing = history.matches.get(index);
        if (!existing && !history.complete) return pending(history.reason);
        try {
            const nonce = crypto.createHash('sha256').update(`giveaway-draw:${drawId}:${index}`).digest('hex').slice(0, 24);
            const payload = { ...part, nonce, enforceNonce: true };
            if (!existing) await beforeSend?.();
            const sent = existing || (index === 0 && source
                ? await source.reply({ ...payload, failIfNotExists: false }) : await channel.send(payload));
            if (!sent?.id) return pending('Discord did not confirm the message');
            if (saveReceipt) await saveReceipt(index, sent);
            if (index === 0) { firstId = sent.id; firstDelivery = sent; }
        } catch (err) { return failed(err); }
    }
    return { id: firstId, createdAt: firstDelivery?.createdAt, createdTimestamp: firstDelivery?.createdTimestamp };
}

async function fetchGiveawayMessage(channel, giveaway) {
    if (!giveaway?.message_id) return null;
    return channel.messages.fetch(giveaway.message_id).catch(() => null);
}

function drawAnnouncementContent(giveaway, winnerIds, { drawType, skippedCount }) {
    const title = drawType === 'reroll' ? 'Giveaway rerolled!' : 'Giveaway ended!';
    const emoji = drawType === 'reroll' ? '🔁' : '🎉';
    const prize = String(giveaway.prize || 'the prize');
    const heading = `${emoji}  ${linkTextToGiveaway(giveaway, title)}`;
    if (!winnerIds.length) {
        const reason = !skippedCount ? 'Nobody joined this giveaway.' : giveawayRequiredRoleIds(giveaway).length
            ? 'Nobody who joined is still in the server with the required role.' : 'Nobody who joined is still in the server.';
        return `### ${heading}\n- ${reason}`;
    }
    if (winnerIds.length > WINNER_INLINE_LIMIT) {
        return `### ${heading}\n- **${winnerIds.length} winners** won **${prize}**!`;
    }
    const mentions = winnerIds.map(userId => `<@${userId}>`).join(', ');
    return `### ${heading}\n- **Congratulations** ${mentions}!\nYou won **${prize}  <:man_of_culture:1186287184106496112>**`;
}

function linkTextToGiveaway(giveaway, text) {
    const link = messageLink(giveaway);
    return link ? `[${text}](${link})` : text;
}

function giveawayActionEmbed(giveaway, { joined }) {
    const emoji = joined ? '✅' : '❌';
    const action = joined ? 'joined' : 'left';
    return applyGiveawayFooter(new EmbedBuilder()
        .setDescription(
            `### ${emoji} You ${action} the ${linkTextToGiveaway(giveaway, 'Giveaway!')}\n` +
            `- Prize: **${giveaway.prize || 'Unknown'}**`
        )
        .setColor(colorInt(joined ? DEFAULT_GIVEAWAY_COLOR : '#FF0000'))
        .setTimestamp(new Date()));
}

async function sendGiveawayActionFeedback(interaction, embed) {
    const payload = { embeds: [embed] };
    const file = logoFile();
    if (file) payload.files = [file];
    await interaction.editReply(payload);
}

async function handleGiveawayButton(interaction, config) {
    const customId = interaction.customId.replace(/^ww_giveaway:/u, 'cc_giveaway:');
    if (customId === GIVEAWAY_BUTTON_ID) {
        await handleJoinLeave(interaction, config);
        return true;
    }
    if (customId === GIVEAWAY_PARTICIPANTS_BUTTON_ID) {
        await handleParticipantsButton(interaction, config);
        return true;
    }
    if (customId.startsWith(`${GIVEAWAY_WINNERS_PREFIX}:`)) {
        await handleWinnersButton(interaction, config);
        return true;
    }
    if (customId.startsWith(`${GIVEAWAY_PAGE_PREFIX}:`)) {
        await handlePaginationButton(interaction);
        return true;
    }
    return false;
}

async function handleJoinLeave(interaction, config) {
    if (interaction.user.bot) {
        await interaction.reply({ content: 'Bots cannot enter giveaways.', flags: MessageFlags.Ephemeral });
        return;
    }
    if (!interaction.message) {
        await interaction.reply({ content: 'Could not find this giveaway message.', flags: MessageFlags.Ephemeral });
        return;
    }

    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } catch (err) {
        if (Number(err?.code || err?.rawError?.code) === 10062) {
            console.info('[CC LOG] Giveaway entry click expired before Discord acknowledged it; the user can click again.');
            return;
        }
        throw err;
    }
    const [giveawayId] = await config.giveawayStore.getByMessageId(interaction.message.id);
    if (!giveawayId) {
        await interaction.editReply('That giveaway could not be found.');
        return;
    }

    const member = await memberFromInteraction(interaction);
    if (!member) {
        await interaction.editReply('Could not verify your server membership.');
        return;
    }

    const result = await withGiveawayLock(giveawayId, async () => {
        const giveaway = await config.giveawayStore.getGiveaway(giveawayId);
        if (!giveaway || giveaway.status !== GIVEAWAY_ACTIVE) return { type: 'inactive' };

        if (giveawayHasEnded(giveaway)) {
            try {
                await claimAndEndGiveawayLocked(interaction.client, config, giveaway, { actor: null, drawType: 'end' });
            } catch (err) {
                if (!(err instanceof GiveawayFinalizationDeferred) && !config.giveawayStore.db?.isDatabaseUnavailableError?.(err)) throw err;
                return { type: 'ended' };
            }
            return { type: 'ended' };
        }

        const now = utcNowIso();
        let entry = await config.giveawayStore.getEntry(giveawayId, member.id);
        let joined;
        if (entry && !entry.left_at) {
            entry.left_at = now;
            joined = false;
        } else {
            const requiredRoleIds = giveawayRequiredRoleIds(giveaway);
            if (requiredRoleIds.length && !userHasRequiredRole(member, requiredRoleIds)) {
                return { type: 'missing_role', requiredRoleIds };
            }
            entry = {
                giveaway_id: giveawayId,
                user_id: member.id,
                user_name: member.displayName || member.user?.username || member.user?.tag || member.id,
                joined_at: now,
                left_at: null
            };
            joined = true;
        }

        await config.giveawayStore.saveEntry(giveawayId, member.id, entry);
        return { type: 'saved', giveaway, joined };
    });

    if (result.type === 'inactive') {
        await interaction.editReply('This giveaway is no longer active.');
        return;
    }
    if (result.type === 'ended') {
        await interaction.editReply('This giveaway has ended.');
        return;
    }
    if (result.type === 'missing_role') {
        await interaction.editReply(`You need one of these roles to enter this giveaway: ${roleMentions(result.requiredRoleIds)}`);
        return;
    }

    // Entry feedback should stay fast while the shared refresh queue updates the counter safely.
    void refreshGiveawayMessage(interaction.client, config, result.giveaway).catch(err => {
        console.error('[CC LOG] Giveaway participant refresh failed:', err);
    });
    await sendGiveawayActionFeedback(interaction, giveawayActionEmbed(result.giveaway, { joined: result.joined }));
}

async function handleParticipantsButton(interaction, config) {
    if (!interaction.message) {
        await interaction.reply({ content: 'Could not find this giveaway message.', flags: MessageFlags.Ephemeral });
        return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const [, giveaway] = await config.giveawayStore.getByMessageId(interaction.message.id);
    if (!giveaway) {
        await interaction.editReply('That giveaway could not be found.');
        return;
    }
    await sendParticipantEmbeds(interaction, config, giveaway);
}

function winnerDrawKey(drawId) {
    return crypto.createHash('sha256').update(String(drawId)).digest('hex').slice(0, 16);
}

// The button exists only on the giveaway message and shows that message's latest draw.
// The draw key at the end of its custom ID only marks which draw the button was built for.
async function handleWinnersButton(interaction, config) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const giveawayId = /^cc_giveaway:winners:(.+):[a-f0-9]{16}$/u.exec(interaction.customId)?.[1];
    const findGiveaway = async () => {
        const giveaway = giveawayId ? await config.giveawayStore.getGiveaway(giveawayId) : null;
        return giveaway && String(giveaway.guild_id) === String(interaction.guildId) && giveaway.message_id
            && String(giveaway.message_id) === String(interaction.message?.id) ? giveaway : null;
    };
    let giveaway = await findGiveaway();
    let draw;
    // A reroll saves its draw before the giveaway, so the giveaway is read after its draws.
    for (let attempt = 0; giveaway && !draw && attempt < 3; attempt++) {
        const draws = await config.giveawayStore.listDraws(giveawayId);
        giveaway = await findGiveaway();
        const drawId = giveaway?.status === GIVEAWAY_ENDED ? giveawayMessageDrawId(giveaway, draws) : null;
        draw = draws.find(candidate => candidate.draw_id === drawId);
    }
    if (!giveaway) {
        await interaction.editReply('That giveaway could not be found.');
        return;
    }
    if (!draw) {
        await interaction.editReply('The winner list couldn’t be loaded. Please try again.');
        return;
    }
    await sendEmbedFollowUp(interaction, buildWinnerEmbeds(giveaway, draw), {
        expiresAfterMs: WINNER_PAGINATION_TTL_MS, allowedMentions: { parse: [] }, arrowButtons: true
    });
}

function buildWinnerEmbeds(giveaway, draw) {
    const winnerIds = draw.winner_user_ids || [];
    const pages = [];
    let lines = [];
    for (const [index, userId] of winnerIds.entries()) {
        const line = `**${index + 1}.** <@${userId}>`;
        if (line.length > 4096) throw new Error('A winner mention exceeds the Discord embed limit.');
        if (lines.length >= WINNERS_PAGE_SIZE || [...lines, line].join('\n').length > 4096) {
            pages.push(lines);
            lines = [];
        }
        lines.push(line);
    }
    if (lines.length || !pages.length) pages.push(lines);
    return pages.map((winnerPage, pageIndex) => {
        const embed = new EmbedBuilder()
            .setTitle(`${draw.draw_type === 'reroll' ? 'Rerolled Winners' : 'Giveaway Winners'} (${winnerIds.length}) — Page ${pageIndex + 1}/${pages.length}`)
            .setColor(colorInt(giveaway.color_hex || DEFAULT_GIVEAWAY_COLOR))
            .setDescription(winnerPage.join('\n') || 'No winners were selected.')
            .addFields({ name: 'Prize', value: String(giveaway.prize || 'the prize').slice(0, 1024), inline: true })
            .setFooter({ text: `Page ${pageIndex + 1}/${pages.length} • ${winnerIds.length} winners` });
        const link = messageLink(giveaway);
        if (link) embed.addFields({ name: 'Giveaway', value: `[Jump to Giveaway](${link})`, inline: true });
        const drawnAt = discordTimestampPair(draw.drawn_at);
        if (drawnAt) embed.addFields({ name: 'Drawn', value: drawnAt, inline: false });
        return embed;
    });
}

function giveawayHasEnded(giveaway, now = new Date()) {
    if (giveaway.status !== GIVEAWAY_ACTIVE) return true;
    const endsAt = giveawayEntryCutoff(giveaway);
    return endsAt ? endsAt <= now : false;
}

async function sendParticipantEmbeds(interaction, config, giveaway) {
    const entries = await config.giveawayStore.listEntries(giveaway.giveaway_id, { activeOnly: true });
    const current = await config.giveawayStore.getGiveaway(giveaway.giveaway_id);
    if (!current) {
        await interaction.editReply('That giveaway could not be found.');
        return;
    }
    const embeds = buildParticipantEmbeds(current, entries, interaction.guild);
    await sendEmbedFollowUp(interaction, embeds);
}

async function sendEmbedFollowUp(interaction, embeds, { expiresAfterMs, allowedMentions, arrowButtons = false } = {}) {
    const [embed] = embeds;
    const mentions = allowedMentions ? { allowedMentions } : {};
    if (embeds.length <= 1) {
        await interaction.editReply({ embeds: [embed], ...mentions });
        return;
    }
    const session = createPaginationSession(interaction.user.id, embeds, { expiresAfterMs, allowedMentions, arrowButtons });
    await interaction.editReply({ embeds: [embed], components: buildPaginationComponents(session), ...mentions });
}

function createPaginationSession(ownerId, embeds, { expiresAfterMs, allowedMentions, arrowButtons = false } = {}) {
    const id = crypto.randomBytes(6).toString('hex');
    const lifetimeMs = Number.isFinite(expiresAfterMs) && expiresAfterMs > 0 ? expiresAfterMs : PAGINATION_SESSION_TTL_MS;
    const createdAt = Date.now();
    const session = { id, ownerId, embeds, index: 0, createdAt, expiresAt: createdAt + lifetimeMs, allowedMentions, arrowButtons };
    session.timer = setTimeout(() => removePaginationSession(session), lifetimeMs);
    session.timer.unref?.();
    PAGINATION_SESSIONS.set(id, session);
    // Older sessions give way first; their buttons then show the expiry message.
    for (const oldest of PAGINATION_SESSIONS.values()) {
        if (PAGINATION_SESSIONS.size <= MAX_PAGINATION_SESSIONS) break;
        removePaginationSession(oldest);
    }
    return session;
}

function removePaginationSession(session) {
    if (PAGINATION_SESSIONS.get(session.id) !== session) return;
    PAGINATION_SESSIONS.delete(session.id);
    clearTimeout(session.timer);
}

function buildPaginationComponents(session) {
    const previous = new ButtonBuilder()
        .setCustomId(`${GIVEAWAY_PAGE_PREFIX}:${session.id}:prev`)
        .setLabel('Previous')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(session.index <= 0);
    const next = new ButtonBuilder()
        .setCustomId(`${GIVEAWAY_PAGE_PREFIX}:${session.id}:next`)
        .setLabel('Next')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(session.index >= session.embeds.length - 1);
    if (session.arrowButtons) { previous.setEmoji('◀️'); next.setEmoji('▶️'); }
    return [new ActionRowBuilder().addComponents(previous, next)];
}

async function handlePaginationButton(interaction) {
    const [, , sessionId, direction] = interaction.customId.split(':');
    const session = PAGINATION_SESSIONS.get(sessionId);
    if (!session || session.expiresAt <= Date.now()) {
        if (session) removePaginationSession(session);
        await interaction.reply({ content: 'This pagination expired. Reopen the list from its original button or command.', flags: MessageFlags.Ephemeral });
        return;
    }
    if (interaction.user.id !== session.ownerId) {
        await interaction.reply({ content: 'Only the command user can use these buttons.', flags: MessageFlags.Ephemeral });
        return;
    }

    session.index = direction === 'next'
        ? Math.min(session.embeds.length - 1, session.index + 1)
        : Math.max(0, session.index - 1);
    await interaction.update({ embeds: [session.embeds[session.index]], components: buildPaginationComponents(session),
        ...(session.allowedMentions ? { allowedMentions: session.allowedMentions } : {}) });
}

function buildParticipantEmbeds(giveaway, entries, guild = null) {
    const winners = new Set(giveaway.status === GIVEAWAY_ENDED ? (giveaway.winner_user_ids || []).map(String) : []);
    const pages = chunked(entries, PARTICIPANTS_PAGE_SIZE);
    if (!pages.length) pages.push([]);
    return pages.map((pageEntries, pageIndex) => {
        const embed = applyGiveawayFooter(new EmbedBuilder()
            .setTitle(cutText(`Participants - ${giveawayDisplayLabel(giveaway, { guild })}`, 256))
            .setColor(colorInt(giveaway.color_hex || DEFAULT_GIVEAWAY_COLOR))
            .setDescription(participantPageDescription(pageEntries, pageIndex, entries.length, winners))
            .setTimestamp(new Date()));

        embed.addFields(
            { name: 'Total Participants', value: String(entries.length), inline: true },
            { name: 'Page', value: `${pageIndex + 1}/${pages.length}`, inline: true }
        );
        const link = messageLink(giveaway);
        if (link) embed.addFields({ name: 'Giveaway', value: `[Jump to Giveaway](${link})`, inline: true });
        return embed;
    });
}

function participantPageDescription(entries, pageIndex, totalEntries, winners) {
    if (!entries.length) return 'No active participants found.';
    const offset = pageIndex * PARTICIPANTS_PAGE_SIZE;
    const lines = entries.map((entry, index) => {
        const joinedAt = discordTimestampPair(entry.joined_at) || 'Unknown';
        const trophy = winners.has(String(entry.user_id)) ? ' 🏆' : '';
        return `**${offset + index + 1}.** <@${entry.user_id}>${trophy} - Joined: ${joinedAt}`;
    });
    const shownTo = offset + entries.length;
    return `${lines.join('\n')}\n\nShowing ${offset + 1}-${shownTo} of ${totalEntries} participant(s).`;
}

function buildGiveawayListEmbeds(giveaways, status, guild = null) {
    const statusLabel = statusLabelText(status);
    const pages = chunked(giveaways, GIVEAWAY_LIST_PAGE_SIZE);
    if (!pages.length) pages.push([]);

    const buildPage = (pageGiveaways, pageIndex, prizeLength) => {
        const embed = applyGiveawayFooter(new EmbedBuilder()
            .setTitle(`Giveaways - ${statusLabel}`)
            .setColor(colorInt(DEFAULT_GIVEAWAY_COLOR))
            .setTimestamp(new Date()));

        if (!giveaways.length) {
            embed.setDescription(`No ${statusLabel.toLowerCase()} giveaways found.`);
        } else {
            const start = pageIndex * GIVEAWAY_LIST_PAGE_SIZE + 1;
            const end = start + pageGiveaways.length - 1;
            embed.setDescription(`Page ${pageIndex + 1}/${pages.length} - Showing ${start}-${end} of ${giveaways.length} giveaway(s).`);
        }

        pageGiveaways.forEach((giveaway, offset) => {
            const displayIndex = giveaways.length - (pageIndex * GIVEAWAY_LIST_PAGE_SIZE + offset);
            const prize = String(giveaway.prize || 'Unknown');
            const shown = { ...giveaway, prize: prize.length > prizeLength ? `${cutText(prize, prizeLength).trimEnd()}…` : prize };
            embed.addFields({
                name: giveawayListFieldTitle(shown, { index: displayIndex, guild }),
                value: giveawayListFieldValue(shown),
                inline: false
            });
        });
        return embed;
    };
    return pages.map((pageGiveaways, pageIndex) => {
        let embed;
        for (const prizeLength of GIVEAWAY_LIST_PRIZE_LENGTHS) {
            embed = buildPage(pageGiveaways, pageIndex, prizeLength);
            if (fitsOneMessage(embed)) break;
        }
        return embed;
    });
}

function giveawayListFieldTitle(giveaway, { index = null, guild = null } = {}) {
    const status = String(giveaway.status || 'unknown').replace(/^./, char => char.toUpperCase());
    return cutText(`${giveawayDisplayLabel(giveaway, { index, guild })} - ${status}`, 256);
}

// An emoji can consist of two characters, which are only cut together.
function cutText(text, length) { return text.slice(0, length).replace(/[\uD800-\uDBFF]$/u, ''); }

function giveawayListFieldValue(giveaway) {
    const endsAt = giveaway.status === GIVEAWAY_ENDED ? giveaway.ended_at : giveaway.ends_at;
    const startText = discordTimestampPair(giveaway.starts_at) || 'Unknown';
    const endText = discordTimestampPair(endsAt) || 'Unknown';
    const lines = [
        `**Prize:** ${giveaway.prize || 'Unknown'}`,
        `**Winners:** ${giveaway.winners_total || 1}`,
        `**Participants:** ${giveaway.participant_count ?? 0}`,
        `**Starts:** ${startText}`,
        `**Ends:** ${endText}`,
        `**ID:** \`${giveaway.giveaway_id}\``
    ];
    const link = messageLink(giveaway);
    if (link) lines.push(`**Giveaway:** [Jump to Giveaway](${link})`);
    return cutText(lines.join('\n'), 1024);
}

function giveawayDisplayLabel(giveaway, { index = null, guild = null } = {}) {
    const prefix = index !== null && index !== undefined ? `ID: ${index}. ` : '';
    return `${prefix}${giveawayHostDisplayLabel(giveaway, guild)} (${String(giveaway.prize || 'Unknown').trim()})`;
}

function giveawayHostDisplayLabel(giveaway, guild = null) {
    const hostUserId = hostUserIdFromGiveaway(giveaway);
    if (hostUserId) {
        const member = guild?.members?.cache?.get(String(hostUserId));
        if (member) return userDisplayName(member);
        const storedName = String(giveaway.host_display_name || giveaway.created_by_name || '').trim();
        if (storedName) return escapeDisplayMentions(storedName);
        return `User ${hostUserId}`;
    }
    const hostText = String(giveaway.host_text || '').trim();
    if (hostText) return escapeDisplayMentions(hostText);
    return escapeDisplayMentions(String(giveaway.created_by_name || 'Crow Control Team'));
}

function hostUserIdFromGiveaway(giveaway) {
    for (const value of [giveaway.host_user_id, mentionUserId(giveaway.host_text)]) {
        if (value) return String(value);
    }
    return null;
}

function mentionUserId(value) {
    const match = String(value || '').trim().match(/^<@!?(\d+)>$/);
    return match ? match[1] : null;
}

function userDisplayName(user) {
    return String(user.nickname || user.displayName || user.globalName || user.username || user.user?.username || user.id || 'Unknown');
}

function escapeDisplayMentions(value) {
    return String(value).replace(/<@!?/g, '@').replace(/<@&/g, '@').replace(/>/g, '').replace(/@everyone/g, '@\u200beveryone').replace(/@here/g, '@\u200bhere');
}

function discordTimestamp(value, style) {
    const date = parseDate(value);
    return date ? `<t:${Math.floor(date.getTime() / 1000)}:${style}>` : null;
}

function discordTimestampPair(value) {
    const longText = discordTimestamp(value, 'F');
    const relativeText = discordTimestamp(value, 'R');
    return longText && relativeText ? `${longText} (${relativeText})` : longText;
}

function statusLabelText(status) {
    if (status === 'all') return 'All';
    if (status === GIVEAWAY_ENDED) return 'Ended';
    if (status === GIVEAWAY_DELETED) return 'Deleted';
    return 'Active';
}

function chunked(items, size) {
    const chunks = [];
    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
    }
    return chunks;
}

async function memberFromInteraction(interaction) {
    if (interaction.member?.roles?.cache) return interaction.member;
    if (!interaction.guild) return null;
    return interaction.guild.members.fetch(interaction.user.id).catch(() => null);
}

async function getChannel(client, channelId) {
    if (!channelId) return null;
    return client.channels.cache.get(String(channelId)) || client.channels.fetch(String(channelId)).catch(() => null);
}

function giveawayRerollStart(giveaway) {
    return parseDate(giveaway.end_announced_at) || parseDate(giveaway.ended_at) || parseDate(giveaway.ends_at);
}

function giveawayEndedWithinRerollWindow(giveaway, now = new Date()) {
    if (giveaway.status !== GIVEAWAY_ENDED || endAnnouncementPending(giveaway) || rerollAnnouncementPending(giveaway)) return false;
    const endedAt = giveawayRerollStart(giveaway);
    if (!endedAt) return false;
    const diff = now.getTime() - endedAt.getTime();
    return diff >= 0 && diff <= GIVEAWAY_REROLL_WINDOW_MS;
}

const pendingAutocompleteLookups = new WeakMap();

// The MySQL pool can hold a single connection, so keystrokes share one pending lookup per status instead of
// queueing a query each. The first keystroke after it settles starts a fresh lookup. Other listGiveaways callers
// do not share it, because they need results that include their own recent writes.
function sharedAutocompleteLookup(store, status) {
    let lookups = pendingAutocompleteLookups.get(store);
    if (!lookups) pendingAutocompleteLookups.set(store, lookups = new Map());
    let lookup = lookups.get(status);
    if (!lookup) {
        lookup = Promise.resolve(store.listGiveaways(status));
        lookups.set(status, lookup);
        const clear = () => { if (lookups.get(status) === lookup) lookups.delete(status); };
        lookup.then(clear, clear);
    }
    return lookup;
}

// Autocomplete must answer within Discord's 3-second deadline. A slow MySQL lookup falls back to the giveaways this
// process already holds in memory and in its JSON copy; the lookup keeps running and refreshes that cache.
async function autocompleteGiveaways(store, status) {
    try {
        return await abortable(sharedAutocompleteLookup(store, status), { timeoutMs: GIVEAWAY_AUTOCOMPLETE_LOOKUP_MS,
            timeoutCode: 'GIVEAWAY_AUTOCOMPLETE_TIMEOUT' });
    } catch (error) {
        if (error?.code !== 'GIVEAWAY_AUTOCOMPLETE_TIMEOUT') throw error;
        return store.listGiveaways(status, { cachedOnly: true });
    }
}

async function giveawayAutocomplete(interaction, config, { status, recentEndedOnly = false } = {}) {
    const focused = String(interaction.options.getFocused() || '').toLowerCase();
    const records = await autocompleteGiveaways(config.giveawayStore, status);
    const filtered = recentEndedOnly ? records.filter(record => giveawayEndedWithinRerollWindow(record)) : records;
    const total = filtered.length;
    const choices = [];
    for (const [offset, record] of filtered.entries()) {
        const label = cutText(giveawayDisplayLabel(record, { index: total - offset, guild: interaction.guild }), 100);
        if (focused && !label.toLowerCase().includes(focused) && !String(record.giveaway_id).toLowerCase().includes(focused)) {
            continue;
        }
        choices.push({ name: label, value: String(record.giveaway_id).slice(0, 100) });
        if (choices.length >= 25) break;
    }
    return choices;
}

function validateWinnerCount(value) {
    const count = Number(value);
    if (!Number.isInteger(count)) throw new Error('Winners must be a number.');
    if (count < 1) throw new Error('Winners must be at least 1.');
    if (count > MAX_WINNERS) throw new Error(`Winners cannot be higher than ${MAX_WINNERS}.`);
    return count;
}

function resolveGiveawayPings(guild, value, { mentionableOnly = false } = {}) {
    if (value === null || value === undefined || String(value).trim() === '') return { roleIds: [], userIds: [] };
    if (!guild) throw new Error('Giveaway pings can only be used inside a server.');
    const text = String(value).trim();
    if (/@everyone|@here|<#/u.test(text)) throw new Error('Mention specific roles or members. Channel mentions, @everyone and @here are not supported.');
    const userIds = [];
    // Every <@...> or <@!...> token is a member mention here, including malformed ones; <@&...> stays a role.
    const roleText = text.replace(/<@!?([^>&]*)>/gu, (_, id) => {
        if (!/^\d{15,20}$/u.test(id) || BigInt(id) > 18446744073709551615n) throw new Error('Please select a valid member with @.');
        if (!userIds.includes(id)) userIds.push(id);
        return ' ';
    }).split(/[,;\n|]+/u).map(part => part.trim()).filter(Boolean).join(', ');
    const roleIds = resolveRoleIds(guild, roleText);
    if (roleIds.includes(guild.id)) throw new Error('Mention specific roles or members. @everyone is not supported.');
    const restricted = mentionableOnly ? roleIds.map(id => guild.roles.cache.get(id)).filter(role => !role.mentionable) : [];
    if (restricted.length) {
        const names = [];
        for (const role of restricted.slice(0, RESTRICTED_ROLE_NAME_LIMIT)) {
            const name = escapeMarkdown(role.name);
            if (names.length && [...names, name].join(', ').length > RESTRICTED_ROLE_NAMES_LENGTH) break;
            names.push(name);
        }
        const more = restricted.length > names.length ? ` and ${restricted.length - names.length} more` : '';
        throw new Error(`**${names.join(', ')}**${more} can only be pinged by Officers!\n- Select members, or roles that everyone can mention.`);
    }
    const content = [...roleIds.map(id => `<@&${id}>`), ...userIds.map(id => `<@${id}>`), '**🎉  Active Giveaway!  🎉**'].join('\n');
    if (roleIds.length > 100 || userIds.length > 100 || content.length > 2000) {
        throw new Error('Too many giveaway pings. Use fewer roles or members.');
    }
    return { roleIds, userIds };
}

function resolveRequiredRoleIds(guild, value) {
    const ids = resolveRoleIds(guild, value);
    if (roleMentions(ids).length > 1024) throw new Error('Too many required roles. Mention fewer roles to fit in the giveaway embed.');
    return ids;
}

function resolveRoleIds(guild, value) {
    if (value === null || value === undefined || String(value).trim() === '') return [];
    if (!guild) throw new Error('Roles can only be used inside a server.');

    const text = String(value).trim();
    const roleIds = [];
    const notFound = [];
    const notRoles = [];
    const addRoleId = roleId => {
        if (!roleIds.includes(roleId)) roleIds.push(roleId);
    };

    for (const match of text.matchAll(/<@(?!&)[^>]*>|<#[^>]*>|@everyone|@here/g)) {
        notRoles.push(match[0]);
    }

    for (const part of text.split(/[,;\n|]+/).map(item => item.trim()).filter(Boolean)) {
        if (/^@/.test(part) && !/^<@&\d+>$/.test(part) && !findRoleByName(guild, part.replace(/^@+/, ''))) {
            notRoles.push(part);
        }
    }

    if (notRoles.length) {
        throw new Error(`**${uniqueList(notRoles).join(', ')}** is not a role! Only roles are accepted!\n- Type the **@** prefix and select a role.`);
    }

    for (const match of text.matchAll(/<@&(\d+)>|\b(\d{15,25})\b/g)) {
        const roleId = match[1] || match[2];
        if (!guild.roles.cache.has(roleId)) notFound.push(roleId);
        else addRoleId(roleId);
    }

    const textWithoutIds = text.replace(/<@&\d+>|\b\d{15,25}\b/g, ' ').trim();
    if (textWithoutIds) {
        const roleNames = textWithoutIds.split(/[,;\n|]+/).map(part => part.trim()).filter(Boolean);
        for (const roleName of roleNames) {
            const role = findRoleByName(guild, roleName.replace(/^@+/, ''));
            if (!role) notFound.push(roleName);
            else addRoleId(role.id);
        }
    }

    if (notFound.length) throw new Error(`Could not find role(s): **${uniqueList(notFound).join(', ')}**\n- Type the **@** prefix and select a role.`);
    if (!roleIds.length) throw new Error('Please mention one or more valid roles.');
    return roleIds;
}

function uniqueList(values) {
    return [...new Set(values.map(value => String(value)).filter(Boolean))];
}

function findRoleByName(guild, roleName) {
    const target = String(roleName).trim().toLowerCase().replace(/\s+/g, ' ');
    return guild.roles.cache.find(role => role.name.trim().toLowerCase().replace(/\s+/g, ' ') === target) || null;
}

function canManageGiveaways(member, config) {
    if (!member?.roles?.cache) return false;
    const allowed = new Set([config.leaderRoleID, config.adminRoleID, config.officerRoleID].filter(Boolean).map(String));
    return member.roles.cache.some(role => allowed.has(role.id));
}

function giveawayChannelOnlyError(config, commandName = 'create') {
    return `### The \`/giveaway ${commandName}\` command can only be used in <#${config.giveawayChannelID}>`;
}

function shouldRestrictGiveawayChannel(config) {
    return Boolean(config.giveawayChannelID);
}

function drawSummary(action, giveaway, winnerIds, guild = null) {
    const winners = winnerIds.length > WINNER_INLINE_LIMIT
        ? `${winnerIds.length} selected.`
        : winnerIds.length ? winnerIds.map(userId => `<@${userId}>`).join(', ') : 'No winners';
    const label = winnerIds.length === 1 ? 'Winner' : 'Winners';
    const giveawayLink = linkTextToGiveaway(giveaway, giveawayDisplayLabel(giveaway, { guild }));
    return `${action} Giveaway: **${giveawayLink}**\n- ${label}: ${winners}`;
}

function startGiveawayLoop(client, config) {
    if (client.giveawayLoop) return;
    let timer = null;
    let running = false;
    let stopped = false;
    let wakeRequested = false;
    const schedule = delayMs => {
        if (stopped) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            void runDueGiveaways();
        }, delayMs);
        timer.unref?.();
    };
    const runDueGiveaways = async () => {
        if (stopped) return;
        if (running) { wakeRequested = true; return; }
        running = true;
        let delayMs = GIVEAWAY_RECOVERY_SWEEP_MS;
        try {
            await config.giveawayStore.syncPending();
            if (stopped) return;
            const dueGiveaways = await config.giveawayStore.listDueGiveaways(new Date());
            for (const [index, giveaway] of dueGiveaways.entries()) {
                if (stopped) break;
                try {
                    const current = await config.giveawayStore.getGiveaway(giveaway.giveaway_id);
                    if (stopped) break;
                    if (current?.status === GIVEAWAY_ACTIVE || endAnnouncementPending(current)) {
                        await endGiveaway(client, config, current, { actor: null, drawType: 'end' });
                    } else if (rerollAnnouncementPending(current)) {
                        await endGiveaway(client, config, current, { actor: null, drawType: 'reroll-recovery' });
                    } else {
                        resolveGiveawayDeliveryAlert(giveaway.giveaway_id, { deleted: !current || current.status === GIVEAWAY_DELETED });
                        // Finished or deleted elsewhere: the failure streak ends without a recovery here.
                        GIVEAWAY_SCHEDULER_FAILURES.forget(giveaway.giveaway_id);
                    }
                    GIVEAWAY_SCHEDULER_FAILURES.succeed(giveaway.giveaway_id, `[CC LOG] Giveaway ${giveaway.giveaway_id} processing recovered`);
                } catch (err) {
                    // Storage outages have their own MySQL alert; a deferred draw or delivery is still pending work.
                    if (err instanceof GiveawayFinalizationDeferred) {
                        noteGiveawayDeliveryPending(giveaway.giveaway_id, deliveryFailureReason(err));
                    } else if (!config.giveawayStore.db?.isDatabaseUnavailableError?.(err)) {
                        GIVEAWAY_SCHEDULER_FAILURES.fail(giveaway.giveaway_id,
                            `[CC LOG] Could not end giveaway ${giveaway.giveaway_id || 'unknown'}:`, err);
                    }
                }
                if (index + 1 < dueGiveaways.length) await wait(GIVEAWAY_END_PACING_MS);
            }
            if (stopped) return;
            const dueIds = new Set(dueGiveaways.map(item => String(item.giveaway_id)));
            // A giveaway that is no longer due was finished or deleted, possibly on another host.
            for (const key of GIVEAWAY_SCHEDULER_FAILURES.keys()) {
                if (key !== 'scheduler' && !dueIds.has(key)) GIVEAWAY_SCHEDULER_FAILURES.forget(key);
            }
            await reconcileGiveawayDeliveryAlerts(config.giveawayStore, dueIds);
            if (stopped) return;
            const nextDueAt = await config.giveawayStore.nextDueAt();
            if (nextDueAt) {
                const untilDueMs = parseDate(nextDueAt).getTime() - Date.now();
                // MySQL decides by its own clock what is due. If that clock is slightly behind, the giveaway is due in a moment.
                const retryMs = dueGiveaways.length ? GIVEAWAY_MIN_RETRY_MS : GIVEAWAY_CLOCK_RETRY_MS;
                delayMs = Math.min(untilDueMs <= 0 ? retryMs : untilDueMs, GIVEAWAY_RECOVERY_SWEEP_MS);
            }
            GIVEAWAY_SCHEDULER_FAILURES.succeed('scheduler', '[CC LOG] Giveaway scheduler recovered');
        } catch (err) {
            // Queued local changes wait in syncPending() while MySQL is down, which the MySQL outage alert covers.
            GIVEAWAY_SCHEDULER_FAILURES.fail('scheduler', '[CC LOG] Giveaway scheduler failed:', err,
                { expected: Boolean(config.giveawayStore.db?.isDatabaseUnavailableError?.(err)) });
            delayMs = GIVEAWAY_MIN_RETRY_MS;
        } finally {
            running = false;
            schedule(wakeRequested ? 0 : delayMs);
            wakeRequested = false;
        }
    };
    client.giveawayLoop = {
        wake() {
            if (running) wakeRequested = true;
            else schedule(0);
        },
        stop() {
            stopped = true;
            if (timer) clearTimeout(timer);
            timer = null;
            client.giveawayLoop = null;
        }
    };
    void runDueGiveaways();
}

function wakeGiveawayLoop(client) {
    client?.giveawayLoop?.wake?.();
}

module.exports = {
    publishInterruptedGiveaways,
    updateInterruptedGiveawayMessages,
    GiveawayFinalizationDeferred,
    giveawayEntryCutoff,
    makeDrawId,
    GIVEAWAY_ACTIVE,
    GIVEAWAY_DELETED,
    GIVEAWAY_ENDED,
    GIVEAWAY_REROLL_EXPIRED_MESSAGE,
    GIVEAWAY_THUMBNAIL_MAX_BYTES,
    GIVEAWAY_THUMBNAIL_READ_ERROR,
    MAX_WINNERS,
    winnerAnnouncementParts,
    acknowledgeGiveawayCreate,
    giveawayCreateFailed,
    buildGiveawayEmbed,
    buildGiveawayListEmbeds,
    canManageGiveaways,
    createGiveawayStore,
    drawSummary,
    endGiveaway,
    giveawayAutocomplete,
    giveawayChannelOnlyError,
    giveawayDisplayLabel,
    giveawayEndedWithinRerollWindow,
    giveawayHasEnded,
    handleGiveawayButton,
    makeGiveawayId,
    mergeGiveawaySyncState,
    normalizeGiveawayDescription,
    parseColor,
    parseGiveawayEndTime,
    resolveGiveawayDeliveryAlert,
    resolveGiveawayPings,
    resolveRequiredRoleIds,
    replyWithGiveawayMessage,
    sendEmbedFollowUp,
    sendParticipantEmbeds,
    shouldRestrictGiveawayChannel,
    startGiveawayLoop,
    userDisplayName,
    wakeGiveawayLoop,
    utcNowIso,
    validateWinnerCount,
    deleteGiveawayMessage,
    discardGiveawayThumbnailUpload,
    giveawayThumbnailFile,
    giveawayThumbnailUpload,
    readGiveawayThumbnail,
    refreshGiveawayMessage,
    registerGiveawayThumbnailUpload,
    giveawayEditPacer: GIVEAWAY_EDIT_PACER,
    withGiveawayLock
};
