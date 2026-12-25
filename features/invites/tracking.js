// Attribute invite joins, retain referral history, deliver staff alerts and keep live leaderboards current.
'use strict';

const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const { AuditLogEvent, EmbedBuilder, GuildMemberFlags, PermissionFlagsBits, UserFlags } = require('discord.js');
const { abortableDelay } = require('../../utils/abortable.js');
const { DiscordEditPacer } = require('../../utils/discordEditPacer.js');
const { FailureStreak } = require('../../utils/failureStreak.js');
const { isDiscordApiError, temporaryFailure } = require('../../utils/networkErrors.js');
const { InviteError, ReviewConflict } = require('./errors.js');
const { formatDt, parseUtcDatetime, sameJoinTime, utcDateKey } = require('./dates.js');
const { clip, escapeMarkdown } = require('./text.js');
const {
    AsyncLock, channelGuildId, embedData, isEmpty, isForbidden, isNotFound, isShutdownError, memberRoleIds,
    messageDeliveryNonce, minString, own, sameSet, snowflakeAt, sortedById, withDeadline
} = require('./helpers.js');
const {
    CONFIRMED_ATTRIBUTIONS, DECIDED, INVITER_PATTERN_SECONDS, REVIEW_THRESHOLD, cohortRisk, incidentRequiresReview,
    individualRisk, inviterPattern, reviewRevision, severity, trackerSettings, usernameCluster
} = require('./risk.js');
const { emptyState } = require('./store.js');
const { recordCreditChanges } = require('./ranking.js');
const {
    CASE_DECISION_STYLES, INVITE_COLOR, LIVE_LEADERBOARD_FOOTER, LIVE_LEADERBOARD_TITLE, attributionExplanation, auditText,
    brandEmbed, finalLeaderboardEmbed, finalLeaderboardStandings, latestAudit, leaderboardEmbed, leaderboardPageCount,
    rankingPageCount, referralStatusText, sortedBoards
} = require('./render.js');
const { CASE_REVIEW_PREFIX, caseReviewComponents, componentCustomIds, liveLeaderboardComponents } = require('./components.js');

const RESOLUTION_MS = 6_000;
// Time for a manual deletion's audit entry to appear before a missing entry is read as an automatic removal.
const AUDIT_LOG_GRACE_MS = 5_000;
// Discord keeps audit log entries for 45 days; older joins are not re-checked because missing entries prove nothing.
const AUDIT_LOG_RETENTION_DAYS = 45;
const RECHECK_RETRY_MS = 600_000;
// Joins and reconnects fetch a snapshot at once, invite create and delete events keep the stored one current, and
// message and channel delete events unregister boards, so these periodic checks only catch what those signals miss.
const SNAPSHOT_SAFETY_MS = 15 * 60_000;
const BOARD_CHECK_MS = 15 * 60_000;
// Risk windows slide with time, so joins are re-evaluated this often even when nothing new happened.
const EVALUATION_MS = 60_000;
const MAX_LIVE_LEADERBOARDS = 3;
const MANUAL_BOARD_REFRESH_COOLDOWN_MS = 5_000;
const ALERT_RENDER_VERSION = 3;
const LOOP_DELAY_MS = 2_000;
const LOG_CHANNEL_EDIT_DELAY_MS = 5_500;
const LOG_CHANNEL_SAME_MESSAGE_EDIT_DELAY_MS = 6_500;
const UNCHANGED = Symbol('unchanged');
const UNRESOLVED_ATTRIBUTIONS = new Set(['unknown', 'ambiguous', 'unavailable', 'inferred', 'owner_unknown']);
const CREDITED_RESULTS = new Set(['matched', 'owner_matched', 'inferred', 'vanity', 'owner_unknown']);

function memberUser(member) {
    return member?.user ?? member;
}

function memberJoinedAt(member) {
    if (member?.joinedAt instanceof Date) return member.joinedAt;
    return Number.isFinite(member?.joinedTimestamp) ? new Date(member.joinedTimestamp) : null;
}

function memberCreatedAt(member) {
    const user = memberUser(member);
    if (user?.createdAt instanceof Date) return user.createdAt;
    return Number.isFinite(user?.createdTimestamp) ? new Date(user.createdTimestamp) : null;
}

function hasUserFlag(member, flag) {
    return Boolean(memberUser(member)?.flags?.has?.(flag));
}

function hasMemberFlag(member, flag) {
    return Boolean(member?.flags?.has?.(flag));
}

function inviteSnapshot(invite, guild) {
    const inviterId = invite.inviterId ?? invite.inviter?.id ?? null;
    const owner = inviterId ? guild?.members?.cache?.get?.(String(inviterId)) : null;
    const created = parseUtcDatetime(invite.createdAt ?? (Number.isFinite(invite.createdTimestamp)
        ? new Date(invite.createdTimestamp) : null));
    return {
        code: invite.code, uses: invite.uses ?? 0,
        inviter_id: inviterId ? String(inviterId) : null,
        inviter_roles: [...memberRoleIds(owner)],
        max_uses: invite.maxUses ?? 0, max_age: invite.maxAge ?? 0,
        created_at: created ? created.toISOString() : null
    };
}

// Matches a complete observation window without inventing per-member ordering.
function attributeJoins(before, after, records, baselineAt, deleted = null) {
    const candidates = [];
    let unsafe = false;
    const baseline = parseUtcDatetime(baselineAt);
    for (const [code, invite] of Object.entries(after)) {
        const old = own(before, code);
        let delta;
        if (old === undefined) {
            const created = parseUtcDatetime(invite.created_at);
            if (invite.uses && (baseline === null || created === null || created < baseline)) unsafe = true;
            delta = invite.uses;
        } else {
            delta = invite.uses - old.uses;
            if (delta < 0) unsafe = true;
        }
        if (delta > 0) {
            const candidate = { ...invite, delta, source: code === '__vanity__' ? 'vanity' : 'invite' };
            if (!candidate.inviter_id && old?.inviter_id) {
                candidate.inviter_id = old.inviter_id;
                candidate.inviter_roles = old.inviter_roles ?? [];
            }
            candidates.push(candidate);
        }
    }
    // Discord sends the same delete event when a link runs out of uses and when someone deletes it. Only a manual
    // deletion writes an invite audit entry, which also holds the link's final use count.
    const exhausted = [];
    let awaitingAudit = false;
    for (const [code, invite] of Object.entries(before)) {
        const removed = own(deleted ?? {}, code);
        if (Object.hasOwn(after, code) || removed === undefined) continue;
        const created = parseUtcDatetime(invite.created_at);
        const deletion = parseUtcDatetime(removed.at);
        const expires = created && invite.max_age ? created.getTime() + invite.max_age * 1000 : null;
        if (deletion === null || (expires !== null && expires <= deletion.getTime())) continue;
        const remaining = invite.max_uses ? invite.max_uses - invite.uses : 0;
        if (removed.removal === null) {
            awaitingAudit = true;
        } else if (removed.removal === 'manual' && removed.uses !== null && removed.uses !== undefined) {
            const delta = removed.uses - invite.uses;
            if (delta < 0) unsafe = true;
            else if (delta) {
                candidates.push({ ...invite, uses: removed.uses, delta, source: 'invite', removal: 'manual',
                    deleted_by: removed.actor_id ?? null });
            }
        } else if (removed.removal === 'automatic' && remaining > 0) {
            candidates.push({ ...invite, uses: invite.max_uses, delta: remaining, source: 'invite', removal: 'automatic' });
        } else if (remaining === 1) {
            exhausted.push({ ...invite, delta: 1, removal: removed.detail || removed.removal });
        }
    }
    const evidence = { candidates, join_count: records.length, baseline_at: baselineAt ?? null, method: 'usage_delta' };
    if (awaitingAudit) {
        evidence.awaiting_audit_log = true;
        return ['pending', evidence];
    }
    const total = candidates.reduce((sum, invite) => sum + invite.delta, 0);
    if (!unsafe && total === records.length && total) {
        if (exhausted.length) {
            evidence.possible_exhausted = exhausted;
            return ['pending', evidence];
        }
        const owners = new Set(candidates.map(invite => invite.inviter_id ?? null));
        if (candidates.length === 1) {
            const result = candidates[0].inviter_id ? 'matched' : candidates[0].source === 'vanity' ? 'vanity' : 'owner_unknown';
            return [result, evidence];
        }
        if (owners.size === 1 && !owners.has(null)) return ['owner_matched', evidence];
        return ['ambiguous', evidence];
    }
    if (!unsafe && total === 0 && records.length === 1 && exhausted.length === 1) {
        Object.assign(evidence, { candidates: exhausted, method: 'possible_exhaustion' });
        return ['inferred', evidence];
    }
    return ['pending', evidence];
}

function componentStates(components) {
    const states = [];
    for (const component of components ?? []) {
        const data = component?.data ?? {};
        const customId = component?.customId ?? component?.custom_id ?? data.custom_id;
        if (customId) states.push([customId, Boolean(component?.disabled ?? data.disabled)]);
        states.push(...componentStates(component?.components ?? data.components));
    }
    return states;
}

function comparableEmbed(embed) {
    const data = structuredClone(embedData(embed));
    for (const key of ['timestamp', 'type', 'content_scan_version']) delete data[key];
    if (data.footer) delete data.footer.proxy_icon_url;
    if (Array.isArray(data.fields)) {
        data.fields = data.fields.map(field => ({ name: field.name, value: field.value, inline: Boolean(field.inline) }));
    }
    return data;
}

function alertMessageMatches(message, content, embed, customId, disabled = false) {
    if ((message.content || '') !== (content || '')) return false;
    if (!isDeepStrictEqual(componentStates(message.components), [[customId, disabled]])) return false;
    if ((message.embeds?.length ?? 0) !== 1) return false;
    return isDeepStrictEqual(comparableEmbed(message.embeds[0]), comparableEmbed(embed));
}

// discord.js keeps every member in the cache once the list was requested, so the cache size shows a complete list.
function membersLoaded(guild) {
    return (guild?.members?.cache?.size ?? 0) >= (guild?.memberCount ?? 0);
}

function auditChange(entry, key) {
    return (entry?.changes ?? []).find(change => change.key === key)?.old;
}

function auditTime(entry) {
    if (entry?.createdAt instanceof Date) return entry.createdAt.getTime();
    return Number.isFinite(entry?.createdTimestamp) ? entry.createdTimestamp : null;
}

function bisectLeft(values, target) {
    let low = 0, high = values.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (values[middle] < target) low = middle + 1;
        else high = middle;
    }
    return low;
}

function bisectRight(values, target) {
    let low = 0, high = values.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (values[middle] <= target) low = middle + 1;
        else high = middle;
    }
    return low;
}

function titleCase(value) {
    const word = String(value ?? '');
    return word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : word;
}

function errorLabel(error) {
    return `${error?.name || 'Error'}: ${error?.message || 'request timed out'}`;
}

