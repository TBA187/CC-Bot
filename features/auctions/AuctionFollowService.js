// Manages auction subscriptions and durable bid notification delivery.
'use strict';

const { active, ended } = require('./AuctionStatus.js');
const { scamAuction } = require('./AuctionScam.js');
const { forumRetryDelay } = require('../../utils/forumRetry.js');
const { AuctionForumRequestError } = require('./AuctionForumClient.js');
const { bidKey, notificationBids, notificationKey, burstGroups } = require('./AuctionBids.js');

const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && /^\d+$/.test(value);
const validKey = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

const validBid = bid => object(bid) && object(bid.bidder) && typeof bid.bidder.name === 'string' && typeof bid.amount === 'string';

function validFollowState(value, auctionId) {
    return object(value) && Array.isArray(value.seenBids) && value.seenBids.every(validKey)
        && (value.currentAuction === undefined || object(value.currentAuction) && value.currentAuction.id === auctionId)
        && object(value.users) && Object.keys(value.users).length > 0
        && Object.entries(value.users).every(([id, user]) => validId(id) && object(user) && validDate(user.followedAt))
        && (value.baselinePendingUsers === undefined || Array.isArray(value.baselinePendingUsers)
            && new Set(value.baselinePendingUsers).size === value.baselinePendingUsers.length
            && value.baselinePendingUsers.every(id => validId(id) && Object.hasOwn(value.users, id)))
        && object(value.pending) && Object.entries(value.pending).every(([key, job]) => validKey(key) && object(job)
            && validBid(job.bid) && (job.bids === undefined ? key === bidKey(job.bid)
                : Array.isArray(job.bids) && job.bids.length > 0 && job.bids.every(validBid)
                    && new Set(job.bids.map(bidKey)).size === job.bids.length
                    && Array.isArray(job.bidKeys) && job.bidKeys.length > 1 && job.bidKeys.every(validKey)
                    && new Set(job.bidKeys).size === job.bidKeys.length && key === notificationKey(job.bidKeys)
                    && bidKey(job.bid) === bidKey(job.bids[0]) && job.bids.every(bid => job.bidKeys.includes(bidKey(bid))))
            && object(job.auction) && job.auction.id === auctionId
            && validDate(job.queuedAt) && Array.isArray(job.recipients) && job.recipients.every(id => validId(id) && Object.hasOwn(value.users, id)));
}

function snapshot(auction) {
    const fields = ['id', 'url', 'title', 'status', 'server', 'currentOffer', 'highestBidder', 'minimumBid', 'endsAt', 'timeLeft', 'imageUrls', 'sourceUnavailable'];
    return Object.fromEntries(fields.filter(key => auction[key] !== undefined).map(key => [key, auction[key]]));
}

function observeRecord(record, auction, now) {
    if (!record.follow) return;
    if (ended(auction)) { delete record.follow; return; }
    record.follow.currentAuction = snapshot(auction);
    if (!active(auction)) return;
    const seen = new Set(record.follow.seenBids);
    const baselinePending = new Set(record.follow.baselinePendingUsers || []);
    const recipients = Object.keys(record.follow.users).filter(id => !baselinePending.has(id));
    const invalid = new Set((auction.bids || []).filter(bid => bid.invalid).map(bidKey));
    for (const [key, job] of Object.entries(record.follow.pending)) {
        const remaining = notificationBids(job).filter(bid => !invalid.has(bidKey(bid)));
        if (!remaining.length) delete record.follow.pending[key];
        else if (job.bids && remaining.length !== job.bids.length) {
            // Keep the original bidKeys so an uncertain send can still be
            // recovered after a bid is invalidated.
            job.bids = remaining;
            job.bid = remaining[0];
        }
    }
    const fresh = [];
    // Forum history is newest first; notifications retain the order bids were made.
    for (const bid of [...(auction.bids || [])].reverse()) {
        const key = bidKey(bid);
        if (seen.has(key)) continue;
        seen.add(key);
        if (!bid.invalid) fresh.push(bid);
    }
    if (recipients.length) for (const bids of burstGroups(fresh, now)) {
        const keys = bids.map(bidKey);
        record.follow.pending[notificationKey(keys)] = { bid: bids[0], ...(bids.length > 1 ? { bids, bidKeys: keys } : {}),
            auction: snapshot(auction), recipients: [...recipients], queuedAt: new Date(now).toISOString() };
    }
    record.follow.seenBids = [...seen];
    delete record.follow.baselinePendingUsers;
}

