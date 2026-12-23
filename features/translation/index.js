// Create the auto-translation feature: settings, store, provider router and service.
'use strict';

const { loadTranslationSettings } = require('./settings.js');
const { TranslationStore } = require('./store.js');
const { createTranslationRouter } = require('./providers.js');
const { TranslationService } = require('./service.js');
const { TranslationAlerts } = require('./TranslationAlerts.js');

function createTranslationFeature({ client, db, config = {}, rootPath, storageMode, processObject = process,
    consoleObject = console, signal }) {
    const settings = loadTranslationSettings(processObject.env, rootPath);
    const alerts = new TranslationAlerts({
        client, channelId: config.logChannelID, ownerId: config.ownerID, guildId: config.guildId
    });
    const store = new TranslationStore({
        db, filePath: settings.storePath, storageMode, guildId: config.guildId, signal
    });
    const router = createTranslationRouter({ settings, store, alerts, consoleObject });
    const service = new TranslationService({
        client, store, router, settings, guildId: config.guildId, alerts, consoleObject
    });
    let started = false;

    return {
        settings,
        alerts,
        store,
        router,
        service,
        async restore() {
            await store.restore();
            // The service read only the JSON recovery file when it was created.
            service.hydrateRuntimeState();
        },
        start() {
            if (started) return;
            started = true;
            alerts.start();
            store.startSyncLoop();
            service.startCleanupLoop();
            service.pruneDeletedChannels().catch(error =>
                consoleObject.warn('[CC LOG] Translation startup channel cleanup failed:', error));
        },
        async stop() {
            started = false;
            service.stopCleanupLoop();
            service.beginShutdown();
            await service.close();
            await router.close();
            await store.stop();
            alerts.stop();
        }
    };
}

module.exports = { createTranslationFeature };