// Board checks keep a registration when Discord cannot confirm it; anything else is a fault in the code.
function expectedBoardFailure(error) {
    return error instanceof InviteError || isDiscordApiError(error) || error?.name === 'TimeoutError'
        || typeof error?.code === 'string' || Number.isInteger(error?.status);
}

class InviteTracker {
    constructor({ client, guildId, alertChannelId = '', alertUserId = '', store = null, storeFactory = null,
        consoleObject = console, now = () => Date.now(), monotonic = () => performance.now(), alertPacer = null,
        alertEditDelayMs = LOG_CHANNEL_EDIT_DELAY_MS, alertSameMessageEditDelayMs = LOG_CHANNEL_SAME_MESSAGE_EDIT_DELAY_MS,
        resolutionMs = RESOLUTION_MS, auditLogGraceMs = AUDIT_LOG_GRACE_MS } = {}) {
        this.client = client;
        this.guildId = String(guildId ?? '');
        this.alertChannelId = String(alertChannelId ?? '');
        this.alertUserId = String(alertUserId ?? '');
        this.store = store;
        this.storeFactory = storeFactory;
        this.console = consoleObject;
        this.now = now;
        this.monotonic = monotonic;
        this.alertPacer = alertPacer ?? new DiscordEditPacer({
            routeDelayMs: alertEditDelayMs, sameMessageDelayMs: alertSameMessageEditDelayMs
        });
        this.resolutionMs = resolutionMs;
        this.auditLogGraceMs = auditLogGraceMs;
        this.controller = new AbortController();
        this.data = emptyState();
        this.lock = new AsyncLock();
        this.queue = [];
        this.ready = false;
        this.initialized = false;
        this.stopped = false;
        this.loopPromise = null;
        this.stopPromise = null;
        this.cacheError = null;
        this.needBaseline = true;
        this.generation = 0;
        this.gatewaySuspended = false;
        // Monotonic times; null means not yet in this session, so the first step fetches and evaluates at once.
        this.lastFetch = null;
        this.lastEvaluation = null;
        this.snapshotRetryAt = 0;
        this.failures = new Map();
        this.deleted = {};
        this.retryAlertAt = new Map();
        this.alertsRetryAt = 0;
        this.recheckRetryAt = 0;
        // Increases whenever invite data is saved, so boards are redrawn only after something they show changed.
        this.revision = 0;
        this.boardLock = new AsyncLock();
        // Per live board, keyed by publication ID: confirmed message, last existence check, next allowed update,
        // data revision last drawn and the latest problem shown in /invites config.
        this.boardVerified = new Set();
        this.boardChecked = new Map();
        this.boardRetry = new Map();
        this.boardRendered = new Map();
        this.boardManualRefresh = new Map();
        this.boardErrors = new Map();
        this.loopFailures = new FailureStreak();
    }

    isoNow() {
        return new Date(this.now()).toISOString();
    }

    guild() {
        return this.client?.guilds?.cache?.get?.(this.guildId) ?? null;
    }

    async channel(channelId) {
        return this.client.channels.cache.get(String(channelId)) ?? await this.client.channels.fetch(String(channelId));
    }

    requestBaseline() {
        this.needBaseline = true;
        this.generation += 1;
        this.snapshotRetryAt = 0;
        this.boardChecked.clear();
        this.boardRetry.clear();
    }

    gatewayDisconnected() {
        this.gatewaySuspended = true;
        this.generation += 1;
    }

    gatewayReady() {
        this.gatewaySuspended = false;
        this.requestBaseline();
    }

    gatewayResumed() {
        this.gatewaySuspended = false;
        this.lastFetch = null;
        this.snapshotRetryAt = 0;
        this.boardChecked.clear();
        this.boardRetry.clear();
    }

    // Retried Discord reads stay in the console; the /invites config panel shows the latest problem.
    recordFailure(operation, error, retained, { initialDelay = 30 } = {}) {
        const failures = (this.failures.get(operation) ?? 0) + 1;
        this.failures.set(operation, failures);
        const delay = Math.min(300, initialDelay * 2 ** Math.min(failures - 1, 4));
        const transient = temporaryFailure(error);
        const message = `[CC LOG] ${operation} ${transient ? 'temporarily unavailable' : 'failed'} (${failures} consecutive `
            + `failure(s)). ${retained} Retrying in ${delay} seconds: ${errorLabel(error)}`;
        if (transient) this.console.log(message);
        else this.console.log(message, error);
        return delay;
    }

    recordRecovery(operation) {
        const failures = this.failures.get(operation) ?? 0;
        this.failures.delete(operation);
        if (failures) this.console.log(`[CC LOG] ${operation} recovered after ${failures} failed attempt(s).`);
    }

    enqueue(kind, payload) {
        if (!this.stopped) this.queue.push([kind, payload, this.isoNow()]);
    }

    drain() {
        const events = this.queue;
        this.queue = [];
        return events;
    }

    // Loads saved invite data. A failure leaves invite tracking unavailable without stopping the bot.
    async restore() {
        if (this.initialized || this.stopped) return;
        try {
            this.store ??= this.storeFactory();
            this.data = await this.store.load();
            trackerSettings(this.data.settings);
            this.initialized = true;
            this.ready = true;
        } catch (error) {
            if (isShutdownError(error) || this.stopped) return;
            this.console.error('[CC LOG] Invite tracking could not initialize. Existing state has been preserved.', error);
        }
    }

    start() {
        if (this.stopped || this.loopPromise || !this.initialized) return;
        this.loopPromise = this.run();
    }

    async run() {
        while (!this.stopped) {
            try {
                await this.step();
                await this.sendAlerts();
                await this.refreshLeaderboard();
                this.loopFailures.succeed('check', '[CC LOG] Invite tracking checks recovered');
            } catch (error) {
                if (this.stopped) break;
                this.loopFailures.fail('check', '[CC LOG] Invite tracking check failed; durable records will retry.', error);
            }
            try {
                await abortableDelay(LOOP_DELAY_MS, this.controller.signal);
            } catch {
                break;
            }
        }
    }

    stop() {
        if (this.stopPromise) return this.stopPromise;
        this.stopped = true;
        this.controller.abort();
        this.stopPromise = (async () => {
            await this.loopPromise?.catch(() => {});
            this.ready = false;
            if (!this.store) return;
            try {
                if (this.initialized) await this.lock.run(() => this.persist());
            } finally {
                await this.store.close?.();
            }
        })();
        return this.stopPromise;
    }

    async persist({ bookkeeping = false } = {}) {
        // Saves that only record message delivery progress do not change what live boards show.
        if (!bookkeeping) this.revision += 1;
        recordCreditChanges(this.data, this.isoNow());
        const complete = this.data.history_complete;
        this.data = await this.store.save(structuredClone(this.data));
        if (!complete && this.data.history_complete) this.requestBaseline();
    }

    async read() {
        if (!this.ready) throw new InviteError('Invite tracking is initializing or unavailable. Check the runtime log and try again.');
        return this.lock.run(() => structuredClone(this.data));
    }

    async fetchSnapshot(guild) {
        if (!guild.members?.me?.permissions?.has?.(PermissionFlagsBits.ManageGuild)) {
            throw new InviteError('Manage Server is required to read invite-use counts.');
        }
        return withDeadline(20_000, async () => {
            const invites = await guild.invites.fetch({ cache: false });
            const snapshot = {};
            for (const invite of invites.values()) snapshot[invite.code] = inviteSnapshot(invite, guild);
            if (guild.vanityURLCode) {
                const vanity = await guild.fetchVanityData();
                if (vanity) {
                    snapshot.__vanity__ = { code: vanity.code, uses: vanity.uses ?? 0, inviter_id: null, inviter_roles: [],
                        created_at: null };
                }
            }
            return snapshot;
        });
    }

    // Audit log entries after a moment, oldest first, as many pages as needed when `limit` is null.
    async auditEntries(guild, type, afterMs, limit = null) {
        const entries = [];
        let after = snowflakeAt(afterMs);
        for (;;) {
            const page = await guild.fetchAuditLogs({ type, limit: 100, after });
            const values = sortedById(page?.entries?.values?.() ?? []);
            entries.push(...values);
            if (limit !== null && entries.length >= limit) return entries.slice(0, limit);
            if (values.length < 100) return entries;
            after = values.at(-1).id;
        }
    }

    async classifyDeletions(guild, after) {
        const unchecked = Object.entries(this.deleted).filter(([code, info]) => info.removal === null
            && Object.hasOwn(this.data.snapshot, code) && !Object.hasOwn(after, code));
        if (!unchecked.length) return;
        const deletedAt = unchecked.map(([, info]) => parseUtcDatetime(info.at).getTime());
        if (deletedAt.some(at => this.now() - at < this.auditLogGraceMs)) return;
        const codes = new Set(unchecked.map(([code]) => code));
        const entries = new Map();
        try {
            if (!guild.members?.me?.permissions?.has?.(PermissionFlagsBits.ViewAuditLog)) {
                throw new InviteError('View Audit Log is required to confirm why invite links were removed.');
            }
            const found = await withDeadline(15_000, () => this.auditEntries(guild, AuditLogEvent.InviteDelete,
                Math.min(...deletedAt) - 5 * 60_000, 100));
            for (const entry of found) {
                const code = auditChange(entry, 'code');
                if (codes.has(code)) entries.set(code, entry);
            }
        } catch (error) {
            if (isShutdownError(error)) throw error;
            const message = '[CC LOG] Invite deletion audit unavailable; possible inviters from removed links need staff '
                + `confirmation: ${errorLabel(error)}`;
            if (temporaryFailure(error) || error instanceof InviteError) this.console.log(message);
            else this.console.log(message, error);
            for (const [, info] of unchecked) Object.assign(info, { removal: 'unknown', detail: 'audit_unavailable' });
            return;
        }
        for (const [code, info] of unchecked) {
            const entry = entries.get(code);
            if (entry !== undefined) {
                Object.assign(info, { removal: 'manual', uses: auditChange(entry, 'uses') ?? null,
                    actor_id: entry.executorId ? String(entry.executorId) : null });
            } else if (info.channel_id && !guild.channels?.cache?.get?.(info.channel_id)) {
                // Deleting a channel removes its invites without writing invite audit entries.
                Object.assign(info, { removal: 'unknown', detail: 'channel_deleted' });
            } else {
                info.removal = 'automatic';
            }
        }
    }

