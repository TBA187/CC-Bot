'use strict';

// Handles OCR requests in a separate process without loading the bot's services.
const fs = require('node:fs');

function serveOcrProcess(createWorker = (...args) => require('tesseract.js').createWorker(...args)) {
    let pool;
    let queue = Promise.resolve();
    const respond = response => {
        if (!process.connected) return;
        // The OS retains the high-water mark even when a short image job has
        // already released its allocations before the next parent sample.
        process.send({ ...response, memory: {
            rss: process.memoryUsage.rss(), peakRss: process.resourceUsage().maxRSS * 1024
        } });
    };
    process.on('disconnect', () => process.exit(0));
    process.on('message', message => {
        queue = queue.then(async () => {
            const { id, action, args } = message;
            try {
                let result;
                if (action === 'initialize' && !pool) {
                    const options = args[0];
                    fs.mkdirSync(options.cachePath, { recursive: true });
                    const { OcrWorkerPool } = require('./runtimeMemoryOcr.js');
                    pool = new OcrWorkerPool({ idleTimeoutMs: 0, workerFactory: async () => {
                        let initialized = false;
                        const worker = await createWorker('eng', 1, { ...options, logger: () => {}, errorHandler: error => {
                            // v7 startup failures can otherwise leave createWorker pending.
                            // A fatal error exits only this helper; the parent rejects the job.
                            if (!initialized) throw new Error(String(error));
                        } });
                        initialized = true;
                        return worker;
                    } });
                    await pool.getWorker();
                    result = { ready: true };
                } else if (action === 'recognize' && pool) {
                    result = await pool.recognize(...args);
                } else if (action === 'scout' && pool) {
                    const { PvpScoutOcr } = require('../features/pvp-scouting/PvpScoutOcr.js');
                    const [attachment, messageId, opponentIgn, context, options] = args;
                    result = await new PvpScoutOcr({ ...options, workerPool: pool })
                        .analyzeAttachment(attachment, messageId, opponentIgn, context);
                } else if (action === 'guild' && pool) {
                    const { GuildApplicationOcr } = require('../features/guild-applications/parsing/GuildApplicationOcr.js');
                    const [post, parserResult, images, options] = args;
                    result = await new GuildApplicationOcr({ ...options, workerPool: pool }).resolveIgn(post, parserResult, images);
                } else if (action === 'memory') {
                    result = process.memoryUsage();
                } else throw new Error('Invalid OCR helper request.');
                respond({ id, result });
            } catch (error) {
                respond({ id, error: error?.message || String(error) });
            }
        }).catch(() => process.exit(1));
    });
}

// If the container reaches its memory limit, the kernel should end this helper
// rather than the bot. Raising the score needs no privileges; failure is harmless.
function preferOomKill({ platform = process.platform, writeFile = fs.writeFileSync } = {}) {
    if (platform !== 'linux') return false;
    try { writeFile('/proc/self/oom_score_adj', '1000'); return true; }
    catch { return false; }
}

if (require.main === module) {
    preferOomKill();
    serveOcrProcess();
}
module.exports = { serveOcrProcess, preferOomKill };
