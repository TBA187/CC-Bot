// Recognizes fake support posts in the PRO Trade Zone.
'use strict';

// Fake support posts ("Courtyard.io support", "Cash App help") list a US toll-free number, and genuine auctions never
// do. Scammers hide the number with symbols between its groups, as in "1-> 8559171234" or "855>>917<<1234", so up to
// six characters may separate them. A letter, comma, semicolon or slash never does, so price lists such as
// "800k, 500k, 1000k" or "800/500/1000" do not match. The middle group of a phone number never starts with 0 or 1, while
// prices such as "800.000 - 1200.000" have "000" there.
const TOLL_FREE_NUMBER = /(?<!\d)(?:1[^\p{L}\p{N},;/\n]{0,6})?8(?:00|33|44|55|66|77|88)[^\p{L}\p{N},;/\n]{0,6}[2-9]\d{2}[^\p{L}\p{N},;/\n]{0,6}\d{4}(?!\d)/u;

function scamAuction(auction) {
    return TOLL_FREE_NUMBER.test(`${auction?.title || ''}\n${auction?.description || ''}`);
}

module.exports = { scamAuction };