    // Settles joins held as a possible inviter once the audit log shows why their link disappeared.
    // Returns whether any join record changed.
    async recheckPossibleInviters(guild) {
        if (this.monotonic() < this.recheckRetryAt) return false;
        const now = this.now();
        // A held join whose link was already found in the audit log, or whose channel was deleted, cannot be settled
        // by reading the audit log again.
        const settled = new Set(['manual', 'channel_deleted']);
        const held = Object.values(this.data.sessions).filter(record => record.attribution === 'inferred'
            && record.invite_code && !Object.hasOwn(record.evidence ?? {}, 'audit_recheck')
            && !(record.evidence?.candidates ?? []).some(item => settled.has(item.removal))
            && !DECIDED.has(record.review?.decision));
        if (!held.length) return false;
        const cutoff = now - (AUDIT_LOG_RETENTION_DAYS - 1) * 86_400_000;
        const recent = [];
        for (const record of held) {
            if (parseUtcDatetime(record.joined_at).getTime() >= cutoff) recent.push(record);
            else (record.evidence ??= {}).audit_recheck = { at: new Date(now).toISOString(), result: 'expired' };
        }
        if (!recent.length) return true;
        const earliest = Math.min(...recent.map(record => parseUtcDatetime(record.joined_at).getTime())) - 3_600_000;
        const deletions = new Map();
        const channelDeletions = [];
        try {
            if (!guild.members?.me?.permissions?.has?.(PermissionFlagsBits.ViewAuditLog)) {
                throw new InviteError('View Audit Log is required to re-check possible inviters.');
            }
            await withDeadline(30_000, async deadline => {
                for (const entry of await this.auditEntries(guild, AuditLogEvent.InviteDelete, earliest)) {
                    const code = auditChange(entry, 'code');
                    if (code) deletions.set(code, entry);
                }
                deadline.check();
                for (const entry of await this.auditEntries(guild, AuditLogEvent.ChannelDelete, earliest)) {
                    const at = auditTime(entry);
                    if (at !== null) channelDeletions.push(at);
                }
            });
        } catch (error) {
            if (isShutdownError(error)) throw error;
            this.recheckRetryAt = this.monotonic() + RECHECK_RETRY_MS;
            const message = '[CC LOG] Possible inviters could not be re-checked in the audit log; retrying in '
                + `${RECHECK_RETRY_MS / 1000} seconds: ${errorLabel(error)}`;
            if (temporaryFailure(error) || error instanceof InviteError) this.console.log(message);
            else this.console.log(message, error);
            return recent.length < held.length;
        }
        for (const record of recent) {
            const joined = parseUtcDatetime(record.joined_at).getTime();
            const evidence = record.evidence ??= {};
            const candidate = (evidence.candidates ?? []).find(item => item.code === record.invite_code) ?? {};
            const entry = deletions.get(record.invite_code);
            const check = { at: new Date(now).toISOString() };
            if (entry !== undefined) {
                const finalUses = auditChange(entry, 'uses');
                check.deleted_by = entry.executorId ? String(entry.executorId) : null;
                if (finalUses === null || finalUses === undefined || !Object.hasOwn(candidate, 'uses')) {
                    check.result = 'unconfirmed';
                } else if (finalUses > candidate.uses) {
                    check.result = 'used_then_deleted';
                    record.attribution = 'matched';
                } else {
                    check.result = 'deleted_unused';
                    Object.assign(record, { attribution: 'unknown', inviter_id: null, invite_code: null, inviter_roles: [] });
                }
            } else if (channelDeletions.some(deleted => Math.abs(deleted - joined) <= 600_000)) {
                // Deleting a channel removes its invites without writing invite audit entries.
                check.result = 'unconfirmed';
            } else {
                check.result = 'automatic';
                record.attribution = 'matched';
            }
            evidence.audit_recheck = check;
        }
        return true;
    }

    join(member, observed) {
        const key = String(member.id);
        const existing = own(this.data.members, key) ?? {};
        const joined = parseUtcDatetime(memberJoinedAt(member)) ?? parseUtcDatetime(observed);
        const recordId = `j${member.id}-${joined.getTime() * 1000}`;
        if (Object.hasOwn(this.data.sessions, recordId)) return;
        if (existing.present && !existing.current_session) return;
        const previous = own(this.data.sessions, existing.current_session);
        if (previous && sameJoinTime(previous.joined_at, joined)) {
            if (!existing.present) {
                // Discord still lists the member under the recorded join, so the recorded departure was wrong.
                existing.present = true;
                previous.left_at = null;
                delete previous.departure_reconciled;
            }
            return;
        }
        if (existing.present && previous) previous.left_at = previous.left_at || observed;
        const settings = trackerSettings(this.data.settings);
        const created = memberCreatedAt(member);
        const bot = Boolean(memberUser(member)?.bot);
        const record = {
            id: recordId, member_id: key, username: String(memberUser(member)?.username ?? ''),
            joined_at: joined.toISOString(), observed_at: observed,
            created_at: created ? created.toISOString() : null, left_at: null,
            bot, spammer: hasUserFlag(member, UserFlags.Spammer),
            quarantined_username: hasMemberFlag(member, GuildMemberFlags.AutomodQuarantinedUsernameOrGuildNickname),
            custom_avatar: Boolean(memberUser(member)?.avatar || member.avatar),
            screening_pending: Boolean(member.pending),
            did_rejoin: !isEmpty(existing) || hasMemberFlag(member, GuildMemberFlags.DidRejoin),
            attribution: bot ? 'bot' : 'pending', inviter_id: null,
            invite_code: null, inviter_roles: [], evidence: {},
            score: 0, reasons: [], review_history: [], risk_settings: settings
        };
        this.data.sessions[recordId] = record;
        this.data.members[key] = { ...existing, present: true, current_session: recordId,
            first_seen_at: existing.first_seen_at ?? observed };
        if (isEmpty(existing) && !record.did_rejoin && !bot) this.data.members[key].referral_id = recordId;
    }

    applyEvents(events, guild) {
        for (const [kind, payload, observed] of events) {
            recordCreditChanges(this.data, observed);
            if (kind === 'join') {
                this.join(payload, observed);
            } else if (kind === 'leave') {
                const member = own(this.data.members, String(payload));
                if (member) {
                    member.present = false;
                    const current = own(this.data.sessions, member.current_session);
                    if (current && (current.left_at ?? null) === null) current.left_at = observed;
                }
            } else if (kind === 'update') {
                const member = own(this.data.members, String(payload.id)) ?? {};
                const current = own(this.data.sessions, member.current_session);
                if (current) {
                    current.screening_pending = Boolean(payload.pending);
                    current.spammer = current.spammer || hasUserFlag(payload, UserFlags.Spammer);
                    current.quarantined_username = current.quarantined_username
                        || hasMemberFlag(payload, GuildMemberFlags.AutomodQuarantinedUsernameOrGuildNickname);
                }
            } else if (kind === 'create') {
                // Late create events always report zero uses; never overwrite a fetched counter.
                if (!Object.hasOwn(this.data.snapshot, payload.code)) this.data.snapshot[payload.code] = inviteSnapshot(payload, guild);
            } else if (kind === 'delete') {
                const channelId = payload.channelId ?? payload.channel?.id ?? null;
                this.deleted[payload.code] = { at: observed, removal: null, channel_id: channelId ? String(channelId) : null };
            }
            recordCreditChanges(this.data, observed);
        }
    }

    pendingRecords() {
        return Object.values(this.data.sessions).filter(record => record.attribution === 'pending');
    }

    baselineMembers(guild, stamp) {
        const members = [...guild.members.cache.values()];
        const present = new Set(members.map(member => String(member.id)));
        for (const [key, member] of Object.entries(this.data.members)) {
            if (member.present && !present.has(key)) {
                member.present = false;
                const record = own(this.data.sessions, member.current_session);
                if (record && !record.left_at) {
                    record.left_at = stamp;
                    record.departure_reconciled = true;
                }
            }
        }
        const countedAt = parseUtcDatetime(this.data.snapshot_at);
        for (const member of members) {
            const key = String(member.id);
            const existing = own(this.data.members, key);
            if (existing === undefined && countedAt && parseUtcDatetime(memberJoinedAt(member)) > countedAt) {
                // Joined after the last saved invite counts, while no join event arrived.
                this.join(member, stamp);
            } else if (existing === undefined) {
                this.data.members[key] = { present: true, baseline: true, first_seen_at: stamp };
            } else if (!existing.present) {
                this.join(member, stamp);
            } else {
                const current = own(this.data.sessions, existing.current_session);
                // Member lists give join times only to the millisecond, so members who joined while the bot was
                // running are matched to within a second.
                const joined = memberJoinedAt(member);
                if (current && joined && !sameJoinTime(current.joined_at, joined)) this.join(member, stamp);
                if (current) {
                    current.screening_pending = Boolean(member.pending);
                    current.spammer = current.spammer || hasUserFlag(member, UserFlags.Spammer);
                }
            }
            delete this.data.members[key].pending_reconciliation;
        }
        this.data.baseline_at = this.data.baseline_at || stamp;
    }

