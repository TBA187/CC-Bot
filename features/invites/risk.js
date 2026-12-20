// Explainable invite risk rules, referral credit decisions and validated tracker settings.
'use strict';

const { InviteError } = require('./errors.js');
const { parseUtcDatetime } = require('./dates.js');
const { isEmpty, own } = require('./helpers.js');

const DEFAULT_SETTINGS = Object.freeze({
    young_days: 7, burst_count: 10, burst_seconds: 60, young_ratio: 60,
    inviter_day_count: 3, inviter_week_count: 5, inviter_month_count: 10, inviter_cluster_count: 3,
    trusted_inviters: Object.freeze([]), leaderboard_public: true, excluded_members: Object.freeze([]),
    excluded_roles: Object.freeze([]), detection_enabled: true
});
const LIMITS = Object.freeze({
    young_days: [1, 365], burst_count: [3, 100], burst_seconds: [10, 300], young_ratio: [1, 100],
    inviter_day_count: [2, 100], inviter_week_count: [2, 500], inviter_month_count: [2, 1000],
    inviter_cluster_count: [2, 100]
});
const BOOLEAN_SETTINGS = ['leaderboard_public', 'detection_enabled'];
const ID_LIST_SETTINGS = ['excluded_members', 'excluded_roles', 'trusted_inviters'];
const REVIEW_THRESHOLD = 30;
const CONFIRMED_ATTRIBUTIONS = new Set(['matched', 'owner_matched', 'staff_corrected']);
const DECIDED = new Set(['approve', 'exclude']);
const DAY_SECONDS = 86400;
// Periods checked for one inviter's young-account referrals, with the setting that holds each limit. They slide
// with the current time, so joins spread across a day, week or month boundary still count in one period.
const INVITER_WINDOWS = Object.freeze([
    ['24 hours', DAY_SECONDS, 'inviter_day_count'],
    ['7 days', 7 * DAY_SECONDS, 'inviter_week_count'],
    ['30 days', 30 * DAY_SECONDS, 'inviter_month_count']
]);
const LONGEST_WINDOW = INVITER_WINDOWS.reduce((longest, window) => (window[1] > longest[1] ? window : longest));
const INVITER_PATTERN_SECONDS = LONGEST_WINDOW[1];
// Accounts made in one batch share a creation day even when they are no longer young. The settings form, case
// reason and operations guide describe this span as 24 hours.
const INVITER_CLUSTER_SECONDS = DAY_SECONDS;
// One member picker shows at most 25 selected members, so a longer list could not be edited in full.
const TRUSTED_INVITER_LIMIT = 25;
const RISK_CASE_KINDS = new Set(['member', 'cohort', 'churn', 'inviter']);

function trackerSettings(overrides = {}) {
    const source = overrides !== null && typeof overrides === 'object' ? overrides : {};
    const result = {};
    for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
        const value = source[key] === undefined ? fallback : source[key];
        result[key] = Array.isArray(value) ? [...value] : value;
    }
    for (const [key, [minimum, maximum]] of Object.entries(LIMITS)) {
        const value = result[key];
        if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
            throw new InviteError(`${key} must be an integer from ${minimum} to ${maximum}.`);
        }
    }
    for (const key of BOOLEAN_SETTINGS) {
        if (typeof result[key] !== 'boolean') throw new InviteError(`${key} must be true or false.`);
    }
    for (const key of ID_LIST_SETTINGS) {
        const value = result[key];
        if (!Array.isArray(value) || value.some(item => !/^\d+$/.test(String(item)))) {
            throw new InviteError(`${key} must contain Discord IDs.`);
        }
        result[key] = [...new Set(value.map(String))].sort();
    }
    if (result.trusted_inviters.length > TRUSTED_INVITER_LIMIT) {
        throw new InviteError(`At most ${TRUSTED_INVITER_LIMIT} trusted inviters can be set. Remove one before adding another.`);
    }
    return result;
}

// Settings are validated when saved, so the switch can be read without validating every other setting again.
function detectionEnabled(state) {
    return state?.settings?.detection_enabled !== false;
}