class AuctionFollowService {
    constructor({ store, fetchAuction, notifier, checkRunning = () => {}, clock = () => Date.now(), batchSize = 20 }) {
        this.store = store;
        this.fetchAuction = fetchAuction;
        this.notifier = notifier;
        this.checkRunning = checkRunning;
        this.clock = clock;
        this.batchSize = batchSize;
        this.failures = new Map();
    }

    async follow(id, userId, messageId) {
        id = String(id); userId = String(userId);
        if (!validId(id) || !validId(userId)) throw new Error('Invalid auction or subscriber.');
        this.checkRunning();
        const saved = await this.store.getAuctionRecord(id);
        // Records are removed 30 days after an auction ends, or 7 days after its forum page disappears; its Discord post stays.
        if (!saved) return { unavailable: true, removed: true };
        if (saved.messageMissing || String(saved.messageId) !== String(messageId)) return { unavailable: true };
        // A scam post's card waits for deletion by the monitor and never sends bid DMs.
        if (scamAuction(saved.auction)) return { unavailable: true, removed: true, scam: true };
        if (ended(saved.auction)) return { ended: true, auction: saved.auction };
        let auction = null;
        try { auction = await this.fetchAuction(id); }
        catch (error) {
            this.checkRunning();
            if (!(error instanceof AuctionForumRequestError)) throw error;
        }
        this.checkRunning();
        let result;
        await this.store.update(data => {
            this.checkRunning();
            const record = data.tracked[id];
            if (!record || record.messageMissing || String(record.messageId) !== String(messageId)) { result = { unavailable: true }; return; }
            if (scamAuction(record.auction) || scamAuction(auction)) { result = { unavailable: true, removed: true, scam: true }; return; }
            if (ended(record.auction) || ended(auction)) { delete record.follow; result = { ended: true, auction: auction || record.auction }; return; }
            record.follow ||= { seenBids: (record.auction.bids || []).map(bidKey), users: {}, pending: {} };
            // Observe before adding a new follower, so existing bids only reach
            // members who were already subscribed when those bids were detected.
            if (active(auction)) observeRecord(record, auction, this.clock());
            const alreadyFollowing = Object.hasOwn(record.follow.users, userId);
            record.follow.users[userId] ||= { followedAt: new Date(this.clock()).toISOString() };
            if (!active(auction)) {
                // A new follower needs a fresh baseline before receiving bids that
                // may have appeared before the subscription was saved.
                if (!alreadyFollowing) (record.follow.baselinePendingUsers ||= []).push(userId);
                record.follow.currentAuction = { ...snapshot(auction || record.auction), status: 'Unavailable' };
            }
            result = { alreadyFollowing, auction: auction || record.auction, ...(!active(auction) ? { waitingForSource: true } : {}) };
        });
        if (result.ended) this.clearFailures(id);
        return result;
    }

    async unfollow(id, userId) {
        let removed = false;
        await this.store.update(data => {
            const record = data.tracked[String(id)];
            if (!record?.follow?.users[String(userId)]) return;
            removed = true;
            delete record.follow.users[String(userId)];
            if (record.follow.baselinePendingUsers) {
                record.follow.baselinePendingUsers = record.follow.baselinePendingUsers.filter(id => id !== String(userId));
                if (!record.follow.baselinePendingUsers.length) delete record.follow.baselinePendingUsers;
            }
            for (const [key, job] of Object.entries(record.follow.pending)) {
                job.recipients = job.recipients.filter(id => id !== String(userId));
                if (!job.recipients.length) delete record.follow.pending[key];
            }
            if (!Object.keys(record.follow.users).length) delete record.follow;
        });
        this.clearFailures(String(id), String(userId));
        return removed;
    }

