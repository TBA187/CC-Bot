// Track eligible voice sessions and award XP at the previous channel activity rate.
const xpSettings = require('../../config/xpConfig');
const { getXPTracksForUser, calculateVoiceActivityMultiplier, calculateXpBoostMultiplier } = require('../../utils/xpHelper');
const { processXp } = require('../../utils/xpEngine');
const { recordRawActivity, getXpTypeFromTrackInfo } = require('../../utils/xpDbHelper');
const { getXpStore, messageOperationId } = require('../../utils/xpStore');
const { temporaryFailure } = require('../../utils/networkErrors');
// A member who is in the same channel before and after a shorter gap was most likely there the whole time.
const MAX_BRIDGED_GAP_MS = 60 * 60_000;
// Keep voice timers separate for each client; each timer is keyed by guild and member.
const sessionsByClient = new WeakMap();

function voiceSessionsOf(commandConfig) {
    const owner = commandConfig.client || commandConfig;
    if (!sessionsByClient.has(owner)) sessionsByClient.set(owner, new Map());
    return sessionsByClient.get(owner);
}

const sessionKeyOf = state => `${state.guild.id}:${state.id}`;

function startSession(sessions, state) {
    sessions.set(sessionKeyOf(state), { since: Date.now(), channelId: state.channelId,
        streaming: Boolean(state.streaming), selfVideo: Boolean(state.selfVideo) });
}

// Whether time in this voice state earns XP. Muted and deafened members do not, which prevents AFK farming.
function isEligible(state) {
    return Boolean(state.channelId) &&
        !(xpSettings.voiceXp.ignoreServerDeafened && state.serverDeaf) &&
        !(xpSettings.voiceXp.ignoreSelfDeafened && state.selfDeaf) &&
        !(xpSettings.voiceXp.ignoreServerMuted && state.serverMute) &&
        !(xpSettings.voiceXp.ignoreSelfMuted && state.selfMute);
}

// Starts timers for members who are already in voice after a start or a new Discord session, and drops the timers of
// members who left unnoticed.
function trackVoiceMembers(guild, commandConfig) {
    if (!xpSettings.sources.voice) return;
    const sessions = voiceSessionsOf(commandConfig);
    const present = new Set();
    for (const state of guild.voiceStates.cache.values()) {
        if (!isEligible(state) || !state.member || state.member.user.bot) continue;
        present.add(sessionKeyOf(state));
        if (!sessions.has(sessionKeyOf(state))) startSession(sessions, state);
    }
    for (const key of sessions.keys()) if (key.startsWith(`${guild.id}:`) && !present.has(key)) sessions.delete(key);
}

// The running sessions of a guild by member, to save them for the next start.
function openVoiceSessions(guildId, commandConfig) {
    const prefix = `${guildId}:`;
    return Object.fromEntries([...voiceSessionsOf(commandConfig)].filter(([key]) => key.startsWith(prefix))
        .map(([key, session]) => [key.slice(prefix.length), session]));
}

// Continues the sessions from before a time without events, which began at onlineAt. Returns the sessions that ended
// with it, because the member is no longer in the channel or the gap is too long to assume that they stayed.
function continueVoiceSessions(guild, commandConfig, saved, onlineAt) {
    const sessions = voiceSessionsOf(commandConfig), ended = [];
    if (saved && onlineAt && xpSettings.sources.voice) for (const [userId, session] of Object.entries(saved)) {
        const state = guild.voiceStates.cache.get(userId);
        const stayed = state && isEligible(state) && state.channelId === session.channelId;
        if (stayed && Date.now() - onlineAt <= MAX_BRIDGED_GAP_MS) sessions.set(sessionKeyOf(state), session);
        else {
            sessions.delete(`${guild.id}:${userId}`);
            ended.push({ userId, session, until: onlineAt });
        }
    }
    trackVoiceMembers(guild, commandConfig);
    return ended;
}

async function awardEndedSession(guild, commandConfig, { userId, session, until }) {
    const member = await guild.members.fetch(userId).catch(error => { if (temporaryFailure(error)) throw error; });
    if (member) await awardVoiceTime(member, guild, session, session.since, until - session.since, commandConfig);
}

