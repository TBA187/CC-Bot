// Keeps the Discord gateway connection recoverable through network outages.
'use strict';

const { performance } = require('node:perf_hooks');
const { Events, GatewayCloseCodes, Status } = require('discord.js');
const { SimpleContextFetchingStrategy, SimpleShardingStrategy, WebSocketShard, WebSocketShardDestroyRecovery,
    WebSocketShardEvents, WebSocketShardStatus, managerToFetchingStrategyOptions } = require('@discordjs/ws');
const { abortableDelay, shutdownError } = require('./abortable.js');
const { formatDuration, formatTimeSpan } = require('./logFormat.js');
const { failureLabel, isTransientGatewayError, networkErrorCode, temporaryFailure } = require('./networkErrors.js');

const { Reconnect, Resume } = WebSocketShardDestroyRecovery;

const DEFAULTS = {
    logPrefix: '[CC LOG]',
    // Waits between attempts, and between lookups of the gateway address at startup.
    retryMs: 1_000,
    maxRetryMs: 30_000,
    lookupRetryMs: 5_000,
    maxLookupRetryMs: 60_000,
    // Time for one attempt until Discord's first message.
    attemptTimeoutMs: 30_000,
    // Discord often drops a session about 90 seconds after its connection was lost, and only a resumed session misses
    // no events. Short attempts notice a recovered network sooner: one that waits for an answer asks again only after
    // 1, 3, 7, 15 and 31 seconds.
    resumeAttemptTimeoutMs: 10_000,
    maxResumeRetryMs: 5_000,
    // Later attempts ask for a new session right away.
    sessionLifetimeMs: 5 * 60_000,
    // The library notices a dead connection only when the next heartbeat is due, 41 seconds after the unanswered one.
    heartbeatAckTimeoutMs: 20_000,
    // Discord allows 1000 new sessions a day, so a slow READY gets longer than the library's 15 seconds.
    readyTimeoutMs: 60_000,
    resumeTimeoutMs: 60_000,
    closeTimeoutMs: 2_000
};

const MEMBER_EVENTS = new Set(['GUILD_MEMBER_ADD', 'GUILD_MEMBER_REMOVE', 'GUILD_MEMBER_UPDATE']);

// During a long outage the log shows this often that the bot is still trying.
const OUTAGE_LOG_MS = 15 * 60_000;
const CLOSE_CODES = { 1000: 'NormalClosure', 1001: 'GoingAway', 1006: 'AbnormalClosure', 1011: 'InternalError',
    1012: 'ServiceRestart', 1013: 'TryAgainLater', ...GatewayCloseCodes };

const ignore = () => {};
const closeCause = code => `Close code ${code} (${CLOSE_CODES[code] || 'Unknown'})`;

// Ends a socket the shard has given up on, without reporting the result to the shard.
function discardSocket(socket) {
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    socket.terminate();
}

class ShardContext extends SimpleContextFetchingStrategy {
    useMainGateway = false;

    async retrieveSessionInfo(shardId) {
        const session = await super.retrieveSessionInfo(shardId);
        return session && this.useMainGateway ? { ...session, resumeURL: null } : session;
    }

    async waitForIdentify(shardId, signal) {
        await super.waitForIdentify(shardId, signal);
        // The identify queue can sleep through a disconnect; the library would then identify on the next socket.
        signal.throwIfAborted();
    }
}

class ResilientShard extends WebSocketShard {
    constructor(context, id, settings) {
        super(context, id);
        this.settings = settings;
        this.stopped = false;
        // Attempts since the shard was last connected.
        this.attempts = 0;
        this.disconnectedAt = null;
        this.hasSession = false;
        this.attemptError = null;
        this.retryWait = null;
        this.teardown = null;
        this.ackTimer = null;
        // Wall-clock time of the last sign that events still arrive.
        this.lastEventAt = null;
        const received = () => {
            if (this.status !== WebSocketShardStatus.Ready) return;
            this.lastEventAt = Date.now();
            settings.onReceived(this.lastEventAt);
        };
        for (const event of [WebSocketShardEvents.Ready, WebSocketShardEvents.Resumed]) {
            this.on(event, () => {
                this.attempts = 0;
                this.disconnectedAt = null;
                if (event === WebSocketShardEvents.Ready && this.lastEventAt !== null) {
                    settings.onMissedEvents({ since: this.lastEventAt, until: Date.now() });
                }
                received();
            });
        }
        for (const event of [WebSocketShardEvents.Dispatch, WebSocketShardEvents.HeartbeatComplete]) this.on(event, received);
    }

