// CC-Bot's side of the screenshot handoff. Revenant's 128 MiB host cannot read some scout screenshots; Revenant queues them
// in the MySQL DB table `pvp_scout_ocr_handoffs`, which CC-Bot creates. CC-Bot reads them with its own OCR, stores the text for Revenant to
// apply, keeps a status message for each in its scout log and removes finished rows after 30 days.
'use strict';

const { EmbedBuilder, escapeMarkdown } = require('discord.js');

const OCR_HANDOFF_TABLE = 'pvp_scout_ocr_handoffs';
const MAX_ATTEMPTS = 3;
const POLL_MS = 30_000;
// A screenshot still marked as being read this long after it was claimed was left by a reader that stopped.
const STALE_CLAIM_MINUTES = 10;
const KEY = 'message_id = ? AND channel_id = ? AND attachment_id = ?';
// Finished screenshots are kept this long, so a scout's later edit reuses the text instead of reading the screenshot again.
const KEEP_FINISHED_DAYS = 30;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60_000;

function parseJson(value, fallback) {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'object') return value;
    try { return JSON.parse(value); } catch { return fallback; }
}

function jobKey(job) {
    return [String(job.message_id), String(job.channel_id), String(job.attachment_id)];
}

function jobLabel(job) {
    return `screenshot "${String(job.attachment_name || 'image').replace(/\s+/gu, ' ').slice(0, 100)}" of scout message ${job.message_id}`;
}

class ScoutOcrHandoffQueue {
    constructor({ db, channelId } = {}) {
        this.db = db;
        this.channelId = String(channelId || '');
    }

    // Claims the oldest waiting screenshot, or one a stopped reader left behind.
    async claimNext() {
        const claimable = `(status = 'pending' OR (status = 'reading'
            AND claimed_at < UTC_TIMESTAMP(3) - INTERVAL ${STALE_CLAIM_MINUTES} MINUTE))`;
        const [rows] = await this.db.query(`
            SELECT message_id, channel_id, attachment_id FROM pvp_scout_ocr_handoffs
            WHERE channel_id = ? AND ${claimable} ORDER BY requested_at, message_id LIMIT 1
        `, [this.channelId]);
        const candidate = rows?.[0];
        if (!candidate) return null;
        const [result] = await this.db.query(`
            UPDATE pvp_scout_ocr_handoffs SET status = 'reading', claimed_at = UTC_TIMESTAMP(3), attempts = attempts + 1
            WHERE ${KEY} AND ${claimable}
        `, jobKey(candidate));
        if (!Number(result?.affectedRows || 0)) return null;
        return this.get(candidate);
    }

    async get(job) {
        const [rows] = await this.db.query(`SELECT * FROM pvp_scout_ocr_handoffs WHERE ${KEY}`, jobKey(job));
        return rows?.[0] || null;
    }

    async complete(job, result) {
        await this.db.query(`
            UPDATE pvp_scout_ocr_handoffs SET status = 'done', result_json = ?, error = NULL, completed_at = UTC_TIMESTAMP(3)
            WHERE ${KEY} AND status = 'reading'
        `, [JSON.stringify(result), ...jobKey(job)]);
    }

    // Puts a screenshot back in the queue after a failed attempt, or ends it after the last one.
    async fail(job, error, { final }) {
        await this.db.query(`
            UPDATE pvp_scout_ocr_handoffs SET status = ?, error = ?, completed_at = IF(? = 'failed', UTC_TIMESTAMP(3), NULL)
            WHERE ${KEY} AND status = 'reading'
        `, [final ? 'failed' : 'pending', String(error || '').slice(0, 500), final ? 'failed' : 'pending', ...jobKey(job)]);
    }

    async setAlert(job, alertMessageId, final) {
        await this.db.query(`
            UPDATE pvp_scout_ocr_handoffs SET alert_message_id = COALESCE(?, alert_message_id), alert_final = ?
            WHERE ${KEY}
        `, [alertMessageId ? String(alertMessageId) : null, final ? 1 : 0, ...jobKey(job)]);
    }

    // Removes screenshots both bots are finished with: applied by Revenant (or noted as given up), with a final status message.
    async removeFinished(limit = 500) {
        const [result] = await this.db.query(`
            DELETE FROM pvp_scout_ocr_handoffs
            WHERE channel_id = ? AND status IN ('done','failed') AND applied_at IS NOT NULL AND alert_final = 1
              AND applied_at < UTC_TIMESTAMP(3) - INTERVAL ${KEEP_FINISHED_DAYS} DAY
            LIMIT ?
        `, [this.channelId, Number(limit)]);
        return Number(result?.affectedRows || 0);
    }