function ageSeconds(record) {
    const joined = parseUtcDatetime(record?.joined_at), created = parseUtcDatetime(record?.created_at);
    return joined && created ? Math.max(0, (joined.getTime() - created.getTime()) / 1000) : Infinity;
}

function individualRisk(record, settings) {
    let score = 0;
    const reasons = [];
    const age = ageSeconds(record);
    if (age < DAY_SECONDS) {
        score += 15;
        reasons.push('+15: Account was less than 24 hours old when joining; age alone does not require review.');
    } else if (age < settings.young_days * DAY_SECONDS) {
        score += 10;
        reasons.push(`+10: Account was less than ${settings.young_days} days old when joining; age alone does not require review.`);
    }
    if (record.spammer) {
        score += 60;
        reasons.push('+60: Discord flagged the account as a suspected spammer; this is not proof of fraud.');
    }
    if (record.quarantined_username) {
        score += 10;
        reasons.push("+10: The server's AutoMod blocked this member's name.");
    }
    if (!(record.custom_avatar ?? true)) {
        score += 5;
        reasons.push('+5: No custom avatar was present; this is a weak supporting signal.');
    }
    return [score, reasons];
}

function cohortRisk(records, settings) {
    const joins = records.filter(record => !record.bot);
    const reasons = [];
    if (joins.length >= settings.burst_count) {
        const young = joins.filter(record => ageSeconds(record) < settings.young_days * DAY_SECONDS).length;
        if (young * 100 >= settings.young_ratio * joins.length) {
            reasons.push(`Join burst: ${joins.length} joins within ${settings.burst_seconds} seconds; `
                + `${young} accounts younger than ${settings.young_days} days.`);
        }
    }
    if (joins.length >= 5) {
        const created = joins.map(record => parseUtcDatetime(record.created_at)).filter(Boolean)
            .map(value => value.getTime() / 1000).sort((a, b) => a - b);
        for (let index = 0; index < Math.max(0, created.length - 4); index++) {
            if (created[index + 4] - created[index] <= 3600) {
                reasons.push('At least five joining accounts were created within one hour of each other.');
                break;
            }
        }
    }
    return reasons;
}

// Detects one inviter steadily bringing in suspicious accounts, which the join-burst check cannot see.
//
// `records` are the inviter's confirmed original referrals. Two patterns are checked, and only joins without a
// staff decision can raise a flag, so a reviewed pattern is not reported again. Joins already grouped by burst
// detection are left to that case.
//
// Young accounts: a period is flagged when it has enough undecided young-account referrals and young accounts make
// up the configured share of the period's referrals; the share keeps an inviter with many ordinary referrals from
// being flagged for a few new accounts.
//
// Batch-created accounts: independent people rarely register on the same day, so several accounts referred by one
// inviter and created close together suggest one batch, even when the accounts are old.
//
// Returns the reasons and the joins to flag.
function inviterPattern(inviterId, records, settings, now) {
    const undecided = record => isEmpty(record.cohort_reasons) && !DECIDED.has(record.review?.decision);
    const joinedWithin = (record, seconds) => {
        const age = (now - parseUtcDatetime(record.joined_at).getTime()) / 1000;
        return age >= 0 && age <= seconds;
    };
    const youngLimit = settings.young_days * DAY_SECONDS;
    const reasons = [];
    const flagged = new Map();
    for (const [label, seconds, limitKey] of INVITER_WINDOWS) {
        const period = records.filter(record => joinedWithin(record, seconds));
        const young = period.filter(record => ageSeconds(record) < youngLimit);
        const waiting = young.filter(undecided);
        if (waiting.length >= settings[limitKey] && young.length * 100 >= settings.young_ratio * period.length) {
            reasons.push(`Inviter pattern: ${young.length} of ${period.length} referrals credited to <@${inviterId}> `
                + `within ${label} used accounts younger than ${settings.young_days} days.`);
            for (const record of waiting) flagged.set(record.id, record);
        }
    }
    const created = [];
    for (const record of records) {
        const createdAt = parseUtcDatetime(record.created_at);
        if (createdAt !== null && joinedWithin(record, INVITER_PATTERN_SECONDS)) created.push([createdAt.getTime(), record]);
    }
    created.sort((first, second) => first[0] - second[0]);
    let largest = 0, start = 0;
    for (let end = 0; end < created.length; end++) {
        // Slide over the creation times so each batch is the widest group that ends at this account.
        while ((created[end][0] - created[start][0]) / 1000 > INVITER_CLUSTER_SECONDS) start += 1;
        const batch = created.slice(start, end + 1).map(([, record]) => record);
        const waiting = batch.filter(undecided);
        if (waiting.length >= settings.inviter_cluster_count) {
            largest = Math.max(largest, batch.length);
            for (const record of waiting) flagged.set(record.id, record);
        }
    }
    if (largest) {
        reasons.push(`Inviter pattern: ${largest} accounts credited to <@${inviterId}> within ${LONGEST_WINDOW[0]} `
            + 'were created within 24 hours of each other.');
    }
    return [reasons, [...flagged.values()]];
}

