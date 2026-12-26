'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { answerLikeMysql } = require('../scripts/strictTestDatabase.js');

test('large numbers arrive as text and rows hold only the selected columns', () => {
    const row = { xp_amount: 1500, level: 3, user_id: '42' };
    assert.deepEqual(answerLikeMysql('SELECT xp_amount, level FROM xp_user_levels WHERE user_id = ?', [[row], []]),
        [[{ xp_amount: '1500', level: 3 }], []]);
    assert.deepEqual(answerLikeMysql('SELECT t.* FROM xp_user_levels t', [[row]]), [[{ ...row, xp_amount: '1500' }]]);
    assert.deepEqual(answerLikeMysql(`
        SELECT COUNT(*) AS total, MAX(t.xp_amount) highest, COALESCE(SUM(t.level), 0) AS sum, MAX(level) AS best
        FROM xp_user_levels t`, [[{ total: 2, highest: 1500, sum: 6, best: 3 }]]), [[{ total: '2', highest: '1500', sum: '6', best: 3 }]]);
});

test('other answers stay as they are', () => {
    const result = [{ affectedRows: 1, insertId: 7 }];
    assert.equal(answerLikeMysql('UPDATE xp_user_levels SET level = ?', result), result);
    assert.deepEqual(answerLikeMysql('SELECT xp_amount FROM xp_user_levels', [[]]), [[]]);
    assert.deepEqual(answerLikeMysql('SELECT xp_amount FROM xp_user_levels', [[{ xp_amount: null }]]), [[{ xp_amount: null }]]);
});
