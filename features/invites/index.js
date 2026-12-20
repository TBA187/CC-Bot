// Create the invite tracking feature: store and tracker.
'use strict';

const { InviteStore } = require('./store.js');
const { InviteTracker } = require('./tracking.js');

function createInviteFeature({ client, db, config = {}, filePath, storageMode, consoleObject = console }) {
    const tracker = new InviteTracker({
        client, guildId: config.guildId, alertChannelId: config.logChannelID, alertUserId: config.ownerID, consoleObject,
        storeFactory: () => new InviteStore({ filePath, db, storageMode, guildId: config.guildId, consoleObject })
    });
    return {
        tracker,
        restore: () => tracker.restore(),
        start: () => tracker.start(),
        stop: () => tracker.stop()
    };
}

module.exports = { createInviteFeature };
