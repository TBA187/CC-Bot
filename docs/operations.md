# Operations and configuration

[Return to the README](../README.md).

## Storage and database recovery

Database credentials belong in `.env`; server and feature configuration belongs in [config.json](../config.json). Apply the relevant schemas from [sql/](../sql/) before enabling a feature.

| `STORAGE_MODE` | Behavior |
| --- | --- |
| `auto` | Use MySQL when available; features with JSON recovery support save locally during outages and synchronize on recovery. |
| `mysql` | Prefer MySQL, retaining JSON recovery for features that support it. |
| `json` | Use local JSON in features that support this mode, without synchronizing their state to MySQL. |

JSON mode does not provide a complete database replacement. Scouting uses MySQL, and rank/leaderboard queries need verified database totals. Pending XP awards and activity counters are persisted before database writes and replayed after recovery.

Optional database connection settings:

| Environment variable | Default |
| --- | --- |
| `DB_CONNECT_TIMEOUT_MS` | `10000` |
| `DB_KEEPALIVE_DELAY_MS` | `30000` |
| `DB_RETRY_COOLDOWN_MS` | `5000` |
| `DB_RETRY_MAX_COOLDOWN_MS` | `60000` |
| `DB_STATUS_LOG_INTERVAL_MS` | `300000` |

An unreadable guild-settings, dungeon, notification or invite recovery file is preserved with a `.corrupt-*` suffix and is not reset to empty state. Resolve the file error or restore a verified backup before restarting. Pending local updates must be retained when repairing a file.

## Server configuration

| Configuration | Purpose |
| --- | --- |
| `guildId`, `botTimezone` | Command-registration guild and calendar timezone. The current timezone is `Etc/UTC`. |
| `leaderRoleID`, `adminRoleID`, `officerRoleID` | Staff access to message editing, scouting review and other administration tools. |
| `guildMemberRoleID` | Member role. Members with it, staff and Discord Administrators can use `/scout`, `/scout-stats`, `/cc-settings` and `/randompvp`. It also marks the members tracked by the scouting roster. |
| `goldRoleID`, `silverRoleID` | Game-server selection roles. |
| `colorRoleAnchorID`, `customColorRoleAnchorID` | Anchor roles under which on-demand preset and personal color roles are placed. |
| `logChannelID`, `ignoredLogChannels` | Audit destination and channels excluded from applicable audit delivery. |
| `blockedEditBotMsgChannels` | Channels where bot-message editing is blocked. |
| `pvpDrawListChannelID`, `pvpDrawListMessageID` | Channel and bot message edited by `/draw-list`, which works only in that channel. The message embed needs a **Last updated** line with a Discord timestamp. |
| `pvpScoutingGoldChannelID`, `pvpScoutingSilverChannelID` | Separate scout-report source channels. |
| `revenantScoutingChannelID` | Revenant Discord Server's Silver scouting channel. Use the same channel ID as `pvpScoutingChannelID` in Revenant. |
| `pvpKingChannelID`, `pvpKingRoleID`, `historyThreadID` | Gold PvP King channel, crown role and history destination. |
| `pvpKingSilverChannelID`, `pvpKingSilverRoleID`, `historySilverThreadID` | Silver PvP King channel, crown role and history destination. |
| `dungeonChannelID`, `dungeonRoleID`, `giveawayChannelID` | Recruitment and giveaway destinations. |
| `officerChannelID`, `courtHouseChannelID` | Guild application alerts and voting polls. |
| `auctionChannelID` | Channel for PRO Trade Zone Auction listings and their updates. |
| `ownerID` | Owner-only forum review alerts and shop notifications. |
| `brandingImageURL` | Crow Control banner image URL hosted online. |

The invoking PvP King channel selects the corresponding crown, challenge state, history and notifications.

## PvP King events

Configure events under `pvpKingEvents.gold` or `pvpKingEvents.silver`, then restart the bot. Each server has its own winner, streak requirement and reward.

Example value for `pvpKingEvents`:

