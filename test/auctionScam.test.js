// Covers the toll-free phone number rule that keeps fake support posts out of the auction channel.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scamAuction } = require('../features/auctions/AuctionScam.js');

test('a toll-free number in the title or description marks a scam, however its groups are separated', () => {
    for (const text of ['1-855-917-1234', '18559171234', '8559171234', '1 (888) 555-0199', '1-> 8559171234', '855>>917<<1234',
        '1855】>>【917】>>【1234', '1.800.555.0199', '(833)5550199']) {
        assert.equal(scamAuction({ title: 'Courtyard.io Support', description: `Call ${text} now` }), true, text);
        assert.equal(scamAuction({ title: `Cash App help ${text}` }), true, text);
    }
});

test('prices, stat spreads, long IDs and other numbers are not phone numbers', () => {
    for (const text of ['Start 800k, min 500k, instant 1000k', 'prices 800, 500, 1000', '800/500/1000', 'IVs 31/31/31/31/31/31',
        'Instant price 1.800.000', 'ID 18001234567890', '855 917 123', '1-855-917-12345', '2-455-917-1234', 'Offers: 800.000 - 1200.000', '833.000 (2000 coins)']) {
        assert.equal(scamAuction({ title: 'Shiny Teddiursa', description: text }), false, text);
    }
    assert.equal(scamAuction(null), false);
});
