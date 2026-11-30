'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchForumTopicPage, forumTopicBaseUrl, forumTopicMove, forumTopicMovedLog, sameForumTopic } = require('../utils/forumTopicRequest.js');

const TOPIC_URL = 'https://pokemonrevolution.net/forum/topic/123-old-name/';

function redirect(location) {
    return { ok: false, status: 301, headers: new Headers(location ? { location } : {}) };
}

function forum(routes) {
    const requests = [];
    const fetch = async (url, init) => {
        requests.push(url);
        assert.equal(init.redirect, 'manual');
        return routes[url] || { ok: true, status: 200, headers: new Headers() };
    };
    return { fetch, requests };
}

test('a topic base address drops the page, query and fragment', () => {
    assert.equal(forumTopicBaseUrl('https://pokemonrevolution.net/forum/topic/123-name/page/4/?sort=asc#comments'),
        'https://pokemonrevolution.net/forum/topic/123-name/');
    assert.equal(forumTopicBaseUrl('https://pokemonrevolution.net/forum/topic/123-name'), 'https://pokemonrevolution.net/forum/topic/123-name/');
});

test('addresses name the same topic when origin and topic ID match, whatever the title part says', () => {
    assert.equal(sameForumTopic(TOPIC_URL, 'https://pokemonrevolution.net/forum/topic/123-new-name/page/3/'), true);
    assert.equal(sameForumTopic(TOPIC_URL, 'https://pokemonrevolution.net/forum/topic/1234-old-name/'), false);
    assert.equal(sameForumTopic(TOPIC_URL, 'https://example.com/forum/topic/123-old-name/'), false);
    assert.equal(sameForumTopic('https://example.com/forum-shop/', 'https://example.com/forum-shop/'), true);
    assert.equal(sameForumTopic('https://example.com/forum-shop/', 'https://example.com/other-shop/'), false);
    assert.equal(sameForumTopic(TOPIC_URL, ''), false);
});

test('the address change warning can be read back for the owner alert, with or without a config key', () => {
    const move = { name: 'PRO Forum Shop', configKey: 'tbaProForumShop', from: TOPIC_URL,
        to: 'https://pokemonrevolution.net/forum/topic/123-pok%C3%A9vault-new-name/' };
    assert.deepEqual(forumTopicMove(forumTopicMovedLog(move)), move);
    assert.deepEqual(forumTopicMove(forumTopicMovedLog({ ...move, configKey: null })), { ...move, configKey: null });
    assert.equal(forumTopicMove('[CC LOG] PRO Forum Shop monitor is unavailable. Retrying in 12 minute(s): HTTP 502.'), null);
});

test('redirects within the same topic are followed and report the new topic address', async () => {
    const page = forum({ [`${TOPIC_URL}page/2/`]: redirect('/forum/topic/123-new-name/page/2/') });
    const result = await fetchForumTopicPage(page.fetch, `${TOPIC_URL}page/2/`, TOPIC_URL, { headers: {} });
    assert.equal(result.response.status, 200);
    assert.equal(result.topicUrl, 'https://pokemonrevolution.net/forum/topic/123-new-name/');
    assert.deepEqual(page.requests, [`${TOPIC_URL}page/2/`, 'https://pokemonrevolution.net/forum/topic/123-new-name/page/2/']);

    const direct = forum({});
    assert.equal((await fetchForumTopicPage(direct.fetch, TOPIC_URL, TOPIC_URL)).topicUrl, TOPIC_URL);
    // A redirect from a later page back to the same topic address keeps that address.
    const lastPage = forum({ [`${TOPIC_URL}page/9/`]: redirect(TOPIC_URL) });
    assert.equal((await fetchForumTopicPage(lastPage.fetch, `${TOPIC_URL}page/9/`, TOPIC_URL)).topicUrl, TOPIC_URL);
});

test('a redirect that ends in an error response keeps the configured address', async () => {
    const page = forum({ [TOPIC_URL]: redirect('/forum/topic/123-new-name/'),
        'https://pokemonrevolution.net/forum/topic/123-new-name/': { ok: false, status: 404, headers: new Headers() } });
    const result = await fetchForumTopicPage(page.fetch, TOPIC_URL, TOPIC_URL);
    assert.equal(result.response.status, 404);
    assert.equal(result.topicUrl, TOPIC_URL);
});

test('redirects to another topic, another site, a sign-in page or in a loop are refused', async () => {
    for (const [location, pattern] of [
        ['/forum/topic/999-merged-topic/', /redirected to https:\/\/pokemonrevolution\.net\/forum\/topic\/999-merged-topic\/ instead of topic 123/],
        ['https://example.com/forum/topic/123-old-name/', /redirected to https:\/\/example\.com/],
        ['https://user:secret@pokemonrevolution.net/forum/topic/123-old-name/', /redirected to/],
        ['/forum/login/?ref=abc', /redirected to https:\/\/pokemonrevolution\.net\/forum\/login\/ instead/],
        [null, /without a location/]
    ]) {
        const page = forum({ [TOPIC_URL]: redirect(location) });
        await assert.rejects(() => fetchForumTopicPage(page.fetch, TOPIC_URL, TOPIC_URL), pattern);
        assert.deepEqual(page.requests, [TOPIC_URL]);
    }
    const loop = forum({ [TOPIC_URL]: redirect(`${TOPIC_URL}?a`), [`${TOPIC_URL}?a`]: redirect(`${TOPIC_URL}?b`),
        [`${TOPIC_URL}?b`]: redirect(`${TOPIC_URL}?c`), [`${TOPIC_URL}?c`]: redirect(TOPIC_URL) });
    await assert.rejects(() => fetchForumTopicPage(loop.fetch, TOPIC_URL, TOPIC_URL), /more than 3 redirects/);
    assert.equal(loop.requests.length, 4);
});
