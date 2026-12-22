'use strict';

const { replaceProcess } = require('./replaceProcess.js');

// glibc gives threads that allocate their own malloc arenas and seldom returns
// that memory to the system. MALLOC_ARENA_MAX is read only when a process
// starts, so the bot replaces itself once with the limit set, before dotenv or
// any other module runs.
// An existing MALLOC_ARENA_MAX, including an empty one, is left unchanged.
const ARENA_LIMIT = '2';

function restartWithMallocArenaLimit({ processObject = process } = {}) {
    const { env, platform } = processObject;
    if (platform === 'linux' && env.MALLOC_ARENA_MAX === undefined) {
        replaceProcess({ ...env, MALLOC_ARENA_MAX: ARENA_LIMIT }, processObject);
    }
    return false;
}

module.exports = { restartWithMallocArenaLimit };
