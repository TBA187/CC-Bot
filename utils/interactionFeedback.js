'use strict';

// Feedback that only the member who acted should see, for commands that acknowledged publicly.
const { MessageFlags } = require('discord.js');

function unknownMessage(error) {
    return Number(error?.code) === 10008 || Number(error?.rawError?.code) === 10008;
}

// While a deferred reply exists, Discord turns the next follow-up into that reply, so an ephemeral
// follow-up would appear publicly. The public reply is deleted first; when deletion fails, the reply
// shows the feedback instead, without embeds, controls, files or mentions. Discord error 10008 from
// either step means the reply is already gone, so the follow-up is sent privately.
async function privateFeedback(interaction, feedback) {
    const payload = typeof feedback === 'string' ? { content: feedback } : feedback;
    const allowedMentions = payload.allowedMentions || { parse: [] };
    if (!interaction.deferred && !interaction.replied) {
        return interaction.reply({ ...payload, allowedMentions, flags: MessageFlags.Ephemeral });
    }
    try {
        await interaction.deleteReply();
    } catch (deleteError) {
        if (!unknownMessage(deleteError)) {
            try {
                return await interaction.editReply({ embeds: [], components: [], attachments: [], ...payload, allowedMentions });
            } catch (editError) {
                if (!unknownMessage(editError)) throw editError;
            }
        }
    }
    return interaction.followUp({ ...payload, allowedMentions, flags: MessageFlags.Ephemeral });
}

module.exports = { privateFeedback };
