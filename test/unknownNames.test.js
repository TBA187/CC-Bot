'use strict';

// A name or method that does not exist only fails when its line runs, often in an error path that no other test reaches.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const OTHER_FOLDERS = new Set(['node_modules', 'data', 'test']);
const UNKNOWN_NAME = new Set([2304, 2552, 18004]);
const UNKNOWN_MEMBER = new Set([2339, 2551]);
// The checker needs these types to exist. Without the real library, everything else has no type, which keeps it fast.
const REQUIRED_TYPES = ['Array<T>', 'Boolean', 'CallableFunction', 'Function', 'IArguments', 'NewableFunction', 'Number', 'Object', 'RegExp', 'String'];

function readSources() {
    const names = fs.readdirSync(ROOT, { withFileTypes: true })
        .filter(entry => !entry.name.startsWith('.') && !OTHER_FOLDERS.has(entry.name))
        .flatMap(entry => (entry.isDirectory()
            ? fs.readdirSync(path.join(ROOT, entry.name), { recursive: true }).map(name => path.join(entry.name, name))
            : [entry.name]))
        .filter(name => name.endsWith('.js'));
    return new Map(names.map(name => [name.replaceAll('\\', '/'), fs.readFileSync(path.join(ROOT, name), 'utf8')]));
}

function findUnknownNames(files) {
    const globals = [...Object.getOwnPropertyNames(globalThis), 'require', 'module', 'exports', '__dirname', '__filename'];
    const declarations = [
        ...REQUIRED_TYPES.map(name => `interface ${name} {}`),
        ...[...new Set(globals)].filter(name => /^[A-Za-z_]\w*$/.test(name)).map(name => `declare var ${name}: any;`)
    ].join('\n');
    const sources = new Map([...files, ['globals.d.ts', declarations]]
        .map(([name, text]) => [name, ts.createSourceFile(name, text, ts.ScriptTarget.ESNext)]));
    const program = ts.createProgram([...sources.keys()], {
        resolvePackageJsonImports: false, allowJs: true, checkJs: true, noEmit: true, noLib: true, noResolve: true, types: [],
        target: ts.ScriptTarget.ESNext, moduleDetection: ts.ModuleDetectionKind.Force
    }, {
        getSourceFile: name => sources.get(name), fileExists: name => sources.has(name), readFile: () => undefined,
        getDefaultLibFileName: () => '', getCurrentDirectory: () => '', getCanonicalFileName: name => name,
        useCaseSensitiveFileNames: () => true, getNewLine: () => '\n', writeFile: () => { }
    });

    return [...files.keys()].flatMap(name => {
        const source = sources.get(name);
        // Object.assign(this, { schedule }) gives a class methods that the checker does not know.
        const assigned = new Set([...source.text.matchAll(/Object\.assign\(this, \{([\s\S]*?)\}\)/g)].flatMap(([, names]) => names.match(/\w+/g)));
        return program.getSemanticDiagnostics(source).filter(({ code, start, length, messageText }) => {
            if (UNKNOWN_NAME.has(code)) return true;
            if (!UNKNOWN_MEMBER.has(code)) return false;
            const member = source.text.slice(start, start + length);
            const className = /on type '(\w+)'/.exec(ts.flattenDiagnosticMessageText(messageText, ' '))?.[1];
            return source.text.slice(0, start).endsWith('this.') && source.text[start + length] === '('
                && !assigned.has(member) && !source.text.includes(`class ${className} extends `);
        }).map(({ start, length }) => `${name}:${source.getLineAndCharacterOfPosition(start).line + 1} ${source.text.slice(start, start + length)}`);
    });
}

test('the check finds unknown names and methods, and accepts everything a class can call', () => {
    const sample = `
        const { listen } = require('./listen.js');
        class Base { constructor({ schedule }) { Object.assign(this, { schedule }); this.stop = () => clearTimeout(this.timer); } }
        class Task extends Base { run() { this.inherited(); } }
        class Job {
            constructor(now) { this.now = now; }
            start() { listen(this.now()); this.finish(); this.finnish(); }
            finish() { process.nextTick(() => runthis.save()); }
        }
        Base.prototype.restart = function () { this.schedule(); this.stop(); };
        module.exports = { Base, Task, Job };`;
    assert.deepEqual(findUnknownNames(new Map([['sample.js', sample]])), ['sample.js:7 finnish', 'sample.js:8 runthis']);
});

test('the bot uses no unknown name or method', () => {
    const files = readSources();
    assert.ok(files.has('index.js') && files.has('utils/networkErrors.js'));
    assert.deepEqual(findUnknownNames(files), []);
});
