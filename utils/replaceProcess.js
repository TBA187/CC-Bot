'use strict';

// Runs the same command again with another environment. process.execve keeps the process ID and standard streams, so
// the host sees one running server. Returns only where execve is unavailable, such as Windows, or fails.
function replaceProcess(env, processObject = process) {
    if (typeof processObject.execve !== 'function') return;
    try {
        processObject.execve(processObject.execPath,
            [processObject.execPath, ...processObject.execArgv, ...processObject.argv.slice(1)], env);
    } catch { /* The caller continues in this process. */ }
}

module.exports = { replaceProcess };
