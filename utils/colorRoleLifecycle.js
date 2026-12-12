// Serialize color-role operations and clean up unused personal color roles.
'use strict';

const { Events } = require('discord.js');
const { fetchGuildMemberRoster } = require('./guildMemberRoster.js');
const { runtimeActivity } = require('./runtimeActivity.js');
const { FailureStreak } = require('./failureStreak.js');
const { temporaryFailure } = require('./networkErrors.js');

function discordErrorCode(error) {
    return Number(error?.code ?? error?.rawError?.code);
}

class ColorRoleLifecycle {
    constructor({
        client,
        guildId,
        store,
        manageableRoleError,
        signal,
        intervalMs = 10 * 60_000,
        activity = runtimeActivity,
        schedule = setInterval,
        cancel = clearInterval,
        fetchRoster = fetchGuildMemberRoster,
        failureStreak = new FailureStreak()
    } = {}) {
        Object.assign(this, {
            client,
            guildId,
            store,
            manageableRoleError,
            signal,
            intervalMs,
            activity,
            schedule,
            cancel,
            fetchRoster,
            failureStreak
        });
        this.memberLocks = new Map();
        this.presetLock = Promise.resolve();
        this.timer = null;
        this.stopController = new AbortController();
        this.sweeping = false;
        this.rosterLoaded = false;
        this.rosterLoadPromise = null;
        this.stopped = Boolean(signal?.aborted);
        if (this.stopped) this.stopController.abort();
    }

    async ensureRosterLoaded(guild) {
        if (this.stopped || !guild || guild.available === false || String(guild.id) !== String(this.guildId)) {
            return null;
        }
        if (this.rosterLoaded) {
            return guild.members.cache;
        }
        if (!this.rosterLoadPromise) {
            this.rosterLoadPromise = (async () => {
                const members = await this.fetchRoster(guild, { signal: this.stopController.signal });
                if (!this.stopped) {
                    this.rosterLoaded = true;
                }
                return members;
            })().finally(() => {
                this.rosterLoadPromise = null;
            });
        }
        return this.rosterLoadPromise;
    }

    withMemberLock(memberId, work) {
        const key = String(memberId);
        const previous = this.memberLocks.get(key) || Promise.resolve();
        const run = previous.catch(() => {}).then(work);
        const tracked = run.catch(() => {}).finally(() => {
            if (this.memberLocks.get(key) === tracked) {
                this.memberLocks.delete(key);
            }
        });
        this.memberLocks.set(key, tracked);
        return run;
    }

    withPresetLock(work) {
        const run = this.presetLock.catch(() => {}).then(work);
        this.presetLock = run.catch(() => {});
        return run;
    }

    async deleteIfUnused(guild, memberId, { members = null, reason = null } = {}) {
        const targetMemberId = String(memberId);
        return this.withMemberLock(targetMemberId, async () => {
            if (this.stopped || !guild || guild.available === false || String(guild.id) !== String(this.guildId)) {
                return { status: 'stopped' };
            }

            const roleId = this.store.getCustomRoleId(targetMemberId);
            if (!roleId) return { status: 'none' };
            if (this.store.getAllPresetRoleIds().includes(roleId)) return { status: 'protected_preset' };

            let role = guild.roles.cache.get(roleId);
            if (role === undefined) {
                try {
                    role = (await guild.roles.fetch(roleId)) ?? null;
                } catch (error) {
                    if (discordErrorCode(error) !== 10011) throw error;
                    role = null;
                }
            }
            if (!role) {
                this.store.setCustomRoleId(targetMemberId, null);
                return { status: 'forgotten' };
            }

            if (role.managed || (role.permissions?.bitfield ?? 0n) !== 0n) {
                console.warn(
                    `[CC LOG] Personal color role ${role.id} was given permissions or became managed; ` +
                    'keeping it and removing it from managed color roles.'
                );
                this.store.setCustomRoleId(targetMemberId, null);
                return { status: 'protected' };
            }

            let memberCollection = members;
            if (!memberCollection) {
                memberCollection = await this.ensureRosterLoaded(guild);
                if (!memberCollection || this.stopped) return { status: 'stopped' };
            }

            for (const member of memberCollection.values()) {
                if (String(member.id) !== targetMemberId && member.roles?.cache?.has(roleId)) {
                    return { status: 'in_use' };
                }
            }

            for (const member of guild.members.cache.values()) {
                if (String(member.id) !== targetMemberId && member.roles?.cache?.has(roleId)) {
                    return { status: 'in_use' };
                }
            }

            const rosterOwner = memberCollection.get?.(targetMemberId);
            const cachedOwner = guild.members.cache.get(targetMemberId);
            if (rosterOwner?.roles?.cache?.has(roleId) || cachedOwner?.roles?.cache?.has(roleId)) {
                return { status: 'in_use' };
            }

            if (rosterOwner || cachedOwner) {
                const liveOwner = await guild.members.fetch({ user: targetMemberId, force: true, cache: false }).catch(error => {
                    if (discordErrorCode(error) === 10007) return null;
                    throw error;
                });
                if (this.stopped) return { status: 'stopped' };
                if (liveOwner?.roles?.cache?.has(roleId)) {
                    return { status: 'in_use' };
                }
            }

            const roleError = await this.manageableRoleError(guild, role);
            if (roleError !== null) {
                const err = new Error(roleError);
                err.code = 'CUSTOM_COLOR_ROLE_DELETE_BLOCKED';
                throw err;
            }

            try {
                await role.delete(reason || `Delete unused personal color role for user ${targetMemberId}`);
            } catch (error) {
                if (discordErrorCode(error) !== 10011) throw error;
            }
            this.store.setCustomRoleId(targetMemberId, null);
            return { status: 'deleted', roleId };
        });
    }

