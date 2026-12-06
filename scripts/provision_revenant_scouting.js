// Prints the SQL a database administrator uses to provision shared scouting.
'use strict';

const path = require('node:path');
const { archiveTables, reportTable, sharedReportView } = require('../features/pvp-scouting/ScoutDatabase.js');

const accountName = 'revenant_scout';
const publishedFields = [
    'message_id', 'channel_id', 'author_id', 'author_username', 'created_at', 'message_content', 'source_url',
    'reply_to_id', 'attachments_json', 'ocr_json', 'classification', 'opponent_ign', 'ign_normalized', 'ign_source',
    'rating', 'team_text', 'notes', 'staff_overrides_json', 'root_message_id', 'review_status', 'review_reason',
    'team_layout_status', 'is_deleted'
];

function provisioningSql({ database, mysqlHost, crow, revenant }) {
    if (!/^[\w-]{1,64}$/u.test(database) || !/^[\w.:%-]{1,255}$/u.test(mysqlHost)) {
        throw new Error('Provide the MySQL database name and the MySQL host pattern for the Revenant account.');
    }
    const [crowGuild, gold, silver, revenantGuild, revenantSilver] = [crow.guildId, crow.pvpScoutingGoldChannelID,
        crow.pvpScoutingSilverChannelID, revenant.guildId, revenant.pvpScoutingChannelID];
    if (![crowGuild, gold, silver, revenantGuild, revenantSilver].every(id => typeof id === 'string' && /^\d{17,20}$/u.test(id))
        || new Set([crowGuild, gold, silver, revenantGuild, revenantSilver]).size !== 5) {
        throw new Error('Set distinct Discord guild and scouting channel IDs in both bots’ config.json files.');
    }

    const object = name => `\`${database}\`.\`${name}\``;
    const account = `'${accountName}'@'${mysqlHost}'`;
    function publishedRows(table, guild, origin, channels, server, guildFilter = '') {
        return `SELECT ${publishedFields.map(field => `s.${field}`).join(', ')},
       ${server} AS server, '${guild}' AS guild_id, '${origin}' AS guild_origin
FROM ${object(table)} AS s
JOIN ${object(table)} AS root ON root.channel_id = s.channel_id AND root.message_id = s.root_message_id
WHERE ${channels}${guildFilter} AND s.is_deleted = 0 AND s.review_status <> 'not_scout'
  AND root.message_id = root.root_message_id AND root.is_deleted = 0
  AND root.classification IN ('scout', 'review') AND COALESCE(root.ign_normalized, '') <> ''
  AND root.review_status <> 'not_scout'
  AND NOT (COALESCE(root.ign_source, '') = 'member_submission' AND root.review_status = 'pending')`;
    }
    const crowReports = publishedRows(reportTable, crowGuild, 'crow_control', `s.channel_id IN ('${gold}', '${silver}')`,
        `CASE WHEN s.channel_id = '${silver}' THEN 'silver' ELSE 'gold' END`);
    const revenantReports = publishedRows(`revenant_${reportTable}`, revenantGuild, 'revenant',
        `s.channel_id = '${revenantSilver}'`, "'silver'", ` AND s.guild_id = '${revenantGuild}'`);

    return [
        `-- Create a fresh ${account} account with a unique password before running the grants below.`,
        ...archiveTables.map(table => `CREATE TABLE IF NOT EXISTS ${object(`revenant_${table}`)} LIKE ${object(table)};`),
        `CREATE OR REPLACE SQL SECURITY DEFINER VIEW ${object(sharedReportView)} AS\n${crowReports}\nUNION ALL\n${revenantReports};`,
        `GRANT SELECT ON ${object(sharedReportView)} TO ${account};`,
        ...archiveTables.map(table => `GRANT SELECT, INSERT, UPDATE, DELETE ON ${object(`revenant_${table}`)} TO ${account};`),
        `SHOW GRANTS FOR ${account};`
    ].join('\n\n');
}

if (require.main === module) {
    const [database, mysqlHost, revenantConfig] = process.argv.slice(2);
    if (!database || !mysqlHost || !revenantConfig) {
        console.error('Usage: node scripts/provision_revenant_scouting.js <db-name> <account-host-pattern> <Revenant-config.json>');
        process.exitCode = 1;
    } else {
        try {
            console.log(provisioningSql({ database, mysqlHost, crow: require('../config.json'),
                revenant: require(path.resolve(revenantConfig)) }));
        } catch (error) {
            console.error(error.message);
            process.exitCode = 1;
        }
    }
}

module.exports = { provisioningSql };
