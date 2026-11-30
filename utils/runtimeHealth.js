// The bot's RSS excludes isolated OCR processes; container accounting includes them.
'use strict';

const v8 = require('node:v8');
const { runtimeActivity } = require('./runtimeActivity.js');
const { readContainerMemory, readContainerPeak, readProcessRss, readProcessStatus, readNetworkTotals } = require('./containerMemory.js');
const { createHttpRequestStats } = require('./httpRequestStats.js');

const MIB = 1024 * 1024;
const MEMORY_BUDGET_BYTES = 512 * MIB;
const WARNING_RATIO = 0.80;
const CRITICAL_RATIO = 0.90;
const RECOVERY_RATIO = 0.75;
const ALERT_COOLDOWN_MS = 10 * 60_000;

function positiveBytes(value) {
    const number = Number(String(value).trim());
    return Number.isFinite(number) && number > 0 ? number : null;
}

function effectiveMemoryLimit(container) {
    return Math.min(MEMORY_BUDGET_BYTES, positiveBytes(container?.limit) ?? MEMORY_BUDGET_BYTES);
}

function hasValidWorkingSet(container) {
    return Number.isFinite(container?.workingSet) && container.workingSet >= 0 && container.workingSet <= container.used;
}

function memoryPressureSample(container, rss = 0, ocrRss = null, fallbackLimit = MEMORY_BUDGET_BYTES) {
    // Docker subtracts inactive file cache for its displayed usage. Keep the raw
    // total for diagnostics, but do not treat reclaimable cache as active pressure.
    const hasWorkingSet = hasValidWorkingSet(container);
    return {
        used: container ? hasWorkingSet ? container.workingSet : container.used : rss + (ocrRss || 0),
        limit: container ? effectiveMemoryLimit(container) : effectiveMemoryLimit({ limit: fallbackLimit }),
        source: container ? hasWorkingSet ? 'container working set; inactive file cache excluded'
            : 'container total; inactive file cache unavailable'
            : ocrRss !== null ? 'bot and OCR process RSS estimate; container accounting unavailable'
                : 'bot RSS only; isolated OCR excluded'
    };
}

function discordCacheCounts(client) {
    let messages = 0, members = 0;
    for (const channel of client?.channels?.cache?.values?.() || []) messages += channel.messages?.cache?.size || 0;
    for (const guild of client?.guilds?.cache?.values?.() || []) members += guild.members?.cache?.size || 0;
    return { messages, members, users: client?.users?.cache?.size || 0 };
}

function containerDetails(container) {
    if (!container) return [];
    const mib = bytes => (bytes / MIB).toFixed(1);
    return [
        ...(Number.isFinite(container.fileCache) ? [`container file cache ${mib(container.fileCache)} MiB`] : []),
        `inactive file cache ${Number.isFinite(container.inactiveFile) ? `${mib(container.inactiveFile)} MiB` : 'unavailable'}`,
        `panel-equivalent estimate ${Number.isFinite(container.workingSet) ? `${mib(container.workingSet)} MiB` : 'unavailable'}`
    ];
}

function jobDetails(activity) {
    const seconds = ms => (ms / 1000).toFixed(1);
    const jobs = (activity?.active || []).slice(0, 8).map(job => `${job.name} (${seconds(job.elapsedMs)}s)`);
    const recent = (activity?.recent || []).slice(-8).map(job => `${job.name} (${seconds(job.elapsedMs)}s, ended ${seconds(job.endedAgoMs)}s ago)`);
    return [`active jobs: ${jobs.join(', ') || 'none'}`, `recent jobs: ${recent.join(', ') || 'none'}`];
}

function networkDetails(network) {
    if (!network) return [];
    const mib = bytes => (bytes / MIB).toFixed(1);
    const { sinceStart, period, elapsedMs, periodMs } = network;
    const perDay = elapsedMs >= 60_000 ? `, about ${mib((sinceStart.rx + sinceStart.tx) * 86_400_000 / elapsedMs)} MiB/day` : '';
    return [`network since start received ${mib(sinceStart.rx)} MiB, sent ${mib(sinceStart.tx)} MiB${perDay}`,
        `network in the last ${(periodMs / 3_600_000).toFixed(1)} h received ${mib(period.rx)} MiB, sent ${mib(period.tx)} MiB`];
}

