// Keep this first: on Linux it may restart Node once with MALLOC_ARENA_MAX set, and anything above it would run twice.
require('./utils/mallocArenaLimit.js').restartWithMallocArenaLimit();
const hostEnv = { ...process.env };
try {
    // Load environment settings before constructing and starting the bot.
    require('dotenv').config({ quiet: true });
    const appConfig = require('./config.json');
    process.env.TZ = appConfig.botTimezone || 'Etc/UTC';
    const runtimeLogging = require('./utils/runtimeLogging.js').installRuntimeLogging();
    require('./utils/discordDns.js').installDiscordDnsCache();
    const { createBotApplication } = require('./app/createBotApplication.js');

    const application = createBotApplication({ appConfig, runtimeLogging, hostEnv });
    if (application) void application.start();
} catch (error) {
    // For example a missing package while a deployment is still installing.
    void require('./utils/crashRestart.js').restartAfterFailedLoad(error, hostEnv);
}