```json
{
  "gold": {
    "enabled": true,
    "id": "gold-winter-2026",
    "name": "Gold Winter PvP King Challenge",
    "startDate": "2026-11-01T00:00:00Z",
    "endDate": null,
    "targetStreak": 10,
    "rewardCoinCapsules": 3,
    "announcementChannelID": "YOUR_ANNOUNCEMENT_CHANNEL_ID",
    "mentionEveryone": false
  },
  "silver": null
}
```

Use a stable, unique event ID. `/pvp_event` displays progress and finished results. `/pvp_crown` announces a winner and uses the event ID to recognize an existing announcement after a restart.

## Forum monitors and scouting

Guild applications use `forumGuildApplicationPage` and are checked every ten minutes. The initial scan establishes a baseline; later valid applications notify Officers and can create a 24-hour Court House poll. Voting reminders occur after 12 and 18 hours when fewer than half of current Officers have voted. Configure `forumGuildApplicationCooldownHours` to filter repeat applicants; `0` disables that filtering. Apply [the application schema](../sql/create_guild_applications_table.sql) before enabling the monitor.

Forum shop notifications use `tbaProForumShop`, `tbaProDungeonShop` and `tbaProForumNotifications` (`1` enables delivery, `0` disables it). The monitors check every twelve minutes, establish a silent initial baseline and share processed-post checkpoints through MySQL. New replies are sent to `ownerID`.

Renaming a forum topic changes its URL address, and the forum redirects the old one. The application and shop monitors follow that redirect, use the new address until the next restart and alert `ownerID` in `logChannelID` with the old address, the new address and the `config.json` key to update. Copy the new address into `config.json` so restarts skip the redirect and the alert. A shop keeps its saved progress under a new address of the same topic, while a different topic starts with a new silent baseline.

The PRO Auction Trade Zone monitor uses `auctionChannelID` and checks the first active and inactive listing pages for new auctions about every 90 seconds; each scan attempts up to five announcements. The first start with empty storage records a silent baseline. After a restart, the ten newest auctions posted while the bot was offline are announced and older ones are skipped.
Announced auctions are rechecked in the background, more often while followed or right after their countdown ends, and their announcements are updated when the auction changes.
Auction records leave storage 30 days after the auction ends, or 7 days after its forum page disappears. Only the MySQL rows and the recovery file are cleared; the Discord posts stay.
Posts whose title or description lists a US toll-free phone number, as fake support posts do, are never announced, and an announcement whose post shows one is deleted along with its record and follows.

Members can follow multiple auctions to receive DMs for new valid bids detected after subscribing. Rapid bids for the same auction within a 90-second burst are grouped into one DM showing the newest five, with a Bid History button when the group contains more than five bids; different auctions stay separate. DM notifications stop when the auction ends or the member unfollows. Members whose DMs are unavailable are unfollowed automatically.

Scout reports that fail validation receive correction suggestions and a one-hour correction window before staff escalation. Correction deadlines survive restarts. Officers can already review such a report with `/scout-review` while its window is open; the panel shows a warning, and a decision closes the window. Gold and Silver reports remain in separate archives; Cross Server searches read both.

With shared scouting configured, both bots use the same scouting tables. Silver and Cross Server searches include published Revenant reports and label each report by Discord guild. Use **Revenant Silver** in `/scout-review` or `/scout-settings` to manage Revenant’s archived records. Importing a missing source or renewing an expired Discord attachment requires access to the source guild.

Members can edit their own scout messages during the first 48 hours after posting; each linked follow-up has its own 48-hour window. Afterwards, small updates such as an added move or a spelling fix still apply automatically. Edits to reports an officer confirmed or corrected also apply, keeping the officer's values for everything the edit did not change. Edits are validated and logged in the scout log channel. Officer approval is required for larger rewrites after the deadline, for reports an officer locked, declined or edited in `/scout-settings`, and for edits that replace a published report with off-topic text or remove its opponent and team.