// The six busiest hosts are named; the rest, including the stats' own 'other' bucket, are summed
// so the listed counts add up to the total.
function requestDetails(requests) {
    if (!requests) return [];
    const named = requests.hosts.filter(([host]) => host !== 'other').slice(0, 6);
    const rest = requests.total - named.reduce((sum, [, count]) => sum + count, 0);
    const hosts = [...named.map(([host, count]) => `${host} ${count}`), ...(rest > 0 ? [`other hosts ${rest}`] : [])].join(', ');
    return [`HTTP requests since the previous report ${requests.total}${hosts ? ` (${hosts})` : ''}`];
}

function formatMemorySample({ memory, heapLimit, container, caches, peakRss, ocr, ocrRss = null,
    osPeakRss, containerPeak, window, activity, sampleIntervalMs = 5000, activeSampleIntervalMs = 1000,
    processStatus = null, network = null, requests = null, arenaLimit }) {
    const mib = bytes => (bytes / MIB).toFixed(1);
    const nativeMemory = memory.rss - memory.heapTotal - memory.external;
    const fields = [
        `RSS ${mib(memory.rss)} MiB (peak sampled ${mib(peakRss)} MiB)`,
        `main heap ${mib(memory.heapUsed)}/${mib(memory.heapTotal)} MiB (limit ${mib(heapLimit)} MiB)`,
        `external ${mib(memory.external)} MiB`, `buffers ${mib(memory.arrayBuffers || 0)} MiB`,
        ...(Number.isFinite(nativeMemory) ? [`native/non-heap (RSS - heap - external) ${mib(Math.max(0, nativeMemory))} MiB`] : []),
        ...(Number.isFinite(processStatus?.rssAnon) && Number.isFinite(processStatus?.rssFile)
            ? [`RSS anonymous ${mib(processStatus.rssAnon)} MiB, file-backed ${mib(processStatus.rssFile)} MiB`] : []),
        ...(arenaLimit !== undefined ? [`MALLOC_ARENA_MAX ${arenaLimit ?? 'unset'}`] : []),
        ...(osPeakRss ? [`bot process OS lifetime peak ${mib(osPeakRss)} MiB`] : []),
        ...(container ? [`container total including cache ${mib(container.used)}/${mib(effectiveMemoryLimit(container))} MiB (${(100 * container.used / effectiveMemoryLimit(container)).toFixed(1)}%)`,
            ...containerDetails(container)] : []),
        ...(!container ? [`container accounting unavailable; ${ocrRss === null ? 'bot process RSS excludes isolated OCR' : `bot and OCR RSS estimate ${mib(memory.rss + ocrRss)} MiB`}; budget ${mib(MEMORY_BUDGET_BYTES)} MiB`] : []),
        ...(containerPeak ? [`container OS lifetime peak ${mib(containerPeak)} MiB (may include earlier bot runs)`] : []),
        `Discord caches: ${caches.messages} messages, ${caches.members} members, ${caches.users} users`,
        ...(ocr ? [`OCR: ${ocr.workers} worker(s), ${ocr.pending} queued/active task(s)${ocr.creating ? ', initializing' : ''}${ocr.processId ? `, isolated process ${ocr.processId}` : ''}`] : []),
        ...(ocr?.processId && ocrRss !== null ? [`OCR process RSS now ${mib(ocrRss)} MiB`] : []),
        ...(ocr?.peakProcessRss ? [`OCR process OS peak since bot start ${mib(ocr.peakProcessRss)} MiB`] : []),
        ...(window ? [
            `sampling window: ${window.samples} samples (${sampleIntervalMs / 1000}s idle / ${activeSampleIntervalMs / 1000}s during OCR or memory pressure); bot RSS peak ${mib(window.peakRss)} MiB` +
                (window.peakContainer !== null ? `; container peak including file cache ${mib(window.peakContainer)} MiB` : '') +
                (window.peakWorkingSet !== null ? `; panel-equivalent peak ${mib(window.peakWorkingSet)} MiB` : '') +
                (window.peakContainer !== null ? `${window.peakContainerOcrActive ? ' (OCR queued/active)' : ''}; jobs at sampled peak: ${window.peakJobs || 'none'}` : ''),
            `OCR interval: ${window.ocrStarted} task(s) queued, ${window.ocrCompleted} completed, ${window.ocrFailed} failed; sampled max ${window.ocrWorkers} worker(s), ${window.ocrPending} queued/active task(s)`
        ] : []),
        ...networkDetails(network),
        ...requestDetails(requests),
        ...jobDetails(activity)
    ];
    return `[RUNTIME MEMORY] ${fields.join('; ')}.`;
}