// Eligibility and boosts belong to the channel where the time was spent, and the activity bonus to the previous voice state.
async function awardVoiceTime(member, guild, voiceState, since, durationMs, commandConfig) {
    const userId = member.id, { channelId } = voiceState;
    // Hand over to xpHelper.js - Shared logic to check for Master Blacklist, Special XP Tracks, and Global XP Check
    const tracksToAward = await getXPTracksForUser(member, channelId, commandConfig.db);
    if (tracksToAward.length === 0) return;

    // Only complete minutes count toward voice activity and XP.
    const minutesSpent = Math.floor(durationMs / 60000);
    const displayName = member.displayName || member.user.globalName || member.user.username;
    // A stop can come between any two of the operations below, and the session is then paid again. Receipts tell which
    // operations are done.
    const sessionId = `${guild.id}:${userId}:${since}`;
    const operation = (kind, trackKey) => messageOperationId(kind, sessionId, trackKey);
    const trackKeys = tracksToAward.map(getXpTypeFromTrackInfo).filter(Boolean);
    const done = await getXpStore(commandConfig.db)
        .recorded(trackKeys.flatMap(trackKey => [operation('voice', trackKey), operation('voice-award', trackKey)])).catch(() => new Set());

    for (const trackInfo of tracksToAward) {
        const trackKey = getXpTypeFromTrackInfo(trackInfo);
        if (!trackKey) continue;
        // Record activity even if the track's minimum XP duration has not been met.
        if (!done.has(operation('voice', trackKey))) {
            await recordRawActivity(commandConfig.db, userId, guild.id, displayName, trackKey, 'voice', minutesSpent, operation('voice', trackKey));
        }

        // XP Cooldown: Check if this specific Track has a custom minTimeForXp
        // If 'minTimeForXp' is set to 60 seconds, and a user is in a voice channel for 59 seconds,
        // they get 0 XP. If they stay for 60 seconds, they get 1 minute's worth of XP.
        const minTimeSecs = trackInfo.cooldownOverrides?.voiceMinTime || xpSettings.voiceXp.minTimeForXp || 60;
        const minMsRequired = minTimeSecs * 1000;
        // Both the track's threshold and one full minute must be reached.
        if (durationMs < minMsRequired) continue;
        if (minutesSpent < 1 || done.has(operation('voice-award', trackKey))) continue;
        // Roll the configured random XP amount separately for each complete minute.
        const minXp = xpSettings.voiceXp.xpPerMinuteMin;
        const maxXp = xpSettings.voiceXp.xpPerMinuteMax;
        let totalXpGained = 0;
        for (let i = 0; i < minutesSpent; i++) {
            totalXpGained += Math.floor(Math.random() * (maxXp - minXp + 1)) + minXp;
        }

        // --- Apply XP BONUSES ---
        // Apply Voice Activity Bonuses (Streaming/Camera On)
        const activityMultiplier = calculateVoiceActivityMultiplier(voiceState);
        // Add configured member and channel boosts, or use 1 when none apply.
        const boostMultiplier = calculateXpBoostMultiplier(member, channelId, 'voice');
        // Combine activity and XP boosts using the configured stacking strategy.
        let finalMultiplier;
        if (xpSettings.boostStackStrategy === 'additive') {
            // Add only the bonuses above 1x: 1.5x and 2x become 2.5x.
            const activityBonus = activityMultiplier - 1;
            const boostBonus = boostMultiplier - 1;
            finalMultiplier = 1 + activityBonus + boostBonus;
        } else if (xpSettings.boostStackStrategy === 'compound') {
            // Multiply the full rates: 1.5x and 2x become 3x.
            finalMultiplier = activityMultiplier * boostMultiplier;
        }
        // Round once after all boosts to avoid losing fractional XP at each step.
        totalXpGained = Math.floor(totalXpGained * finalMultiplier);

        // Hand over to xpEngine.js - Shared logic to process XP, update DB, and handle level-ups.
        // Pass 'voice' as action type, and 'minutesSpent' as the stat count
        await processXp(userId, guild, channelId, member, totalXpGained, trackInfo, commandConfig, 'voice', minutesSpent,
            operation('voice-award', trackKey));
    }
}

module.exports = {
    name: 'voiceStateUpdate',
    awardEndedSession,
    continueVoiceSessions,
    openVoiceSessions,
    async execute(oldState, newState, commandConfig) {
        // Ignore bots
        if (newState.member?.user?.bot) return;

        // Check if VOICE XP is globally disabled
        if (!xpSettings.sources.voice) return;

        const guild = newState.guild;
        const member = newState.member;
        const voiceSessions = voiceSessionsOf(commandConfig);
        const sessionKey = sessionKeyOf(newState);
        // Missing members cannot be checked for track eligibility; discard their old timer.
        if (!member) {
            voiceSessions.delete(sessionKey);
            return;
        }

        // --- Join/Leave checks with logic for Deaf/Mute ---
        // If someone is muted or mutes themselves, the bot treats it as if they "left" the channel and awards them XP up to that point.
        // When unmuted, it treats it like a "join" and restarts the timer to prevent afk-farming.
        const wasEligible = isEligible(oldState), nowEligible = isEligible(newState);
        // Treat eligibility changes as joins or departures, even within the same channel.
        const joinedChannel = !wasEligible && nowEligible;
        const leftChannel = wasEligible && !nowEligible;
        const switchedChannel = wasEligible && nowEligible && oldState.channelId !== newState.channelId;
        // A stream or camera change ends the old activity rate and starts the new one.
        const activityToggled = wasEligible && nowEligible && (
            oldState.streaming !== newState.streaming ||
            oldState.selfVideo !== newState.selfVideo
        );
        // Start timing when the member joins a channel or becomes eligible again.
        if (joinedChannel) {
            startSession(voiceSessions, newState);
            return;
        }

        // If a user switches channels, calculate their time in the old channel, award it, and restart the timer
        // If a user leaves entirely, calculate and award.
        if (leftChannel || switchedChannel || activityToggled) {
            const session = voiceSessions.get(sessionKey);
            // Advance the session before awaiting storage; another state event may arrive meanwhile.
            if (leftChannel) voiceSessions.delete(sessionKey);
            else startSession(voiceSessions, newState);
            // Without a known start, count from this event rather than guessing earlier activity.
            if (session) await awardVoiceTime(member, guild, oldState, session.since, Date.now() - session.since, commandConfig);
        }
    }
};