When a message of a report shown in `/scout` is deleted while the bot is online, the report leaves `/scout` and the officer channel receives an alert with the report, a copy of its screenshot and four actions: **Keep** restores it, **Keep & repost** also posts a credited copy in the scouting channel, **Remove** leaves it out, and **Edit** changes its details first.

One message can hold several reports. Each report starts with the opponent's IGN on its own line after an empty line or divider (or with a `name:`/`IGN:` label, bold text or a rating) and is followed by its team; every report is saved separately, also when the same opponent appears twice with a different team, and an exact repeat is saved once. The reports share the message's reaction, and a screenshot stays with the first report. A report after the first has the ID `<message ID>_<number>`.

Separate battle reports keep their own dates, ratings and IDs, even when the same member scouts the same opponent a few minutes apart. Replies and nameless continuations combine observations into one team with at most six Pokémon; newer items, abilities and natures replace older observations, and discovered moves are combined. A reply that names the opponent and brings its own screenshot becomes a separate battle report when its team cannot be the report's six Pokémon; the reply and the same member's follow-up messages count together. Original sources and reply links remain available. Excess Pokémon in a manually linked report trigger a source-review notice without deleting stored information.

A guild-application preview is available without Discord delivery:

```sh
node scripts/test_guild_application_notification.js
```

The script's `--send` and other `--send-*` modes publish previews to its configured test destinations. Review the options in [the script](../scripts/test_guild_application_notification.js) before using a delivery mode.

## Auto-translation

The guild leader, Admins and Officers can set member, role and channel rules with `/translate enable` and `/translate disable`, manage every rule with `/translate rules`, and inspect UTC quotas with `/translate usage`. Select a rule to view its settings, edit it, pause it, resume it or remove it; in the editor, use the language menus, **Rule Options** and **Filter Options**, then press **Save** to apply the draft. Automatic translation needs the Message Content intent and at least one configured provider.

A member or role rule without a `channel` applies in every channel but translates only messages written by that member or a member of the role, so it must stay bidirectional unless it uses `Auto-Detect`. With a `channel`, it applies only there, in any text channel, voice channel chat or thread, and also translates everyone else's messages there into the target language. A rule without a member or role covers everyone in its channel, and channel-scoped rules are removed when the channel is deleted. A bidirectional member or role rule translates the target's messages into the counterpart language only when written in their configured language; enable `translate_other_languages` to include their other non-counterpart languages.

Choose `Auto-Detect` to translate non-counterpart languages into the counterpart language and remember the detected language across restarts for bidirectional replies. The `provider` option defaults to `Auto` (`Azure → Google → MyMemory → DeepL`) or selects a preset (`Smart`, `Secure`, `Fast`, `Cheap`, `Unlimited First`) or a preferred primary provider with automatic fallback. `Secure` uses only Azure, which neither stores nor logs the text it translates; when Azure cannot translate, a Secure rule posts no translation instead of using a service that may keep the text. The **Translate Message** menu also uses Secure when a Secure rule covers the channel or the message's author.

The `sensitivity` option defaults to **Standard**; **Less Chatter** skips messages made only of chat replies, greetings, reactions, laughter and emoticons in about 30 languages, such as `ok`, `thanks`, `gracias`, `tamam`, `wkwk` or `:v`, in both directions. These optional filters are off until you set them and work with either sensitivity:

- `min_letters`: messages with fewer letters are not translated. Emoji, links, mentions and game terms do not count, and characters in scripts such as Chinese, Japanese, Korean or Thai count as two or three letters.
- `short_check`: a message below this many letters, without accented or non-Latin letters, is translated only when it is detected as one of the rule's languages, the language learned for a two-way Auto-Detect rule or the member's usual language, or when it contains an everyday word of the detected language, such as `kya` or `cuanto`. The bot learns the usual language from each member's longer messages and remembers it across restarts.
- `ignore_languages`: a comma-separated list, such as `Javanese, Sundanese`, of languages that are never translated from.
- `skip_words`: your own comma-separated words or phrases; a message made only of them, plus Less Chatter's words when it is on, is not translated.
- `typo_tolerance`: accepts two swapped letters in chat words and skip words of five or more letters, such as `thnaks`, and keeps long game terms typed with a swapped or repeated letter, such as `Charizzard`, untranslated.