    async step() {
        const guild = this.guild();
        if (!guild) return;
        await this.lock.run(async () => {
            const events = this.drain();
            this.applyEvents(events, guild);
            let pending = this.pendingRecords();
            const shouldFetch = this.needBaseline || pending.length > 0 || this.lastFetch === null
                || this.monotonic() - this.lastFetch >= SNAPSHOT_SAFETY_MS;
            const fetching = shouldFetch && !this.gatewaySuspended && this.monotonic() >= this.snapshotRetryAt;
            if (fetching) {
                const generation = this.generation;
                try {
                    if (this.needBaseline && !membersLoaded(guild)) await withDeadline(30_000, () => guild.members.fetch());
                    const snapshot = await this.fetchSnapshot(guild);
                    if (this.gatewaySuspended || generation !== this.generation) {
                        // A disconnect can interrupt event replay while the REST request is still in flight.
                        await this.persist();
                        return;
                    }
                    const stamp = this.isoNow();
                    this.lastFetch = this.monotonic();
                    // Join events can arrive during the REST request; include them before matching.
                    this.applyEvents(this.drain(), guild);
                    pending = this.pendingRecords();
                    if (this.needBaseline) {
                        this.baselineMembers(guild, stamp);
                        const missed = this.pendingRecords();
                        // Staff see the links that were used meanwhile, but unnoticed joins and departures can hide the right one.
                        const candidates = this.data.snapshot_at
                            ? attributeJoins(this.data.snapshot, snapshot, missed, this.data.snapshot_at)[1].candidates : [];
                        for (const record of missed) {
                            record.attribution = 'unavailable';
                            record.evidence = { reason_code: 'startup_gap', candidates: structuredClone(candidates),
                                reason: 'The bot restarted or reconnected before the invite could be matched.' };
                        }
                        if (missed.length) {
                            this.console.log(`[CC LOG] Invite tracking: ${missed.length} join(s) without an event have an unknown inviter; `
                                + '/invites review shows the possible links.');
                        }
                        this.needBaseline = false;
                        this.data.snapshot = snapshot;
                        this.data.snapshot_at = stamp;
                        this.deleted = {};
                    } else {
                        if (pending.length) await this.classifyDeletions(guild, snapshot);
                        const [result, evidence] = attributeJoins(this.data.snapshot, snapshot, pending,
                            this.data.snapshot_at, this.deleted);
                        // The audit check always settles once its grace period passes, so this wait cannot hold a
                        // join indefinitely.
                        const expired = !evidence.awaiting_audit_log && pending.some(record =>
                            parseUtcDatetime(stamp) - parseUtcDatetime(record.observed_at) >= this.resolutionMs);
                        if (result !== 'pending' || expired || !pending.length) {
                            for (const record of pending) {
                                record.attribution = result !== 'pending' ? result
                                    : evidence.candidates.length ? 'ambiguous' : 'unknown';
                                record.evidence = { ...structuredClone(evidence), observed_until: stamp };
                                if (CREDITED_RESULTS.has(result)) {
                                    const candidate = evidence.candidates[0];
                                    record.inviter_id = candidate.inviter_id ?? null;
                                    record.invite_code = result !== 'owner_matched' ? candidate.code : null;
                                    record.inviter_roles = [...new Set(evidence.candidates
                                        .flatMap(item => item.inviter_roles ?? []))].sort();
                                }
                            }
                            this.data.snapshot = snapshot;
                            this.data.snapshot_at = stamp;
                            this.deleted = {};
                        }
                    }
                    this.cacheError = null;
                    this.snapshotRetryAt = 0;
                    this.recordRecovery('Invite snapshot');
                } catch (error) {
                    if (isShutdownError(error)) throw error;
                    if (this.gatewaySuspended || generation !== this.generation) {
                        await this.persist();
                        return;
                    }
                    this.cacheError = temporaryFailure(error)
                        ? 'Discord could not read invite counts. Tracking will retry automatically.'
                        : 'Invite snapshot unavailable; check Manage Server and the runtime log.';
                    const delay = this.recordFailure('Invite snapshot', error,
                        'Join records are retained; attribution will rebaseline.');
                    this.snapshotRetryAt = this.monotonic() + delay * 1000;
                    this.needBaseline = true;
                }
            }
            const rechecked = await this.recheckPossibleInviters(guild);
            const evaluationDue = this.lastEvaluation === null || this.monotonic() - this.lastEvaluation >= EVALUATION_MS;
            if (!(events.length || fetching || pending.length || rechecked || evaluationDue)) return;
            this.lastEvaluation = this.monotonic();
            if (this.cacheError) {
                for (const record of this.pendingRecords()) {
                    record.attribution = 'unavailable';
                    record.evidence = { reason: this.cacheError };
                }
            }
            this.evaluate();
            const unknown = Object.values(this.data.sessions)
                .filter(record => UNRESOLVED_ATTRIBUTIONS.has(record.attribution) && !record.source_logged);
            if (unknown.length) {
                const caseId = `u${minString(unknown.map(record => record.id)).slice(1)}`;
                this.incident(caseId, 'attribution', unknown,
                    ['The inviter could not be confirmed for these joins. Missing invite information is not evidence of fraud.'], 0);
                for (const record of unknown) record.source_logged = true;
            }
            await this.persist();
        });
    }

    incident(incidentId, kind, records, reasons, score) {
        if (!records.length) return;
        const old = own(this.data.incidents, incidentId) ?? {};
        const content = { kind, records: records.map(record => record.id).sort(), reasons,
            severity: kind === 'attribution' ? 'info' : severity(score) };
        const changed = Object.entries(content).some(([key, value]) => !isDeepStrictEqual(old[key], value));
        if (!isEmpty(old) && !changed && old.status !== 'cleared') return;
        let status = old.status ?? 'open';
        const known = new Set(old.records ?? []);
        if (status === 'cleared' || content.records.some(id => !known.has(id))) status = 'open';
        if (kind === 'attribution' && status === 'open' && !records.some(record =>
            record.attribution === 'inferred' && !DECIDED.has(record.review?.decision))) {
            status = 'informational';
        }
        this.data.incidents[incidentId] = {
            ...old, ...content, id: incidentId, created_at: old.created_at ?? this.isoNow(),
            updated_at: this.isoNow(), status, version: (old.version ?? 0) + 1, delivered_version: old.delivered_version ?? 0
        };
    }

    evaluate() {
        const settings = trackerSettings(this.data.settings);
        // With risk detection off, joins are not scored and no risk cases open; existing cases stay for staff.
        if (settings.detection_enabled) this.evaluateRisk(settings, this.now());
        for (const caseRecord of Object.values(this.data.incidents)) {
            if (caseRecord.status !== 'open') continue;
            const caseRecords = caseRecord.records.map(key => this.data.sessions[key]);
            if (caseRecord.kind === 'member' && !caseRecords.some(record =>
                (record.score ?? 0) >= REVIEW_THRESHOLD && !DECIDED.has(record.review?.decision))) {
                caseRecord.status = 'cleared';
            } else if (caseRecord.kind === 'attribution' && !incidentRequiresReview(this.data, caseRecord)) {
                caseRecord.status = 'informational';
            } else {
                continue;
            }
            caseRecord.version += 1;
            caseRecord.updated_at = this.isoNow();
        }
    }

    evaluateRisk(settings, now) {
        const secondsAgo = value => (now - parseUtcDatetime(value).getTime()) / 1000;
        const within = (value, seconds) => {
            const age = secondsAgo(value);
            return age >= 0 && age <= seconds;
        };
        const records = Object.values(this.data.sessions).filter(record => !record.bot);
        const recent = records.filter(record => within(record.joined_at, settings.burst_seconds));
        const grouped = new Set();
        let groups = [['server', recent]];
        if (!cohortRisk(recent, settings).length) {
            const owners = [...new Set(recent.filter(record => record.inviter_id
                && CONFIRMED_ATTRIBUTIONS.has(record.attribution)).map(record => record.inviter_id))].sort();
            groups = owners.map(owner => [owner, recent.filter(record => record.inviter_id === owner)]);
        }
        for (const [scope, cohortRecords] of groups) {
            const groupReasons = cohortRisk(cohortRecords, settings);
            if (!groupReasons.length) continue;
            const groupIds = new Set(cohortRecords.map(record => record.id));
            for (const id of groupIds) grouped.add(id);
            const active = Object.values(this.data.incidents).reverse().find(incident => incident.kind === 'cohort'
                && incident.status === 'open' && (incident.scope ?? 'server') === scope
                && (now - parseUtcDatetime(incident.updated_at).getTime()) / 1000 < 600);
            const incidentId = active ? active.id : `c${scope}-${minString(groupIds).slice(1)}`;
            const combined = new Set([...(active ? active.records : []), ...groupIds]);
            const cohort = [...combined].map(key => this.data.sessions[key]);
            if (cohortRecords.some(record => !DECIDED.has(record.review?.decision))) {
                this.incident(incidentId, 'cohort', cohort, groupReasons, 60);
                this.data.incidents[incidentId].scope = scope;
            }
            const similarNames = usernameCluster(cohortRecords);
            for (const record of cohortRecords) {
                record.cohort_reasons = groupReasons;
                record.similar_names = similarNames;
            }
        }
        const joinsByMember = new Map();
        for (const record of records) {
            const list = joinsByMember.get(record.member_id) ?? [];
            list.push(parseUtcDatetime(record.joined_at).getTime() / 1000);
            joinsByMember.set(record.member_id, list);
        }
        for (const list of joinsByMember.values()) list.sort((a, b) => a - b);
        for (const record of records) {
            let [score, reasons] = individualRisk(record, record.risk_settings ?? settings);
            if (record.cohort_reasons?.length) {
                score += 35;
                reasons.push(`+35: Joined a suspicious group. ${record.cohort_reasons.join(' ')}`);
            }
            if (record.similar_names) {
                score += 5;
                reasons.push('+5: At least four accounts in the joining group used similar names; weak supporting evidence.');
            }
            const timestamp = parseUtcDatetime(record.joined_at).getTime() / 1000;
            const timestamps = joinsByMember.get(record.member_id);
            if (bisectRight(timestamps, timestamp + 3600) - bisectLeft(timestamps, timestamp - 3600) >= 3) {
                score += 10;
                reasons.push('+10: The same account joined at least three times within an hour; rejoins alone do not require review.');
            }
            Object.assign(record, { score: Math.min(100, score), reasons });
            if (score >= REVIEW_THRESHOLD && !grouped.has(record.id) && !DECIDED.has(record.review?.decision)) {
                this.incident(`r${record.id.slice(1)}`, 'member', [record], reasons, score);
            }
        }
        const churn = records.filter(record => within(record.joined_at, 86400));
        const departed = churn.filter(record => {
            if (!record.left_at || record.departure_reconciled) return false;
            const stayed = (parseUtcDatetime(record.left_at) - parseUtcDatetime(record.joined_at)) / 1000;
            return stayed >= 0 && stayed <= 600;
        });
        if (churn.length >= 10 && departed.length * 100 >= 60 * churn.length) {
            // An undecided case takes up new joins, also after midnight, so the same joins are not reported twice.
            const churnIds = new Set(churn.map(record => record.id));
            const active = Object.values(this.data.incidents).reverse().find(caseRecord => caseRecord.kind === 'churn'
                && incidentRequiresReview(this.data, caseRecord) && caseRecord.records.some(id => churnIds.has(id)));
            const cases = [...new Set([...(active ? active.records : []), ...churnIds])].map(key => this.data.sessions[key]);
            this.incident(active ? active.id : `d${utcDateKey(now).replaceAll('-', '')}`, 'churn', cases,
                [`Rapid departures: ${departed.length} of ${churn.length} joins in the last day left within 10 minutes.`], 40);
        }
        const referrals = new Map();
        for (const record of records) {
            if (record.inviter_id && record.inviter_id !== record.member_id && CONFIRMED_ATTRIBUTIONS.has(record.attribution)
                && own(this.data.members, record.member_id)?.referral_id === record.id
                && within(record.joined_at, INVITER_PATTERN_SECONDS)) {
                const list = referrals.get(record.inviter_id) ?? [];
                list.push(record);
                referrals.set(record.inviter_id, list);
            }
        }
        const trusted = new Set(settings.trusted_inviters);
        for (const [inviterId, referred] of referrals) {
            if (trusted.has(inviterId)) continue;
            const [patternReasons, flagged] = inviterPattern(inviterId, referred, settings, now);
            const flaggedIds = new Set(flagged.map(record => record.id));
            if (!flaggedIds.size) continue;
            const active = Object.values(this.data.incidents).find(caseRecord => caseRecord.kind === 'inviter'
                && caseRecord.scope === inviterId && incidentRequiresReview(this.data, caseRecord));
            const known = new Set(active ? active.records : []);
            // An open flag changes only when it gains joins, so its alert is not edited as the periods slide.
            if ([...flaggedIds].every(id => known.has(id))) continue;
            const incidentId = active ? active.id : `i${inviterId}-${minString(flaggedIds).slice(1)}`;
            // The pattern adds no risk points, so these referrals keep counting while staff look at the flag.
            this.incident(incidentId, 'inviter', [...new Set([...known, ...flaggedIds])].map(key => this.data.sessions[key]),
                patternReasons, 0);
            this.data.incidents[incidentId].scope = inviterId;
        }
    }

