'use strict';

// Lets every fake database in the tests answer like MySQL does with the settings in db/: BIGINT, DECIMAL, COUNT and SUM
// values arrive as text, and a row holds only the selected columns. `npm test` loads this file before each test file, so
// code that adds to such a text or reads a column it did not select fails there and not only in the live bot.

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const NOT_BOT_CODE = new Set(['node_modules', 'data', 'test', 'scripts']);
const TEXT_TYPE = /^(?:BIGINT|DECIMAL|NUMERIC)$/i;
const NOT_A_COLUMN = /^(?:PRIMARY|UNIQUE|KEY|INDEX|CONSTRAINT|FOREIGN|FULLTEXT|CHECK)$/i;

// Splits at the commas that are not inside brackets or quotes.
function splitList(text) {
    const parts = [''];
    let depth = 0;
    let quote = null;
    for (const character of text) {
        if (quote) quote = character === quote ? null : quote;
        else if (character === "'" || character === '"') quote = character;
        else if (character === '(') depth += 1;
        else if (character === ')') depth -= 1;
        if (character === ',' && !depth && !quote) parts.push('');
        else parts[parts.length - 1] += character;
    }
    return parts.map(part => part.trim()).filter(Boolean);
}

function insideBrackets(text, start) {
    let depth = 1;
    let end = start;
    for (; depth && end < text.length; end += 1) depth += { '(': 1, ')': -1 }[text[end]] ?? 0;
    return text.slice(start, end - 1);
}

// The names of the columns that arrive as text, for each table that the bot creates.
function readTextColumns(folder = ROOT, tables = new Map()) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) {
            if (!entry.name.startsWith('.') && !NOT_BOT_CODE.has(entry.name)) readTextColumns(file, tables);
        } else if (/\.(?:js|sql)$/.test(entry.name)) {
            const text = fs.readFileSync(file, 'utf8');
            for (const match of text.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+`?(\w+)`?\s*\(/gi)) {
                const columns = tables.get(match[1].toLowerCase()) ?? new Map();
                for (const line of splitList(insideBrackets(text, match.index + match[0].length).replace(/--[^\n]*/g, ''))) {
                    const [, name, type] = /^`?(\w+)`?\s+(\w+)/.exec(line) ?? [];
                    if (name && !NOT_A_COLUMN.test(name)) columns.set(name.toLowerCase(), TEXT_TYPE.test(type));
                }
                tables.set(match[1].toLowerCase(), columns);
            }
        }
    }
    return tables;
}

const TABLES = readTextColumns();
const QUERIES = new Map();

// What a SELECT returns: `columns` maps each selected name to whether it arrives as text, `all` stands for a star.
function readQuery(sql) {
    if (QUERIES.has(sql)) return QUERIES.get(sql);
    const text = sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
    let query = null;
    if (/^SELECT /i.test(text) && !/ UNION /i.test(text)) {
        const body = text.replace(/^SELECT (?:DISTINCT )?/i, '');
        let end = 0;
        for (let depth = 0; end < body.length && (depth || !/^ FROM /i.test(body.slice(end, end + 6))); end += 1) {
            depth += { '(': 1, ')': -1 }[body[end]] ?? 0;
        }
        const tables = [...body.slice(end).matchAll(/ (?:FROM|JOIN) `?(\w+)/gi)].map(match => TABLES.get(match[1].toLowerCase())).filter(Boolean);
        const isText = name => tables.some(columns => columns.get(name)) && tables.every(columns => columns.get(name) !== false);
        const items = splitList(body.slice(0, end));
        query = { all: items.some(item => /(?:^|\.)\*$/.test(item)), columns: new Map(), isText };
        for (const item of items) {
            const name = (/(\w+)`?$/.exec(item)?.[1] ?? '').toLowerCase();
            const source = item.replace(/ (?:AS )?`?\w+`?$/i, '').replaceAll('`', '');
            const [, column] = /^(?:(?:MAX|MIN)\()?(?:\w+\.)?(\w+)\)?$/i.exec(source) ?? [];
            query.columns.set(name, column ? isText(column.toLowerCase()) : /^(?:\w+\()?(?:COUNT|SUM)\(/i.test(source));
        }
    }
    QUERIES.set(sql, query);
    return query;
}

function answerLikeMysql(sql, answer) {
    const query = typeof sql === 'string' ? readQuery(sql) : null;
    if (!query || !Array.isArray(answer)) return answer;
    const convert = row => (row === null || typeof row !== 'object' ? row : Object.fromEntries(Object.entries(row)
        .filter(([name]) => query.all || query.columns.has(name.toLowerCase()))
        .map(([name, value]) => {
            const text = query.columns.get(name.toLowerCase()) ?? (query.all && query.isText(name.toLowerCase()));
            return [name, text && ['number', 'bigint'].includes(typeof value) ? String(value) : value];
        })));
    // mysql2 answers with the rows and their field descriptions, while some of the bot's own helpers return only the rows.
    return Array.isArray(answer[0]) ? [answer[0].map(convert), ...answer.slice(1)] : answer.map(convert);
}

if (process.execArgv.some(argument => argument.includes(path.basename(__filename)))) {
    Object.defineProperty(Object.prototype, 'queryLikeMysql', {
        get() { return async (...args) => answerLikeMysql(args[0]?.sql ?? args[0], await this.query(...args)); }
    });
    const compile = Module.prototype._compile;
    Module.prototype._compile = function compileWithStrictQueries(content, filename, ...rest) {
        const [folder] = path.relative(ROOT, filename).split(path.sep);
        const isBotCode = !NOT_BOT_CODE.has(folder) && folder !== '..' && !path.isAbsolute(folder);
        return compile.call(this, isBotCode ? content.replaceAll('.query(', '.queryLikeMysql(') : content, filename, ...rest);
    };
}

module.exports = { answerLikeMysql };
