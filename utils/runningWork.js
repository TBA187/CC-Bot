// Keeps track of the commands, clicks and events that are being handled, so a stop can let them finish.
'use strict';

const { abortable } = require('./abortable.js');

class RunningWork {
    constructor({ consoleObject = console } = {}) {
        this.console = consoleObject;
        this.jobs = new Set();
    }

    // Returns a promise that settles like the work and takes its place, so a failure is still reported once.
    track(name, work) {
        if (typeof work?.finally !== 'function') return work;
        const job = { name };
        this.jobs.add(job);
        return work.finally(() => {
            this.jobs.delete(job);
            if (!this.jobs.size) this.onIdle?.();
        });
    }

    // An event emitter ignores what its listeners return, so listeners that are added from now on are tracked here.
    follow(emitter) {
        const { on } = emitter, work = this;
        emitter.on = function (event, listener) {
            // once() registers a wrapper that it later removes by identity.
            if (listener.listener) return on.call(this, event, listener);
            const tracked = function (...args) {
                return work.track(args[0]?.commandName || args[0]?.customId || event, listener.apply(this, args));
            };
            // Node also compares this property when a listener is removed.
            tracked.listener = listener;
            return on.call(this, event, tracked);
        };
    }

    // Waits until nothing is running, but not longer than timeoutMs.
    async finish(timeoutMs) {
        if (!this.jobs.size) return;
        this.console.log(`[CC LOG] Finishing before the stop: ${this.describe()}.`);
        await abortable(new Promise(resolve => { this.onIdle = resolve; }), { timeoutMs }).catch(() => {});
        if (this.jobs.size) this.console.warn(`[CC LOG] The stop interrupted unfinished work: ${this.describe()}. Check its result.`);
    }

    describe() {
        return [...new Set([...this.jobs].map(job => job.name))].join(', ');
    }
}

module.exports = { RunningWork };
