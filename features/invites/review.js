// Private staff review panel for invite cases, joins and referrals, and the Review button on staff alerts.
'use strict';

const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, LabelBuilder, MessageFlags, ModalBuilder, StringSelectMenuBuilder,
    TextDisplayBuilder, TextInputBuilder, TextInputStyle, UserSelectMenuBuilder
} = require('discord.js');
const { temporaryFailure } = require('../../utils/networkErrors.js');
const { InviteError, ReviewConflict } = require('./errors.js');
const { parseUtcDatetime, utcText } = require('./dates.js');
const { clip, stamp, text } = require('./text.js');
const { own } = require('./helpers.js');
const {
    DECISION_LABELS, attributionExplanation, auditText, incidentStatusText, latestAudit, referralExplanation,
    referralStatusText
} = require('./render.js');
const { DECIDED, REVIEW_THRESHOLD, ageSeconds, detectionEnabled, incidentRequiresReview, reviewRevision } = require('./risk.js');
const { NO_MENTIONS, allowed, formId, makeEmbed, panelId, privateReply, setFooter, updateNotice } = require('./panels.js');

const REVIEW_MODES = Object.freeze({ suspicious: 'Needs review', incidents: 'All cases', history: 'Join history', invited: 'Referrals' });
const MODE_DESCRIPTIONS = Object.freeze({
    suspicious: 'Cases waiting for a staff decision',
    incidents: 'Every case, including notices and earlier decisions',
    history: 'Each join with its referral status and risk checks',
    invited: 'Members whose referral credits this member'
});
const EMPTY_TEXT = Object.freeze({
    suspicious: 'No cases need a staff decision.',
    incidents: 'No invite cases are recorded.',
    history: 'No matching join records. Tracking cannot reconstruct historical inviters.',
    invited: 'No referrals are credited to this member.'
});
const CASE_MODES = new Set(['suspicious', 'incidents']);
const CASE_TITLES = Object.freeze({ attribution: 'Inviter notice', member: 'Risky join', cohort: 'Suspicious joining group',
    churn: 'Rapid departures', inviter: 'Unusual referrals from one inviter' });
const FORM_TITLES = Object.freeze({ 'approve:case': 'Approve case', 'exclude:case': 'Exclude case', 'approve:join': 'Approve join',
    'exclude:join': 'Exclude join', 'correct:join': 'Correct inviter' });
const REFERRALS_PAGE_SIZE = 10;
const SELECT_LIMIT = 25;

function compareText(first, second) {
    return first < second ? -1 : first > second ? 1 : 0;
}

function incomplete(state) {
    return state.history_complete ? '' : '\nHistory is incomplete while database recovery is pending.';
}

function decisionOf(record) {
    return record.review?.decision;
}

function decisionText(record) {
    if (DECIDED.has(decisionOf(record))) return DECISION_LABELS[decisionOf(record)];
    return record.attribution === 'staff_corrected' ? DECISION_LABELS.correct : 'No decision';
}

function utcTextOrUnknown(value) {
    const parsed = parseUtcDatetime(value);
    return parsed ? utcText(parsed) : 'an unknown time';
}

// Shows when the account was made and how old it was on joining, the evidence for inviter patterns.
function accountText(record) {
    const days = ageSeconds(record) / 86400;
    if (days === Infinity) return 'account creation date unknown';
    const whole = Math.floor(days);
    const age = days < 1 ? 'under 1 day' : `${whole} day${whole === 1 ? '' : 's'}`;
    return `created ${stamp(record.created_at)} · ${age} old at join`;
}

function setLabelFooter(embed, label) {
    return setFooter(embed, `Crow Control Invites · ${label}`);
}

// Returns a case's joins with undecided joins first, so the most relevant ones fit Discord's list limits.
function caseJoins(state, caseRecord) {
    return caseRecord.records.map(key => state.sessions[key]).sort((first, second) =>
        Number(DECIDED.has(decisionOf(first))) - Number(DECIDED.has(decisionOf(second)))
        || compareText(first.joined_at, second.joined_at) || compareText(first.id, second.id));
}

function isRejoin(state, record) {
    const original = own(state.members, record.member_id)?.referral_id;
    return Boolean(record.did_rejoin) || (original !== undefined && original !== null && original !== record.id);
}

