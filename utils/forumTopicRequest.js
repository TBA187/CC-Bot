'use strict';

// Requests PRO Forum topic pages and identifies topics. Redirects are followed manually, at most
// three, and only to the same topic on the topic's origin: a renamed topic keeps working, while a
// topic that redirects elsewhere (merged, moved or a sign-in page) fails instead of reading another
// page's posts.
const { cancelResponseBody } = require('./readResponseBuffer.js');

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
const TOPIC_MOVED_LOG = /^\[CC LOG\] (.+?) topic address changed: (\S+) now redirects to (\S+)\. The bot uses the new address until it restarts; replace (?:`(\w+)`|the topic address) in config\.json with it\.$/u;

function forumTopicId(url) {
    return url.pathname.match(/\/topic\/(\d+)/i)?.[1] || null;
}

// The warning a forum client logs once when its topic redirects to a new address of the same topic.
// utils/discordDiagnostics.js reads it back with forumTopicMove() to build the owner alert.
function forumTopicMovedLog({ name, configKey, from, to }) {
    return `[CC LOG] ${name} topic address changed: ${from} now redirects to ${to}. The bot uses the new address `
        + `until it restarts; replace ${configKey ? `\`${configKey}\`` : 'the topic address'} in config.json with it.`;
}

function forumTopicMove(text) {
    const match = TOPIC_MOVED_LOG.exec(String(text || ''));
    return match ? { name: match[1], from: match[2], to: match[3], configKey: match[4] || null } : null;
}

// The forum origin and topic ID of an address, or null when it names no topic.
function forumTopic(value) {
    try {
        const url = new URL(String(value || ''));
        const id = forumTopicId(url);
        return id ? { origin: url.origin, id } : null;
    } catch {
        return null;
    }
}

// A renamed topic keeps its ID, so two addresses with the same origin and topic ID name the same
// topic whatever their title part says. Addresses without a topic ID must match exactly.
function sameForumTopic(left, right) {
    const first = forumTopic(left);
    const second = forumTopic(right);
    return first && second ? first.origin === second.origin && first.id === second.id
        : String(left ?? '') === String(right ?? '');
}

// The page 1 address of the topic that a page address belongs to.
function forumTopicBaseUrl(value) {
    const url = new URL(value);
    url.pathname = url.pathname.replace(/\/page\/\d+\/?$/i, '/').replace(/\/?$/, '/');
    url.search = '';
    url.hash = '';
    return url.href;
}

// Resolves to the final response and the topic address to request from now on. That address
// changes only when a redirect within the same topic answered successfully.
async function fetchForumTopicPage(fetch, url, topicUrl, init = {}) {
    const topic = new URL(topicUrl);
    const expectedId = forumTopicId(topic);
    let current = new URL(url);
    for (let redirects = 0; ; redirects++) {
        const response = await fetch(current.href, { ...init, redirect: 'manual' });
        if (!REDIRECT_STATUSES.has(response.status)) {
            const moved = redirects > 0 && response.ok && expectedId ? forumTopicBaseUrl(current) : null;
            return { response, topicUrl: moved && moved !== topicUrl ? moved : topicUrl };
        }
        const location = response.headers.get('location');
        await cancelResponseBody(response);
        if (!location) throw new Error('the forum sent a redirect without a location');
        if (redirects >= MAX_REDIRECTS) throw new Error(`the forum sent more than ${MAX_REDIRECTS} redirects`);
        const next = new URL(location, current);
        if (next.origin !== topic.origin || next.username || next.password
            || (expectedId && forumTopicId(next) !== expectedId)) {
            throw new Error(`the topic redirected to ${next.origin}${next.pathname} instead of topic ${expectedId || topic.pathname}`);
        }
        current = next;
    }
}

module.exports = { fetchForumTopicPage, forumTopic, forumTopicBaseUrl, forumTopicMove, forumTopicMovedLog, sameForumTopic };