class RuntimeHealth {
    constructor({ client, consoleObject = console, memoryUsage = () => process.memoryUsage(),
        heapLimit = () => v8.getHeapStatistics().heap_size_limit, containerMemory = readContainerMemory,
        rssUsage = () => process.memoryUsage.rss(), processPeak = () => process.resourceUsage().maxRSS * 1024,
        containerPeak = readContainerPeak, processRss = readProcessRss, platform = process.platform,
        ocrSnapshot = () => null, activitySnapshot = () => runtimeActivity.snapshot(), now = Date.now,
        intervalMs = 30 * 60_000, sampleIntervalMs = 5000, activeSampleIntervalMs = 1000,
        firstReportDelayMs = 15 * 60_000, reportIntervalMs = 6 * 60 * 60_000,
        schedule = setInterval, cancel = clearInterval, processStatus = readProcessStatus,
        networkTotals = readNetworkTotals, requestStats = createHttpRequestStats(), env = process.env } = {}) {
        this.processStatus = processStatus; this.networkTotals = networkTotals; this.requestStats = requestStats;
        this.env = env; this.networkBaseline = null; this.networkLast = null;
        this.client = client; this.console = consoleObject; this.memoryUsage = memoryUsage;
        this.heapLimit = heapLimit; this.containerMemory = containerMemory;
        this.ocrSnapshot = ocrSnapshot;
        this.processRss = processRss; this.platform = platform; this.accountingUnavailable = false;
        this.activitySnapshot = activitySnapshot;
        this.rssUsage = rssUsage; this.processPeak = processPeak; this.containerPeak = containerPeak; this.now = now;
        this.intervalMs = intervalMs; this.sampleIntervalMs = sampleIntervalMs; this.schedule = schedule; this.cancel = cancel;
        this.activeSampleIntervalMs = activeSampleIntervalMs;
        // Periodic summaries go to the console and monthly log only, so slow memory growth can be compared over time.
        this.firstReportDelayMs = firstReportDelayMs; this.reportIntervalMs = reportIntervalMs; this.nextReportAt = null;
        this.timer = null; this.started = false; this.stopped = false; this.sampling = false; this.peakRss = 0;
        this.lastSampleAt = null; this.lastReportAt = null; this.lastAlertAt = 0; this.alertLevel = 0;
        this.lastWindowAt = null; this.alertHadContainer = false;
        this.lastKnownLimit = MEMORY_BUDGET_BYTES; this.alertHadOcr = false;
        this.ocrBaseline = { started: 0, completed: 0, failed: 0 };
        this.resetWindow();
    }

    resetWindow() {
        this.window = { samples: 0, peakRss: 0, peakContainer: null, peakWorkingSet: null, peakContainerOcrActive: false, peakJobs: '',
            ocrStarted: 0, ocrCompleted: 0, ocrFailed: 0, ocrWorkers: 0, ocrPending: 0 };
    }

    recordSample(memory, container, ocr, activity) {
        this.peakRss = Math.max(this.peakRss, memory.rss);
        const window = this.window;
        window.samples++;
        window.peakRss = Math.max(window.peakRss, memory.rss);
        const workingSet = hasValidWorkingSet(container) ? container.workingSet : null;
        // Jobs are recorded at the panel-equivalent peak when it is known; the
        // total includes reclaimable file cache and can peak at unrelated times.
        const newPeak = workingSet !== null ? window.peakWorkingSet === null || workingSet > window.peakWorkingSet
            : container && (window.peakContainer === null || container.used > window.peakContainer);
        if (container) window.peakContainer = Math.max(window.peakContainer ?? 0, container.used);
        if (workingSet !== null) window.peakWorkingSet = Math.max(window.peakWorkingSet ?? 0, workingSet);
        if (newPeak) {
            window.peakContainerOcrActive = Boolean(ocr?.pending || ocr?.creating);
            window.peakJobs = (activity?.active || []).slice(0, 8).map(job => job.name).join(', ');
        }
        window.ocrWorkers = Math.max(window.ocrWorkers, ocr?.workers || 0);
        window.ocrPending = Math.max(window.ocrPending, ocr?.pending || 0);
        window.ocrStarted = Math.max(0, (ocr?.tasksStarted || 0) - this.ocrBaseline.started);
        window.ocrCompleted = Math.max(0, (ocr?.tasksCompleted || 0) - this.ocrBaseline.completed);
        window.ocrFailed = Math.max(0, (ocr?.tasksFailed || 0) - this.ocrBaseline.failed);
    }