// Returns the case or join IDs listed by a review mode, newest first.
function reviewEntries(state, memberId, mode) {
    const member = memberId === null || memberId === undefined ? null : String(memberId);
    if (CASE_MODES.has(mode)) {
        return Object.values(state.incidents).sort((first, second) => compareText(second.updated_at, first.updated_at))
            .filter(caseRecord => (mode === 'incidents' || incidentRequiresReview(state, caseRecord))
                && (member === null || caseRecord.records.some(key => state.sessions[key].member_id === member)))
            .map(caseRecord => caseRecord.id);
    }
    if (mode === 'invited') {
        return Object.values(state.members).map(info => own(state.sessions, info.referral_id)).filter(Boolean)
            .sort((first, second) => compareText(second.joined_at, first.joined_at))
            .filter(record => member !== null && record.inviter_id === member).map(record => record.id);
    }
    return Object.values(state.sessions).sort((first, second) => compareText(second.joined_at, first.joined_at))
        .filter(record => member === null || record.member_id === member).map(record => record.id);
}

function joinEmbed(state, record) {
    const owner = record.inviter_id ? `<@${record.inviter_id}>` : 'Unknown';
    const embed = makeEmbed('Join details', `<@${record.member_id}> · \`${record.id}\`${incomplete(state)}`);
    const member = own(state.members, record.member_id) ?? {};
    embed.addFields({ name: 'Referral', value: `**${referralStatusText(state, member)}**\n`
        + `Original referral: \`${member.referral_id || 'None recorded'}\``, inline: false });
    let explanation = referralExplanation(state, member);
    if (record.id !== member.referral_id && member.referral_id) {
        explanation = `Rejoins keep the original inviter and do not earn an extra invite.\n${explanation}`;
    }
    embed.addFields({ name: 'Why / next step', value: clip(explanation, 1024), inline: false });
    const cases = Object.values(state.incidents).filter(caseRecord => caseRecord.records.includes(record.id)
        && incidentRequiresReview(state, caseRecord));
    if (cases.length) {
        embed.addFields({ name: 'Open cases with this join', value: cases.slice(0, 5)
            .map(caseRecord => `${own(CASE_TITLES, caseRecord.kind) ?? 'Invite case'} · \`${caseRecord.id}\``).join('\n'), inline: false });
    }
    embed.addFields({ name: 'Invite used for this join', value: clip(`Link owner: ${owner}\n`
        + `Code: ${text(record.invite_code || 'Unknown / multiple')}\n${attributionExplanation(record)}`, 1024), inline: false });
    embed.addFields({ name: 'Dates', value: `Account created: ${stamp(record.created_at)}\nJoined: ${stamp(record.joined_at)}\n`
        + `Left: ${record.left_at ? stamp(record.left_at) : 'No departure recorded'}`, inline: false });
    if (detectionEnabled(state)) {
        let reasons = (record.reasons ?? []).join('\n') || 'No risk signals detected.';
        if (DECIDED.has(decisionOf(record))) reasons += '\nA staff decision is already recorded for this join.';
        else reasons += (record.score ?? 0) >= REVIEW_THRESHOLD ? '\nThis join needs staff risk review.'
            : '\nThis score does not require staff risk review.';
        embed.addFields({ name: `Risk checks for this join: ${record.score ?? 0}/100 (review at ${REVIEW_THRESHOLD})`,
            value: clip(reasons, 1024), inline: false });
    } else {
        embed.addFields({ name: 'Risk checks for this join', value: 'Risk detection is turned off in `/invites config`, '
            + 'so joins are not checked for risk and risk scores do not hold referral credit.', inline: false });
    }
    const details = (record.evidence?.candidates ?? []).slice(0, 8).map(candidate => `${text(candidate.code)}: `
        + `+${candidate.delta} use(s), owner ${candidate.inviter_id ? `<@${candidate.inviter_id}>` : 'unknown'}`).join('\n');
    if (details) embed.addFields({ name: 'Observed invite counts', value: clip(details, 1024), inline: false });
    const reviews = record.review_history ?? [];
    if (reviews.length) {
        embed.addFields({ name: `Latest decision (${reviews.length} recorded)`, value: clip(auditText(reviews.at(-1)), 1024), inline: false });
    }
    return embed;
}