    get halted() { return this.stopped || Boolean(this.settings.signal?.aborted); }

    connect() {
        this.stopped = false;
        return super.connect();
    }

    async internalConnect() {
        this.teardown = null;
        while (await this.nextAttemptAllowed()) {
            this.hasSession = await this.sessionUsable();
            // Every second attempt uses the main gateway, in case only the session's own address is unreachable.
            this.strategy.useMainGateway = this.attempts % 2 === 1;
            this.attempts++;
            this.attemptError = null;
            try { return await super.internalConnect(); }
            catch (error) {
                this.attemptError = error;
                if (this.status !== WebSocketShardStatus.Idle) {
                    return this.destroy({ reason: 'The connection attempt failed', recover: Resume });
                }
            }
        }
    }

    // Reports the previous failed attempt and waits before the next one.
    async nextAttemptAllowed() {
        const { signal, consoleObject, logPrefix, retryMs, maxRetryMs, maxResumeRetryMs, random, delay } = this.settings;
        if (this.attempts > 0 && this.hasSession && !await this.strategy.retrieveSessionInfo(this.id)) {
            // Discord answered this attempt but did not resume the session, so a new one can start at once.
            consoleObject.log(`${logPrefix} Discord did not resume the previous session; starting a new one.`);
            this.hasSession = false;
            this.attempts--;
        } else if (this.attempts > 0 && !this.halted) {
            this.reportFailure(this.attemptError
                || Object.assign(new Error('Discord did not complete the gateway connection in time.'), { code: 'ETIMEDOUT' }), this.attempts);
            const waitMs = Math.min(this.hasSession ? maxResumeRetryMs : maxRetryMs, retryMs * 2 ** (this.attempts - 1));
            this.retryWait = new AbortController();
            await delay(Math.round(waitMs * (0.75 + random() * 0.5)),
                AbortSignal.any([this.retryWait.signal, ...(signal ? [signal] : [])])).catch(ignore);
            this.retryWait = null;
        }
        return !this.halted && this.status === WebSocketShardStatus.Idle;
    }

    async sessionUsable() {
        if (!await this.strategy.retrieveSessionInfo(this.id)) return false;
        const { now, sessionLifetimeMs } = this.settings;
        if (this.disconnectedAt === null || now() - this.disconnectedAt < sessionLifetimeMs) return true;
        await this.strategy.updateSessionInfo(this.id, null);
        return false;
    }

    waitForEvent(event, timeoutMs) {
        // internalConnect() waits for HELLO in the same tick in which it creates the socket.
        if (event === WebSocketShardEvents.Hello) {
            this.strategy.useMainGateway = false;
            // The library removes its handlers from a socket it abandons, and ws reports a late failure as an 'error'
            // event, which ends the process when nothing listens: https://github.com/discordjs/discord.js/issues/11716
            this.connection.on('error', ignore);
            timeoutMs = this.hasSession ? this.settings.resumeAttemptTimeoutMs : this.settings.attemptTimeoutMs;
        }
        return super.waitForEvent(event, timeoutMs);
    }

    async heartbeat(requested = false) {
        await super.heartbeat(requested);
        const { connection } = this;
        clearTimeout(this.ackTimer);
        // An answer that arrived while the event loop was busy is read before setImmediate() runs.
        this.ackTimer = setTimeout(() => setImmediate(() => {
            if (this.isAck || this.connection !== connection) return;
            void this.destroy({ reason: 'Discord did not answer a heartbeat', recover: Resume });
        }), this.settings.heartbeatAckTimeoutMs).unref();
    }

    async resume(session) {
        await super.resume(session);
        // The library waits for RESUMED without a limit.
        await this.waitForEvent(WebSocketShardEvents.Resumed, this.settings.resumeTimeoutMs);
    }

    // The socket's close event follows and starts the next attempt. The library's handling would also discard the
    // session, or reject a login that is still waiting.
    onError(error) {
        this.attemptError = error;
        this.debug([`Gateway connection error (${networkErrorCode(error)}): ${error.message}`]);
    }

    onClose(code) {
        this.connectionLost(closeCause(code) + (this.attemptError ? `, ${networkErrorCode(this.attemptError)}` : ''));
        return super.onClose(code);
    }

    connectionLost(cause) {
        if (this.status !== WebSocketShardStatus.Ready || this.disconnectedAt !== null) return;
        this.disconnectedAt = this.settings.now();
        this.reportFailure(new Error(cause), 0);
    }