    // Read screenshots Revenant has applied since CC-Bot last updated their status message.
    async appliedWithOpenAlerts(limit = 10) {
        const [rows] = await this.db.query(`
            SELECT * FROM pvp_scout_ocr_handoffs
            WHERE channel_id = ? AND status = 'done' AND applied_at IS NOT NULL AND alert_final = 0
            ORDER BY applied_at LIMIT ?
        `, [this.channelId, Number(limit)]);
        return rows || [];
    }
}

// The status message CC-Bot keeps up to date in its scout log for each screenshot it reads for Revenant.
function handoffStatusPayload(job, { result = null, requesterName = 'Revenant', helperName = 'CC-Bot', footer = '' } = {}) {
    const attempts = `attempt ${Math.min(Number(job.attempts || 0), MAX_ATTEMPTS)} of ${MAX_ATTEMPTS}`;
    const error = escapeMarkdown(String(job.error || 'No error details were available.')).slice(0, 500);
    const states = {
        reading: [0x5865F2, `🔄 Reading the screenshot (${attempts}).`],
        retry: [0xFEE75C, `🔁 Could not read it (${attempts}): ${error} It will try again.`],
        read: [0x57F287, `✅ Read. Waiting for ${requesterName} to update the report.`],
        applied: [0x57F287, `✅ Read, and ${requesterName} updated the report with the screenshot's text.`],
        deleted: [0xFEE75C, `⚠️ Read, but the scout message was deleted before ${requesterName} could update the report.`],
        skipped: [0xFEE75C, `⚠️ Read, but ${requesterName} could no longer update this message.`],
        failed: [0xED4245, `❌ ${helperName} could not read it either (${attempts}): ${error}`]
    };
    const state = job.status === 'reading' ? 'reading'
        : job.status === 'pending' ? 'retry'
            : job.status === 'failed' ? 'failed'
                : job.apply_status === 'applied' ? 'applied'
                    : job.apply_status === 'message_deleted' ? 'deleted'
                        : job.apply_status ? 'skipped' : 'read';
    const [color, status] = states[state];
    const read = result || parseJson(job.result_json, null);
    const embed = new EmbedBuilder().setColor(color).setTitle(`🔁 ${requesterName} Screenshot Handoff`)
        .setDescription(`${requesterName} could not read a scout screenshot, so ${helperName} is reading it.`)
        .addFields(
            { name: 'Screenshot', value: escapeMarkdown(String(job.attachment_name || 'image')).slice(0, 256), inline: true },
            { name: 'Scout Message', value: job.source_url ? `[Jump to message](${job.source_url})` : `\`${job.message_id}\``, inline: true },
            { name: `${requesterName}'s error`, value: escapeMarkdown(String(job.requester_error || 'Unknown')).slice(0, 1024) },
            { name: 'Status', value: status.slice(0, 1024) })
        .setFooter({ text: `${footer ? `${footer} • ` : ''}Scout Message ID: ${job.message_id}`.slice(0, 256) })
        .setTimestamp(new Date());
    if (read?.focusedIgn && job.status === 'done') {
        embed.addFields({ name: 'Opponent read from the screenshot', value: escapeMarkdown(String(read.focusedIgn)).slice(0, 256), inline: true });
    }
    return { embeds: [embed], allowedMentions: { parse: [] } };
}

// Reads the screenshots Revenant handed over, one at a time through CC-Bot's shared OCR queue.
class ScoutOcrHandoffReader {
    constructor({ store, ocr, auditLogger = null, ensureTable = null, logPrefix = '[PvP Scout] Screenshot handoff:',
        requesterName = 'Revenant', helperName = 'CC-Bot', footer = '', pollMs = POLL_MS, jobsPerPoll = 5,
        cleanupIntervalMs = CLEANUP_INTERVAL_MS, now = Date.now, schedule = setInterval, cancel = clearInterval } = {}) {
        Object.assign(this, { store, ocr, auditLogger, ensureTable, logPrefix, requesterName, helperName, footer, pollMs,
            jobsPerPoll, cleanupIntervalMs, now, schedule, cancel });
        this.lastCleanupAt = null;
        this.timer = null;
        this.running = null;
        this.ready = false;
        this.stopped = false;
        this.lastProblem = { text: '', at: 0 };
    }

    start() {
        if (this.timer || this.stopped) return;
        this.timer = this.schedule(() => { void this.poll(); }, this.pollMs);
        this.timer?.unref?.();
        void this.poll();
    }

    async stop() {
        this.stopped = true;
        if (this.timer) this.cancel(this.timer);
        this.timer = null;
        await this.running?.catch(() => {});
        await this.ocr?.close?.();
    }

