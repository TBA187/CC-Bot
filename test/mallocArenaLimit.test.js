'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { restartWithMallocArenaLimit } = require('../utils/mallocArenaLimit.js');

function fakeProcess(overrides = {}) {
    const calls = [];
    return { calls, process: { platform: 'linux', env: { PATH: '/usr/bin', TOKEN: 'from-host' },
        execPath: '/usr/local/bin/node', execArgv: ['--max-old-space-size=256'], argv: ['/usr/local/bin/node', '/home/container/index.js', '--flag'],
        execve(...args) { calls.push(args); }, ...overrides } };
}

test('Linux starts again once with the arena limit, keeping node options, arguments and the host environment', () => {
    const { calls, process } = fakeProcess();
    restartWithMallocArenaLimit({ processObject: process });
    assert.deepEqual(calls, [['/usr/local/bin/node',
        ['/usr/local/bin/node', '--max-old-space-size=256', '/home/container/index.js', '--flag'],
        { PATH: '/usr/bin', TOKEN: 'from-host', MALLOC_ARENA_MAX: '2' }]]);
    assert.equal(process.env.MALLOC_ARENA_MAX, undefined, 'the current environment is not modified');
});

test('an existing value, another platform or a Node.js without execve keeps the current process', () => {
    for (const overrides of [{ env: { MALLOC_ARENA_MAX: '4' } }, { env: { MALLOC_ARENA_MAX: '' } }, { platform: 'win32' },
        { platform: 'darwin' }, { execve: undefined }]) {
        const { calls, process } = fakeProcess(overrides);
        assert.equal(restartWithMallocArenaLimit({ processObject: process }), false);
        assert.deepEqual(calls, []);
    }
});

test('a failed exec continues startup with the allocator defaults', () => {
    const { process } = fakeProcess({ execve() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } });
    assert.equal(restartWithMallocArenaLimit({ processObject: process }), false);
});