    // Attempt 0 is the loss of a working connection.
    reportFailure(error, attempt) { this.settings.onFailure(Object.assign(error, { attempt }), this.id); }

    destroy(options = {}) {
        const stopping = options.recover === undefined || this.halted;
        if (stopping) {
            this.stopped = true;
            this.retryWait?.abort();
        }
        // Ending a pending wait makes the library call destroy() again while the first call still runs.
        if (this.teardown) {
            if (stopping) this.connection.terminate();
            return this.teardown;
        }
        const { connection, status } = this;
        if (status === WebSocketShardStatus.Idle) return super.destroy(options);
        if (!stopping) this.connectionLost(options.reason);

        let { code, recover } = options;
        if (stopping) recover = undefined;
        else if (recover === Reconnect && status === WebSocketShardStatus.Connecting && this.hasSession) {
            // An attempt that failed before resuming says nothing about the session. Code 1000 would end it.
            recover = Resume;
            code = undefined;
        }
        if (connection.readyState === connection.OPEN) {
            // An unreachable gateway never confirms the close, for which ws waits 30 seconds.
            setTimeout(() => connection.terminate(), this.settings.closeTimeoutMs).unref();
        } else discardSocket(connection);

        const teardown = super.destroy({ ...options, code, recover });
        this.teardown = teardown;
        // A recovering teardown ends when the library calls internalConnect().
        return stopping ? teardown.finally(() => { this.teardown = null; }) : teardown;
    }
}

// Repeats the startup lookup of the gateway address until Discord answers. Only a rejected token is final.
function retryGatewayLookup(manager, { signal, consoleObject, logPrefix, lookupRetryMs, maxLookupRetryMs, delay }) {
    const lookup = manager.fetchGatewayInformation.bind(manager);
    manager.fetchGatewayInformation = async (...args) => {
        for (let failures = 0; ; failures++) {
            if (signal?.aborted) throw shutdownError();
            try {
                const information = await lookup(...args);
                if (failures) consoleObject.log(`${logPrefix} Discord gateway bootstrap restored.`);
                return information;
            } catch (error) {
                const answered = Number(error?.status) >= 400;
                if (error?.status === 401 || !(answered || temporaryFailure(error))) throw error;
                if (!failures) {
                    consoleObject.warn(`${logPrefix} Discord gateway bootstrap unavailable (${failureLabel(error)}); retrying automatically.`);
                }
                await delay(Math.min(maxLookupRetryMs, lookupRetryMs * 2 ** failures), signal);
            }
        }
    };
}

class ResilientShardingStrategy extends SimpleShardingStrategy {
    constructor(manager, settings) {
        super(manager);
        this.settings = settings;
        manager.options.readyTimeout = settings.readyTimeoutMs;
        retryGatewayLookup(manager, settings);
    }

    async spawn(shardIds) {
        const options = await managerToFetchingStrategyOptions(this.manager);
        const { consoleObject, logPrefix, onMissedEvents } = this.settings;
        for (const shardId of shardIds) {
            const shard = new ResilientShard(new ShardContext(this.manager, options), shardId, {
                ...this.settings,
                onFailure: error => this.manager.emit(WebSocketShardEvents.Error, { error, shardId }),
                onMissedEvents: missed => {
                    consoleObject.log(`${logPrefix} Discord started a new session. Events from ${formatTimeSpan(missed.since, missed.until)} were not delivered.`);
                    onMissedEvents(missed);
                }
            });
            for (const event of Object.values(WebSocketShardEvents)) {
                shard.on(event, payload => this.manager.emit(event, { ...payload, shardId }));
            }
            this.shards.set(shardId, shard);
        }
    }
}

// Value for the discord.js client option ws.buildStrategy. The signal stops reconnecting when the bot shuts down.
// onMissedEvents({ since, until }) reports a time span, in milliseconds, whose events Discord did not deliver.
// onReceived(at) reports each sign that events arrive.
function createGatewayStrategy(options = {}) {
    const settings = { consoleObject: console, random: Math.random, delay: abortableDelay, now: () => performance.now(),
        onMissedEvents: ignore, onReceived: ignore, ...DEFAULTS, ...options };
    return manager => new ResilientShardingStrategy(manager, settings);
}