function caseNextStep(state, caseRecord) {
    let step;
    if (incidentRequiresReview(state, caseRecord)) {
        if (caseRecord.kind === 'attribution') {
            step = 'Confirm the possible link owner using the candidate links, then select **Approve case**. '
                + 'If independent evidence shows a different inviter, open the join below and select **Correct inviter**.';
        } else if (caseRecord.kind === 'inviter') {
            step = "These referrals still count toward the inviter's total. Approve the case if the accounts are real "
                + 'members, or open a join below and exclude the ones that are fake. An admin can stop these flags '
                + 'for a known promoter under **Trusted inviters** in `/invites config`.';
        } else {
            step = 'Approve legitimate joins or exclude them from referral credit. A case decision applies to every join '
                + 'in the case; open a join below to decide on one member.';
            if (!detectionEnabled(state)) step += ' Risk detection is turned off, so these referrals count unless staff exclude them.';
        }
    } else if (caseRecord.status === 'cleared') {
        step = 'These joins no longer meet the review threshold. No decision is needed.';
    } else if (caseRecord.kind === 'attribution' && ['open', 'informational'].includes(caseRecord.status)) {
        step = 'No decision is needed. If independent evidence identifies an inviter, open the join below and select '
            + '**Correct inviter**.';
    } else {
        step = "A decision is recorded. Approving or excluding again replaces it; earlier decisions stay in each join's history.";
    }
    return `${step} Attribution identifies the link owner; the actual sharer may differ. No automatic punishment.`;
}

function candidateLines(records, limit = 8) {
    const candidates = new Map();
    for (const record of records) for (const item of record.evidence?.candidates ?? []) candidates.set(item.code, item);
    return [...candidates.values()].slice(0, limit).map(item => `${text(item.code)}: +${item.delta} use(s), `
        + (item.inviter_id ? `owner <@${item.inviter_id}>` : 'owner unknown'));
}

function caseEmbed(state, caseRecord) {
    const records = caseJoins(state, caseRecord);
    const explanation = caseRecord.kind === 'attribution'
        ? [...new Set(records.map(attributionExplanation))].join('\n') : caseRecord.reasons.join('\n');
    const title = `${own(CASE_TITLES, caseRecord.kind) ?? 'Invite case'} · ${incidentStatusText(state, caseRecord)}`;
    const embed = makeEmbed(clip(title, 256), clip(explanation, 1500) + incomplete(state));
    const noun = records.length === 1 ? 'join' : 'joins';
    embed.addFields({ name: 'Case', value: `\`${caseRecord.id}\` · ${records.length} ${noun} · updated ${stamp(caseRecord.updated_at)}`,
        inline: false });
    const lines = [];
    let size = 0;
    for (const record of records) {
        const parts = [`<@${record.member_id}>`];
        if (caseRecord.kind === 'attribution') parts.push(`link owner ${record.inviter_id ? `<@${record.inviter_id}>` : 'unknown'}`);
        else if (caseRecord.kind === 'inviter') parts.push(accountText(record));
        else parts.push(`${record.score ?? 0}/100`);
        if (isRejoin(state, record)) parts.push('rejoin');
        parts.push(decisionText(record), `\`${record.id}\``);
        const line = parts.join(' · ');
        if (size + line.length > 900) break;
        lines.push(line);
        size += line.length + 1;
    }
    const hidden = records.length - lines.length;
    if (hidden) {
        lines.push(`…and ${hidden} more.${records.length > SELECT_LIMIT ? ` The list below shows the first ${SELECT_LIMIT}.` : ''}`);
    }
    embed.addFields({ name: 'Joins', value: lines.join('\n'), inline: false });
    const candidates = candidateLines(records);
    if (caseRecord.kind === 'attribution' && candidates.length) {
        embed.addFields({ name: 'Candidate links (not confirmed)', value: clip(candidates.join('\n'), 1024), inline: false });
    }
    embed.addFields({ name: 'Next step', value: caseNextStep(state, caseRecord), inline: false });
    const latest = latestAudit(records);
    if (latest) embed.addFields({ name: 'Latest decision', value: clip(auditText(latest), 1024), inline: false });
    return embed;
}

function referralsEmbed(state, memberId, entries) {
    const lines = entries.map(key => {
        const record = state.sessions[key];
        const status = referralStatusText(state, own(state.members, record.member_id) ?? {});
        return `<@${record.member_id}> · **${status}** · \`${key}\``;
    });
    return makeEmbed('Referrals', `Members whose original referral credits <@${memberId}>. `
        + `Open one from the list below to review it.\n\n${lines.join('\n')}${incomplete(state)}`);
}