    clearFailures(id, userId) {
        for (const key of this.failures.keys()) if (key.startsWith(`${id}:`) && (!userId || key.endsWith(`:${userId}`))) this.failures.delete(key);
    }

    async observe(id, auction) {
        await this.store.update(data => {
            const record = data.tracked[String(id)];
            if (record) observeRecord(record, auction, this.clock());
        });
        if (ended(auction)) this.clearFailures(String(id));
    }

    async pause(id) {
        await this.store.update(data => {
            const follow = data.tracked[String(id)]?.follow;
            if (follow?.currentAuction) follow.currentAuction.status = 'Unavailable';
        });
    }

    async cleanupEnded() {
        const endedIds = await this.store.readTracked((record, id) => record.follow && ended(record.auction) ? id : undefined);
        if (endedIds.length) {
            await this.store.update(data => {
                for (const id of endedIds) if (data.tracked[id] && ended(data.tracked[id].auction)) delete data.tracked[id].follow;
            });
        }
        if (!this.failures.size) return;
        const failureIds = new Set([...this.failures.keys()].map(key => key.split(':')[0]));
        const pending = new Map(await this.store.readTracked((record, id) => failureIds.has(id) ? [id, record.follow?.pending] : undefined));
        for (const key of this.failures.keys()) {
            const [id, bid, userId] = key.split(':');
            if (!pending.get(id)?.[bid]?.recipients.includes(userId)) this.failures.delete(key);
        }
    }

    async drain(eligibleIds) {
        let attempts = 0;
        for (const id of eligibleIds) {
            const pending = (await this.store.getAuctionRecord(id))?.follow?.pending || {};
            for (const [key, job] of Object.entries(pending)) for (const userId of job.recipients) {
                if (attempts >= this.batchSize) return;
                this.checkRunning();
                const retryKey = `${id}:${key}:${userId}`;
                const failure = this.failures.get(retryKey);
                if (failure && this.clock() < failure.nextAttemptAt) continue;
                const record = await this.store.getAuctionRecord(id);
                if (!active(record?.follow?.currentAuction) || !record.follow.pending[key]?.recipients.includes(userId)) continue;
                const deadline = Date.parse(record.follow.currentAuction.endsAt || '');
                // A fresh extension can resume the queue on a later scan. Do not
                // deliver past the currently known deadline while waiting for it.
                if (Number.isFinite(deadline) && this.clock() >= deadline) continue;
                attempts++;
                try {
                    await this.notifier.sendBidUpdate(userId, key, { ...job, auction: record.follow.currentAuction,
                        auctionMessageId: record.messageMissing ? null : record.messageId });
                } catch (error) {
                    if ([50007, 10013].includes(Number(error.code || error.rawError?.code))) {
                        await this.unfollow(id, userId);
                        this.failures.delete(retryKey);
                        console.log(`[CC LOG] PRO auction ${id} follower ${userId} removed because Discord DMs are unavailable.`);
                    } else {
                        const count = (failure?.count || 0) + 1;
                        this.failures.set(retryKey, { count, nextAttemptAt: this.clock()
                            + forumRetryDelay(120_000, count, 30 * 60_000, error.retryAfterMs) });
                        if (!failure) console.warn(`[CC LOG] PRO auction ${id} bid DM to ${userId} failed; notification retained:`, error.code || error.message);
                    }
                    continue;
                }
                // Persist a completed DM even if shutdown started during delivery.
                await this.store.update(data => {
                    const follow = data.tracked[id]?.follow;
                    const saved = follow?.pending[key];
                    if (!saved) return;
                    saved.recipients = saved.recipients.filter(id => id !== userId);
                    if (!saved.recipients.length) delete follow.pending[key];
                });
                this.failures.delete(retryKey);
            }
        }
    }
}

module.exports = { AuctionFollowService, validFollowState, bidKey };
