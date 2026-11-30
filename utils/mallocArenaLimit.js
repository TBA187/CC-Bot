'use strict';

// glibc gives threads that allocate their own malloc arenas and seldom returns
// that memory to the system. MALLOC_ARENA_MAX is read only when a process
// starts, so the bot replaces itself once with the limit set, before dotenv or
// any module runs. process.execve keeps the process ID and standard streams.
// An existing MALLOC_ARENA_MAX, including an empty one, is left unchanged.
const ARENA_LIMIT = '2';

function restartWithMallocArenaLimit({ processObject = process } = {}) {
    const { env, platform, execve } = processObject;
    if (platform !== 'linux' || typeof execve !== 'function' || env.MALLOC_ARENA_MAX !== undefined) return false;
    try {
        execve.call(processObject, processObject.execPath,
            [processObject.execPath, ...processObject.execArgv, ...processObject.argv.slice(1)],
            { ...env, MALLOC_ARENA_MAX: ARENA_LIMIT });
    } catch { /* Continue with the allocator defaults. */ }
    return false;
}

module.exports = { restartWithMallocArenaLimit };
