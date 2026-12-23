// Runs jobs in named steps that are saved one by one, so that a kill or an outage does not leave a job half done.
'use strict';

const { createHash } = require('node:crypto');
const { BotState } = require('./botState.js');
const { RetryingTask } = require('./retryingTask.js');
const { temporaryFailure } = require('./networkErrors.js');

const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

class SavedJob {
    // live holds what only the process that started the job has, such as its interaction. It is null for a resumed job.
    constructor(jobs, kind, name, data, live = null) { Object.assign(this, { jobs, kind, name, data, live }); }

    save() { return this.jobs.state.setJob(this.kind, this.name, this.data); }

    // Runs a step once and saves its result, which must be plain data. A finished step only returns that result.
    async step(label, work) {
        if (label in this.data.done) return this.data.done[label];
        const result = await work();
        this.data.done[label] = result ?? null;
        await this.save();
        return result;
    }

    // Sends a message as a step and returns its link. For a few minutes, Discord answers a repeated nonce with the first
    // message, so a kill between the message and its saved step does not lead to a second one.
    send(label, channel, createPayload) {
        const nonce = createHash('sha256').update([this.kind, this.name, this.data.startedAt, label].join(':')).digest('hex').slice(0, 24);
        return this.step(label, async () => (await channel.send({ ...createPayload(), nonce, enforceNonce: true })).url);
    }
}

class SavedJobs {
    constructor({ state, signal, consoleObject = console, now = () => Date.now() }) {
        Object.assign(this, { state, signal, console: consoleObject, now });
        this.runners = new Map();
        this.running = new Set();
        this.task = new RetryingTask({ name: 'Unfinished jobs', signal, consoleObject, work: () => this.finishAll() });
    }

    // run(job) does the work of a kind of job. It also gets the jobs of an earlier process and must accept finished steps.
    register(kind, run) { this.runners.set(kind, run); }

    isOpen(kind, name) { return this.state.jobs(kind).some(([open]) => open === name); }

    // Saves a new job and runs it. A temporary failure keeps it for another attempt and is still thrown.
    async start(kind, name, data, live) {
        const job = new SavedJob(this, kind, name, { ...data, startedAt: this.now(), done: {} }, live);
        this.running.add(`${kind}_${name}`);
        await job.save();
        try { return await this.run(job); }
        catch (error) {
            if (temporaryFailure(error) && !this.signal?.aborted) this.task.retryLater(error);
            throw error;
        }
    }

    async run(job) {
        const key = `${job.kind}_${job.name}`;
        this.running.add(key);
        let keep = false;
        try { return await this.runners.get(job.kind)(job); }
        catch (error) {
            keep = temporaryFailure(error) || Boolean(this.signal?.aborted);
            throw error;
        } finally {
            if (!keep) await this.state.setJob(job.kind, job.name, null);
            this.running.delete(key);
        }
    }

    // Finishes the jobs that an earlier process or a lost connection left open.
    async finishAll() {
        for (const kind of this.runners.keys()) {
            for (const [name, data] of this.state.jobs(kind)) {
                if (this.signal?.aborted) return;
                if (this.running.has(`${kind}_${name}`)) continue;
                if (this.now() - data.startedAt > MAX_AGE_MS) {
                    await this.state.setJob(kind, name, null);
                    continue;
                }
                this.console.log(`[CC LOG] Finishing an interrupted job: ${kind} ${name}.`);
                try { await this.run(new SavedJob(this, kind, name, data)); }
                catch (error) {
                    if (temporaryFailure(error)) throw error;
                    this.console.error(`[CC LOG] The interrupted job ${kind} ${name} could not be finished:`, error);
                }
            }
        }
    }
}

// The jobs of this bot. Commands that are built without the application keep theirs in memory only.
function savedJobsOf(config) {
    config.savedJobs ??= new SavedJobs({ state: new BotState({ storageMode: 'json' }) });
    return config.savedJobs;
}

module.exports = { SavedJobs, savedJobsOf };