// Letters only, so `trainer12` and `trainer_34` count as the same name.
function usernameCluster(records) {
    const counts = new Map();
    for (const record of records) {
        const name = String(record.username ?? '').toLowerCase().replace(/[^\p{L}\p{N}]|\p{Nd}/gu, '');
        counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts].some(([name, count]) => [...name].length >= 4 && count >= 4);
}

function severity(score) {
    return score >= 60 ? 'high' : score >= REVIEW_THRESHOLD ? 'medium' : 'low';
}

function incidentRequiresReview(state, incident) {
    if (incident.status !== 'open') return false;
    const records = incident.records.map(key => state.sessions[key]);
    const unreviewed = records.filter(record => !DECIDED.has(record.review?.decision));
    if (incident.kind === 'attribution') return unreviewed.some(record => record.attribution === 'inferred');
    return RISK_CASE_KINDS.has(incident.kind) && unreviewed.length > 0;
}

// Fingerprints the parts of a case or join that a review decision depends on.
//
// The review panel captures this when it shows an entry and the tracker compares it before saving, so a decision
// made from an outdated page cannot silently replace another reviewer's newer decision.
function reviewRevision(state, targetId) {
    const record = own(state.sessions, targetId);
    const caseRecord = record ? undefined : own(state.incidents, targetId);
    if (!record && !caseRecord) return null;
    const records = record ? [record] : caseRecord.records.map(key => state.sessions[key]);
    return [caseRecord ? caseRecord.version : null,
        records.map(item => [item.id, (item.review_history ?? []).length, item.inviter_id ?? null, item.attribution])];
}

function referralAssessment(state, member) {
    const original = own(state.sessions, member?.referral_id) ?? {};
    const current = own(state.sessions, member?.current_session) ?? original;
    if (isEmpty(original) || original.bot) return ['excluded', null];
    const inviter = original.inviter_id;
    if (!inviter) return ['unknown', null];
    if (member.pending_reconciliation) return ['pending', 'reconciliation'];
    if (String(inviter) === String(original.member_id)) return ['excluded', null];
    for (const record of [original, current]) {
        if (record.review?.decision === 'exclude') return ['excluded', null];
    }
    if (original.attribution === 'inferred' && original.review?.decision !== 'approve') return ['pending', 'attribution_review'];
    if (detectionEnabled(state)) {
        for (const record of [original, current]) {
            if (record.review?.decision !== 'approve' && (record.score ?? 0) >= REVIEW_THRESHOLD) return ['pending', 'review'];
        }
    }
    if (!member.present) return ['departed', null];
    if (current.screening_pending) return ['pending', 'screening'];
    return ['qualified', null];
}

module.exports = {
    DEFAULT_SETTINGS,
    LIMITS,
    REVIEW_THRESHOLD,
    CONFIRMED_ATTRIBUTIONS,
    DECIDED,
    INVITER_WINDOWS,
    INVITER_PATTERN_SECONDS,
    INVITER_CLUSTER_SECONDS,
    TRUSTED_INVITER_LIMIT,
    RISK_CASE_KINDS,
    trackerSettings,
    detectionEnabled,
    ageSeconds,
    individualRisk,
    cohortRisk,
    inviterPattern,
    usernameCluster,
    severity,
    incidentRequiresReview,
    reviewRevision,
    referralAssessment
};
