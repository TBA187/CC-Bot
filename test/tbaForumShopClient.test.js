'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TbaForumShopClient, TbaForumRequestError } = require('../features/tba-forum-shops/TbaForumShopClient.js');

const TOPIC_URL = 'https://pokemonrevolution.net/forum/topic/123-test-shop/';

test('shop client separates quoted text from the original message and builds a direct post link', () => {
    const client = new TbaForumShopClient({ topicUrl: TOPIC_URL, fetch: async () => null });
    const html = `
        <div data-ips-pagination-pages="4"></div>
        <article data-ips-hook="postWrapper" data-commentid="456">
            <h3 data-ips-hook="postUsername"><a href="/forum/profile/10-buyer/">BuyerName</a></h3>
            <time datetime="2026-07-14T12:34:00.000Z"></time>
            <div data-role="commentContent">
                <p>I would like to buy this.</p>
                <p><a href="/forum/topic/999-details/">Service details</a></p>
                <blockquote class="ipsQuote"><p>Quoted shop text</p></blockquote>
                <div data-role="memberSignature">Buyer signature</div>
                <div class="ipsEdited">Edited by BuyerName</div>
                <img alt="proof-image.png" src="/uploads/proof-image.png">
            </div>
        </article>`;

    const parsed = client.extractPosts(html, 3);
    assert.equal(parsed.lastPage, 4);
    assert.equal(parsed.posts.length, 1);
    assert.equal(parsed.posts[0].forumUsername, 'BuyerName');
    assert.equal(parsed.posts[0].postUrl, `${TOPIC_URL.replace(/\/$/, '')}/page/3/#findComment-456`);
    assert.match(parsed.posts[0].bodyText, /I would like to buy this\./);
    assert.match(parsed.posts[0].bodyText, /\[Service details\]\(https:\/\/pokemonrevolution\.net\/forum\/topic\/999-details\/\)/);
    assert.doesNotMatch(parsed.posts[0].bodyText, /Quoted shop text/);
    assert.equal(parsed.posts[0].quotedBodyText, 'Quoted shop text');
    assert.match(parsed.posts[0].bodyText, /Buyer signature/);
    assert.match(parsed.posts[0].bodyText, /Edited by BuyerName/);
    assert.match(parsed.posts[0].bodyText, /proof-image\.png/);
    assert.deepEqual(parsed.posts[0].imageUrls, [
        'https://pokemonrevolution.net/uploads/proof-image.png'
    ]);
    assert.deepEqual(parsed.posts[0].extractionWarnings, []);
});

test('shop client reads Retry-After when the forum rate limits a request', async () => {
    const client = new TbaForumShopClient({
        topicUrl: TOPIC_URL,
        fetch: async () => ({
            ok: false,
            status: 429,
            headers: new Headers({ 'retry-after': '90' })
        })
    });

    await assert.rejects(
        () => client.fetchPage(1),
        error => error.status === 429 && error.retryAfterMs === 90_000
    );
});

test('shop client follows a renamed topic, warns once and requests the new address afterwards', async t => {
    const moved = 'https://pokemonrevolution.net/forum/topic/123-renamed-shop/';
    const requests = [], logs = [];
    t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
    const html = `<article data-commentid="456"><h3 data-ips-hook="postUsername"><a href="/forum/profile/10-buyer/">Buyer</a></h3>
        <time datetime="2026-11-30T12:00:00Z"></time><div data-role="commentContent"><p>Hello</p></div></article>`;
    const client = new TbaForumShopClient({
        topicUrl: TOPIC_URL,
        name: 'PRO Dungeon Shop',
        configKey: 'tbaProDungeonShop',
        fetch: async (url, init) => {
            requests.push([url, init.redirect]);
            if (url.includes('123-test-shop')) {
                return { ok: false, status: 301, headers: new Headers({ location: url.replace('123-test-shop', '123-renamed-shop') }) };
            }
            return { ok: true, status: 200, headers: new Headers(), text: async () => html };
        }
    });

    const first = await client.fetchPage(1);
    assert.equal(first.posts[0].postUrl, `${moved}#findComment-456`);
    await client.fetchPage(2);
    await client.request('https://example.com/image.png');
    assert.deepEqual(requests, [[TOPIC_URL, 'manual'], [moved, 'manual'], [`${moved}page/2/`, 'manual'],
        ['https://example.com/image.png', 'follow']]);
    assert.deepEqual(logs, [`[CC LOG] PRO Dungeon Shop topic address changed: ${TOPIC_URL} now redirects to ${moved}. `
        + 'The bot uses the new address until it restarts; replace `tbaProDungeonShop` in config.json with it.']);
});

test('the shop monitor names each shop and its config.json key for address change alerts', () => {
    const { createTbaForumShopMonitor } = require('../features/tba-forum-shops/index.js');
    const monitor = createTbaForumShopMonitor({ config: { tbaProForumShop: TOPIC_URL,
        tbaProDungeonShop: 'https://pokemonrevolution.net/forum/topic/456-dungeons/' }, store: {}, notifier: {} });
    assert.deepEqual(monitor.shops.map(shop => [shop.forumClient.name, shop.forumClient.configKey]),
        [['PRO Forum Shop', 'tbaProForumShop'], ['PRO Dungeon Shop', 'tbaProDungeonShop']]);
});

test('shop client refuses a topic redirect to another topic', async () => {
    const client = new TbaForumShopClient({
        topicUrl: TOPIC_URL,
        fetch: async () => ({ ok: false, status: 301, headers: new Headers({ location: '/forum/topic/999-other-shop/' }) })
    });
    await assert.rejects(() => client.fetchPage(1),
        error => error instanceof TbaForumRequestError && /redirected to .*999-other-shop.* instead of topic 123/.test(error.message));
    assert.equal(client.topicUrl, TOPIC_URL);
});

test('shop client falls back to alternate post markup and records missing details', () => {
    const client = new TbaForumShopClient({ topicUrl: TOPIC_URL, fetch: async () => null });
    const parsed = client.extractPosts(`
        <article data-commentid="789">
            <div class="ipsComment_content"><p>Fallback customer message</p></div>
        </article>`, 1);

    assert.equal(parsed.posts.length, 1);
    assert.equal(parsed.posts[0].forumUsername, 'Unknown Forum User');
    assert.equal(parsed.posts[0].bodyText, 'Fallback customer message');
    assert.deepEqual(parsed.posts[0].extractionWarnings.sort(), [
        'forum username',
        'message layout',
        'post timestamp'
    ]);
});

test('shop client rejects an invalid image body even when the server says it is PNG', async () => {
    const client = new TbaForumShopClient({
        topicUrl: TOPIC_URL,
        fetch: async () => ({
            ok: true,
            headers: new Headers({
                'content-type': 'image/png',
                'content-length': '9'
            }),
            arrayBuffer: async () => Buffer.from('not-image')
        })
    });

    await assert.rejects(
        () => client.downloadImage('https://example.com/broken.png', 0),
        /did not contain a valid image/
    );
});