Select a rule in `/translate rules` to see these settings, and press **Filter Options** in the editor to change them; its sensitivity menu also turns typo tolerance on or off. Set `TRANSLATE_SKIP_MARKER`, such as `--nt`, to let members keep one message untranslated by starting or ending it with the marker; separate several markers with commas, such as `--nt,--i`.

Turn on `profanity_filter` on `/translate enable`, or **Profanity filter** in **Rule Options**, to hide swear words in that rule's translations, such as `s**t`. Every translation service uses the same word lists, which cover about 60 languages plus English swear words left untranslated, and also catch disguised spellings such as `sh1t` or `fuuuck`; Azure also marks the swear words it finds. Original messages and the **Translate Message** menu are not changed.

| Provider | Environment | Notes |
| --- | --- | --- |
| Azure AI Translator | `AZURE_TRANSLATOR_KEY`, `AZURE_TRANSLATOR_REGION`, `AZURE_TRANSLATOR_MONTHLY_CHAR_LIMIT` | Primary provider. `AZURE_TRANSLATOR_ENDPOINT` overrides the public endpoint. |
| Google Apps Script | `TRANSLATE_APPS_SCRIPT_URL`, `TRANSLATE_APPS_SCRIPT_TOKEN`, `TRANSLATE_APPS_SCRIPT_DAILY_CALL_LIMIT` | Deploy [the translation Web App](../scripts/google_apps_script_translate.gs) and store the same secret in its `TRANSLATE_SECRET_TOKEN` script property. |
| MyMemory | `TRANSLATE_MYMEMORY_ENABLED`, `TRANSLATE_MYMEMORY_EMAIL`, `TRANSLATE_MYMEMORY_DAILY_CHAR_LIMIT` | Free public service, tried before DeepL; a contact email raises its daily ceiling. |
| DeepL | `DEEPL_API_KEY`, `DEEPL_MONTHLY_CHAR_LIMIT` | One-time free pool, used only after the other providers fail or run out. |

`TRANSLATE_PROVIDER_ORDER` sets the Auto fallback order. When a provider crosses a threshold in `TRANSLATE_QUOTA_ALERT_THRESHOLDS` (default `80,90,100`; `0` turns these alerts off), hits an authentication failure or leaves all providers unavailable, the bot alerts `logChannelID`, mentioning `ownerID`. Another bot that uses the same provider keys draws on the same provider quotas, so set each bot's limits to its share of them. By default, the bot checks a message's language with Azure's Detect call, which Azure does not bill, before translating it, so a message already in the target language uses no characters. It adds one request per message and protects every service in a rule's provider chain that includes Azure, whichever service would translate the message; Google and MyMemory, which do not detect languages themselves, then translate from the language Azure detected. Set `TRANSLATE_AZURE_DETECT_FIRST=false` to turn this check off. DeepL translates first for rules using the **DeepL First** or **Smart** provider, and otherwise only as the last fallback. When DeepL translates a message, the bot also sends it the three earlier messages from the channel, from the last half hour, as background it does not bill, which helps short replies such as "Same" or "Yes it is"; no other service receives them, and messages that look like credentials are never included. Set `TRANSLATE_DEEPL_CONTEXT_MESSAGES` (0–5) to change how many, or `0` to turn this off. Set `TRANSLATE_DEEPL_FORMALITY` to `less` for casual or `more` for formal wording where the target language supports it. `/translate usage` shows daily and monthly usage per provider, cache hits and cooldowns; `reset_cooldown` clears one provider after a credential or quota change. Daily counters reset at UTC midnight and monthly counters on the first day of each UTC month.