    async handleRoleDeleted(role) {
        if (this.stopped || !role?.guild || role.guild.available === false || String(role.guild.id) !== String(this.guildId)) return;
        const roleId = String(role.id);
        try {
            await this.withPresetLock(async () => {
                for (const [presetId, savedId] of this.store.getPresetEntries()) {
                    if (savedId === roleId) this.store.setPresetRoleId(presetId, null);
                }
            });
            const customHolders = this.store.getCustomEntries()
                .filter(([, savedId]) => savedId === roleId)
                .map(([memberId]) => memberId);
            for (const memberId of customHolders) {
                await this.withMemberLock(memberId, async () => {
                    if (this.store.getCustomRoleId(memberId) === roleId) {
                        this.store.setCustomRoleId(memberId, null);
                    }
                });
            }
            this.failureStreak.forget(`role:${roleId}`);
        } catch (error) {
            if (!this.stopped) {
                this.failureStreak.fail(
                    `role:${roleId}`,
                    `[CC LOG] Could not update saved color roles after role ${roleId} was deleted:`,
                    error,
                    { expected: temporaryFailure(error) }
                );
            }
        }
    }

    async handleMemberRemove(member) {
        if (this.stopped || !member?.guild || member.guild.available === false || String(member.guild.id) !== String(this.guildId)) return;
        try {
            if (!this.store.getCustomRoleId(member.id)) return;
            await this.deleteIfUnused(member.guild, member.id, {
                reason: `Delete unused personal color role after user ${member.id} left`
            });
            this.failureStreak.forget(`member:${member.id}`);
        } catch (error) {
            if (!this.stopped) {
                this.failureStreak.fail(
                    `member:${member.id}`,
                    `[CC LOG] Could not clean up personal color role for departed member ${member.id}:`,
                    error,
                    { expected: temporaryFailure(error) }
                );
            }
        }
    }

    async handleMemberUpdate(oldMember, newMember) {
        if (this.stopped || !newMember?.guild || newMember.guild.available === false || String(newMember.guild.id) !== String(this.guildId)) return;
        try {
            const roleId = this.store.getCustomRoleId(newMember.id);
            if (!roleId) return;
            if (newMember.roles?.cache?.has(roleId)) return;
            if (!oldMember?.partial && oldMember?.roles?.cache && !oldMember.roles.cache.has(roleId)) return;
            await this.deleteIfUnused(newMember.guild, newMember.id, {
                reason: `Delete unused personal color role removed from user ${newMember.id}`
            });
            this.failureStreak.forget(`member:${newMember.id}`);
        } catch (error) {
            if (!this.stopped) {
                this.failureStreak.fail(
                    `member:${newMember.id}`,
                    `[CC LOG] Could not clean up personal color role removed from member ${newMember.id}:`,
                    error,
                    { expected: temporaryFailure(error) }
                );
            }
        }
    }

    async sweep({ startup = false } = {}) {
        if (this.stopped || this.sweeping) return;
        this.sweeping = true;
        const finishActivity = this.activity.begin(`Color role cleanup${startup ? ' (startup)' : ''}`);
        try {
            const guild = this.client.guilds.cache.get(this.guildId);
            if (!guild || guild.available === false) return;

            const entries = this.store.getCustomEntries();
            if (!entries.length) {
                this.failureStreak.succeed('sweep', '[CC LOG] Color role cleanup recovered');
                return;
            }

            const members = await this.fetchRoster(guild, { signal: this.stopController.signal });
            if (this.stopped) return;
            this.rosterLoaded = true;

            let firstError = null;
            for (const [memberId] of entries) {
                if (this.stopped) break;
                try {
                    await this.deleteIfUnused(guild, memberId, { members });
                } catch (error) {
                    firstError ??= error;
                }
            }
            if (firstError) throw firstError;
            this.failureStreak.succeed('sweep', '[CC LOG] Color role cleanup recovered');
        } catch (error) {
            if (!this.stopped) {
                this.failureStreak.fail(
                    'sweep',
                    '[CC LOG] Color role cleanup failed:',
                    error,
                    { expected: temporaryFailure(error) }
                );
            }
        } finally {
            this.sweeping = false;
            finishActivity();
        }
    }

    start() {
        if (this.stopped || this.timer) return;
        const initialize = () => {
            if (!this.stopped) void this.sweep({ startup: true });
        };
        if (this.client.isReady()) initialize();
        else this.client.once(Events.ClientReady, initialize);
        this.timer = this.schedule(() => { void this.sweep(); }, this.intervalMs);
        this.timer?.unref?.();
        this.signal?.addEventListener('abort', () => this.stop(), { once: true });
    }

    stop() {
        this.stopped = true;
        this.stopController.abort();
        if (this.timer) this.cancel(this.timer);
        this.timer = null;
    }
}

module.exports = { ColorRoleLifecycle };