// Builds one page of a review mode: one case or join per page, or a list of referrals.
function reviewPage(state, memberId, mode, page = 0) {
    const entries = reviewEntries(state, memberId, mode);
    const size = mode === 'invited' ? REFERRALS_PAGE_SIZE : 1;
    const pageCount = Math.max(1, Math.ceil(entries.length / size));
    const shownPage = Math.max(0, Math.min(page, pageCount - 1));
    const shown = entries.slice(shownPage * size, (shownPage + 1) * size);
    let embed;
    if (!shown.length) embed = makeEmbed(REVIEW_MODES[mode], EMPTY_TEXT[mode] + incomplete(state));
    else if (mode === 'invited') embed = referralsEmbed(state, memberId, shown);
    else if (mode === 'history') embed = joinEmbed(state, state.sessions[shown[0]]);
    else embed = caseEmbed(state, state.incidents[shown[0]]);
    const position = mode === 'invited' ? `Page ${shownPage + 1}/${pageCount}`
        : entries.length ? `${shownPage + 1} of ${entries.length}` : 'No entries';
    setLabelFooter(embed, `${REVIEW_MODES[mode]} · ${position}`);
    return { embed, entries: shown, page: shownPage, pageCount };
}

function formDetails(state, kind, key) {
    if (kind === 'case') {
        const records = state.incidents[key].records.map(item => state.sessions[item]);
        const decided = records.filter(record => DECIDED.has(decisionOf(record))).length;
        return { subject: '', count: records.length, current: decided ? `${decided} of ${records.length} joins already have a decision.` : '' };
    }
    const record = state.sessions[key];
    const reviews = record.review_history ?? [];
    let current = '';
    if (reviews.length) {
        const last = reviews.at(-1);
        current = `Current decision: ${own(DECISION_LABELS, last.decision) ?? last.decision} on ${utcTextOrUnknown(last.at)}. `
            + `Reason: ${text(last.reason)}`;
    }
    return { subject: text(record.username), count: 1, current };
}

function formExplanation(form) {
    const { target: key } = form;
    const { subject, count, current } = form.details;
    const explanation = {
        'approve:join': `Approve join \`${key}\` (${subject}). Approval confirms the join may earn referral credit `
            + 'once other checks pass. It cannot fill in an unknown inviter; use **Correct inviter** for that.',
        'exclude:join': `Exclude join \`${key}\` (${subject}) from referral credit. The inviter's total shows it as fake.`,
        'approve:case': `Approve all ${count} joins in case \`${key}\`, including joins that already have a decision. `
            + 'To decide on one member, close this form and open the join from the case page.',
        'exclude:case': `Exclude all ${count} joins in case \`${key}\` from referral credit, including joins that `
            + 'already have a decision. To decide on one member, close this form and open the join from the case page.',
        'correct:join': `Set the inviter for join \`${key}\` (${subject}). The selected member receives the referral `
            + 'credit. Use this only with independent evidence; it does not approve unresolved risk findings.'
    }[`${form.decision}:${form.kind}`];
    return explanation + (current ? `\n\n${current}` : '');
}

function formConfirmation(form, inviterId) {
    if (form.decision === 'correct') return `Inviter for join \`${form.target}\` set to <@${inviterId}>. The reason and reviewer are saved.`;
    const outcome = form.decision === 'approve' ? 'approved' : 'excluded from referral credit';
    const subject = form.kind === 'case' ? `All ${form.details.count} joins in case \`${form.target}\`` : `Join \`${form.target}\``;
    return `${subject} ${outcome}. The reason and reviewer are saved.`;
}

function reviewModal(session, decision) {
    const [kind, key] = session.target;
    const form = { type: 'review', decision, kind, target: key, revision: session.revision, details: session.details };
    const modal = new ModalBuilder().setCustomId(formId(session, form)).setTitle(FORM_TITLES[`${decision}:${kind}`])
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(clip(formExplanation(form), 4000)));
    if (decision === 'correct') {
        modal.addLabelComponents(new LabelBuilder().setLabel('Inviter to credit')
            .setDescription('The member who actually invited this join.')
            .setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId('inviter')
                .setPlaceholder('Search for the member to credit').setMinValues(1).setMaxValues(1).setRequired(true)));
    }
    modal.addLabelComponents(new LabelBuilder().setLabel('Reason')
        .setDescription('5–500 characters. Saved with your name and the time.')
        .setTextInputComponent(new TextInputBuilder().setCustomId('reason').setStyle(TextInputStyle.Paragraph)
            .setMinLength(5).setMaxLength(500).setPlaceholder('Describe the evidence behind this decision.')));
    return modal;
}