    review(recordId, decision, reason, actorId, inviterId = null, { expectedRevision } = {}) {
        return this.lock.run(async () => {
            if (expectedRevision !== undefined && !isDeepStrictEqual(reviewRevision(this.data, recordId), expectedRevision)) {
                throw new ReviewConflict('This case or join changed after it was opened. Check the latest details and try again.');
            }
            const previous = this.data;
            this.data = structuredClone(previous);
            try {
                recordCreditChanges(this.data, this.isoNow());
                const record = own(this.data.sessions, recordId);
                const incident = own(this.data.incidents, recordId);
                const records = record ? [record] : incident ? incident.records.map(key => this.data.sessions[key]) : [];
                if (!records.length) throw new InviteError('Record not found. Run `/invites review` to choose a current case or join.');
                if (!['approve', 'exclude', 'correct'].includes(decision)) throw new InviteError('Select approve, exclude, or correct.');
                const trimmed = String(reason ?? '').trim();
                if (trimmed.length < 5 || trimmed.length > 500) throw new InviteError('Provide a review reason between 5 and 500 characters.');
                if (decision === 'correct') {
                    if (records.length !== 1 || !inviterId || records[0].bot) {
                        throw new InviteError('An attribution correction requires one non-bot join record and an inviter.');
                    }
                    const target = records[0];
                    const member = this.data.members[target.member_id];
                    const originalId = member.referral_id;
                    if (originalId && originalId !== target.id) throw new InviteError(`Correct the original referral record instead: ${originalId}`);
                    if (String(inviterId) === target.member_id) throw new InviteError('A member cannot receive referral credit for inviting themselves.');
                    member.referral_id = target.id;
                    member.baseline = false;
                }
                for (const target of records) {
                    const audit = { decision, reason: trimmed, actor_id: String(actorId), at: this.isoNow(),
                        previous_inviter_id: target.inviter_id ?? null, previous_attribution: target.attribution,
                        previous_invite_code: target.invite_code ?? null };
                    (target.review_history ??= []).push(audit);
                    if (decision === 'correct') {
                        Object.assign(target, { inviter_id: String(inviterId), invite_code: null, attribution: 'staff_corrected' });
                        target.inviter_roles = [...memberRoleIds(this.guild()?.members?.cache?.get?.(String(inviterId)))];
                    } else {
                        target.review = audit;
                    }
                }
                const affected = new Set(records.map(target => target.id));
                for (const caseRecord of Object.values(this.data.incidents)) {
                    if (!caseRecord.records.some(id => affected.has(id))) continue;
                    const caseRecords = caseRecord.records.map(key => this.data.sessions[key]);
                    const decisions = new Set(caseRecords.map(item => item.review?.decision ?? null));
                    if ([...decisions].every(item => DECIDED.has(item))) {
                        caseRecord.status = decisions.size === 1 ? [...decisions][0] : 'reviewed';
                    } else if (caseRecord.kind === 'attribution' && caseRecords.every(item =>
                        item.attribution === 'staff_corrected' || DECIDED.has(item.review?.decision))) {
                        caseRecord.status = 'corrected';
                    }
                    caseRecord.version += 1;
                    caseRecord.updated_at = this.isoNow();
                }
                await this.persist();
            } catch (error) {
                this.data = previous;
                throw error;
            }
        });
    }

    configure(changes, actorId) {
        return this.lock.run(() => this.configureLocked(changes, actorId));
    }

    async configureLocked(changes, actorId) {
        const current = trackerSettings(this.data.settings);
        const settings = trackerSettings({ ...current, ...changes });
        if (isDeepStrictEqual(settings, current)) return;
        const changed = Object.fromEntries(Object.entries(settings).filter(([key, value]) => !isDeepStrictEqual(value, current[key])));
        const previous = structuredClone(this.data.settings);
        this.data.settings = settings;
        const hadHistory = Object.hasOwn(this.data, 'configuration_history');
        const auditId = randomUUID().replaceAll('-', '');
        (this.data.configuration_history ??= {})[auditId] = { actor_id: String(actorId), at: this.isoNow(), changes: changed };
        try {
            await this.persist();
        } catch (error) {
            this.data.settings = previous;
            delete this.data.configuration_history[auditId];
            if (!hadHistory && !Object.keys(this.data.configuration_history).length) delete this.data.configuration_history;
            throw error;
        }
    }

    updateLeaderboardExclusions(key, addIds, removeIds, actorId) {
        if (!['excluded_members', 'excluded_roles'].includes(key)) {
            return Promise.reject(new InviteError('Select member or role leaderboard exclusions.'));
        }
        return this.updateIdList(key, addIds, removeIds, actorId);
    }

    updateTrustedInviters(addIds, removeIds, actorId) {
        return this.updateIdList('trusted_inviters', addIds, removeIds, actorId);
    }

    async updateIdList(key, addIds, removeIds, actorId) {
        const additions = new Set(trackerSettings({ [key]: [...addIds] })[key]);
        const removals = new Set(trackerSettings({ [key]: [...removeIds] })[key]);
        if ([...additions].some(id => removals.has(id))) throw new InviteError('An ID cannot be added and removed in the same update.');
        return this.lock.run(async () => {
            const current = new Set(trackerSettings(this.data.settings)[key]);
            const updated = new Set([...current, ...additions].filter(id => !removals.has(id)));
            if (!sameSet(updated, current)) await this.configureLocked({ [key]: [...updated].sort() }, actorId);
            return structuredClone(this.data);
        });
    }

    health() {
        if (!this.store) return 'Initializing';
        const backend = this.store.available ? '**MySQL connected** ✅' : this.store.useMysql ? 'JSON fallback' : 'JSON mode';
        const pending = this.store.pendingMysql ? ' · pending database synchronization' : '';
        const history = !this.data.history_complete ? ' · history incomplete' : '';
        return backend + pending + history;
    }

    alertContent() {
        return `${this.alertUserId ? `<@${this.alertUserId}> ` : ''}Invite activity requires staff review.`;
    }

    alertEmbed(incident) {
        const informational = incident.kind === 'attribution';
        const records = incident.records.map(key => this.data.sessions[key]);
        const rejoins = new Set(records.filter(record => {
            const original = own(this.data.members, record.member_id)?.referral_id;
            return record.did_rejoin || (original !== undefined && original !== null && original !== record.id);
        }).map(record => record.id));
        const inferred = informational && records.every(record => record.attribution === 'inferred');
        const ownerUnknown = informational && records.every(record => record.attribution === 'owner_unknown');
        const confirmed = informational && records.every(record => CONFIRMED_ATTRIBUTIONS.has(record.attribution));
        const pattern = incident.kind === 'inviter';
        const subject = records.length === 1 ? 'this member' : 'these members';
        let title, summary;
        if (informational && confirmed) {
            title = 'Inviter confirmed';
            summary = `The audit log later confirmed which invite link ${subject} used, so the link owner gets the credit.`;
        } else if (informational && rejoins.size === records.length) {
            title = inferred ? 'Confirm possible rejoin link' : 'Rejoin invite link unknown';
            summary = 'These members rejoined. The links used for their rejoins could not be confirmed.\n\n'
                + 'Rejoins do not add extra invites. Original referral owners and credit status are shown below.';
        } else if (informational) {
            title = inferred ? 'Confirm possible inviter' : ownerUnknown ? 'Invite creator unknown' : 'Inviter unknown';
            summary = `The bot could not confirm which invite link ${subject} used. Missing invite information is not a sign of fraud.`;
        } else if (incident.status === 'cleared') {
            [title, summary] = ['Invite review cleared', 'These joins no longer need a staff check.'];
        } else if (pattern) {
            title = 'Unusual referrals from one inviter';
            summary = "One inviter's recent referrals match a pattern that staff should check. The referrals still count.";
        } else {
            title = `Suspicious invite activity · ${titleCase(incident.severity)}`;
            summary = 'These joins look unusual and need a staff check.';
        }
        const embed = new EmbedBuilder().setTitle(title).setDescription(summary).setColor(INVITE_COLOR);
        const decision = own(CASE_DECISION_STYLES, incident.status);
        if (decision) {
            const [emoji, label, color] = decision;
            embed.setTitle(`${emoji} ${label}`).setColor(color).setDescription(`**${title}**\n${summary}`);
            const latest = latestAudit(records);
            if (latest) embed.addFields({ name: 'Decision', value: clip(auditText(latest), 600), inline: false });
        }
        let reasons;
        if (informational) {
            reasons = [...new Set(records.map(attributionExplanation))];
            if (records.some(record => record.evidence?.reason_code === 'startup_gap')) {
                reasons.push('Startup can process older joins. The dates below show when each member joined.');
            }
        } else {
            reasons = incident.reasons;
        }
        embed.addFields({ name: 'Reason', value: clip(reasons.join('\n'), 600) || 'No reason was recorded.', inline: false });
        incident.records.slice(0, 5).forEach((key, index) => {
            const record = this.data.sessions[key];
            const created = parseUtcDatetime(record.created_at);
            const owner = record.inviter_id ? `<@${record.inviter_id}>` : 'Unknown';
            const code = escapeMarkdown(record.invite_code || 'unknown / multiple');
            const flags = informational ? '' : record.spammer ? 'Discord spam flag present\n' : 'No Discord spam flag supplied\n';
            const member = own(this.data.members, record.member_id) ?? {};
            const original = own(this.data.sessions, member.referral_id) ?? {};
            const rejoin = rejoins.has(record.id);
            const referralOwner = original.inviter_id ? `<@${original.inviter_id}>` : 'Unknown';
            const referral = rejoin ? `Original referral: ${referralOwner} · ` : 'Referral: ';
            const joined = parseUtcDatetime(record.joined_at);
            const originalJoined = parseUtcDatetime(original.joined_at);
            const originalDate = rejoin && originalJoined ? `Original join: ${formatDt(originalJoined, 'f')}\n` : '';
            const value = `<@${record.member_id}> · account created ${created ? formatDt(created, 'f') : 'Unknown'}\n`
                + `${rejoin ? 'Rejoined' : 'Joined'}: ${formatDt(joined, 'f')}\n`
                + `${rejoin ? 'Rejoin link owner' : 'Link owner'}: ${owner} · code: ${clip(code, 100)}\n`
                + `${referral}${referralStatusText(this.data, member)}\n`
                + `${originalDate}${flags}Record: \`${key}\``;
            const name = `Member ${index + 1} of ${incident.records.length}${rejoin ? ' · Rejoin' : ''}`;
            embed.addFields({ name, value: clip(value, 600), inline: false });
        });
        if (incident.records.length > 5) {
            embed.addFields({ name: 'More members', value: !decision ? 'Select **Review** to see every join in this case.'
                : 'Open this case in `/invites review` to see every join.', inline: false });
        }
        if (informational && !confirmed) {
            const candidates = new Map();
            for (const record of records) for (const item of record.evidence?.candidates ?? []) candidates.set(item.code, item);
            if (candidates.size) {
                embed.addFields({ name: 'Candidate links (not confirmed)', value: clip([...candidates.values()].slice(0, 8)
                    .map(item => `${escapeMarkdown(item.code)}: +${item.delta} use(s), `
                        + (item.inviter_id ? `owner <@${item.inviter_id}>` : 'owner unknown')).join('\n'), 600), inline: false });
            }
        }
        let nextStep;
        if (decision) {
            nextStep = 'Staff already decided this case, so the **Review** button is turned off. To see the evidence '
                + `or change the decision, run \`/invites review\`, choose **All cases** and open case \`${incident.id}\`.`;
        } else if (incidentRequiresReview(this.data, incident)) {
            nextStep = informational ? 'Confirm the possible link owner before approving the join record. Select **Review** below.'
                : pattern ? 'These referrals still count. Select **Review** below to approve them or exclude any that are fake.'
                    : 'Staff review required. Select **Review** below to approve or exclude these joins.';
            if (informational && rejoins.size) nextStep += ' Rejoins retain their original referral owner and do not earn extra invite credit.';
        } else if (incident.status === 'cleared') {
            nextStep = 'These joins no longer meet the risk review threshold. Referral credit updates automatically '
                + 'when the inviter is known and other checks are complete.';
        } else if (informational && confirmed) {
            nextStep = 'No staff action is required.';
        } else if (informational) {
            nextStep = 'No staff action is required for this notice. ';
            if (rejoins.size) nextStep += 'Rejoins retain the original referral owner and do not earn extra invite credit. ';
            nextStep += 'If the original inviter is unknown, staff can correct the original referral '
                + 'with **Review** below using independent evidence.';
        } else {
            nextStep = 'Review recorded. Select **Review** to view the evidence and saved decisions.';
        }
        embed.addFields({ name: 'Next step', value: `${nextStep} Credit goes to the link owner, even if someone else `
            + 'shared the link. No one is punished automatically.', inline: false });
        embed.setFooter({ text: `Crow Control · Invite case ${incident.id}` });
        return brandEmbed(embed);
    }