    pressureEvent(memory, container, now, ocrRss, ocr) {
        if (container?.limit) this.lastKnownLimit = effectiveMemoryLimit(container);
        const { used, limit, source } = memoryPressureSample(container, memory.rss, ocrRss, this.lastKnownLimit);
        const ratio = used / limit;
        const level = ratio >= CRITICAL_RATIO ? 2 : ratio >= WARNING_RATIO ? 1 : 0;
        if (level && (!this.alertLevel || level > this.alertLevel || now - this.lastAlertAt >= ALERT_COOLDOWN_MS)) {
            return { level, used, limit, ratio, source };
        } else if (this.alertLevel && ratio < RECOVERY_RATIO && (!this.alertHadContainer || container)
            && !(this.alertHadOcr && ocr?.processId && ocrRss === null && !container)) {
            return { level: 0, used, limit, ratio, source };
        }
        return null;
    }

    reportPressure(event, memory, container, ocr, activity, now, ocrRss) {
        if (!event) return;
        const { level, used, limit, ratio, source } = event;
        const label = level ? level === 2 ? 'CRITICAL' : 'WARNING' : 'Recovered below 75%';
        const details = [...(container ? [`container total including cache ${(container.used / MIB).toFixed(1)} MiB`] : []),
            ...containerDetails(container), `bot RSS ${(memory.rss / MIB).toFixed(1)} MiB`,
            `main heap ${(memory.heapUsed / MIB).toFixed(1)}/${(memory.heapTotal / MIB).toFixed(1)} MiB`,
            ...(Number.isFinite(memory.external) ? [`external ${(memory.external / MIB).toFixed(1)} MiB`] : []),
            ...(Number.isFinite(memory.arrayBuffers) ? [`buffers ${(memory.arrayBuffers / MIB).toFixed(1)} MiB`] : []),
            ...(ocrRss !== null ? [`OCR helper RSS ${(ocrRss / MIB).toFixed(1)} MiB`] : []),
            `OCR ${ocr?.pending || 0} queued/active task(s)${ocr?.creating ? ', initializing' : ''}`,
            `sampled bot RSS peak ${(this.window.peakRss / MIB).toFixed(1)} MiB`,
            ...(this.window.peakContainer !== null ? [`sampled container peak including file cache ${(this.window.peakContainer / MIB).toFixed(1)} MiB`] : []),
            ...(this.window.peakWorkingSet !== null ? [`sampled panel-equivalent peak ${(this.window.peakWorkingSet / MIB).toFixed(1)} MiB`] : []),
            `OCR interval: ${this.window.ocrStarted} queued, ${this.window.ocrCompleted} completed, ${this.window.ocrFailed} failed`,
            ...jobDetails(activity)];
        this.console[level ? 'warn' : 'log'](`[RUNTIME MEMORY] ${label}: ${(used / MIB).toFixed(1)}/${(limit / MIB).toFixed(1)} MiB (${(ratio * 100).toFixed(1)}%; ${source}); ${details.join('; ')}.`);
        this.alertLevel = level;
        if (level && container) this.alertHadContainer = true;
        if (level && ocrRss !== null) this.alertHadOcr = true;
        if (!level) this.alertHadContainer = false;
        if (!level) this.alertHadOcr = false;
        if (level) this.lastAlertAt = now;
    }

