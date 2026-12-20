// Retain referral credit transitions for chronological leaderboard ties.
'use strict';

const { parseUtcDatetime } = require('./dates.js');
const { own } = require('./helpers.js');
const { referralAssessment } = require('./risk.js');

function legacyCreditHistory(state, member, sessions) {
    const original = own(state.sessions, member.referral_id) ?? {};
    const owner = original.inviter_id;
    const firstJoin = parseUtcDatetime(original.joined_at);
    if (!owner || firstJoin === null) return [];
    const dated = [];
    for (const record of sessions) {
        const joined = parseUtcDatetime(record.joined_at);
        if (joined !== null && joined >= firstJoin) dated.push([joined, record]);
    }
    dated.sort((first, second) => first[0] - second[0]);
    const history = [];
    for (const [joined, record] of dated) {
        const probe = { ...member, current_session: record.id, present: true };
        if (referralAssessment(state, probe)[0] !== 'qualified') continue;
        const reviews = [...(original.review_history ?? []), ...(record.review_history ?? [])];
        const dates = reviews.filter(review => ['approve', 'correct'].includes(review.decision))
            .map(review => parseUtcDatetime(review.at)).filter(Boolean);
        const started = new Date(Math.max(joined.getTime(), ...dates.map(date => date.getTime())));
        const left = parseUtcDatetime(record.left_at);
        if (left !== null && left <= started) continue;
        history.push({ at: started.toISOString(), inviter_id: String(owner) });
        if (left !== null) history.push({ at: left.toISOString(), inviter_id: null });
    }
    return history;
}

function sessionsByMember(state) {
    const sessions = new Map();
    for (const record of Object.values(state.sessions)) {
        const list = sessions.get(record.member_id) ?? [];
        list.push(record);
        sessions.set(record.member_id, list);
    }
    return sessions;
}

function recordCreditChanges(state, at) {
    if (!state.history_complete) return;
    let sessions = null;
    for (const [memberId, member] of Object.entries(state.members)) {
        if (member.pending_reconciliation) continue;
        const original = own(state.sessions, member.referral_id) ?? {};
        if (!original.inviter_id && !Object.hasOwn(member, 'credit_history')) continue;
        if (!Object.hasOwn(member, 'credit_history')) {
            sessions ??= sessionsByMember(state);
            // Older records have join, departure and review dates, but no screening-completion history.
            member.credit_history = legacyCreditHistory(state, member, sessions.get(memberId) ?? []);
        }
        const history = member.credit_history;
        const previous = history.length ? history.at(-1).inviter_id : null;
        const owner = referralAssessment(state, member)[0] === 'qualified' ? String(original.inviter_id) : null;
        if (owner !== previous) {
            let changedAt = parseUtcDatetime(at).getTime();
            if (history.length) changedAt = Math.max(changedAt, parseUtcDatetime(history.at(-1).at).getTime());
            history.push({ at: new Date(changedAt).toISOString(), inviter_id: owner });
        }
    }
}

// Returns, per inviter, the time in milliseconds at which their current total was most recently reached.
function leaderboardReachedAt(state, since = null, until = null) {
    const changes = new Map();
    const bump = (owner, at, delta) => {
        const events = changes.get(owner) ?? new Map();
        events.set(at, (events.get(at) ?? 0) + delta);
        changes.set(owner, events);
    };
    let sessions = null;
    for (const [memberId, member] of Object.entries(state.members)) {
        const original = own(state.sessions, member.referral_id) ?? {};
        const joined = parseUtcDatetime(original.joined_at);
        if (since !== null && (joined === null || joined < since)) continue;
        if (until !== null && (joined === null || joined >= until)) continue;
        let history = member.credit_history;
        if (history === undefined) {
            sessions ??= sessionsByMember(state);
            history = legacyCreditHistory(state, member, sessions.get(memberId) ?? []);
        }
        let previous = null;
        for (const event of history) {
            const at = parseUtcDatetime(event.at).getTime();
            if (previous) bump(previous, at, -1);
            if (event.inviter_id) bump(event.inviter_id, at, 1);
            previous = event.inviter_id;
        }
    }
    // The last nonzero aggregate change is the latest arrival at the current total.
    const reached = new Map();
    for (const [owner, events] of changes) {
        let latest = null;
        for (const [at, delta] of events) if (delta && (latest === null || at > latest)) latest = at;
        if (latest !== null) reached.set(owner, latest);
    }
    return reached;
}

module.exports = { recordCreditChanges, leaderboardReachedAt };