    async sendAlerts() {
        if (this.monotonic() < this.alertsRetryAt) return;
        let maintenanceLeft = 1;
        const delivered = key => this.data.incidents[key].version <= this.data.incidents[key].delivered_version;
        const caseIds = Object.keys(this.data.incidents).sort((first, second) => Number(delivered(first)) - Number(delivered(second)));
        for (const incidentId of caseIds) {
            if (this.monotonic() < (this.retryAlertAt.get(incidentId) ?? 0)) continue;
            const prepared = await this.lock.run(async () => {
                const caseRecord = own(this.data.incidents, incidentId);
                if (!caseRecord) return null;
                const refreshLayout = Boolean(caseRecord.message_id) && (caseRecord.delivered_render_version ?? 0) < ALERT_RENDER_VERSION;
                if (caseRecord.version <= caseRecord.delivered_version) {
                    if (!refreshLayout || !maintenanceLeft) return null;
                    // Refresh old layouts gradually so startup can continue sampling invite counts.
                    maintenanceLeft -= 1;
                }
                // Once a cohort forms, its single summary replaces unsent individual alerts.
                const grouped = caseRecord.kind === 'member' && Object.values(this.data.incidents).some(other =>
                    other.kind === 'cohort' && caseRecord.records.every(id => other.records.includes(id)));
                if (grouped && !caseRecord.message_id) {
                    caseRecord.delivered_version = caseRecord.version;
                    await this.persist();
                    return null;
                }
                // Only a change to a case that needs a staff decision starts a new message. Information-only notices
                // and cases resolved before delivery stay in /invites review, and a layout refresh never re-posts an
                // alert whose message was deleted.
                const mayPost = caseRecord.version > caseRecord.delivered_version && incidentRequiresReview(this.data, caseRecord);
                if (!mayPost && !caseRecord.message_id && !caseRecord.delivery_started) {
                    caseRecord.delivered_version = caseRecord.version;
                    await this.persist();
                    return null;
                }
                const attempt = structuredClone(caseRecord);
                const embed = this.alertEmbed(caseRecord);
                if (mayPost) caseRecord.delivery_started = true;
                await this.persist();
                return { attempt, embed, mayPost };
            });
            if (!prepared) continue;
            let attempt = prepared.attempt;
            try {
                const message = await withDeadline(30_000, async deadline => {
                    const channel = await this.channel(this.alertChannelId);
                    deadline.check();
                    if (channelGuildId(channel) !== this.guildId) throw new InviteError('Invite alerts require a channel in the configured guild.');
                    let found = null;
                    if (attempt.message_id) {
                        try {
                            found = await channel.messages.fetch(attempt.message_id);
                        } catch (error) {
                            if (!isNotFound(error)) throw error;
                        }
                    } else if (attempt.delivery_started) {
                        const marker = `Invite case ${incidentId}`;
                        const history = await channel.messages.fetch({ limit: 100,
                            after: snowflakeAt(parseUtcDatetime(attempt.created_at).getTime()) });
                        found = sortedById(history.values()).find(candidate => candidate.author?.id === this.client.user?.id
                            && (candidate.embeds ?? []).some(item => String(embedData(item).footer?.text ?? '').includes(marker))) ?? null;
                    }
                    deadline.check();
                    if (found) {
                        const latestPayload = async () => {
                            const latest = await this.lock.run(() => {
                                attempt = structuredClone(this.data.incidents[incidentId]);
                                return { embed: this.alertEmbed(attempt), needsReview: incidentRequiresReview(this.data, attempt) };
                            });
                            const content = latest.needsReview ? this.alertContent() : null;
                            const decided = Object.hasOwn(CASE_DECISION_STYLES, attempt.status);
                            if (alertMessageMatches(found, content, latest.embed, CASE_REVIEW_PREFIX + incidentId, decided)) return null;
                            return { content, embeds: [latest.embed], components: caseReviewComponents(incidentId, { disabled: decided }),
                                allowedMentions: { parse: [] } };
                        };
                        await this.alertPacer.edit({ key: `${channel.id}:${found.id}`, load: async () => found,
                            payload: latestPayload, signal: this.controller.signal, isCurrent: () => !deadline.expired });
                    } else if (prepared.mayPost) {
                        found = await channel.send({ content: this.alertContent(), embeds: [prepared.embed],
                            components: caseReviewComponents(incidentId),
                            allowedMentions: { parse: [], users: this.alertUserId ? [this.alertUserId] : [] },
                            nonce: messageDeliveryNonce('invite-case', incidentId), enforceNonce: true });
                    }
                    return found;
                });
                await this.lock.run(async () => {
                    const caseRecord = this.data.incidents[incidentId];
                    if (message) caseRecord.message_id = String(message.id);
                    caseRecord.delivered_version = attempt.version;
                    caseRecord.delivered_render_version = ALERT_RENDER_VERSION;
                    await this.persist({ bookkeeping: true });
                });
                this.retryAlertAt.delete(incidentId);
                this.alertsRetryAt = 0;
                this.recordRecovery('Invite alert delivery');
            } catch (error) {
                if (isShutdownError(error)) throw error;
                if (temporaryFailure(error)) {
                    const delay = this.recordFailure('Invite alert delivery', error, 'Outstanding cases remain queued.', { initialDelay: 60 });
                    this.alertsRetryAt = this.monotonic() + delay * 1000;
                    this.retryAlertAt.set(incidentId, this.alertsRetryAt);
                    return;
                }
                this.retryAlertAt.set(incidentId, this.monotonic() + 60_000);
                this.console.log('[CC LOG] Suspicious invite alert delivery failed; the case remains queued.', error);
            }
            // Alerts are paced. Joins that arrived meanwhile are checked first, while it is still clear which link each one used.
            if (this.queue.length) return;
        }
    }

    // Registered live boards, oldest first. Nothing is awaited, so no lock is needed.
    liveLeaderboards() {
        return sortedBoards(this.data).map(board => structuredClone(board));
    }

    // Posts a new live board, or refreshes the board in this channel that has exactly the same settings.
    // Existing boards are never changed here; only updateLeaderboard changes a board's settings.
    publishLeaderboard(channel, actorId, { since = null, until = null, description = null, requiredRoles = [] } = {}) {
        if (channelGuildId(channel) !== this.guildId) return Promise.reject(new InviteError('Select a text channel in the configured server.'));
        if (since !== null && until !== null && until <= since) return Promise.reject(new InviteError('The end time must be after the start time.'));
        const start = since ? since.toISOString() : null;
        const end = until ? until.toISOString() : null;
        const roles = requiredRoles?.length ? [...requiredRoles] : null;
        return this.boardLock.run(async () => {
            if (Object.keys(this.data.leaderboards ?? {}).length >= MAX_LIVE_LEADERBOARDS) {
                // Boards whose messages were deleted while the bot was offline should not use up a slot.
                await this.checkBoardsQuietly();
            }
            for (let attemptNumber = 0; attemptNumber < 2; attemptNumber++) {
                const boardId = await this.lock.run(async () => {
                    const boards = this.data.leaderboards ??= {};
                    let board = Object.values(boards).find(item => item.channel_id === String(channel.id)
                        && (item.since ?? null) === start && (item.until ?? null) === end
                        && (item.description ?? null) === (description ?? null)
                        && sameSet(item.required_roles ?? [], roles ?? []));
                    if (!board) {
                        if (Object.keys(boards).length >= MAX_LIVE_LEADERBOARDS) {
                            throw new InviteError(`Up to ${MAX_LIVE_LEADERBOARDS} live leaderboards can be active. Select one `
                                + 'in `board` to update it, or unregister one in `/invites config`.');
                        }
                        board = { channel_id: String(channel.id), message_id: null, created_at: this.isoNow(),
                            actor_id: String(actorId), publication_id: randomUUID().replaceAll('-', ''), since: start,
                            until: end, description: description ?? null, required_roles: roles };
                        boards[board.publication_id] = board;
                        await this.persist({ bookkeeping: true });
                    }
                    return board.publication_id;
                });
                if (await this.updateBoardForCommand(boardId, channel)) return structuredClone(this.data.leaderboards[boardId]);
            }
            throw new InviteError('The leaderboard message disappeared during publication. Run `/invites perm` again.');
        });
    }