function button(session, action, label, { style = ButtonStyle.Secondary, emoji = null, disabled = false } = {}) {
    const item = new ButtonBuilder().setCustomId(panelId(session, action)).setLabel(label).setStyle(style).setDisabled(disabled);
    if (emoji) item.setEmoji(emoji);
    if (!disabled) session.actions.add(action);
    return item;
}

function actionRow(session, state) {
    const [kind, key] = session.target;
    session.revision = reviewRevision(state, key);
    session.details = formDetails(state, kind, key);
    const noun = kind === 'case' ? 'case' : 'join';
    const buttons = [button(session, 'approve', `Approve ${noun}`, { style: ButtonStyle.Success }),
        button(session, 'exclude', `Exclude ${noun}`, { style: ButtonStyle.Danger })];
    if (kind === 'join') {
        const record = state.sessions[key];
        const original = own(state.members, record.member_id)?.referral_id ?? null;
        if ((original === null || original === key) && !record.bot) {
            buttons.push(button(session, 'correct', 'Correct inviter'));
        } else if (own(state.sessions, original)) {
            session.originalTarget = original;
            buttons.push(button(session, 'original', 'Open original join'));
        }
    }
    return new ActionRowBuilder().addComponents(buttons);
}

function joinSelectRow(session, records, placeholder) {
    session.actions.add('join');
    return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(panelId(session, 'join'))
        .setPlaceholder(placeholder).addOptions(records.slice(0, SELECT_LIMIT).map(record => ({
            label: clip(record.username || record.member_id, 100), value: record.id,
            description: clip(`Joined ${utcTextOrUnknown(record.joined_at)} · ${decisionText(record)}`, 100)
        }))));
}

function modeSelectRow(session) {
    session.actions.add('mode');
    return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(panelId(session, 'mode'))
        .setPlaceholder('Choose what to review').addOptions(Object.entries(REVIEW_MODES)
            .filter(([value]) => value !== 'invited' || session.memberId !== null)
            .map(([value, label]) => ({ label, value, description: MODE_DESCRIPTIONS[value], default: value === session.mode }))));
}

// One private panel for browsing cases, joins and referrals and saving staff decisions. `focus` is a stack of
// opened entries: a case opened from an alert, a join opened from a case, or an original referral opened from a
// rejoin. Back returns to the previous entry, then to the selected list.
function renderReview(session, state) {
    session.target = session.revision = session.details = session.originalTarget = null;
    session.actions = new Set();
    let joins = [], placeholder = '', page = null, embed;
    if (session.focus.length) {
        const [kind, key] = session.focus.at(-1);
        const entry = own(kind === 'case' ? state.incidents : state.sessions, key);
        if (!entry) {
            embed = makeEmbed('Entry not available', 'This case or join is no longer stored. Select **Back** to continue.');
        } else {
            embed = kind === 'case' ? caseEmbed(state, entry) : joinEmbed(state, entry);
            session.target = [kind, key];
        }
        setLabelFooter(embed, `${kind === 'case' ? 'Case' : 'Join'} ${key}`);
    } else {
        page = reviewPage(state, session.memberId, session.mode, session.page);
        session.page = page.page;
        embed = page.embed;
        if (page.entries.length && session.mode === 'invited') {
            joins = page.entries.map(key => state.sessions[key]);
            placeholder = 'Open a referral to review it';
        } else if (page.entries.length) {
            session.target = [CASE_MODES.has(session.mode) ? 'case' : 'join', page.entries[0]];
        }
    }
    const rows = [];
    if (session.target) {
        rows.push(actionRow(session, state));
        if (session.target[0] === 'case') {
            joins = caseJoins(state, state.incidents[session.target[1]]);
            placeholder = 'Open a join from this case';
        }
    }
    if (joins.length) rows.push(joinSelectRow(session, joins, placeholder));
    if (session.focus.length) {
        rows.push(new ActionRowBuilder().addComponents(button(session, 'back', 'Back', { emoji: '⬅️' })));
    } else {
        rows.push(modeSelectRow(session));
        if (page.pageCount > 1) {
            rows.push(new ActionRowBuilder().addComponents(
                button(session, 'previous', 'Previous', { emoji: '◀️', disabled: page.page === 0 }),
                button(session, 'next', 'Next', { emoji: '▶️', disabled: page.page >= page.pageCount - 1 })));
        }
    }
    return { embeds: [embed], components: rows };
}

