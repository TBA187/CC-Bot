// Routes SQL to Revenant's archive tables or the shared published view and verifies access.
'use strict';

const reportTable = 'pvp_scout_messages';
const sharedReportView = 'pvp_scout_shared_messages';
const reportTables = [
    reportTable, 'pvp_scout_catchup', 'pvp_scout_message_feedback', 'pvp_scout_feedback_pending',
    'pvp_scout_review_events', 'pvp_scout_review_alerts', 'pvp_scout_edit_reviews',
    'pvp_scout_correction_windows', 'pvp_scout_deletions'
];
const rosterTables = ['pvp_scout_friendly_list', 'guild_members', 'pvp_scout_member_seed'];
const archiveTables = [...reportTables, ...rosterTables];
const tableNames = new RegExp(`\\b(?:${archiveTables.join('|')})\\b`, 'gu');

function archiveDatabase(db, { published = false } = {}) {
    // Only fixed SQL from the scouting stores passes through this adapter. Values remain bound parameters.
    function route(sql) {
        if (typeof sql !== 'string' || !(published ? /^\s*SELECT\b/iu : /^\s*(?:SELECT|INSERT|UPDATE|DELETE)\b/iu).test(sql)) {
            throw new Error('This statement is unavailable for the scouting archive.');
        }
        let mapped = false;
        const statement = sql.replace(tableNames, table => {
            if (published && table !== reportTable) throw new Error('Only published scout reports are shared.');
            mapped = true;
            return published ? sharedReportView : `revenant_${table}`;
        });
        if (!mapped) throw new Error('This statement does not reference a scouting archive table.');
        return statement;
    }
    const archive = {
        query(sql, params, retries) { return db.query(route(sql), params, retries); }
    };
    if (!published && db.getConnection) archive.getConnection = async () => {
        const connection = await db.getConnection();
        return {
            query(sql, params) { return connection.query(route(sql), params); },
            beginTransaction: () => connection.beginTransaction(),
            commit: () => connection.commit(),
            rollback: () => connection.rollback(),
            release: () => connection.release()
        };
    };
    return archive;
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

module.exports = { archiveDatabase, verifyScoutTables, archiveTables, reportTable, reportTables, rosterTables, sharedReportView };
