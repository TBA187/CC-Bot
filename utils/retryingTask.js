// Repeats a task after a failure, with growing waits, until it succeeds or the bot shuts down.
'use strict';

const { formatDuration } = require('./logFormat.js');
const { networkErrorCode, temporaryFailure } = require('./networkErrors.js');

// Runs one part of a task. Only a temporary failure ends the task, which then repeats its open parts. Repeating would
// not help with any other failure, for example a missing permission.
async function runPart(name, work, consoleObject = console) {
    try { await work(); }
    catch (error) {
        if (temporaryFailure(error)) throw error;
        consoleObject.error(`[CC LOG] ${name} failed:`, error);
    }
}

class RetryingTask {
    constructor({ name, work, signal, consoleObject = console, retryMs = 60_000, maxRetryMs = 30 * 60_000 }) {
        Object.assign(this, { name, work, signal, console: consoleObject, retryMs, maxRetryMs });
        this.failures = 0;
        this.reported = null;
        this.timer = null;
        this.running = null;
        this.requested = false;
        signal?.addEventListener('abort', () => clearTimeout(this.timer), { once: true });
    }

    // Starts the task now, or once more after the current run.
    start() {
        this.requested = true;
        this.running ??= this.run().finally(() => { this.running = null; });
        return this.running;
    }

    async run() {
        clearTimeout(this.timer);
        while (this.requested && !this.signal?.aborted) {
            this.requested = false;
            try {
                await this.work();
                if (this.failures) this.console.log(`[CC LOG] ${this.name} succeeded after ${this.failures} failed attempt(s).`);
                this.failures = 0;
                this.reported = null;
            } catch (error) {
                if (this.signal?.aborted) return;
                if (this.requested) continue;
                this.retryLater(error);
            }
        }
    }

    retryLater(error) {
        const waitMs = Math.min(this.maxRetryMs, this.retryMs * 2 ** this.failures++);
        const retry = `trying again in ${formatDuration(waitMs)}`;
        if (temporaryFailure(error)) {
            this.console.log(`[CC LOG] ${this.name} is waiting for a connection (${networkErrorCode(error)}); ${retry}.`);
        } else if (error.message === this.reported) {
            this.console.log(`[CC LOG] ${this.name} failed again (${error.message}); ${retry}.`);
        } else {
            // An error raises a staff alert, and one is enough for a failure that repeats.
            this.reported = error.message;
            this.console.error(`[CC LOG] ${this.name} failed; ${retry}:`, error);
        }
        this.timer = setTimeout(() => { void this.start(); }, waitMs);
        this.timer.unref?.();
    }
}

module.exports = { RetryingTask, runPart };
