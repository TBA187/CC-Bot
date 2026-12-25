// Displays recent PvP reigns, combining consecutive defenses by the same King.
const { wrapPvpServerCommand } = require('./utils/pvpServers.js');
const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { privateFeedback } = require('../../utils/interactionFeedback.js');
const { stopIfOnCooldown } = require('./utils/pvpHelper.js');
const { splitMessageParts } = require('./utils/pvpMessages.js');

// Consecutive crowns of one King become one reign with its first date and its last streak and wins.
function toReigns(rows) {
    const reigns = [];
    let i = 0;
    while (i < rows.length) {
        const currentUserId = rows[i].king_id;
        let firstRow = rows[i];
        let lastRowIndex = i;

        for (let j = i + 1; j < rows.length; j++) {
            if (rows[j].king_id === currentUserId) lastRowIndex = j;
            else break;
        }

        const lastRow = rows[lastRowIndex];

        reigns.push({
            king_id: lastRow.king_id,
            king_name: lastRow.king_name,
            created_at: firstRow.created_at,
            total_wins_after: lastRow.total_wins_after,
            streak_after: lastRow.streak_after,
        });

        i = lastRowIndex + 1;
    }
    return reigns;
}

class PvpHistory {

    constructor(config) {
        this.pvpServerName = config.pvpServerName;
        this.pvpServerEmoji = config.pvpServerEmoji;
        this.pvpServerColor = config.pvpServerColor;
        this.name = "pvp_history";
        this.db = config.pvpKingStorage || config.db;
        this.historyThreadID = config.historyThreadID;
        this.onCooldown = config.onCooldown;

        this.data = new SlashCommandBuilder()
            .setName('pvp_history')
            .setDescription('History of PvP Kings')
            .addIntegerOption(o =>
                o.setName('amount')
                    .setDescription('How many recent entries? (default 10, max 15)')
                    .setMinValue(1)
                    .setMaxValue(15)
            );
    }

    async execute(interaction) {
        if (await stopIfOnCooldown(interaction, this.onCooldown, 'currentking', 2)) return;

        await interaction.deferReply();
        let posted = false;

        try {
            const amount = interaction.options.getInteger('amount') ?? 10;

            // Count Total PvP Kings
            const totalKings = await this.db.countStats();

            // The oldest reign can have begun before the loaded crowns, so one more than shown is needed.
            let displayRows;
            for (let limit = 500; ; limit *= 2) {
                const rows = await this.db.historyAscending(limit);
                displayRows = toReigns(rows);
                if (rows.length < limit || displayRows.length > amount + 1) break;
            }

            // Count all PvP King entries
            const totalKingEntries = await this.db.countHistory();

            if (!displayRows.length) {
                return interaction.editReply(`### ⚠️ No PvP King history found for ${this.pvpServerName} ${this.pvpServerEmoji}`);
            }

            // One reign more than requested, because the last one is the current King and is shown on its own.
            const historyRows = displayRows.slice(-(amount + 1));
            const currentKing = historyRows.pop(); // remove newest entry (current king)

            // All King entries
            const entries = historyRows.map(r => {
                const time = r.created_at
                    ? `<t:${Math.floor(new Date(r.created_at).getTime() / 1000)}:F>`
                    : '*Error loading time!*';

                return `- 🏆  ${time}  **—  👑  ${r.king_name}  👑  —  Streak during reign:  ${r.streak_after}   |  Total Wins:  ${r.total_wins_after}**`;
            });

            // Always show the last record in DB as current king
            const lastTime = currentKing.created_at
                ? `<t:${Math.floor(new Date(currentKing.created_at).getTime() / 1000)}:F>`
                : '*Error loading time!*';

            entries.push(
                `\n## 👑  ${currentKing.king_name} is the current PvP King  👑  —  Crowned: ${lastTime}\n` +
                `       **→ Current Streak:  ${currentKing.streak_after}  🔥**\n` +
                `       **→ Total Wins:  ${currentKing.total_wins_after}  🏆**`
            );

            const messages = splitMessageParts([
                `# 👑  PvP King History in ${this.pvpServerName} (Last ${historyRows.length} entries)  👑\n` +
                `**<:pepe_king:1455434151262949535>  ${totalKings} individual PvP Kings have ruled Crow Control so far! View all PvP Kings with the \`/pvp_leaderboard\` command.**\n\n`,
                ...entries.map((entry, index) => (index ? '\n' : '') + entry),
                `\n\n### View all \`${totalKingEntries}\` PvP King entries in <#${this.historyThreadID}>`
            ], '');
            await interaction.editReply({ content: messages[0], allowedMentions: { parse: [] } });
            posted = true;
            for (const content of messages.slice(1)) {
                await interaction.followUp({ content, allowedMentions: { parse: [] } });
            }

        } catch (err) {
            console.error(err);
            const message = err.code === 'PVP_DATABASE_UNAVAILABLE'
                ? '### ⚠️ Database is currently unavailable. Please try again later.'
                : '### ⚠️ Failed to fetch history.';
            // Parts already posted stay; the failure notice is added privately.
            if (posted) return interaction.followUp({ content: message, flags: MessageFlags.Ephemeral }).catch(() => { });
            return privateFeedback(interaction, message);
        }
    }
}

module.exports = wrapPvpServerCommand(PvpHistory);