Translations are posted as replies, combine rapid consecutive lines from the same speaker, and update on edits within `TRANSLATE_EDIT_SYNC_SECONDS`. Account credentials, including username and password pairs sent in one message or two, emails, spoilers and code blocks are masked or skipped before text reaches a translation provider or the cache. `TRANSLATE_GLOSSARY_TERMS` keeps extra comma-separated terms unchanged, and the built-in game terms always apply. `TRANSLATE_CHANNEL_RATE_LIMIT_COUNT` and `TRANSLATE_CHANNEL_RATE_LIMIT_SECONDS` limit automatic translations per channel, and the bot posts one notice when it pauses. Anyone in the server can right-click a message and choose **Apps -> Crow Control -> Translate Message** for a private translation.

Apply [the translation schema](../sql/create_translation_tables.sql) before enabling auto-translation. Rules, usage counters, learned channels and the phrase cache also mirror into `data/translation.json`, which is replayed when MySQL returns.

## Invite tracking

MySQL is the primary store: apply [the invite schema](../sql/create_invite_tracking_tables.sql), or let startup create its tables. `data/invites.json` retains pending writes until MySQL confirms them and holds all invite data in JSON mode. Keep a nonempty fallback file during outages and host changes. Starting during an outage without pending data shows incomplete history until MySQL recovers.

The bot needs **Manage Server** to read invite links. With **View Audit Log** it also credits links that disappear during a join; without it, staff confirm the possible inviter.

| Command | Access | Purpose |
| --- | --- | --- |
| `/invites rank [member] [start_time] [end_time]` | Everyone | Member totals for all time or between optional start and end times. Additional pending details are visible to that member and staff. |
| `/invites leaderboard [start_time] [end_time]` | Everyone, unless limited to staff | Rankings for all time or between optional start and end times. |
| `/invites review [member]` | Leaders, Admins, Officers | Private panel for cases needing review, all cases, join history and referrals. `member` also accepts the user ID of someone who left. Approve or exclude a case or a single join, or correct an original referral's inviter. Retains reasons, reviewer and original evidence. |
| `/invites config` | Leaders, Admins | Risk detection, thresholds, inviter-pattern limits, trusted inviters, exclusions, leaderboard access, health and live-board unregistration. |
| `/invites perm [channel] [description] [start_time] [end_time] [required_roles] [board]` | Leaders, Admins | Post a live board, or update the board selected in `board`; new boards default to the current channel. |

For `/invites rank` and `/invites leaderboard`, `start_time` accepts `all`, a past duration such as `5m` (five minutes) or `1mo` (one calendar month), or a UTC datetime. `end_time` accepts `now` (the default), a past duration such as `5m` for a cutoff five minutes ago, or a UTC datetime such as `2026-12-01 18:00`.

`/invites perm` posts a permanent leaderboard embed showing the top 20 ranked members. When more members are ranked, a **Show More** button opens a private, paged copy for the member who pressed it. After the board ends, the private pages keep the standings saved at finalization. Up to three live boards can be active. `start_time` counts only invites from that point: `now` for the moment the command runs, a time ago such as `7 days`, `2w`, `1mo` or `1y` (months and years follow the calendar), a UTC date and time such as `2026-11-20 18:00`, or `all` for all time. A relative start is fixed when the command runs. `end_time` ends the board automatically: a time from now such as `7d` or `1mo`, a UTC date and time, or `never` to remove the end. At that time the board stops counting, turns into its final standings and frees its slot; `/invites config` shows each board's date range. `description` adds text above the standings. `required_roles` lists only members who currently hold at least one of the selected roles (type `@` to select them); invites are still counted for everyone, and the final standings use the roles held when the board ends. To change a board's settings or refresh it, select it in `board`; the list shows each board's channel and start. Empty options keep the current values, `description: none` removes the description and `required_roles: all` shows everyone again. Without `board`, `/invites perm` never changes an existing board: it refreshes a board in that channel only when the start, end, description and required roles are all the same, and otherwise posts a new one. Boards update automatically, including their footer timestamp, resume after restarts, and include a **Refresh** button to redraw the board on demand. Deleting a board's message or channel automatically unregisters it. To stop a board, or to move it to another channel, use **Unregister live board** in `/invites config`: **Unregister** turns its message into the final standings for the dates it covered, and **Unregister & Delete** also deletes the message.