function reviewSession(context, ownerId, memberId, mode, focus = []) {
    return context.sessions.create('review', { ownerId, admin: false, memberId: memberId ?? null, mode, page: 0, focus: [...focus] });
}

async function refreshReview(context, interaction, session, content = null) {
    const state = await context.tracker.read();
    await interaction.editReply({ content: updateNotice(content), ...renderReview(session, state), allowedMentions: NO_MENTIONS });
}

async function handleReviewComponent(context, interaction, session, action) {
    if (!session.actions?.has(action)) return false;
    context.sessions.touch(session);
    if (['approve', 'exclude', 'correct'].includes(action)) {
        await interaction.showModal(reviewModal(session, action));
        return true;
    }
    if (action === 'mode') {
        const mode = interaction.values?.[0];
        if (!Object.hasOwn(REVIEW_MODES, mode) || (mode === 'invited' && session.memberId === null)) return false;
        session.mode = mode;
        session.page = 0;
    } else if (action === 'join') {
        session.focus.push(['join', interaction.values?.[0]]);
    } else if (action === 'original') {
        session.focus.push(['join', session.originalTarget]);
    } else if (action === 'back') {
        session.focus.pop();
    } else if (action === 'previous' || action === 'next') {
        session.page += action === 'next' ? 1 : -1;
    }
    await interaction.deferUpdate();
    await refreshReview(context, interaction, session);
    return true;
}

async function submitReviewForm(context, interaction, session, form) {
    if (!session || !form || interaction.user.id !== session.ownerId || !allowed(context.access, interaction, { staff: true })) {
        await privateReply(interaction, "This form requires its requester's active review panel and current staff access. "
            + 'Run `/invites review` again.');
        return;
    }
    await interaction.deferUpdate();
    context.sessions.touch(session);
    const inviterId = form.decision === 'correct' ? interaction.fields.getSelectedUsers('inviter')?.first()?.id ?? null : null;
    try {
        await context.tracker.review(form.target, form.decision, interaction.fields.getTextInputValue('reason'),
            interaction.user.id, inviterId, { expectedRevision: form.revision });
    } catch (error) {
        if (error instanceof ReviewConflict) {
            await refreshReview(context, interaction, session, 'This entry changed after the form opened, so nothing was saved. '
                + 'Check the latest details below and try again.');
            return;
        }
        if (error instanceof InviteError) {
            await privateReply(interaction, error.message);
            return;
        }
        throw error;
    }
    await refreshReview(context, interaction, session, formConfirmation(form, inviterId));
}

// Opens the review panel on the case shown in a staff alert, including alerts sent before a restart.
async function openCaseReview(context, interaction, caseId) {
    if (!allowed(context.access, interaction, { staff: true })) {
        await interaction.reply({ content: 'Reviewing invite cases requires the guild leader, Admin or Officer role.',
            flags: MessageFlags.Ephemeral });
        return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
        const state = await context.tracker.read();
        if (!own(state.incidents, caseId)) {
            await interaction.editReply({ content: 'This invite case is no longer available. Run `/invites review` to see current cases.' });
            return;
        }
        const session = reviewSession(context, interaction.user.id, null, 'suspicious', [['case', caseId]]);
        await interaction.editReply({ ...renderReview(session, state), allowedMentions: NO_MENTIONS });
    } catch (error) {
        if (error instanceof InviteError) {
            await interaction.editReply({ content: error.message, allowedMentions: NO_MENTIONS });
            return;
        }
        if (temporaryFailure(error)) console.log('[CC LOG] Invite case review panel could not be opened:', error?.code ?? error?.name);
        else console.error('[CC LOG] Invite case review panel could not be opened.', error);
        await interaction.editReply({ content: 'The review panel could not be opened. Try `/invites review` instead.' }).catch(() => {});
    }
}

module.exports = {
    REVIEW_MODES,
    CASE_TITLES,
    reviewEntries,
    joinEmbed,
    caseNextStep,
    caseEmbed,
    reviewPage,
    renderReview,
    reviewSession,
    handleReviewComponent,
    submitReviewForm,
    openCaseReview
};
