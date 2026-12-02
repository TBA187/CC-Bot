// Reads recovery files safely and replaces changed JSON snapshots atomically.
const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');

// On Windows, antivirus scanners and search indexers briefly open new files, and replacing a file
// while it is open fails with EPERM, EACCES or EBUSY. A few short retries (about 0.75 s) let the
// save complete; on other platforms these errors are not transient and fail at once.
const WINDOWS_RENAME_RETRY_MS = [50, 100, 200, 400];
const WINDOWS_LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
    Atomics.wait(sleepCell, 0, 0, ms);
}

function replaceFile(tempFilePath, filePath, { platform = process.platform, wait = sleepSync } = {}) {
    for (let attempt = 0; ; attempt++) {
        try {
            fs.renameSync(tempFilePath, filePath);
            return;
        } catch (error) {
            if (platform !== 'win32' || !WINDOWS_LOCK_CODES.has(error.code) || attempt >= WINDOWS_RENAME_RETRY_MS.length) throw error;
            wait(WINDOWS_RENAME_RETRY_MS[attempt]);
        }
    }
}

function readJsonObject(filePath, validate = () => true) {
    let bytes;
    try { bytes = fs.readFileSync(filePath); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    try {
        const value = JSON.parse(bytes.toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value) || !validate(value)) {
            throw new Error('Invalid JSON store structure.');
        }
        return value;
    } catch (cause) {
        const preservedPath = `${filePath}.corrupt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        // Copy without replacing the source: recovery must not destroy unsent work.
        fs.copyFileSync(filePath, preservedPath, fs.constants.COPYFILE_EXCL);
        if (!fs.readFileSync(preservedPath).equals(bytes)) throw new Error('Corrupt JSON preservation could not be verified.');
        throw Object.assign(new Error(`JSON recovery paused; original data preserved at ${preservedPath}`, { cause }),
            { code: 'JSON_STORE_CORRUPT', preservedPath });
    }
}

// options.platform and options.wait exist for tests.
function writeTextIfChanged(filePath, tempFilePath, text, options = {}) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });

    try {
        if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === text) {
            return false;
        }
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }

    try {
        fs.writeFileSync(tempFilePath, text);
        replaceFile(tempFilePath, filePath, options);
    } catch (error) {
        // A full disk can leave a partial .tmp file. Keep the last complete
        // snapshot intact and remove the partial file before the next retry.
        try {
            fs.unlinkSync(tempFilePath);
        } catch {
            // The original write failure is the actionable error.
        }
        throw error;
    }
    return true;
}

function writeJsonIfChanged(filePath, tempFilePath, data, options) {
    return writeTextIfChanged(filePath, tempFilePath, JSON.stringify(data, null, 2), options);
}

module.exports = {
    readJsonObject,
    writeJsonIfChanged,
    writeTextIfChanged
};
