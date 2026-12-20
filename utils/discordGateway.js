// Hardens @discordjs/ws shards against orphaned handshake timeouts and overlapping teardown.
'use strict';

const { SimpleShardingStrategy, WebSocketShardStatus } = require('@discordjs/ws');
const { abortableDelay, shutdownError } = require('./abortable.js');
const { failureLabel, isTransientGatewayError, networkErrorCode, temporaryFailure } = require('./networkErrors.js');

const noop = () => {};
const guardedSockets = new WeakSet();
const hardenedShards = new WeakSet();
const hardenedManagers = new WeakSet();

// In ws, clearing socket.onerror removes only the property-assigned listener; a raw EventEmitter
// listener prevents late handshake errors from becoming uncaught exceptions.
function attachSocketErrorGuard(socket) {
    if (!socket || (typeof socket !== 'object' && typeof socket !== 'function') || guardedSockets.has(socket)) return;
    guardedSockets.add(socket);
    if (typeof socket.on === 'function') socket.on('error', noop);
    else if (typeof socket.addEventListener === 'function') socket.addEventListener('error', noop);
}

function abortSocket(socket, { preserveCloseHandler = false } = {}) {
    if (!socket) return;
    attachSocketErrorGuard(socket);
    const openState = socket.OPEN ?? 1;
    const closedState = socket.CLOSED ?? 3;
    if (socket.readyState === closedState) return;
    if (!preserveCloseHandler) {
        // Leave OPEN sockets to @discordjs/ws so close codes (such as 4200 or 1000) are sent normally.
        if (socket.readyState === openState) return;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        socket.onopen = null;
    }
    if (typeof socket.terminate === 'function') socket.terminate();
    else if (typeof socket.close === 'function') {
        try { socket.close(); } catch { /* Socket teardown is already in progress. */ }
    }
}

function hardenGatewayManager(manager, {
    signal,
    consoleObject = console,
    logPrefix = '[CC LOG]',
    bootstrapRetryMs = 5_000,
    maxBootstrapRetryMs = 60_000,
    delay = abortableDelay
} = {}) {
    if (!manager || typeof manager.fetchGatewayInformation !== 'function' || hardenedManagers.has(manager)) {
        return manager;
    }
    hardenedManagers.add(manager);

    const originalFetchGatewayInformation = manager.fetchGatewayInformation.bind(manager);
    let retryAttempt = 0;
    let unavailable = false;

    manager.fetchGatewayInformation = async function fetchGatewayInformation(...args) {
        while (true) {
            if (signal?.aborted) throw shutdownError();
            try {
                const info = await originalFetchGatewayInformation(...args);
                if (unavailable) {
                    unavailable = false;
                    retryAttempt = 0;
                    consoleObject.log(`${logPrefix} Discord gateway bootstrap restored.`);
                }
                return info;
            } catch (error) {
                if (error?.code === 'BOT_SHUTTING_DOWN' || signal?.aborted) throw shutdownError();
                if (!isTransientGatewayError(error) && !temporaryFailure(error)) throw error;
                const delayMs = Math.min(maxBootstrapRetryMs, bootstrapRetryMs * (2 ** Math.min(retryAttempt, 10)));
                retryAttempt++;
                if (!unavailable) {
                    unavailable = true;
                    consoleObject.warn(`${logPrefix} Discord gateway bootstrap unavailable (${failureLabel(error)}); retrying automatically.`);
                }
                await delay(delayMs, signal);
            }
        }
    };

    return manager;
}