    // Refreshes a registered live board now, optionally with new settings.
    updateLeaderboard(boardId, { since = UNCHANGED, until = UNCHANGED, description = UNCHANGED, requiredRoles = UNCHANGED } = {}) {
        return this.boardLock.run(async () => {
            const channelId = await this.lock.run(async () => {
                const board = own(this.data.leaderboards ?? {}, boardId);
                if (!board) {
                    throw new InviteError('That live leaderboard is no longer registered. Run `/invites perm` without '
                        + '`board` to publish a new one.');
                }
                const changes = {};
                if (since !== UNCHANGED) {
                    const start = since ? since.toISOString() : null;
                    if ((board.since ?? null) !== start) changes.since = start;
                }
                if (until !== UNCHANGED) {
                    const end = until ? until.toISOString() : null;
                    if ((board.until ?? null) !== end) changes.until = end;
                }
                if (description !== UNCHANGED && (board.description ?? null) !== description) changes.description = description;
                if (requiredRoles !== UNCHANGED) {
                    const roles = requiredRoles?.length ? [...requiredRoles] : null;
                    if (!isDeepStrictEqual(board.required_roles ?? null, roles)) changes.required_roles = roles;
                }
                if (Object.keys(changes).length) {
                    const start = parseUtcDatetime(Object.hasOwn(changes, 'since') ? changes.since : board.since);
                    const end = parseUtcDatetime(Object.hasOwn(changes, 'until') ? changes.until : board.until);
                    if (start && end && end <= start) throw new InviteError('The end time must be after the start time.');
                    Object.assign(board, changes);
                    await this.persist({ bookkeeping: true });
                }
                return board.channel_id;
            });
            let channel;
            try {
                channel = await withDeadline(20_000, () => this.channel(channelId));
            } catch (error) {
                if (isNotFound(error)) {
                    await this.clearLeaderboard(boardId, 'channel_deleted');
                    throw new InviteError('The channel of that live leaderboard was deleted, so the board was unregistered. '
                        + 'Run `/invites perm` to publish a new one.');
                }
                if (isForbidden(error)) {
                    throw new InviteError(`The live leaderboard in <#${channelId}> could not be reached. Restore View Channel `
                        + 'and Read Message History permissions in its channel.', { cause: error });
                }
                throw error;
            }
            if (!await this.updateBoardForCommand(boardId, channel)) {
                throw new InviteError('The message of that live leaderboard was deleted, so the board was unregistered. '
                    + 'Run `/invites perm` to publish a new one.');
            }
            return structuredClone(this.data.leaderboards[boardId]);
        });
    }

    async readBoardForMessage(channelId, messageId) {
        if (!this.ready) throw new InviteError('Invite tracking is initializing or unavailable. Try again shortly.');
        const channelKey = String(channelId), messageKey = String(messageId);
        return this.lock.run(() => {
            for (const board of Object.values(this.data.leaderboards ?? {})) {
                if (board.channel_id === channelKey && board.message_id === messageKey) return [structuredClone(board), true];
            }
            for (const board of Object.values(this.data.ended_leaderboards ?? {})) {
                if (board.channel_id === channelKey && board.message_id === messageKey) return [structuredClone(board), false];
            }
            return [null, false];
        });
    }

    ensureMembersLoaded() {
        return this.membersLoadedForBoards();
    }

    async refreshLiveBoard(channel, messageId) {
        if (!this.ready) throw new InviteError('Invite tracking is initializing or unavailable. Try again shortly.');
        return this.boardLock.run(async () => {
            const found = await this.lock.run(() => {
                const board = Object.values(this.data.leaderboards ?? {}).find(item => item.message_id === String(messageId)
                    && item.channel_id === String(channel.id));
                if (!board) throw new InviteError('This message is no longer an active live leaderboard. Use `/invites leaderboard`.');
                return { boardId: board.publication_id, until: parseUtcDatetime(board.until), needsMembers: Boolean(board.required_roles?.length) };
            });
            const { boardId, until, needsMembers } = found;
            if (this.monotonic() < (this.boardManualRefresh.get(boardId) ?? 0)) {
                throw new InviteError('This leaderboard was just refreshed. Try again in a few seconds.');
            }
            if (needsMembers && !await this.membersLoadedForBoards()) {
                throw new InviteError('The server member list is still loading. Try again shortly.');
            }
            if (until !== null && this.now() >= until.getTime()) {
                await this.endBoard(boardId);
                return;
            }
            if (!await this.updateBoard(boardId, channel, { force: true })) {
                throw new InviteError('The live leaderboard was deleted. An admin can publish it again with `/invites perm`.');
            }
            this.boardManualRefresh.set(boardId, this.monotonic() + MANUAL_BOARD_REFRESH_COOLDOWN_MS);
            this.boardErrors.delete(boardId);
            this.recordRecovery(`Live invite leaderboard ${boardId.slice(0, 8)}`);
        });
    }

    forgetBoard(boardId) {
        this.boardVerified.delete(boardId);
        for (const runtime of [this.boardChecked, this.boardRetry, this.boardRendered, this.boardManualRefresh, this.boardErrors]) {
            runtime.delete(boardId);
        }
        this.failures.delete(`Live invite leaderboard ${boardId.slice(0, 8)}`);
    }

    async clearLeaderboard(boardId, reason, actorId = null, { archive = null } = {}) {
        const removed = await this.lock.run(async () => {
            const boards = this.data.leaderboards ?? {};
            const board = own(boards, boardId);
            if (!board) return false;
            delete boards[boardId];
            const auditId = randomUUID().replaceAll('-', '');
            const hadHistory = Object.hasOwn(this.data, 'configuration_history');
            (this.data.configuration_history ??= {})[auditId] = {
                actor_id: actorId !== null && actorId !== undefined ? String(actorId) : null, at: this.isoNow(),
                changes: { leaderboard: 'unregistered' }, reason,
                channel_id: board.channel_id, message_id: board.message_id ?? null, publication_id: board.publication_id
            };
            const hadEnded = Object.hasOwn(this.data, 'ended_leaderboards');
            const previousEnded = own(this.data.ended_leaderboards ?? {}, boardId);
            if (archive !== null) (this.data.ended_leaderboards ??= {})[boardId] = archive;
            try {
                await this.persist({ bookkeeping: true });
            } catch (error) {
                (this.data.leaderboards ??= {})[boardId] = board;
                delete this.data.configuration_history[auditId];
                if (!hadHistory && !Object.keys(this.data.configuration_history).length) delete this.data.configuration_history;
                if (archive !== null) {
                    if (previousEnded !== undefined) this.data.ended_leaderboards[boardId] = previousEnded;
                    else delete this.data.ended_leaderboards[boardId];
                    if (!hadEnded && !Object.keys(this.data.ended_leaderboards).length) delete this.data.ended_leaderboards;
                }
                throw error;
            }
            return true;
        });
        if (removed) this.forgetBoard(boardId);
        return removed;
    }

    async removeDeletedLeaderboard(channelId, messageIds = null) {
        if (!this.ready) return false;
        return this.boardLock.run(async () => {
            const wanted = messageIds === null ? null : new Set([...messageIds].map(String));
            const matches = Object.entries(this.data.leaderboards ?? {}).filter(([, board]) => board.channel_id === String(channelId)
                && (wanted === null || wanted.has(board.message_id))).map(([key]) => key);
            let removed = false;
            for (const boardId of matches) {
                removed = await this.clearLeaderboard(boardId, messageIds !== null ? 'message_deleted' : 'channel_deleted') || removed;
            }
            const archived = await this.lock.run(async () => {
                const ended = this.data.ended_leaderboards ?? {};
                const endedMatches = Object.entries(ended).filter(([, board]) => board.channel_id === String(channelId)
                    && (wanted === null || wanted.has(board.message_id))).map(([key]) => key);
                if (!endedMatches.length) return false;
                const snapshot = Object.fromEntries(endedMatches.map(key => [key, ended[key]]));
                for (const key of endedMatches) delete ended[key];
                try {
                    await this.persist({ bookkeeping: true });
                } catch (error) {
                    Object.assign(ended, snapshot);
                    throw error;
                }
                return true;
            });
            return removed || archived;
        });
    }

    async checkLeaderboard() {
        if (!this.ready) throw new InviteError('Invite tracking is initializing or unavailable. Check the runtime log and try again.');
        return this.boardLock.run(() => this.checkBoardsQuietly());
    }

    async checkBoardsQuietly() {
        for (const boardId of Object.keys(this.data.leaderboards ?? {})) {
            try {
                await this.checkRegisteredBoard(boardId);
            } catch (error) {
                if (isShutdownError(error) || !expectedBoardFailure(error)) throw error;
                this.boardErrors.set(boardId, error instanceof InviteError ? error.message
                    : 'Discord could not verify the board. Its registration is retained; try Refresh again.');
                this.console.log('[CC LOG] Live leaderboard verification was deferred; registration is retained.');
            }
        }
    }

    async checkRegisteredBoard(boardId) {
        this.boardErrors.delete(boardId);
        const board = structuredClone(own(this.data.leaderboards ?? {}, boardId));
        if (!board) return;
        try {
            await withDeadline(20_000, async deadline => {
                const channel = await this.channel(board.channel_id);
                deadline.check();
                if (channelGuildId(channel) !== this.guildId) {
                    throw new InviteError('The registered leaderboard channel does not belong to the configured server.');
                }
                if (board.message_id) await channel.messages.fetch(board.message_id);
            });
        } catch (error) {
            if (isNotFound(error)) {
                await this.clearLeaderboard(boardId, 'message_or_channel_deleted');
                return;
            }
            if (isForbidden(error)) {
                throw new InviteError(`The live leaderboard in <#${board.channel_id}> could not be checked. Restore View `
                    + 'Channel and Read Message History permissions in its channel, or unregister it in `/invites config`.',
                { cause: error });
            }
            throw error;
        }
        this.boardChecked.set(boardId, this.monotonic());
    }

    finalBoardPayload(board) {
        const now = this.now();
        const until = parseUtcDatetime(board.until);
        const endedAt = new Date(until ? Math.min(until.getTime(), now) : now);
        const since = parseUtcDatetime(board.since);
        const standings = finalLeaderboardStandings(this.data, { since, endedAt, guild: this.guild(),
            requiredRoles: board.required_roles ?? [] });
        const pageCount = rankingPageCount(standings.rows);
        const embed = finalLeaderboardEmbed(standings, { description: board.description });
        const components = pageCount > 1 ? liveLeaderboardComponents({ pageCount, ended: true }) : [];
        let archive = null;
        if (pageCount > 1 && board.message_id) {
            archive = Object.fromEntries(['publication_id', 'channel_id', 'message_id', 'since', 'description', 'required_roles']
                .map(key => [key, board[key] ?? null]));
            Object.assign(archive, { ended_at: endedAt.toISOString(), standings });
        }
        return { embed, components, archive };
    }