Referral invite totals are categorized as `regular - left - fake + bonus`. Matched, low-risk referrals count immediately once Discord membership screening is complete. Pending reports identify staff review, screening or history reconciliation as the reason. Deductions are never doubled. “Fake” means credit excluded by staff review or self-invites, not proven fraud. Bonus is currently zero. Rejoins retain the original referral owner without creating another referral invite count.

Leaderboards sort by total invites, then by the earliest time a member most recently reached that total. Dropping below a total and later returning to it gives a new tie-break date.

Risk review starts at 30/100. Account age contributes 15 points below 24 hours or 10 points below the configured young-account age (seven days by default). Three joins by the same account within an hour contribute 10 points. Age or repeated joins alone do not hold referral credit. Suspicious bursts require 10 joins in 60 seconds with at least 60% young accounts by default. One inviter is also flagged for staff when 3 young-account referrals within 24 hours, 5 within 7 days or 10 within 30 days have no staff decision and young accounts are at least 60% of that inviter's referrals in the same period, or when 3 accounts they referred within 30 days were created within 24 hours of each other (defaults). These flags do not hold referral credit, and inviters marked as trusted in `/invites config` are not checked for them. Discord spam flags, names blocked by AutoMod, creation clusters and rapid departures also inform risk; avatars and similar names are weaker evidence.
No automatic punishment occurs. Approval does not establish an unknown inviter or bypass Discord membership screening. Correcting an inviter does not approve unresolved risk findings.
Change detection thresholds with `/invites config`.

**Risk detection** in `/invites config` turns these checks on or off; it is on by default. While it is off, join bursts, risky joins, inviter patterns and rapid departures are not checked, risk scores do not hold referral credit, and no new risk cases or alerts are created. Invite counting, inviter confirmations and cases opened earlier continue. Turning it back on checks every recorded join again.

Cases that need a staff decision go to `logChannelID` and mention `ownerID`; updates edit the existing message without repeated pings. Each alert's **Review** button opens that case in the review panel and keeps working after restarts. Once staff approve, exclude or correct a case, its alert shows the decision and reason and the button is turned off; the case remains under **All cases** in `/invites review`. Unknown inviters are recorded as information notices under **All cases** in `/invites review` without a log-channel message; they are not open reviews and do not count as fake. Restarts or connection gaps can prevent a reliable invite match; already confirmed inviters remain saved. An unknown original inviter cannot receive referral credit unless staff correct the record using independent evidence. `/invites review` shows whether credit counts, why it is held, and the next step.

Discord provides no invite code in join events. Usage comparisons can remain ambiguous. When a link disappears during a join, the bot checks the audit log: a link that ran out of uses is credited to its owner, and a manually deleted link counts only the uses its audit entry records. Staff confirm the possible inviter only when the audit log cannot be read or the link's channel was deleted. Joins still waiting for that confirmation are checked against the audit log again while Discord keeps it (45 days); staff decisions are never replaced.

## Runtime files and backups

Stop the old bot instance before moving hosts. Back up MySQL and preserve the feature state below, particularly pending updates that have not reached the database.