    poll() {
        if (this.stopped) return Promise.resolve();
        if (this.running) return this.running;
        this.running = (async () => {
            try {
                if (!this.ready) {
                    await this.ensureTable?.();
                    this.ready = true;
                }
                await this.closeAppliedAlerts();
                for (let count = 0; count < this.jobsPerPoll && !this.stopped; count++) {
                    const job = await this.store.claimNext();
                    if (!job) break;
                    await this.read(job);
                }
                if (!this.stopped) await this.removeFinished();
            } catch (error) {
                if (error?.code !== 'BOT_SHUTTING_DOWN') this.noteProblem(error);
            } finally {
                this.running = null;
            }
        })();
        return this.running;
    }

    // Repeated storage problems are logged once every ten minutes, not on every poll.
    noteProblem(error) {
        const message = String(error?.message || error);
        // A database outage names the remaining seconds until its next check.
        const text = message.replace(/\d+/gu, '#');
        const now = Date.now();
        if (text === this.lastProblem.text && now - this.lastProblem.at < 10 * 60_000) return;
        this.lastProblem = { text, at: now };
        console.warn(`${this.logPrefix} Could not check handed-over screenshots: ${message}`);
    }

    async read(job) {
        if (Number(job.attempts) > MAX_ATTEMPTS) {
            return this.finishFailure(job, `${this.helperName} stopped while reading it ${MAX_ATTEMPTS} times.`);
        }
        await this.showStatus(job);
        const request = parseJson(job.request_json, {});
        const result = await this.ocr.analyzeAttachment(
            { id: String(job.attachment_id), name: job.attachment_name || 'image', url: job.image_url },
            String(job.message_id), request.opponentIgn || null, request.memberContext || {});
        if (this.stopped && result?.error) return null;
        if (result && !result.error) {
            await this.store.complete(job, result);
            console.log(`${this.logPrefix} Read ${jobLabel(job)} for ${this.requesterName}.`);
            return this.showStatus({ ...job, status: 'done', error: null }, { result });
        }
        const error = result?.error || 'Image could not be processed.';
        if (Number(job.attempts) < MAX_ATTEMPTS) {
            await this.store.fail(job, error, { final: false });
            console.log(`${this.logPrefix} Could not read ${jobLabel(job)} (attempt ${job.attempts} of ${MAX_ATTEMPTS}): ${error} It will try again.`);
            return this.showStatus({ ...job, status: 'pending', error });
        }
        return this.finishFailure(job, error);
    }

    async finishFailure(job, error) {
        await this.store.fail(job, error, { final: true });
        // DiscordDiagnosticLogger also posts this warning to the scout log and tags the owner.
        console.warn(`${this.logPrefix} ${this.helperName} could not read ${jobLabel(job)} for ${this.requesterName} either `
            + `(${job.source_url || 'no link'}): ${error}`);
        return this.showStatus({ ...job, status: 'failed', error }, { final: true });
    }

    // Runs at most once every six hours; a failure is logged and tried again then.
    async removeFinished() {
        if (this.lastCleanupAt !== null && this.now() - this.lastCleanupAt < this.cleanupIntervalMs) return 0;
        this.lastCleanupAt = this.now();
        try {
            const removed = await this.store.removeFinished();
            if (removed) console.log(`${this.logPrefix} Removed ${removed} finished screenshot handoff(s) older than ${KEEP_FINISHED_DAYS} days.`);
            return removed;
        } catch (error) {
            if (error?.code !== 'BOT_SHUTTING_DOWN') this.noteProblem(error);
            return 0;
        }
    }

    async closeAppliedAlerts() {
        for (const job of await this.store.appliedWithOpenAlerts()) {
            if (this.stopped) return;
            await this.showStatus(job, { final: true });
        }
    }

    async showStatus(job, { result = null, final = false } = {}) {
        if (!this.auditLogger?.upsert) {
            if (final) await this.store.setAlert(job, null, true);
            return null;
        }
        const messageId = await this.auditLogger.upsert(() => handoffStatusPayload(job, { result,
            requesterName: this.requesterName, helperName: this.helperName, footer: this.footer }),
        job.alert_message_id, `screenshot handoff status for ${job.message_id}`);
        if (messageId) job.alert_message_id = String(messageId);
        await this.store.setAlert(job, messageId, final);
        return messageId;
    }
}

module.exports = { OCR_HANDOFF_TABLE, MAX_ATTEMPTS, KEEP_FINISHED_DAYS, ScoutOcrHandoffQueue, ScoutOcrHandoffReader,
    handoffStatusPayload };