function hardenGatewayShard(shard, {
    signal,
    reconnectBackoffMs = 1_000,
    maxReconnectBackoffMs = 30_000,
    random = Math.random,
    delay = abortableDelay
} = {}) {
    if (!shard || hardenedShards.has(shard)) return shard;
    hardenedShards.add(shard);

    let currentConnection = shard.connection ?? null;
    attachSocketErrorGuard(currentConnection);
    Object.defineProperty(shard, 'connection', {
        configurable: true,
        enumerable: true,
        get() { return currentConnection; },
        set(next) {
            if (currentConnection && currentConnection !== next) abortSocket(currentConnection);
            attachSocketErrorGuard(next);
            currentConnection = next;
        }
    });

    const originalConnect = shard.connect.bind(shard);
    const originalInternalConnect = shard.internalConnect.bind(shard);
    const originalDestroy = shard.destroy.bind(shard);
    const originalOnError = shard.onError.bind(shard);
    let stopped = false;
    let activeDestroy = null;
    let activeDestroyRecover;
    let connectAttemptsSinceReady = 0;
    let backoffController = null;

    const resetBackoff = () => {
        connectAttemptsSinceReady = 0;
    };
    if (typeof shard.on === 'function') {
        shard.on('ready', resetBackoff);
        shard.on('resumed', resetBackoff);
    }

    const abortBackoff = () => {
        if (!backoffController) return;
        backoffController.abort();
        backoffController = null;
    };

    const waitBeforeReconnect = async () => {
        const failures = connectAttemptsSinceReady;
        if (failures <= 0 || reconnectBackoffMs <= 0) return true;
        const base = Math.min(maxReconnectBackoffMs, reconnectBackoffMs * (2 ** Math.min(failures - 1, 10)));
        const factor = 0.75 + random() * 0.5;
        const waitMs = Math.round(base * factor);
        const controller = new AbortController();
        backoffController = controller;
        const onShutdown = () => controller.abort();
        if (signal?.aborted) {
            backoffController = null;
            return false;
        }
        signal?.addEventListener('abort', onShutdown, { once: true });
        try {
            await delay(waitMs, controller.signal);
            return !stopped && !signal?.aborted;
        } catch (error) {
            if (error?.code === 'BOT_SHUTTING_DOWN' || controller.signal.aborted || signal?.aborted) return false;
            throw error;
        } finally {
            signal?.removeEventListener('abort', onShutdown);
            if (backoffController === controller) backoffController = null;
        }
    };

    shard.connect = function connect(...args) {
        stopped = false;
        resetBackoff();
        return originalConnect(...args);
    };

    shard.internalConnect = async function internalConnect(...args) {
        // @discordjs/ws tail-calls internalConnect() at the end of destroy(), so coalescing ends here.
        activeDestroy = null;
        activeDestroyRecover = undefined;
        if (stopped || signal?.aborted || shard.status !== WebSocketShardStatus.Idle) return undefined;
        const shouldContinue = await waitBeforeReconnect();
        if (!shouldContinue || stopped || signal?.aborted || shard.status !== WebSocketShardStatus.Idle) return undefined;
        connectAttemptsSinceReady++;
        return originalInternalConnect(...args);
    };

    shard.onError = function onError(error) {
        if (isTransientGatewayError(error)) {
            shard.debug([`Transient gateway error (${networkErrorCode(error)}): ${error?.message || 'unknown'}`]);
            // Clearing session info on close lets a failed regional resume URL fall back to the main gateway.
            if (shard.status === WebSocketShardStatus.Connecting) {
                shard.failedToConnectDueToNetworkError = true;
            }
            return;
        }
        return originalOnError(error);
    };

    shard.destroy = function destroy(options = {}) {
        const stopping = options.recover === undefined;
        if (stopping) {
            stopped = true;
            abortBackoff();
        }
        if (activeDestroy) {
            if (stopping) {
                abortSocket(shard.connection, { preserveCloseHandler: true });
                return activeDestroy;
            }
            if (options.recover === 0 && activeDestroyRecover === 1) {
                activeDestroyRecover = 0;
                return Promise.resolve(shard.strategy.updateSessionInfo(shard.id, null)).then(() => activeDestroy);
            }
            return activeDestroy;
        }
        abortSocket(shard.connection);
        activeDestroyRecover = options.recover;
        const current = Promise.resolve().then(() => originalDestroy(options)).finally(() => {
            if (activeDestroy === current) {
                activeDestroy = null;
                activeDestroyRecover = undefined;
            }
        });
        activeDestroy = current;
        return current;
    };

    return shard;
}

class GatewayShardingStrategy extends SimpleShardingStrategy {
    constructor(manager, options = {}) {
        super(hardenGatewayManager(manager, options));
        this.gatewayOptions = options;
    }

    async spawn(shardIds) {
        await super.spawn(shardIds);
        for (const shard of this.shards.values()) hardenGatewayShard(shard, this.gatewayOptions);
    }
}

function createGatewayStrategy(options = {}) {
    return manager => new GatewayShardingStrategy(manager, options);
}

const buildGatewayStrategy = createGatewayStrategy();

module.exports = { GatewayShardingStrategy, buildGatewayStrategy, createGatewayStrategy, hardenGatewayManager, hardenGatewayShard };
