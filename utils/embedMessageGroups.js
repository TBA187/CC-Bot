'use strict';

// Persists multi-message embed and attachment groups so deleting one part removes its remaining parts.
const { readJsonObject, writeJsonIfChanged } = require('./jsonFile.js');
const { failureLabel, temporaryFailure } = require('./networkErrors.js');

const STATE_VERSION = 1;
const DEFAULT_MAX_GROUPS = 1000;
const DEFAULT_MAX_AGE_MS = 90 * 24 * 60 * 60_000;

function validId(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function validIdList(value) {
    return Array.isArray(value) && value.every(validId);
}

function validState(value) {
    return value.version === STATE_VERSION
        && Array.isArray(value.groups)
        && value.groups.every(group => (
            group
            && typeof group === 'object'
            && !Array.isArray(group)
            && validId(group.channelId)
            && validIdList(group.primaryIds)
            && group.primaryIds.length >= 1
            && validIdList(group.childIds)
            && group.primaryIds.length + group.childIds.length >= 2
            && typeof group.createdAt === 'string'
            && Number.isFinite(Date.parse(group.createdAt))
        ));
}

function normalizeIds(ids) {
    return [...new Set((ids || []).map(id => String(id || '').trim()).filter(Boolean))];
}

class EmbedMessageGroupStore {
    constructor({
        filePath = null,
        maxGroups = DEFAULT_MAX_GROUPS,
        maxAgeMs = DEFAULT_MAX_AGE_MS,
        now = Date.now
    } = {}) {
        this.filePath = filePath || null;
        this.tempFilePath = filePath ? `${filePath}.tmp` : null;
        this.maxGroups = maxGroups;
        this.maxAgeMs = maxAgeMs;
        this.now = now;
        this.groups = null;
        this.byMessageId = new Map();
        this.inFlightDeletes = new Set();
        this.saveFailing = false;
    }

    load() {
        if (this.groups !== null) return this.groups;
        let saved = null;
        if (this.filePath) {
            try {
                saved = readJsonObject(this.filePath, validState);
            } catch (error) {
                console.warn(
                    '[CC LOG] Multi-part embed message groups could not be read; starting with an empty index.',
                    error.preservedPath ? `Original kept at ${error.preservedPath}.` : error.code || error.message
                );
            }
        }
        this.groups = (saved?.groups || []).map(group => ({
            channelId: group.channelId,
            primaryIds: [...group.primaryIds],
            childIds: [...group.childIds],
            createdAt: group.createdAt
        }));
        this.rebuildIndex();
        return this.groups;
    }

    rebuildIndex() {
        this.byMessageId.clear();
        for (const group of this.groups || []) {
            for (const id of group.primaryIds) this.byMessageId.set(id, { group, role: 'primary' });
            for (const id of group.childIds) this.byMessageId.set(id, { group, role: 'child' });
        }
    }

    prune(groups) {
        const cutoff = this.now() - this.maxAgeMs;
        const filtered = (groups || []).filter(group => (
            Date.parse(group.createdAt) > cutoff
            && group.primaryIds.length >= 1
            && group.primaryIds.length + group.childIds.length >= 2
        ));
        if (filtered.length > this.maxGroups) {
            return filtered.slice(filtered.length - this.maxGroups);
        }
        return filtered;
    }

    save() {
        this.groups = this.prune(this.groups);
        this.rebuildIndex();
        if (!this.filePath) return;
        try {
            writeJsonIfChanged(this.filePath, this.tempFilePath, {
                version: STATE_VERSION,
                groups: this.groups
            });
            this.saveFailing = false;
        } catch (error) {
            if (!this.saveFailing) {
                console.warn('[CC LOG] Multi-part embed message groups could not be saved:', error.code || error.message);
            }
            this.saveFailing = true;
        }
    }

    registerGroup({ channelId, primaryIds = [], childIds = [] } = {}) {
        const channel = String(channelId || '').trim();
        const primaries = normalizeIds(primaryIds);
        const primarySet = new Set(primaries);
        const children = normalizeIds(childIds).filter(id => !primarySet.has(id));
        if (!channel || !primaries.length || primaries.length + children.length < 2) return false;

        this.load();
        const allIds = new Set([...primaries, ...children]);
        this.groups = this.groups.filter(group => (
            !group.primaryIds.some(id => allIds.has(id))
            && !group.childIds.some(id => allIds.has(id))
        ));
        this.groups.push({
            channelId: channel,
            primaryIds: primaries,
            childIds: children,
            createdAt: new Date(this.now()).toISOString()
        });
        this.save();
        return true;
    }

    attachChildren(anchorMessageId, channelId, childIds = []) {
        const anchor = String(anchorMessageId || '').trim();
        const channel = String(channelId || '').trim();
        const children = normalizeIds(childIds).filter(id => id !== anchor);
        if (!anchor || !channel || !children.length) return false;

        this.load();
        const existing = this.byMessageId.get(anchor);
        if (existing && existing.role === 'primary') {
            const known = new Set([...existing.group.primaryIds, ...existing.group.childIds]);
            let added = false;
            for (const id of children) {
                if (!known.has(id)) {
                    existing.group.childIds.push(id);
                    known.add(id);
                    added = true;
                }
            }
            if (added) this.save();
            return true;
        }
        return this.registerGroup({ channelId: channel, primaryIds: [anchor], childIds: children });
    }

    getGroupForMessage(messageId) {
        const key = String(messageId || '').trim();
        if (!key) return null;
        this.load();
        const hit = this.byMessageId.get(key);
        if (!hit) return null;
        return {
            channelId: hit.group.channelId,
            primaryIds: [...hit.group.primaryIds],
            childIds: [...hit.group.childIds],
            createdAt: hit.group.createdAt
        };
    }

    consumeTriggeredDeletion(deletedMessageIds) {
        const rawIds = typeof deletedMessageIds === 'string'
            ? [deletedMessageIds]
            : [...(deletedMessageIds || [])];
        const deletedSet = new Set(normalizeIds(rawIds));
        const triggerIds = [...deletedSet].filter(id => !this.inFlightDeletes.has(id));
        if (!triggerIds.length) return [];

        this.load();
        const removedGroups = new Set();
        const targetsByChannel = new Map();

        for (const id of triggerIds) {
            const hit = this.byMessageId.get(id);
            if (hit?.role !== 'primary' || removedGroups.has(hit.group)) continue;
            removedGroups.add(hit.group);
            let channelTargets = targetsByChannel.get(hit.group.channelId);
            if (!channelTargets) {
                channelTargets = new Set();
                targetsByChannel.set(hit.group.channelId, channelTargets);
            }
            for (const peerId of [...hit.group.primaryIds, ...hit.group.childIds]) {
                if (!deletedSet.has(peerId)) channelTargets.add(peerId);
            }
        }

        let changed = removedGroups.size > 0;
        for (const id of triggerIds) {
            const hit = this.byMessageId.get(id);
            if (hit?.role !== 'child' || removedGroups.has(hit.group)) continue;
            hit.group.childIds = hit.group.childIds.filter(childId => childId !== id);
            changed = true;
            if (hit.group.primaryIds.length + hit.group.childIds.length < 2) {
                removedGroups.add(hit.group);
            }
        }

        if (changed) {
            this.groups = this.groups.filter(group => !removedGroups.has(group));
            this.save();
        }

        return [...targetsByChannel.entries()]
            .map(([channelId, messageIds]) => ({ channelId, messageIds: [...messageIds] }))
            .filter(batch => batch.messageIds.length > 0);
    }

    removeChannel(channelId) {
        const target = String(channelId || '').trim();
        if (!target) return false;
        this.load();
        const before = this.groups.length;
        this.groups = this.groups.filter(group => group.channelId !== target);
        if (this.groups.length === before) return false;
        this.save();
        return true;
    }

    async deleteGroupPeers(client, deletedMessageIds, { channel = null, shutdownSignal = null } = {}) {
        if (shutdownSignal?.aborted) return 0;
        const rawIds = typeof deletedMessageIds === 'string'
            ? [deletedMessageIds]
            : [...(deletedMessageIds || [])];
        const deletedSet = new Set(normalizeIds(rawIds));
        const triggerIds = [...deletedSet].filter(id => !this.inFlightDeletes.has(id));
        if (!triggerIds.length) return 0;

        this.load();
        const triggeredGroups = [];
        const triggeredGroupSet = new Set();
        const targetsByChannel = new Map();

        for (const id of triggerIds) {
            const hit = this.byMessageId.get(id);
            if (hit?.role !== 'primary' || triggeredGroupSet.has(hit.group)) continue;
            triggeredGroupSet.add(hit.group);
            triggeredGroups.push(hit.group);
            let channelTargets = targetsByChannel.get(hit.group.channelId);
            if (!channelTargets) {
                channelTargets = new Set();
                targetsByChannel.set(hit.group.channelId, channelTargets);
            }
            for (const peerId of [...hit.group.primaryIds, ...hit.group.childIds]) {
                if (!deletedSet.has(peerId) && !this.inFlightDeletes.has(peerId)) {
                    channelTargets.add(peerId);
                }
            }
        }

        let childChanged = false;
        const emptyChildGroups = new Set();
        for (const id of triggerIds) {
            const hit = this.byMessageId.get(id);
            if (hit?.role !== 'child' || triggeredGroupSet.has(hit.group)) continue;
            hit.group.childIds = hit.group.childIds.filter(childId => childId !== id);
            childChanged = true;
            if (hit.group.primaryIds.length + hit.group.childIds.length < 2) {
                emptyChildGroups.add(hit.group);
            }
        }
        if (childChanged) {
            if (emptyChildGroups.size) {
                this.groups = this.groups.filter(group => !emptyChildGroups.has(group));
            }
            this.save();
        }

        const batches = [...targetsByChannel.entries()]
            .map(([channelId, messageIds]) => ({ channelId, messageIds: [...messageIds] }))
            .filter(batch => batch.messageIds.length > 0);
        if (!triggeredGroups.length && !batches.length) return 0;

        const trackedIds = new Set([
            ...triggerIds,
            ...batches.flatMap(batch => batch.messageIds)
        ]);
        for (const id of trackedIds) this.inFlightDeletes.add(id);

        const confirmedGone = new Set(deletedSet);
        let deletedCount = 0;
        try {
            for (const { channelId, messageIds } of batches) {
                if (shutdownSignal?.aborted) break;
                let targetChannel = null;
                if (channel && String(channel.id || '') === channelId) {
                    targetChannel = channel;
                } else {
                    try {
                        targetChannel = client?.channels?.cache?.get?.(channelId)
                            || await client?.channels?.fetch?.(channelId);
                    } catch (error) {
                        if (Number(error?.code) === 10003) {
                            for (const messageId of messageIds) confirmedGone.add(messageId);
                            continue;
                        }
                        if (shutdownSignal?.aborted || error?.code === 'BOT_SHUTTING_DOWN') break;
                        if (temporaryFailure(error)) {
                            console.log(
                                `[CC LOG] Could not fetch channel ${channelId} to clean up linked embed messages (${failureLabel(error)}).`
                            );
                        } else {
                            console.warn(
                                `[CC LOG] Could not fetch channel ${channelId} to clean up linked embed messages:`,
                                error.code || error.message
                            );
                        }
                        continue;
                    }
                }
                if (!targetChannel) continue;

                for (const messageId of messageIds) {
                    if (shutdownSignal?.aborted) break;
                    try {
                        if (typeof targetChannel.messages?.delete === 'function') {
                            await targetChannel.messages.delete(messageId);
                            deletedCount += 1;
                            confirmedGone.add(messageId);
                        } else if (typeof targetChannel.messages?.fetch === 'function') {
                            const existing = await targetChannel.messages.fetch(messageId);
                            if (existing?.delete) {
                                await existing.delete();
                                deletedCount += 1;
                            }
                            confirmedGone.add(messageId);
                        }
                    } catch (error) {
                        if (Number(error?.code) === 10008 || Number(error?.code) === 10003) {
                            confirmedGone.add(messageId);
                            continue;
                        }
                        if (shutdownSignal?.aborted || error?.code === 'BOT_SHUTTING_DOWN') break;
                        if (temporaryFailure(error)) {
                            console.log(
                                `[CC LOG] Could not delete linked continuation message ${messageId} in ${channelId} (${failureLabel(error)}).`
                            );
                        } else {
                            console.warn(
                                `[CC LOG] Could not delete linked continuation message ${messageId} in ${channelId}:`,
                                error.code || error.message
                            );
                        }
                    }
                }
            }
        } finally {
            const groupSet = new Set(this.groups || []);
            for (const group of triggeredGroups) {
                if (!groupSet.has(group)) continue;
                group.primaryIds = group.primaryIds.filter(id => !confirmedGone.has(id));
                group.childIds = group.childIds.filter(id => !confirmedGone.has(id));
            }
            this.groups = (this.groups || []).filter(group => (
                !triggeredGroupSet.has(group)
                || (group.primaryIds.length >= 1 && group.primaryIds.length + group.childIds.length >= 2)
            ));
            this.save();
            for (const id of trackedIds) this.inFlightDeletes.delete(id);
        }
        return deletedCount;
    }
}

module.exports = {
    DEFAULT_MAX_AGE_MS,
    DEFAULT_MAX_GROUPS,
    EmbedMessageGroupStore,
    STATE_VERSION
};
