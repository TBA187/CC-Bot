// Owns the separate Gold and Silver archives and routes messages to their channel.
'use strict';

const path = require('node:path');
const { PvpScoutStore } = require('./PvpScoutStore.js');
const { setTermLanguages } = require('./PokemonTeamParser.js');
const { publishedScoutDatabase } = require('./ScoutDatabase.js');
const { PvpScoutIngestor } = require('./PvpScoutIngestor.js');
const { PvpScoutOcr } = require('./PvpScoutOcr.js');
const { OCR_HANDOFF_TABLE, ScoutOcrHandoffQueue, ScoutOcrHandoffReader } = require('./ScoutOcrHandoffReader.js');
const { ensureScoutTables } = require('./ScoutSchema.js');

class ScoutServerRegistry {
    constructor(options = {}) {
        const config = options.config || {};
        // The shared parser reads English and Spanish; this bot's primary language decides between them.
        setTermLanguages(config.scoutLanguages);
        const channels = { gold: config.pvpScoutingGoldChannelID, silver: config.pvpScoutingSilverChannelID };
        const learningChannelIds = Object.values(channels).filter(Boolean).map(String);
        const partner = String(config.revenantScoutingChannelID || '');
        if (partner && (!/^\d{17,20}$/u.test(partner) || learningChannelIds.includes(partner))) {
            throw new Error('Configure a separate Revenant Silver scouting channel before enabling shared scouting.');
        }
        const dataPath = options.dataPath || path.join(__dirname, '../../data');
        this.byServer = new Map();
        this.byChannel = new Map();
        const Store = options.Store || PvpScoutStore;
        const Ingestor = options.Ingestor || PvpScoutIngestor;
        for (const server of ['gold', 'silver']) {
            const channelId = String(channels[server] || '');
            const store = new Store({ db: options.db, channelId, server,
                rosterStore: options.rosterStore, auditLogger: options.auditLogger, learningChannelIds,
                onLearningChanged: () => this.invalidateLearning(),
                onDataChanged: () => this.invalidatePublished(server),
                autocompleteCachePath: path.join(dataPath,
                    server === 'gold' ? 'scout-autocomplete-cache.json' : 'scout-autocomplete-silver-cache.json') });
            const ingestor = new Ingestor({ client: options.client, store, server, channelId,
                rosterStore: options.rosterStore, guildId: config.guildId,
                diagnostics: options.diagnostics, officerChannelId: config.officerChannelID });
            const context = Object.freeze({ server, label: server === 'gold' ? 'Gold' : 'Silver', channelId, store, ingestor });
            this.byServer.set(server, context);
            if (channelId) {
                if (this.byChannel.has(channelId)) throw new Error('Gold and Silver scouting must use different channels.');
                this.byChannel.set(channelId, context);
            }
        }
        if (partner) {
            this.addPublishedSearch(Store, options.db, dataPath, partner);
            const auditLogger = options.auditLogger && { enqueue: event => options.auditLogger.enqueue(event) };
            const store = new Store({ db: options.db, channelId: partner, server: 'silver', verifyOnly: true,
                auditLogger, onDataChanged: () => this.invalidatePublished('silver') });
            const maintenance = new Ingestor({ store, server: 'silver', channelId: partner });
            this.partner = Object.freeze({ server: 'revenant', label: 'Revenant Silver', channelId: partner, store,
                ingestor: {
                    enqueue: task => maintenance.enqueue(task),
                    rebuildGroups: () => maintenance.enqueue(() => maintenance.rebuildGroups()),
                    syncSections: id => maintenance.syncSections(id)
                },
                stop: () => maintenance.stop()
            });
            // Revenant's host has too little memory for some screenshots. CC-Bot reads the ones Revenant hands over,
            // returns the text, and keeps a status message for each in its scout log channel.
            this.ocrHandoffReader = new ScoutOcrHandoffReader({
                store: new ScoutOcrHandoffQueue({ db: options.db, channelId: partner }),
                ocr: options.handoffOcr || new PvpScoutOcr({ activityLabel: 'PvP Scout Revenant' }),
                auditLogger: options.auditLogger || null,
                ensureTable: () => ensureScoutTables(options.db, [OCR_HANDOFF_TABLE]),
                logPrefix: '[CC LOG] [PvP Scout] Revenant screenshots:', footer: 'CC'
            });
        }
    }

    get(server = 'gold') {
        const key = String(server).toLowerCase();
        return (key === 'revenant' ? this.partner : this.byServer.get(key)) || null;
    }
    forChannel(channelId) { return this.byChannel.get(String(channelId || '')) || null; }
    contexts() { return [...this.byServer.values()].filter(context => context.channelId); }

    staffContexts() { return [...this.contexts(), ...(this.partner ? [this.partner] : [])]; }
    searchContexts() { return this.published || this.contexts(); }

    addPublishedSearch(Store, db, dataPath, partner) {
        const published = publishedScoutDatabase(db);
        this.published = ['gold', 'silver'].map(server => {
            const channelId = this.get(server).channelId;
            const searchChannelIds = (server === 'silver' ? [channelId, partner] : [channelId]).filter(Boolean);
            const store = new Store({ db: published, channelId, server, searchAllServer: true, searchChannelIds, verifyOnly: true,
                reportOrigin: row => row.channel_id === partner ? 'revenant' : 'crow_control',
                autocompleteCachePath: path.join(dataPath, `scout-shared-${server}-cache.json`) });
            return Object.freeze({ server, label: this.get(server).label, channelId, store, ingestor: null, readOnly: true });
        });
    }

    invalidatePublished(server) {
        this.published?.find(context => context.server === server)?.store.invalidateAutocompleteCache?.();
    }

    invalidateLearning() {
        for (const context of this.byServer.values()) {
            context.store.reviewLearningAt = 0;
            context.store.reviewLearningRevision = Number(context.store.reviewLearningRevision || 0) + 1;
        }
    }

    async warmAutocomplete() {
        // Finish shared DDL once before both archives begin their own queries.
        for (const context of this.contexts()) await context.store.ensureSchema();
        return Promise.all(this.searchContexts().map(context => context.store.autocomplete('', context.channelId)));
    }

    async start() {
        this.ocrHandoffReader?.start();
        for (const context of this.byServer.values()) {
            if (!context.channelId) await context.ingestor.start();
        }
        // Each ingestor has its own retry loop, checkpoint, and OCR queue.
        return Promise.all(this.contexts().map(context => context.ingestor.start()));
    }

    async stop() {
        return Promise.allSettled([...this.byServer.values()].map(context => context.ingestor.stop())
            .concat(this.partner ? [this.partner.stop()] : [])
            .concat(this.ocrHandoffReader ? [this.ocrHandoffReader.stop()] : []));
    }
}

module.exports = { ScoutServerRegistry };
