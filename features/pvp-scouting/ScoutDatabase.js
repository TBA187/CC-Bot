// Provides read-only scouting lookups and keeps duplicate-key updates in their source channel.
'use strict';

const reportTable = 'pvp_scout_messages';
const reportTables = [
    reportTable, 'pvp_scout_catchup', 'pvp_scout_message_feedback', 'pvp_scout_feedback_pending',
    'pvp_scout_review_events', 'pvp_scout_review_alerts', 'pvp_scout_edit_reviews',
    'pvp_scout_correction_windows', 'pvp_scout_deletions'
];
const rosterTables = ['pvp_scout_friendly_list', 'guild_members', 'pvp_scout_member_seed'];
const archiveTables = [...reportTables, ...rosterTables];
// Scouting times are UTC. The MySQL session clock follows the database server's local
// time zone, so SQL writes use UTC_TIMESTAMP(3) and name every datetime column that
// would otherwise take its current_timestamp(3) default.
function publishedScoutDatabase(db) {
    return {
        query(sql, params, retries) {
            if (typeof sql !== 'string' || !/^\s*SELECT\b/iu.test(sql)) {
                throw new Error('Published scout reports can only be read.');
            }
            return db.query(sql, params, retries);
        }
    };
}

// Some scouting tables use the message ID as the only unique key.
function scoutUpdateAssignments(changes) {
    return Object.entries(changes).map(([field, value]) =>
        `${field} = IF(channel_id = VALUES(channel_id), ${value}, ${field})`).join(',\n                ');
}

const verified = new WeakMap();

async function verifyScoutTables(db, tables) {
    if (!db?.query) throw new Error('The PvP scouting database is unavailable.');
    for (const table of tables) {
        if (!archiveTables.includes(table)) throw new Error(`Unknown scouting table: ${table}`);
    }
    if (!verified.has(db)) verified.set(db, new Map());
    const checks = verified.get(db);
    for (const table of tables) {
        if (!checks.has(table)) {
            const check = Promise.resolve().then(() => db.query(`SELECT 1 FROM ${table} LIMIT 0`)).catch(error => {
                checks.delete(table);
                throw error;
            });
            checks.set(table, check);
        }
        await checks.get(table);
    }
}

module.exports = { publishedScoutDatabase, scoutUpdateAssignments, verifyScoutTables, archiveTables, reportTable, reportTables, rosterTables };