| Path under `data/` | Purpose |
| --- | --- |
| `bot_state.json` | Copy of the `cc_bot_state` table, which the bot creates itself: the last time online, open catch-ups, running voice sessions and unfinished jobs. |
| `message_drafts/` | Open `/send_message` and Edit Bot Embed drafts with their uploaded files, for up to 30 days. They continue only on the host that holds them. |
| `dungeon_runs.json` | Dungeon recovery state. |
| `pvp_king_data.json`, `pvp_king_silver_data.json` | Gold and Silver PvP King recovery state. |
| `pvp_challenge_text.json` | Crown Control themed texts already shown (shared by Gold and Silver), plus each server's next text category and recent emoji. Holds no pending work; if it is lost, a new rotation starts. |
| `cc_tag_welcomes.json` | When each member last received the public "New Crow Control Representative" message, so it is posted at most once per member every 30 days. Holds no pending work; if it is lost, members who re-equip the CC Server Tag may be welcomed again. |
| `color_roles.json` | Saved IDs for on-demand preset color roles and each member's personal color role. |
| `embed_message_groups.json` | Message IDs of multi-part embeds and attached application image batches so deleting one removes its remaining parts. Holds no pending work; if it is lost, older multi-part posts must be deleted part by part. |
| `giveaways.json` | Giveaway metadata, entries, draw history and pending updates. |
| `xp_pending.json` | Pending XP/activity operations and saved special-track settings. |
| `guild_settings.json` | Guild settings recovery mirror. |
| `notifications.json` | Subscription settings and recovery state. |
| `guild_applications.json` | Forum scan checkpoint, application records and pending delivery state. |
| `tba_forum_shops.json` | Forum shop recovery checkpoints. |
| `translation.json` | Translation rules, usage counters, learned languages, the phrase cache and pending database writes. |
| `forum_auctions.json` | Pending auction database operations and any outage snapshot; full auction state when using JSON-only storage. Do not switch a healthy MySQL journal to JSON-only mode without first exporting a full snapshot. |
| `invites.json` | Pending invite writes, cleared after confirmed MySQL synchronization; all invite data in JSON mode. |
| `scout-autocomplete-cache.json`, `scout-autocomplete-silver-cache.json` | Gold and Silver search indexes, rebuildable from the database. |
| `tesseract-cache/` | Reusable OCR language data. |
| `logs/cc-YYYY-MM.log` | Runtime diagnostic output. |

Runtime state files are ignored by Git; bundled reference data under `data/` is tracked. Avoid editing state files while the bot is running.

## Runtime logs

Standard output, errors and full stack traces are appended to UTF-8 monthly files. Log entries use UTC timestamps. Monthly filename rollover follows `botTimezone`.

Maintenance runs at startup, at monthly rollover and every hour. It removes only completed monthly files, oldest first, and always keeps the active file.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `BOT_LOG_PATH` | `data/logs/cc.log` | Base filename; `-YYYY-MM` is inserted before the extension. |
| `BOT_LOG_RETENTION_MONTHS` | `12` | Maximum retained monthly files, including the active file. |
| `BOT_LOG_MAX_TOTAL_MIB` | `100` | Matching log storage cap; `0` disables the cap. |
| `BOT_LOG_MIN_FREE_MIB` | `100` | Low-free-space cleanup trigger; `0` disables it. |
| `BOT_LOG_CLEANUP_TARGET_FREE_MIB` | `150` | Cleanup target, never lower than the trigger threshold. |

Invalid values use defaults.

## Discord diagnostic alerts

Bot warnings and errors use the existing `logChannelID` and mention `ownerID`. Confirmed recovery replies to the original alert without another mention. An outage that ends before its alert could be posted, for example while Discord was unreachable, is reported once as a recovery without a mention.
Console and monthly logs record failures immediately; Discord waits for persistent service outages, and outages that recover sooner send nothing:

| Problem | Discord alert timing |
| --- | --- |
| JSON save failures, corrupted data, unexpected errors, failed background jobs | Immediately |
| Memory pressure | After 1 minute |
| Command registration, unavailable container memory accounting | After 5 minutes |
| Giveaway winner announcements still waiting for delivery | After 10 minutes |
| MySQL outages and feature storage fallbacks (one alert for all of them); Discord connection problems: Gateway disconnection, REST warmup and CC tag verification (one alert) | After 15 minutes |
| PRO forum outages: auction, application and shop scans (one alert) | After 30 minutes |

Memory monitoring logs pressure, recovery and changes in container accounting, plus a memory summary 15 minutes after start and every 6 hours in the console and monthly log only. Warning and critical thresholds are 80% and 90%; recovery is below 75%.

