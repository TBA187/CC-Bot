// Shared branded layouts and referral totals for invite commands, alerts and live boards.
'use strict';

const { EmbedBuilder } = require('discord.js');
const { formatDt, parseUtcDatetime, utcDateKey } = require('./dates.js');
const { clip, escapeMarkdown, escapeMentions, stamp, text } = require('./text.js');
const { compareIds, isEmpty, memberRoleIds, own } = require('./helpers.js');
const { REVIEW_THRESHOLD, incidentRequiresReview, referralAssessment, trackerSettings } = require('./risk.js');
const { leaderboardReachedAt } = require('./ranking.js');

const FOOTER_TEXT = 'Crow Control';
// The Crow Control emoji, also the footer icon of welcome messages. A URL survives edits without re-uploading a file.
const LOGO_URL = 'https://cdn.discordapp.com/emojis/1571743936697860127.webp?size=64';
const LEADERBOARD_FOOTER = 'Crow Control Invites Leaderboard';
// Discord adds the embed timestamp after the footer text, so live boards read
// "Live Leaderboard  •  Updates automatically • Today at 3:48 AM".
const LIVE_LEADERBOARD_FOOTER = 'Live Leaderboard  •  Updates automatically';
const LIVE_LEADERBOARD_TITLE = 'Crow Control Invites Leaderboard';
const INVITES_FOOTER = 'Crow Control Invites';
const LEADERBOARD_PAGE_SIZE = 20;
const INVITE_COLOR = 0x5865F2;
// How a staff decision on a case is shown on its alert: emoji, title and embed color.
const CASE_DECISION_STYLES = Object.freeze({
    approve: ['✅', 'Approved by staff', 0x2ECC71],
    exclude: ['⛔', 'Excluded by staff', 0xE74C3C],
    corrected: ['✏️', 'Inviter corrected by staff', 0x2ECC71],
    reviewed: ['☑️', 'Reviewed by staff', 0xE67E22]
});
const DECISION_LABELS = Object.freeze({ approve: 'Approved', exclude: 'Excluded', correct: 'Inviter corrected' });
const AUDIT_RECHECK_EXPLANATIONS = Object.freeze({
    automatic: 'The invite link had one use left. The audit log later showed that Discord removed it after this '
        + 'member used it, so its owner was credited.',
    used_then_deleted: 'The audit log later showed that this member used the invite link before someone deleted it, '
        + 'so its owner was credited.',
    deleted_unused: 'Someone deleted the invite link before this member could use it, so the inviter is unknown.'
});
const ATTRIBUTION_EXPLANATIONS = Object.freeze({
    matched: "One invite link's use count increased to match the observed joins.",
    owner_matched: 'Several invite links matched, and all belong to the same inviter.',
    staff_corrected: 'Staff set the inviter after checking independent evidence.',
    inferred: 'The invite link had one use left and disappeared when this member joined. The Discord audit log could '
        + 'not show whether the member used it or someone deleted it, so its owner is only a possible inviter.',
    ambiguous: 'The invite-use changes could not be matched to individual members with confidence.',
    unavailable: 'Invite counts could not be read reliably for this join. This does not indicate fraud.',
    owner_unknown: 'The invite link matched, but Discord did not identify who created it.',
    vanity: "This member used the server's custom invite link, which has no individual inviter.",
    pending: 'The bot is still checking invite counts for this join.',
    bot: 'Bot accounts do not earn referral credit.'
});