    async sample({ report = true } = {}) {
        if (this.sampling || this.stopped) return;
        this.sampling = true;
        try {
            const ocr = this.ocrSnapshot();
            const tickTime = this.now();
            const reportDue = report || this.nextReportAt !== null && tickTime >= this.nextReportAt;
            const sampleEvery = ocr?.pending || ocr?.creating || this.alertLevel
                ? this.activeSampleIntervalMs : this.sampleIntervalMs;
            // Idle ticks only inspect in-memory OCR state and the clock. No file
            // reads or process memory calls are made until a sample is due.
            if (!reportDue && this.lastSampleAt !== null && tickTime - this.lastSampleAt < sampleEvery) return;
            const container = await this.containerMemory().catch(() => null);
            const ocrRss = !container && ocr?.processId ? await this.processRss(ocr.processId).catch(() => null) : null;
            if (this.stopped) return;
            if (this.platform === 'linux' && !container && !this.accountingUnavailable) {
                this.accountingUnavailable = true;
                this.console.warn('[RUNTIME MEMORY] Container accounting unavailable. Check cgroup memory mounts and permissions; process RSS fallback is active and excludes container cache and other processes.');
            } else if (container && this.accountingUnavailable) {
                this.accountingUnavailable = false;
                this.console.log('[RUNTIME MEMORY] Container accounting restored. Container memory checks are active.');
            }
            const now = this.now();
            // The fast RSS accessor avoids walking all allocated pages on every tick.
            let memory = reportDue ? this.memoryUsage() : { rss: this.rssUsage() };
            const pressure = this.pressureEvent(memory, container, now, ocrRss, ocr);
            // Collect heap details only for a report or an actual alert transition.
            if (pressure && !reportDue) memory = this.memoryUsage();
            const activity = this.activitySnapshot();
            this.lastSampleAt = tickTime;
            this.recordSample(memory, container, ocr, activity);
            this.reportPressure(pressure, memory, container, ocr, activity, now, ocrRss);
            if (reportDue) {
                const [containerPeak, processStatus, network, reportOcrRss] = await Promise.all([
                    this.containerPeak().catch(() => null),
                    this.processStatus('self').catch(() => null),
                    this.networkTotals().catch(() => null),
                    ocrRss ?? (ocr?.processId ? this.processRss(ocr.processId).catch(() => null) : null)
                ]);
                if (this.stopped) return;
                this.console.log(formatMemorySample({ memory, heapLimit: this.heapLimit(), container,
                    caches: discordCacheCounts(this.client), peakRss: this.peakRss, ocr, ocrRss: reportOcrRss,
                    osPeakRss: this.processPeak(), containerPeak, window: this.window, activity,
                    sampleIntervalMs: this.sampleIntervalMs, activeSampleIntervalMs: this.activeSampleIntervalMs,
                    processStatus, network: this.networkPeriod(network, now), requests: this.requestStats?.take(),
                    arenaLimit: this.platform === 'linux' ? this.env.MALLOC_ARENA_MAX ?? null : undefined }));
                this.lastReportAt = now;
                if (this.nextReportAt !== null) this.nextReportAt = now + this.reportIntervalMs;
            }
            if (reportDue || this.lastWindowAt === null || now - this.lastWindowAt >= this.intervalMs) {
                this.lastWindowAt = now;
                this.ocrBaseline = { started: ocr?.tasksStarted || 0, completed: ocr?.tasksCompleted || 0, failed: ocr?.tasksFailed || 0 };
                this.resetWindow();
            }
        } catch { /* Health reporting must never interrupt commands or shutdown. */ }
        finally { this.sampling = false; }
    }

    // Totals since startup and since the previous report. Counters that went
    // backwards (an interface was recreated) start a new baseline.
    networkPeriod(current, now) {
        if (!current) return null;
        const reset = previous => !previous || current.rx < previous.rx || current.tx < previous.tx;
        if (reset(this.networkBaseline)) {
            this.networkBaseline = this.networkLast = { ...current, at: now };
            return null;
        }
        const last = reset(this.networkLast) ? this.networkBaseline : this.networkLast;
        const result = {
            sinceStart: { rx: current.rx - this.networkBaseline.rx, tx: current.tx - this.networkBaseline.tx },
            elapsedMs: now - this.networkBaseline.at,
            period: { rx: current.rx - last.rx, tx: current.tx - last.tx }, periodMs: now - last.at
        };
        this.networkLast = { ...current, at: now };
        return result;
    }

    start() {
        if (this.started || this.stopped) return;
        this.started = true;
        this.requestStats?.start();
        const startedAt = this.now();
        void Promise.resolve().then(() => this.networkTotals()).then(totals => {
            if (totals && !this.networkBaseline) this.networkBaseline = this.networkLast = { ...totals, at: startedAt };
        }).catch(() => {});
        this.nextReportAt = this.now() + this.firstReportDelayMs;
        void this.sample({ report: false });
        this.timer = this.schedule(() => { void this.sample({ report: false }); }, Math.min(this.sampleIntervalMs, this.activeSampleIntervalMs));
        this.timer.unref?.();
    }

    stop() {
        this.stopped = true;
        this.requestStats?.stop();
        if (this.timer !== null) this.cancel(this.timer);
        this.timer = null;
    }
}

module.exports = { RuntimeHealth, readContainerMemory, memoryPressureSample, discordCacheCounts, formatMemorySample, MEMORY_BUDGET_BYTES };