    // Turns a board whose end time has passed into its final standings, then unregisters it. The registration stays
    // until the message is changed, so a failed edit is retried with the other updates.
    async endBoard(boardId) {
        const prepared = await this.lock.run(() => {
            const board = own(this.data.leaderboards ?? {}, boardId);
            if (!board) return null;
            return { board: structuredClone(board), ...this.finalBoardPayload(board) };
        });
        if (!prepared) return;
        const { board, embed, components, archive } = prepared;
        if (board.message_id) {
            await withDeadline(20_000, async deadline => {
                const channel = await this.channel(board.channel_id);
                deadline.check();
                const message = await channel.messages.fetch(board.message_id);
                deadline.check();
                await message.edit({ embeds: [embed], components, allowedMentions: { parse: [] } });
            });
        }
        await this.clearLeaderboard(boardId, 'end_time_reached', null, { archive });
    }

    // Stops updating a board, then turns its message into final standings or deletes it. Returns null when the board
    // is no longer registered; otherwise "snapshot", "deleted", "missing" (already deleted) or "failed".
    async unregisterLeaderboard(actorId, publicationId, { deleteMessage = false } = {}) {
        const outcome = await this.boardLock.run(async () => {
            const board = structuredClone(own(this.data.leaderboards ?? {}, publicationId));
            if (!board) return null;
            const reason = deleteMessage ? 'admin_unregistered_and_deleted' : 'admin_unregistered';
            let payload = null;
            if (!deleteMessage && board.message_id) {
                if (board.required_roles?.length && !await this.membersLoadedForBoards()) {
                    throw new InviteError('The server member list is still loading. Try again shortly.');
                }
                payload = await this.lock.run(() => this.finalBoardPayload(board));
            }
            if (!await this.clearLeaderboard(publicationId, reason, actorId, { archive: payload?.archive ?? null })) return null;
            return { board, payload };
        });
        if (outcome === null) return null;
        const { board, payload } = outcome;
        if (!board.message_id) return 'missing';
        try {
            await withDeadline(20_000, async deadline => {
                const channel = await this.channel(board.channel_id);
                deadline.check();
                const message = await channel.messages.fetch(board.message_id);
                deadline.check();
                if (deleteMessage) await message.delete();
                else await message.edit({ embeds: [payload.embed], components: payload.components, allowedMentions: { parse: [] } });
            });
        } catch (error) {
            if (isShutdownError(error)) throw error;
            if (isNotFound(error)) {
                await this.lock.run(async () => {
                    const ended = this.data.ended_leaderboards ?? {};
                    if (!Object.hasOwn(ended, publicationId)) return;
                    const removed = ended[publicationId];
                    delete ended[publicationId];
                    try {
                        await this.persist({ bookkeeping: true });
                    } catch (persistError) {
                        (this.data.ended_leaderboards ??= {})[publicationId] = removed;
                        throw persistError;
                    }
                });
                return 'missing';
            }
            const message = `[CC LOG] The unregistered live leaderboard message could not be ${deleteMessage ? 'deleted'
                : 'changed into final standings'}: ${errorLabel(error)}`;
            if (temporaryFailure(error)) this.console.log(message);
            else this.console.log(message, error);
            return 'failed';
        }
        return deleteMessage ? 'deleted' : 'snapshot';
    }

    // Loads the member list that required roles are read from; false while the connection is interrupted.
    async membersLoadedForBoards() {
        const guild = this.guild();
        if (!guild || this.gatewaySuspended) return false;
        if (!membersLoaded(guild)) await withDeadline(30_000, () => guild.members.fetch());
        return true;
    }

    async refreshLeaderboard() {
        const now = this.monotonic();
        if (!Object.keys(this.data.leaderboards ?? {}).some(boardId => now >= (this.boardRetry.get(boardId) ?? 0))) return;
        await this.boardLock.run(async () => {
            for (const boardId of Object.keys(this.data.leaderboards ?? {})) {
                if (this.monotonic() < (this.boardRetry.get(boardId) ?? 0)) continue;
                const board = own(this.data.leaderboards ?? {}, boardId);
                if (!board) continue;
                const operation = `Live invite leaderboard ${boardId.slice(0, 8)}`;
                try {
                    const until = parseUtcDatetime(board.until);
                    const ending = until !== null && this.now() >= until.getTime();
                    const stale = !this.boardVerified.has(boardId) || this.boardRendered.get(boardId) !== this.revision;
                    // Without the member list a board limited to roles would be drawn, or ended, with members missing.
                    if ((ending || stale) && board.required_roles?.length && !await this.membersLoadedForBoards()) continue;
                    if (ending) {
                        await this.endBoard(boardId);
                        continue;
                    }
                    const checked = this.boardChecked.get(boardId);
                    if (checked === undefined || this.monotonic() - checked >= BOARD_CHECK_MS) {
                        await this.checkRegisteredBoard(boardId);
                        if (!own(this.data.leaderboards ?? {}, boardId)) continue;
                    }
                    if (!this.boardVerified.has(boardId) || this.boardRendered.get(boardId) !== this.revision) {
                        const channel = await withDeadline(20_000, () => this.channel(this.data.leaderboards[boardId].channel_id));
                        await this.updateBoard(boardId, channel);
                    }
                    this.boardErrors.delete(boardId);
                    this.recordRecovery(operation);
                } catch (error) {
                    if (isShutdownError(error)) throw error;
                    if (isNotFound(error)) {
                        await this.clearLeaderboard(boardId, 'message_or_channel_deleted');
                        continue;
                    }
                    this.boardErrors.set(boardId, error instanceof InviteError ? error.message
                        : 'The live leaderboard could not be updated. Its registration is retained and updates will retry.');
                    const delay = this.recordFailure(operation, error, 'Registration is retained.', { initialDelay: 60 });
                    this.boardRetry.set(boardId, this.monotonic() + delay * 1000);
                }
            }
        });
    }

    // The board stays registered when Discord refuses its message, so the reply says what is missing and what happens next.
    async updateBoardForCommand(boardId, channel) {
        try {
            return await this.updateBoard(boardId, channel, { force: true });
        } catch (error) {
            if (!isForbidden(error)) throw error;
            throw new InviteError(`The bot is not allowed to post the live leaderboard in <#${channel.id}>. Allow it View Channel, `
                + 'Send Messages, Embed Links and Read Message History there. The leaderboard stays registered and appears within '
                + 'a few minutes after that. To cancel it, unregister it in `/invites config`.', { cause: error });
        }
    }

    async updateBoard(boardId, channel, { force = false } = {}) {
        if (channelGuildId(channel) !== this.guildId) throw new InviteError('The live leaderboard channel must belong to the configured guild.');
        const prepared = await this.lock.run(async () => {
            const board = own(this.data.leaderboards ?? {}, boardId);
            if (!board) return null;
            const revision = this.revision;
            const guild = this.guild();
            const since = parseUtcDatetime(board.since), until = parseUtcDatetime(board.until);
            const requiredRoles = board.required_roles ?? [];
            const pageCount = leaderboardPageCount(this.data, since, { guild, until, requiredRoles });
            const embed = leaderboardEmbed(this.data, { since, live: true, page: 0, guild, paged: false, until,
                requiredRoles, description: board.description });
            const components = liveLeaderboardComponents({ pageCount });
            const present = Object.values(this.data.members).filter(member => member.present).length;
            const fingerprint = `${board.since}:${board.until}:${embed.data.title}:${embed.data.footer?.text}:`
                + `${embed.data.color}:${componentCustomIds(components).join(',')}:`
                + `${Object.keys(this.data.sessions).length}:${present}:${embed.data.description}`;
            if (!force && this.boardVerified.has(boardId) && board.fingerprint === fingerprint && board.message_id) {
                this.boardRendered.set(boardId, revision);
                return { unchanged: true };
            }
            const attempt = structuredClone(board);
            board.delivery_started = true;
            await this.persist({ bookkeeping: true });
            // Another board's message in the same channel must never be adopted during publication recovery.
            const claimed = new Set(Object.entries(this.data.leaderboards).filter(([key]) => key !== boardId)
                .map(([, item]) => item.message_id));
            return { attempt, embed, components, fingerprint, revision, claimed };
        });
        if (prepared === null) return false;
        if (prepared.unchanged) return true;
        const { attempt, embed, components, fingerprint, revision, claimed } = prepared;
        const payload = { embeds: [embed], components, allowedMentions: { parse: [] } };
        const message = await withDeadline(30_000, async deadline => {
            let found = null;
            if (attempt.message_id) {
                try {
                    found = await channel.messages.fetch(attempt.message_id);
                } catch (error) {
                    if (!isNotFound(error)) throw error;
                    deadline.check();
                    await this.clearLeaderboard(boardId, 'message_deleted');
                    return null;
                }
            } else if (attempt.delivery_started) {
                const history = await channel.messages.fetch({ limit: 100,
                    after: snowflakeAt(parseUtcDatetime(attempt.created_at).getTime()) });
                found = sortedById(history.values()).find(candidate => candidate.author?.id === this.client.user?.id
                    && !claimed.has(String(candidate.id)) && (candidate.embeds ?? []).some(item => {
                    const data = embedData(item);
                    return data.footer?.text === LIVE_LEADERBOARD_FOOTER && (data.title === LIVE_LEADERBOARD_TITLE
                        || String(data.description ?? '').startsWith(`### ${LIVE_LEADERBOARD_TITLE}`));
                })) ?? null;
            }
            deadline.check();
            if (found) {
                try {
                    await found.edit(payload);
                } catch (error) {
                    if (!isNotFound(error)) throw error;
                    deadline.check();
                    await this.clearLeaderboard(boardId, 'message_deleted');
                    return null;
                }
                return found;
            }
            try {
                return await channel.send({ ...payload, nonce: messageDeliveryNonce('invite-board', attempt.publication_id),
                    enforceNonce: true });
            } catch (error) {
                if (!isNotFound(error)) throw error;
                deadline.check();
                await this.clearLeaderboard(boardId, 'channel_deleted');
                return null;
            }
        });
        if (message === null) return false;
        const recorded = await this.lock.run(async () => {
            const board = own(this.data.leaderboards ?? {}, boardId);
            if (!board) return false;
            Object.assign(board, { message_id: String(message.id), fingerprint });
            await this.persist({ bookkeeping: true });
            return true;
        });
        if (!recorded) return false;
        this.boardVerified.add(boardId);
        this.boardChecked.set(boardId, this.monotonic());
        this.boardRetry.set(boardId, this.monotonic() + 5_000);
        this.boardRendered.set(boardId, revision);
        return true;
    }
}

module.exports = {
    RESOLUTION_MS,
    AUDIT_LOG_GRACE_MS,
    SNAPSHOT_SAFETY_MS,
    BOARD_CHECK_MS,
    EVALUATION_MS,
    MAX_LIVE_LEADERBOARDS,
    ALERT_RENDER_VERSION,
    UNCHANGED,
    inviteSnapshot,
    attributeJoins,
    InviteTracker
};