// Calls the handler whenever events are missing up to now: after a new session, and when an outage on Discord's side
// ends that withheld the server while the connection stayed up. Returns a function that removes the listeners.
function onEventsRestored(client, handler) {
    const isWithheld = () => [...client.guilds.cache.values()].some(guild => guild.available === false);
    let withheld = isWithheld();
    const listeners = [
        [Events.GuildUnavailable, () => { withheld = true; }],
        [Events.GuildAvailable, () => {
            if (!withheld) return;
            withheld = false;
            handler();
        }],
        [Events.ShardReady, () => {
            withheld = isWithheld();
            handler();
        }]
    ];
    for (const [event, listener] of listeners) client.on(event, listener);
    return () => { for (const [event, listener] of listeners) client.removeListener(event, listener); };
}

// Logs lost and restored connections and why attempts fail. Returns a function that removes the listeners.
function watchGatewayLogs(client, { consoleObject = console, logPrefix = DEFAULTS.logPrefix, now = () => Date.now() } = {}) {
    if (!client || typeof client.on !== 'function') return ignore;
    const outages = new Map();
    const lost = (shardId, cause) => {
        const known = outages.get(shardId);
        if (known && (known.cause || !cause)) return known;
        const outage = known || { startedAt: now(), failures: 0, errors: new Set(), loggedAt: 0 };
        outage.cause = cause;
        outages.set(shardId, outage);
        consoleObject.warn(`${logPrefix} Discord gateway shard ${shardId} disconnected; automatic reconnects remain active.${cause ? ` ${cause}.` : ''}`);
        return outage;
    };
    const failed = (error, shardId = 0) => {
        if (error.attempt === 0) { lost(shardId, error.message); return; }
        const temporary = isTransientGatewayError(error);
        // The library reports without an attempt number that Discord rejects the bot for good.
        if (!temporary && error.attempt === undefined) {
            consoleObject.error(`${logPrefix} Discord gateway shard ${shardId} error:`, error);
            return;
        }
        const outage = lost(shardId, null);
        outage.failures = error.attempt ?? outage.failures + 1;
        const code = networkErrorCode(error), label = code === 'UNKNOWN' ? error.message : code;
        const repeated = outage.errors.has(label);
        if (repeated && now() - outage.loggedAt < OUTAGE_LOG_MS) return;
        outage.errors.add(label);
        outage.loggedAt = now();
        const message = `${logPrefix} Discord gateway shard ${shardId} cannot connect (${label}). Failed attempts: ${outage.failures} in `
            + `${formatDuration(now() - outage.startedAt)}; retrying automatically.`;
        if (temporary || repeated) consoleObject.log(message);
        else consoleObject.error(message);
    };
    const restored = (shardId, result) => {
        const outage = outages.get(shardId);
        if (!outage) return;
        outages.delete(shardId);
        const downtimeMs = now() - outage.startedAt;
        const downtime = downtimeMs < 60_000 ? `${(downtimeMs / 1000).toFixed(1)}s` : formatDuration(downtimeMs);
        const failures = outage.failures ? `, failed attempts: ${outage.failures}` : '';
        consoleObject.log(`${logPrefix} Discord gateway shard ${shardId} connection restored. Downtime ${downtime}${failures}; ${result}.`);
    };
    const listeners = [
        [Events.ShardDisconnect, (event, shardId = 0) => lost(shardId, Number.isInteger(event?.code) ? closeCause(event.code) : null)],
        [Events.ShardReconnecting, shardId => lost(shardId, null)],
        [Events.ShardReady, (shardId = 0) => restored(shardId, 'new session ready')],
        [Events.ShardResume, (shardId = 0) => restored(shardId, 'previous session resumed without missed events')],
        [Events.ShardError, failed]
    ];
    for (const [event, handler] of listeners) client.on(event, handler);
    return () => {
        for (const [event, handler] of listeners) client.removeListener(event, handler);
        outages.clear();
    };
}

// When it resumes a session, Discord repeats the events of the interruption. discord.js handles the member events among
// them without passing them on, so the bot would never hear of a join or departure. An event that arrives shows that the
// connection works, and discord.js passes on member events of a working connection.
function passOnRepeatedMemberEvents(client) {
    client.on(Events.Raw, (packet, shardId) => {
        const shard = client.ws.shards.get(shardId);
        if (shard?.status === Status.Resuming && MEMBER_EVENTS.has(packet.t)) shard.status = Status.Ready;
    });
}

module.exports = { createGatewayStrategy, onEventsRestored, passOnRepeatedMemberEvents, watchGatewayLogs };
