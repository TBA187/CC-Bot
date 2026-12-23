// Lets the bot start again after a crash or a failed start without the hosting panel, which may be unreachable during a
// network outage. Everything here must load without installed packages.
'use strict';

const { abortableDelay } = require('./abortable.js');
const { formatDuration } = require('./logFormat.js');
const { replaceProcess } = require('./replaceProcess.js');

const LOG_PREFIX = '[CC LOG]';
// Carries the number of crashes in a row and the last error to the new process.
const STATE_VARIABLE = 'BOT_CRASH_STATE';
// Wait before each restart in a row. The last wait repeats, so the bot returns by itself once the cause is gone.
const RESTART_DELAYS_MS = [1_000, 10_000, 30_000, 60_000, 120_000, 300_000, 900_000];
// A crash after a run of this length counts as the first one again.
const STABLE_RUN_MS = 30 * 60_000;

function readState(text) {
    try {
        const { crashes, error } = JSON.parse(text);
        if (Number.isSafeInteger(crashes) && crashes > 0) return { crashes, error: String(error) };
    } catch { /* No earlier crash, or a damaged value. */ }
    return { crashes: 0, error: null };
}

class CrashRestart {
    // hostEnv is the environment from before .env was loaded, so a restart reads the current .env file.
    constructor({ hostEnv, processObject = process, consoleObject = console, delay = abortableDelay }) {
        Object.assign(this, { hostEnv, processObject, console: consoleObject, delay });
        const { crashes, error } = readState(processObject.env[STATE_VARIABLE]);
        delete processObject.env[STATE_VARIABLE];
        this.crashes = crashes;
        this.previousError = error;
    }

    // Waits until the bot may start again and returns the environment for the new process. Returns null when the process
    // should exit: it cannot be replaced, or a stop was requested during the wait.
    async waitForRestart(error) {
        const { processObject } = this;
        if (processObject.platform === 'win32' || typeof processObject.execve !== 'function') return null;
        const crashes = (processObject.uptime() * 1000 < STABLE_RUN_MS ? this.crashes : 0) + 1;
        const delayMs = RESTART_DELAYS_MS[Math.min(crashes, RESTART_DELAYS_MS.length) - 1];
        this.console.log(`${LOG_PREFIX} Restarting in ${formatDuration(delayMs)}${crashes > 1 ? ` (${crashes} crashes in a row)` : ''}.`);
        const stop = new AbortController();
        processObject.on('uncaughtException', lateError => this.console.error(`${LOG_PREFIX} Another error before the restart:`, lateError));
        for (const signal of ['SIGINT', 'SIGTERM']) processObject.once(signal, () => stop.abort());
        try { await this.delay(delayMs, stop.signal); }
        catch { return null; }
        // Environment values cannot contain null characters.
        const summary = (error?.message ? `${error.name}: ${error.message}` : String(error)).replaceAll('\0', '').slice(0, 500);
        return { ...this.hostEnv, [STATE_VARIABLE]: JSON.stringify({ crashes, error: summary }) };
    }
}

// Handles an error that occurs before the application exists.
async function restartAfterFailedLoad(error, hostEnv, { processObject = process, consoleObject = console, ...options } = {}) {
    consoleObject.error(`${LOG_PREFIX} The bot could not be loaded:`, error);
    const restartEnv = await new CrashRestart({ hostEnv, processObject, consoleObject, ...options }).waitForRestart(error);
    if (restartEnv) replaceProcess(restartEnv, processObject);
    processObject.exit(1);
}

module.exports = { CrashRestart, restartAfterFailedLoad };