function brandEmbed(embed) {
    if (!embed.data.timestamp) embed.setTimestamp();
    const footer = embed.data.footer ?? {};
    const icon = String(footer.icon_url ?? '');
    embed.setFooter({ text: footer.text || FOOTER_TEXT, iconURL: /^https?:\/\//u.test(icon) ? icon : LOGO_URL });
    return embed;
}

function auditText(audit) {
    return `${own(DECISION_LABELS, audit.decision) ?? audit.decision} by <@${audit.actor_id}> · ${stamp(audit.at)}\n`
        + `**Reason:** ${text(audit.reason)}`;
}

function latestAudit(records) {
    let latest = null;
    for (const record of records) {
        for (const audit of record.review_history ?? []) if (latest === null || audit.at > latest.at) latest = audit;
    }
    return latest;
}

function emptyCounts() {
    return {
        qualified: 0, pending: 0, departed: 0, excluded: 0, observed: 0,
        regular: 0, left: 0, fake: 0, bonus: 0,
        pending_review: 0, pending_screening: 0, pending_reconciliation: 0
    };
}

function referralStatusText(state, member) {
    const [status, reason] = referralAssessment(state, member);
    const original = own(state.sessions, member?.referral_id) ?? {};
    if (status === 'pending') {
        return {
            review: 'Not counted — awaiting staff review',
            attribution_review: 'Not counted — invite link needs staff confirmation',
            screening: 'Not counted — awaiting Discord membership screening',
            reconciliation: 'Not counted — awaiting history reconciliation'
        }[reason];
    }
    if (status === 'excluded') {
        if (isEmpty(original)) return 'Not counted — no original referral recorded';
        if (original.bot) return 'Not counted — bot account';
        if (String(original.inviter_id) === String(original.member_id)) return 'Not counted — self-invite';
        return 'Not counted — excluded by staff';
    }
    if (status === 'unknown' && original.attribution === 'pending') return 'Not counted — checking invite link';
    if (status === 'unknown' && original.attribution === 'vanity') return 'Not counted — server invite link has no individual inviter';
    return { qualified: 'Counted', unknown: 'Not counted — inviter unknown', departed: 'Not counted — member left' }[status];
}

function attributionExplanation(record) {
    const evidence = record.evidence ?? {};
    if (record.attribution === 'unavailable' && evidence.reason_code === 'startup_gap') {
        const joinKind = record.did_rejoin ? 'rejoin' : 'join';
        return `The bot restarted or reconnected before this ${joinKind}'s invite could be matched. `
            + 'The invite counts cannot reliably identify who invited this member.';
    }
    const recheck = evidence.audit_recheck?.result;
    if (own(AUDIT_RECHECK_EXPLANATIONS, recheck)) return AUDIT_RECHECK_EXPLANATIONS[recheck];
    if (record.attribution === 'matched' && (evidence.candidates ?? []).some(item => item.removal === 'automatic')) {
        return 'The invite link reached its use limit with this join, and Discord removed it automatically.';
    }
    return own(ATTRIBUTION_EXPLANATIONS, record.attribution)
        ?? 'No matching invite-use increase was observed. The inviter is unknown.';
}

function incidentStatusText(state, incident) {
    if (incidentRequiresReview(state, incident)) return 'Staff review needed';
    if (incident.status === 'cleared') return 'Cleared automatically — below the review threshold';
    if (incident.kind === 'attribution' && ['open', 'informational'].includes(incident.status)) {
        return 'Information only — no action required';
    }
    return own({ approve: 'Approved by staff', exclude: 'Excluded by staff', reviewed: 'Reviewed by staff',
        corrected: 'Inviter corrected' }, incident.status) ?? 'No outstanding review';
}

function referralExplanation(state, member) {
    const [status, reason] = referralAssessment(state, member);
    const original = own(state.sessions, member?.referral_id) ?? {};
    const current = own(state.sessions, member?.current_session) ?? original;
    if (status === 'qualified') return "This referral counts toward the original inviter's total. No action is needed.";
    if (status === 'unknown') {
        if (original.attribution === 'pending') {
            return 'The bot is checking which invite link was used. The result updates automatically; no staff action is needed yet.';
        }
        if (original.attribution === 'vanity') {
            return "The member used the server's custom invite link. There is no individual link owner to credit. No action is needed.";
        }
        return 'No inviter can receive credit because the original inviter is unknown. Approval cannot fill in that information. '
            + 'If independent evidence identifies the inviter, staff can open join '
            + `\`${original.id}\` in \`/invites review\` and select **Correct inviter**. `
            + 'Missing invite information alone does not require fraud review.';
    }
    if (status === 'departed') return "The member left the server, so this referral is deducted from the inviter's active total.";
    if (status === 'excluded') {
        if (isEmpty(original)) {
            return 'No original referral was recorded. Existing members and later rejoins do not create new referral credit.';
        }
        if (original.bot) return 'Bot accounts do not earn referral credit.';
        if (String(original.inviter_id) === String(original.member_id)) return 'A member cannot earn referral credit for inviting themselves.';
        const excluded = [original, current].find(record => record.review?.decision === 'exclude');
        const reviewReason = escapeMentions(escapeMarkdown(excluded.review.reason ?? 'No reason recorded.'));
        return `Staff excluded join \`${excluded.id}\`. Reason: ${reviewReason}`;
    }
    if (reason === 'screening') {
        return "The member must complete the server's Discord membership screening. Credit updates automatically afterward. "
            + 'Staff approval does not bypass screening.';
    }
    if (reason === 'reconciliation') {
        return 'The bot must finish restoring saved member history after a connection problem. Credit updates automatically after recovery.';
    }
    if (reason === 'attribution_review') {
        return `${attributionExplanation(original)} Staff must verify the link before approving join \`${original.id}\`. `
            + 'This check concerns invite credit, not suspected fraud.';
    }
    const held = new Map();
    for (const record of [original, current]) {
        if (record.review?.decision !== 'approve' && (record.score ?? 0) >= REVIEW_THRESHOLD) held.set(record.id, record);
    }
    const details = [...held].map(([key, record]) => `Join \`${key}\`: ${record.score}/100. `
        + clip((record.reasons ?? []).join(' '), 240)).join('\n');
    return 'Staff can approve a legitimate referral or exclude it. Each listed join needs its own decision.\n'
        + `The review threshold is ${REVIEW_THRESHOLD}/100.\n${details}`;
}

function pendingSummary(counts) {
    if (!counts.pending) return 'No pending referrals.';
    const reasons = [['pending_review', 'awaiting staff review'], ['pending_screening', 'awaiting Discord membership screening'],
        ['pending_reconciliation', 'awaiting history reconciliation']]
        .filter(([key]) => counts[key]).map(([key, label]) => `${counts[key]} ${label}`);
    const noun = counts.pending === 1 ? 'referral' : 'referrals';
    return `${counts.pending} pending ${noun}: ${reasons.join('; ')}. Pending referrals are not included in regular totals.`;
}

// Counts referrals whose original join falls from `since` up to, but not including, `until`.
function allReferralCounts(state, since = null, until = null) {
    const totals = {};
    for (const member of Object.values(state.members)) {
        const original = own(state.sessions, member.referral_id) ?? {};
        if (!original.inviter_id) continue;
        const joined = parseUtcDatetime(original.joined_at);
        if ((since && joined < since) || (until && joined >= until)) continue;
        const owner = String(original.inviter_id);
        const counts = totals[owner] ??= emptyCounts();
        counts.observed += 1;
        const [status, reason] = referralAssessment(state, member);
        if (Object.hasOwn(counts, status)) counts[status] += 1;
        if (status === 'pending') counts[reason === 'attribution_review' ? 'pending_review' : `pending_${reason}`] += 1;
        if (['qualified', 'departed', 'excluded'].includes(status)) counts.regular += 1;
        if (status === 'departed') counts.left += 1;
        else if (status === 'excluded') counts.fake += 1;
    }
    return totals;
}

function referralCounts(state, inviterId, { since = null, until = null } = {}) {
    return own(allReferralCounts(state, since, until), String(inviterId)) ?? emptyCounts();
}

function totalInvites(counts) {
    return counts.regular - counts.left - counts.fake + counts.bonus;
}

function countLine(inviterId, counts) {
    const total = totalInvites(counts);
    const noun = total === 1 ? 'invite' : 'invites';
    return `<@${inviterId}> • **${total} ${noun}.** `
        + `(${counts.regular} regular, ${counts.left} left, ${counts.fake} fake, ${counts.bonus} bonus)`;
}

// Ranks inviters, listing only members who currently hold one of `requiredRoles` when any are given.
function leaderboardRows(state, since = null, { guild = null, until = null, requiredRoles = [] } = {}) {
    const rows = Object.entries(allReferralCounts(state, since, until));
    const reachedAt = leaderboardReachedAt(state, since, until);
    const settings = trackerSettings(state.settings);
    const hiddenMembers = new Set(settings.excluded_members);
    const hiddenRoles = settings.excluded_roles;
    const required = [...new Set(requiredRoles ?? [])];
    const visible = ([owner, counts]) => {
        if (!counts.observed || hiddenMembers.has(owner)) return false;
        const held = memberRoleIds(guild?.members?.cache?.get?.(owner) ?? null);
        if (hiddenRoles.some(role => held.has(role))) return false;
        return !required.length || required.some(role => held.has(String(role)));
    };
    const reached = owner => reachedAt.get(owner) ?? Infinity;
    return rows.filter(visible).sort((first, second) => totalInvites(second[1]) - totalInvites(first[1])
        || (reached(first[0]) < reached(second[0]) ? -1 : reached(first[0]) > reached(second[0]) ? 1 : 0)
        || compareIds(first[0], second[0]));
}

function rankingPageCount(rows) {
    return Math.max(1, Math.ceil(rows.length / LEADERBOARD_PAGE_SIZE));
}

function leaderboardPageCount(state, since = null, { guild = null, until = null, requiredRoles = [] } = {}) {
    return rankingPageCount(leaderboardRows(state, since, { guild, until, requiredRoles }));
}

function hasInviteHistoryBefore(state, cutoff) {
    const baseline = parseUtcDatetime(state.baseline_at);
    if (baseline !== null && baseline < cutoff) return true;
    return Object.values(state.members).some(member => {
        const original = own(state.sessions, member.referral_id) ?? {};
        const joined = parseUtcDatetime(original.joined_at);
        return Boolean(original.inviter_id) && joined !== null && joined < cutoff;
    });
}

function headingLine(state, title, since = null, until = null, { now = null } = {}) {
    const heading = `### ${title}`;
    if (since === null && until === null) return heading;
    const reference = now ?? new Date();
    const start = since ?? reference, end = until ?? reference;
    const style = Math.abs(end - start) < 86_400_000 || utcDateKey(start) === utcDateKey(end) ? 's' : 'd';
    let period;
    if (since !== null && until !== null) period = `${formatDt(start, style)} — ${formatDt(end, style)}`;
    else if (since !== null) period = `Since ${formatDt(start, style)}`;
    else {
        period = `Until ${formatDt(end, style)}`;
        if (end <= reference && !hasInviteHistoryBefore(state, end)) period += '\n-# No invite history was recorded before this cutoff.';
    }
    return `${heading}\u2002∙\u2002${period}`;
}

function leaderboardPage(heading, rows, historyComplete, { footer, page, paged, description, rankings }) {
    const pageCount = rankingPageCount(rows);
    const shownPage = Math.max(0, Math.min(page, pageCount - 1));
    const medals = ['🥇 ', '🥈 ', '🥉 '];
    const first = shownPage * LEADERBOARD_PAGE_SIZE;
    const lines = rows.slice(first, first + LEADERBOARD_PAGE_SIZE).map(([owner, counts], offset) => {
        const index = first + offset;
        return `**${index + 1}.** ${index < 3 ? medals[index] : ''}${countLine(owner, counts)}`;
    });
    let body = lines.join('\n') || 'No leaderboard data yet.';
    const pending = {};
    for (const key of ['pending', 'pending_review', 'pending_screening', 'pending_reconciliation']) {
        pending[key] = rows.reduce((sum, [, counts]) => sum + counts[key], 0);
    }
    if (pending.pending) body += `\n\n${pendingSummary(pending)}`;
    if (!historyComplete) body += '\n\nHistory is incomplete while database recovery is pending.';
    if (pageCount > 1) body += `\n\n-# Showing ${lines.length} / ${rows.length} members`;
    if (description) {
        const separator = rankings ? `\n### ${rankings}\n` : '\n\n';
        const available = 4096 - heading.length - 1 - separator.length - body.length;
        if (available > 0) {
            const shown = description.length > available ? `${clip(description, available - 1).trimEnd()}…` : description;
            body = `${shown}${separator}${body}`;
        }
    }
    body = `${heading}\n${body}`;
    const embed = new EmbedBuilder().setDescription(clip(body, 4096)).setColor(INVITE_COLOR);
    embed.setFooter({ text: paged && pageCount > 1 ? `${footer}  •  Page ${shownPage + 1}/${pageCount}` : footer });
    return brandEmbed(embed);
}

function leaderboardEmbed(state, { since = null, page = 0, live = false, guild = null, paged = true, until = null,
    requiredRoles = [], description = null, now = null } = {}) {
    const cutoff = until ?? (since !== null && !live ? now : null);
    const rows = leaderboardRows(state, since, { guild, until: cutoff, requiredRoles });
    const title = live ? LIVE_LEADERBOARD_TITLE : 'Invites Leaderboard';
    const heading = headingLine(state, title, since, until, { now });
    return leaderboardPage(heading, rows, state.history_complete, {
        footer: live ? LIVE_LEADERBOARD_FOOTER : LEADERBOARD_FOOTER, page, paged, description,
        rankings: live ? 'Rankings' : null
    });
}

// Captures the ordered counts and coverage shown when a live board ends.
function finalLeaderboardStandings(state, { since = null, endedAt, guild = null, requiredRoles = [] }) {
    return {
        rows: leaderboardRows(state, since, { guild, until: endedAt, requiredRoles }).map(([owner, counts]) => [owner, counts]),
        heading: headingLine(state, LIVE_LEADERBOARD_TITLE, since, endedAt),
        history_complete: state.history_complete
    };
}

function finalLeaderboardEmbed(standings, { description = null, page = 0, paged = false } = {}) {
    return leaderboardPage(standings.heading, standings.rows, standings.history_complete, {
        footer: LEADERBOARD_FOOTER, page, paged, description, rankings: 'Final Rankings'
    });
}

function memberInvitesEmbed(state, memberId, { details, since = null, until = null, now = null }) {
    const cutoff = until ?? (since !== null ? now : null);
    const counts = referralCounts(state, memberId, { since, until: cutoff });
    const embed = new EmbedBuilder()
        .setDescription(`${headingLine(state, 'Invites', since, until, { now })}\n${countLine(memberId, counts)}`)
        .setColor(INVITE_COLOR);
    if (details) {
        embed.addFields(
            { name: 'Pending', value: pendingSummary(counts), inline: true },
            { name: 'Attributed unique members', value: String(counts.observed), inline: true }
        );
    }
    if (!state.history_complete) {
        embed.addFields({ name: 'History incomplete', value: 'Totals may be partial until database recovery completes.', inline: false });
    }
    embed.setFooter({ text: INVITES_FOOTER });
    return brandEmbed(embed);
}

function sortedBoards(state) {
    return Object.values(state.leaderboards ?? {}).sort((first, second) => {
        const a = first.created_at || '', b = second.created_at || '';
        if (a !== b) return a < b ? -1 : 1;
        return first.publication_id < second.publication_id ? -1 : first.publication_id > second.publication_id ? 1 : 0;
    });
}

module.exports = {
    FOOTER_TEXT,
    LOGO_URL,
    LEADERBOARD_FOOTER,
    LIVE_LEADERBOARD_FOOTER,
    LIVE_LEADERBOARD_TITLE,
    INVITES_FOOTER,
    LEADERBOARD_PAGE_SIZE,
    INVITE_COLOR,
    CASE_DECISION_STYLES,
    DECISION_LABELS,
    brandEmbed,
    auditText,
    latestAudit,
    emptyCounts,
    referralStatusText,
    attributionExplanation,
    incidentStatusText,
    referralExplanation,
    pendingSummary,
    allReferralCounts,
    referralCounts,
    countLine,
    leaderboardRows,
    rankingPageCount,
    leaderboardPageCount,
    headingLine,
    leaderboardEmbed,
    finalLeaderboardStandings,
    finalLeaderboardEmbed,
    memberInvitesEmbed,
    sortedBoards
};
