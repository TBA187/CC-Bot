// Catches up on what Discord did not deliver while the bot was offline or had lost its session.
'use strict';

const { Events } = require('discord.js');
const { availableGuild } = require('../utils/networkErrors.js');
const { RetryingTask } = require('../utils/retryingTask.js');
const { catchUpLogs } = require('../features/missed-events/logs.js');
const { catchUpMembers } = require('../features/missed-events/members.js');
const { catchUpMessages } = require('../features/missed-events/messages.js');
const { SavedQueue } = require('../features/missed-events/queue.js');
const { catchUpTranslations } = require('../features/missed-events/translations.js');
const { updateInterruptedGiveawayMessages } = require('./giveaways.js');
const { awardEndedSession, continueVoiceSessions, openVoiceSessions } = require('./levels/xpVoiceHandler.js');

// A killed bot can leave its last messages uncounted. Receipts keep the others from counting twice.
const INTERRUPTED_MS = 2 * 60_000;
// What is caught up for each time span without events.
const SPAN_KEYS = ['messages', 'logs', 'translations', 'giveaways'];

module.exports = {
    register(client, config) {
        const { botState: state, guildId, shutdownSignal: signal } = config;
        const guild = () => availableGuild(client, guildId);
        const xpEnabled = () => Boolean(config.guildSettingsCache.get(guildId)?.xpEnabled);
        // The last XP update shows roughly when the bot was online if no time was saved.
        const startOf = async span => span.since ?? await config.db.xpStore.lastActivityAt();
        const queues = {};
        const task = (name, work) => new RetryingTask({ name, signal, work });
        // The last time the bot was online before this process, until the first member catch-up has used it.
        let onlineAt = null;
        const members = task('Member catch-up', async () => {
            await catchUpMembers(guild(), config, { joined: queues.joined, left: queues.left, onlineAt });
            onlineAt = null;
        });
        const spanTask = (name, key, work) => task(name, () => queues[key].run(async (span, save) => {
            const since = await startOf(span);
            if (since) await work({ since, until: span.until, onProgress: at => { span.since = at; save(); } });
            return !signal?.aborted;
        }));
        const catchUps = {
            messages: spanTask('Message catch-up', 'messages', async ({ since, until, onProgress }) => {
                if (xpEnabled()) await catchUpMessages(guild(), config, { since: since - INTERRUPTED_MS, now: until, onProgress });
            }),
            logs: spanTask('Log catch-up', 'logs', span => catchUpLogs(guild(), config, span)),
            translations: spanTask('Translation catch-up', 'translations', span => catchUpTranslations(guild(), config, span)),
            giveaways: spanTask('Giveaway message catch-up', 'giveaways', span => updateInterruptedGiveawayMessages(client, config, span)),
            // The XP store ignores new work once the bot stops, so a session that is paid meanwhile stays saved.
            voice: task('Voice XP catch-up', () => queues.voice.run(async ended => {
                await awardEndedSession(guild(), config, ended);
                return !signal?.aborted;
            }))
        };
        let coveredUntil = null;
        const missed = since => {
            coveredUntil = Date.now();
            for (const key of SPAN_KEYS) {
                // An open span covers everything up to its end.
                const start = Math.max(since ?? 0, queues[key].items.at(-1)?.until ?? 0) || null;
                queues[key].add({ since: start, until: coveredUntil });
            }
        };

        // Start of an outage on Discord's side that withholds the server and its events while the connection stays up.
        let withheldSince = null;
        const setWithheld = since => {
            withheldSince = since;
            // A restart during the outage must not take this time for time online.
            state.paused = since !== null;
        };

        // The voice sessions from before a time without events and its start, until the sessions are continued.
        let interrupted = null;
        const setInterrupted = value => {
            interrupted = value;
            void state.set('voice_interrupted', value);
        };
        const interruptVoice = since => { if (!interrupted) setInterrupted({ sessions: openVoiceSessions(guildId, config), since }); };
        const saveVoice = () => {
            const sessions = xpEnabled() && !interrupted ? openVoiceSessions(guildId, config) : {};
            if (JSON.stringify(sessions) !== JSON.stringify(state.get('voice') ?? {})) void state.set('voice', sessions);
        };

        // Runs after a start, for a new session, and when Discord reports the server as available again.
        const catchUp = () => {
            if (!client.guilds.cache.get(guildId)?.available) {
                setWithheld(withheldSince ?? coveredUntil ?? Date.now());
                return;
            }
            const { sessions, since } = interrupted ?? {};
            if (xpEnabled()) queues.voice.add(...continueVoiceSessions(guild(), config, sessions, since));
            if (interrupted) setInterrupted(null);
            saveVoice();
            void members.start();
            for (const [key, work] of Object.entries(catchUps)) if (queues[key].items.length) void work.start();
        };

        const listeners = {
            missedEvents: ({ since }) => {
                const start = Math.min(since, withheldSince ?? since);
                setWithheld(null);
                missed(start);
                interruptVoice(start);
            },
            [Events.GuildUnavailable]: ({ id }) => {
                if (id !== guildId) return;
                setWithheld(withheldSince ?? Date.now());
                interruptVoice(withheldSince);
            },
            [Events.GuildAvailable]: ({ id }) => {
                if (id !== guildId) return;
                if (withheldSince !== null) missed(withheldSince);
                setWithheld(null);
                catchUp();
            },
            [Events.ShardReady]: catchUp
        };
        client.once(Events.ClientReady, () => {
            for (const key of [...SPAN_KEYS, 'voice', 'joined', 'left']) queues[key] = new SavedQueue(state, `missed_${key}`);
            // Without MySQL, another host can have been online later than this one knows.
            onlineAt = state.complete ? state.previousOnlineAt : null;
            if (config.db.hasRequiredConfig) missed(onlineAt);
            setInterrupted(state.get('voice_interrupted') ?? { sessions: state.get('voice'), since: state.previousOnlineAt });
            for (const [event, listener] of Object.entries(listeners)) client.on(event, listener);
            catchUp();
            void state.startBeat(saveVoice);
        });
        signal?.addEventListener('abort', () => {
            for (const [event, listener] of Object.entries(listeners)) client.removeListener(event, listener);
        }, { once: true });
    }
};