Alerts contain fixed summaries rather than raw exceptions, credentials, SQL or payment details. Incident tracking resets when the process restarts; a stopped process cannot send an alert.
After an unexpected error or a failed start, the bot on Linux restarts itself with the same process ID (Node.js 22.15 or later) and reports the error once it is back. It waits longer after each failure, from 1 second up to 15 minutes, and keeps trying until it runs again. The host sees one running server during this time, so stop the server there before starting a copy anywhere else, even when the bot looks offline in Discord. If two copies run at the same time, for example because a deployment started the server while a local copy is running, an alert names the other copy after about two minutes. This needs MySQL.
The remote host itself can also be down, for example because of a DDoS attack or maintenance, and MySQL with it if it runs there. The bot is offline during that time and cannot send an alert. It reconnects and catches up once the host is back; if it stays offline, start the server in the host's panel.
When the host stops the bot, it first finishes the commands, clicks and events that it is already handling, for up to 15 seconds. The next start completes PvP results, challenge answers, giveaways and dungeon runs that were cut off anyway, and open `/send_message` drafts keep working.
After a restart, a long connection loss or an outage on Discord's side, the bot catches up on up to 30 days that Discord did not deliver: XP for messages and the reactions to them, welcomes, server boost thanks, translations of the last 10 messages per channel, giveaway messages, and log messages that list departures and server changes. The console and log files show the missed time span and the result of each catch-up. Voice time during a loss counts only for members who are in the same channel again within an hour; reactions to older messages from that time cannot be recovered.
Routine reconnects, successful operations and normal cleanup remain in console/file logs.

## OCR memory lifecycle

Gold, Silver and guild-application OCR share one queue and one helper process, so only one OCR job runs at a time. The helper starts when a job arrives and exits to release its native memory:

- After 5 minutes without jobs, after 20 completed images, or when a job fails.
- Under memory pressure, which is checked before and after each image.
- At shutdown, once current OCR work finishes, or when the bot process dies.

Memory pressure starts at 85% of the same memory limit the memory alerts use. That limit is capped at 512 MiB, so pressure starts at about 435 MiB at most. Usage comes from container memory accounting when available, otherwise from the bot and helper process memory (RSS). If pressure remains after the helper exits, the next image waits up to 5 seconds. A running job is never interrupted or rejected, and jobs are not delayed without pressure. Recycling limits retained memory but is not a hard cap.

Container memory in the memory logs also counts the helper and file cache, so it can be higher than the bot's own memory use. Memory pressure logs include the OCR queue and helper state.

The helper uses `MALLOC_ARENA_MAX=2` unless the host sets another value. On Linux, the bot also restarts itself once at startup with the same setting (same process ID; Node.js 22.15 or later) to reduce memory fragmentation in the main bot process. No configuration is needed, and a value in `.env` has no effect. If the container still runs out of memory, Linux ends the OCR helper before the bot. See [Sharp's memory guidance](https://sharp.pixelplumbing.com/performance/).

### Revenant screenshots

Revenant runs on a smaller host, and its OCR can fail on large screenshots. When `revenantScoutingChannelID` is set, this bot creates the `pvp_scout_ocr_handoffs` table at startup and checks it every 30 seconds for screenshots Revenant could not read. It reads them through the same OCR queue, one at a time, and Revenant updates its report with the text. Each screenshot gets one status message in the scout log channel, which is edited as it is read, retried (up to three attempts), returned to Revenant or given up; giving up also sends a tagged warning. Start this bot with the table before Revenant relies on it: until it exists, Revenant only logs its failed screenshots. Rows that Revenant applied or that were given up, with a final status message, are deleted 30 days after Revenant applied them; the cleanup runs at most every six hours.

The measurement script runs five 1080p OCR cycles and reports parent and helper memory without contacting Discord or MySQL. It does not download language data, so `data/tesseract-cache/eng.traineddata` must already exist:

```sh
node --expose-gc scripts/measure_ocr_memory.js --isolated
```

Use Linux for representative allocator measurements; Windows only verifies process behavior.
