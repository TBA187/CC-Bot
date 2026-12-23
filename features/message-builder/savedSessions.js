// Saves open builder sessions, so that their private previews and forms keep working after a restart.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { readJsonObject, writeJsonIfChanged } = require('../../utils/jsonFile.js');
const { EmbedDraft, EmbedFieldDraft, EmbedMediaDraft, ImportedAttachment, MessageAttachmentDraft, attachmentId, attachmentName,
    attachmentType, embedPayload, formatEmbedTimestamp, parseEmbedTimestamp, readAttachmentBytes } = require('./draft.js');

const MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const SESSION_ID = /^[a-f0-9]{16}$/u;
const MEDIA = ['authorIcon', 'thumbnail', 'image', 'footerIcon'];
const UNKNOWN = new Set([10003, 10008]);

// Files that the edited message already holds are found again in the message. All others are collected in uploads.
function saveAttachment(attachment, isNewUpload, uploads) {
    const id = String(attachmentId(attachment));
    if (isNewUpload) uploads.set(id, attachment);
    return { id, isNewUpload, filename: attachmentName(attachment), contentType: attachmentType(attachment) || null,
        description: attachment.description || null };
}

function saveDraft(draft, uploads) {
    const { messageAttachments, fields, timestamp, ...plain } = draft;
    const media = Object.fromEntries(MEDIA.map(key => {
        const { url, filename, isNewUpload, attachment } = draft[key];
        return [key, { url, filename, isNewUpload, attachment: attachment && saveAttachment(attachment, isNewUpload, uploads) }];
    }));
    return { ...plain, ...media, timestamp: timestamp ? formatEmbedTimestamp(timestamp) : null, fields: fields.map(({ name, value, inline }) => ({ name, value, inline })),
        messageAttachments: messageAttachments.map(item => saveAttachment(item.attachment, item.isNewUpload, uploads)) };
}

class SavedSessions {
    constructor({ directory, now = () => Date.now(), consoleObject = console }) {
        Object.assign(this, { directory, now, console: consoleObject });
        this.saving = Promise.resolve();
        this.restoring = new Map();
        this.written = new Set();
    }

    file(sessionId, uploadId = null) {
        return path.join(this.directory, uploadId === null ? `${sessionId}.json` : `${sessionId}-${uploadId.replace(/\W/gu, '_')}.bin`);
    }

    // Saves what the preview shows now. Never rejects: without a saved copy, only a restart ends the session.
    save(session) {
        const uploads = new Map(), { target } = session;
        const data = { savedAt: this.now(), ownerId: session.ownerId, target: { channelId: target.channel.id,
            invocationChannelId: target.invocationChannelId ?? null, messageId: target.message?.id ?? null },
        draft: saveDraft(session.draft, uploads), additionalEmbeds: session.additionalEmbeds.map(embedPayload),
        validationActive: session.validationActive, actions: [...session.actions], modalContexts: [...session.modalContexts] };
        return this.enqueue(async () => {
            await this.prune();
            for (const [id, attachment] of uploads) {
                const file = this.file(session.sessionId, id);
                if (this.written.has(file)) continue;
                await fs.writeFile(file, await readAttachmentBytes(attachment));
                this.written.add(file);
            }
            const file = this.file(session.sessionId);
            writeJsonIfChanged(file, `${file}.tmp`, data);
        });
    }

    remove(sessionId) {
        return this.enqueue(async () => {
            for (const name of await fs.readdir(this.directory).catch(() => [])) {
                if (!name.startsWith(sessionId)) continue;
                this.written.delete(path.join(this.directory, name));
                await fs.rm(path.join(this.directory, name), { force: true });
            }
        });
    }

    enqueue(work) {
        this.saving = this.saving.then(work).catch(error => this.console.warn('[CC LOG] A message draft could not be saved:', error.code || error.message));
        return this.saving;
    }

    async prune() {
        if (this.pruned) return;
        await fs.mkdir(this.directory, { recursive: true });
        for (const name of await fs.readdir(this.directory)) {
            const file = path.join(this.directory, name);
            if (this.now() - (await fs.stat(file)).mtimeMs > MAX_AGE_MS) await fs.rm(file, { force: true });
        }
        this.pruned = true;
    }

    // Returns the session as it was before the restart, or null if there is no usable copy.
    restore(sessionId, controller, client) {
        if (!SESSION_ID.test(sessionId)) return null;
        if (!this.restoring.has(sessionId)) {
            this.restoring.set(sessionId, this.load(sessionId, controller, client).finally(() => this.restoring.delete(sessionId)));
        }
        return this.restoring.get(sessionId);
    }

    async load(sessionId, controller, client) {
        let data = null;
        try { data = readJsonObject(this.file(sessionId), value => Boolean(value.draft && value.target)); }
        catch (error) { this.console.warn('[CC LOG] A saved message draft could not be read:', error.code || error.message); }
        if (!data) return null;
        const channelOf = id => (id ? client.channels.fetch(id).catch(error => { if (UNKNOWN.has(error.code)) return null; throw error; }) : null);
        const invocationChannel = await channelOf(data.target.invocationChannelId);
        const channel = await channelOf(data.target.channelId) ?? (data.target.messageId ? null : invocationChannel);
        const message = channel && data.target.messageId
            ? await channel.messages.fetch(data.target.messageId).catch(error => { if (UNKNOWN.has(error.code)) return null; throw error; }) : null;
        if (!channel || (data.target.messageId && !message)) return null;

        const attachments = new Map([...message?.attachments?.values() ?? []].map(attachment => [String(attachmentId(attachment)), attachment]));
        const attachmentOf = async saved => {
            if (!saved.isNewUpload) return attachments.get(saved.id) ?? null;
            const data = await fs.readFile(this.file(sessionId, saved.id)).catch(() => null);
            return data && new ImportedAttachment({ ...saved, data });
        };
        const { messageAttachments, fields, timestamp, ...plain } = data.draft;
        const draft = new EmbedDraft({ ...plain, timestamp: timestamp ? parseEmbedTimestamp(timestamp) : null,
            fields: fields.map(field => new EmbedFieldDraft(field)) });
        for (const key of MEDIA) {
            const attachment = data.draft[key].attachment && await attachmentOf(data.draft[key].attachment);
            draft[key] = data.draft[key].attachment && !attachment ? new EmbedMediaDraft() : new EmbedMediaDraft({ ...data.draft[key], attachment });
        }
        for (const saved of messageAttachments) {
            const attachment = await attachmentOf(saved);
            if (attachment) draft.messageAttachments.push(new MessageAttachmentDraft(attachment, saved.isNewUpload));
        }
        const session = controller.createSession({ sessionId, ownerId: data.ownerId, draft,
            target: { channel, invocationChannel, invocationChannelId: data.target.invocationChannelId, ...(message ? { message } : {}) } });
        Object.assign(session, { additionalEmbeds: data.additionalEmbeds, validationActive: data.validationActive,
            actions: new Map(data.actions), modalContexts: new Map(data.modalContexts), activeIds: new Set(data.actions.map(([id]) => id)) });
        this.console.log(`[CC LOG] Message builder session ${sessionId} continues after a restart.`);
        return session;
    }
}

module.exports = { SavedSessions };
