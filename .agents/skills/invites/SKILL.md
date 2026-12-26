---
name: invites
description: Architecture, invariants and tests for invite tracking in features/invites/ (join attribution, referral counts, risk detection and its on/off switch, staff alerts, the /invites review and config panels, live leaderboards, the invite store and its MySQL tables). Use when reading, changing or debugging /invites, invite alerts, live leaderboards, events/invites.js or the cc_invite_* tables.
---

# Invite tracking

Invite tracking credits each new member to the invite link that was used, flags suspicious joins for staff and keeps referral totals, rankings and up to three live leaderboards. It is a port of PokéLink's invite tracker: the stored state document keeps PokéLink's snake_case keys and value formats (`member_id`, `joined_at`, `pending_mysql`), so keep new keys in that style. Operator guidance is in the "Invite tracking" section of `docs/operations.md`.

Discord IDs are digit strings everywhere, compared with `BigInt` (`compareIds`) when order matters. Stored instants are ISO 8601 UTC strings from `toISOString()`; `dates.js` reads them strictly (`parseIsoMs`), treats text without an offset as UTC and accepts years 1 to 9999 only. Join IDs are `j<member ID>-<join time in microseconds>`, so two joins of one member at the same millisecond are one join.

## Module map

| File | Responsibility |
| --- | --- |
| `index.js` | `createInviteFeature({ client, db, config, filePath, storageMode, consoleObject })` returns `{ tracker, restore, start, stop }`. `app/createBotApplication.js` passes `data/invites.json` as the recovery file. |
| `tracking.js` | `InviteTracker`: the event queue and `run()` loop, invite-use snapshots and attribution, audit-log checks, risk evaluation and cases, staff reviews, alert delivery, configuration changes with audit entries, and live leaderboards. Exports `inviteSnapshot`, `attributeJoins`, `UNCHANGED` and the timing constants. |
| `store.js` | `InviteStore` (JSON envelope plus MySQL through `MySQLInviteBackend`), `emptyState`, `validateState`, `mergeRecoveredState`, and the runtime `CREATE TABLE` statements. |
| `risk.js` | Settings (`DEFAULT_SETTINGS`, `LIMITS`, `trackerSettings`, `detectionEnabled`), scoring (`individualRisk`, `cohortRisk`, `inviterPattern`, `usernameCluster`), `referralAssessment`, `reviewRevision`, `REVIEW_THRESHOLD` (30). |
| `ranking.js` | `recordCreditChanges` and `leaderboardReachedAt`, the tie-break by the time a total was last reached. |
| `render.js` | Branding constants, counts (`referralCounts`, `allReferralCounts`), status and explanation texts, leaderboard, final standings and rank embeds. |
| `components.js` | Persistent buttons: alert **Review** (`invites:review:<case ID>`) and the live board **Show More** and **Refresh** (`invites:live:show_more`, `invites:live:refresh`). |
| `panels.js` | `inviteAccess` and `allowed`, `PanelSessions`, panel and form custom IDs, `checkOwnedPanel`, `privateReply`, `ENDED_TEXT`. |
| `review.js`, `configPanel.js`, `leaderboards.js` | The `/invites review` panel and alert Review button, the `/invites config` panel with its forms, and private leaderboard pages with Show More copies. |
| `parsing.js` | Start and end times, board descriptions, required roles and exclusion IDs; errors are `InviteError`. Durations come from `utils/durations.js`, shifted back for past times. |
| `dates.js`, `text.js`, `helpers.js`, `errors.js` | Strict UTC dates and Discord timestamps, discord.py-compatible Markdown escaping and clipping, small shared helpers (`AsyncLock`, `withDeadline`, `snowflakeAt`, `messageDeliveryNonce`), and `InviteError` / `ReviewConflict`. |

Wiring: `app/createBotApplication.js` creates the feature and passes `invites` to `commandConfig` and `BotApplication`. `bootstrap()` restores it with `startupStep('invite tracking data', ...)`, `onReady()` starts it and `stopAndExit()` stops it. `commands/invites.js` reads `config.invites.tracker`; `events/invites.js` feeds member, invite, message deletion and shard events to the tracker. `app/interactionRouter.js` sends every `invites:` button, select (string, user and role) and modal to the invites command before the fallback loop.

## Access

`inviteAccess(config)`: everyone in `guildId` may use rank and leaderboard; staff are `leaderRoleID`, `adminRoleID` and `officerRoleID` (`/invites review`, alert Review buttons); Admin commands (`/invites config`, `/invites perm`) need `leaderRoleID` or `adminRoleID`. Every control and form checks the role again, and panel controls also check the panel owner.

## Storage

- MySQL holds the state document in `cc_invite_tracking` (one `state_json` row) and each join in `cc_invite_joins` (`record_json` plus indexed columns). Discord IDs are `VARCHAR(32)`. `DATETIME(6)` values are written as UTC text with `mysqlDatetime` and read back with `DATE_FORMAT`, so neither the process nor the session timezone can shift them. Keep `sql/create_invite_tracking_tables.sql` identical to `INVITE_TABLE_SQL` and `INVITE_JOINS_TABLE_SQL`.
- The JSON envelope is `{ version, state, pending_mysql }`. A save writes the file with `pending_mysql: true` before MySQL and clears the flag only after MySQL confirmed the write; changes that touch only the invite-use snapshot stay in memory. An unreadable file is copied to `.corrupt-*` by `readJsonObject` and `JSON_STORE_CORRUPT` leaves invite tracking unavailable; it is never replaced with empty state.
- `STORAGE_MODE=json` keeps everything in the file; `mysql` requires database settings; `auto` uses MySQL when configured. During an outage `recover()` retries with backoff and logs the `database:invites` status pair in `STATUS_EVENTS`.

## Tracking and risk

- Events queue with `enqueue(kind, payload)` and are applied by `step()` under `lock`. Attribution compares invite-use snapshots taken before and after joins; a link that disappeared is checked in the audit log (needs **View Audit Log**), and joins waiting for staff confirmation are checked again for 45 days. A new gateway session and the return of a server that Discord had withheld (`gatewayReady`) request a fresh baseline; a resumed one (`gatewayResumed`) keeps it. Members who joined after the last saved snapshot without an event get an `unavailable` record (`startup_gap`) that lists the links used meanwhile as `candidates`; staff decide, because unnoticed joins and departures can hide the right link.
- Attribution values: `matched`, `owner_matched` and `staff_corrected` count; `pending`, `unknown`, `ambiguous`, `unavailable`, `inferred` and `owner_unknown` do not until resolved. Rejoins keep the original referral owner.
- `evaluate()` scores joins (`individualRisk`), bursts (`cohortRisk`), rapid departures and inviter patterns, and opens or updates cases in `incidents`. A score of 30 or more holds referral credit until staff decide; inviter patterns never hold credit. An undecided case about rapid departures takes up new joins, also after midnight.
- `detection_enabled` (default true) switches risk detection. While it is false, `evaluate()` skips all scoring, `referralAssessment` ignores score holds, no new cases or alerts are created, existing cases stay open and counting continues. Turning it on re-checks every recorded join. The config panel explains this in its **Risk detection** field.

## Staff alerts

- Only cases that need a decision are posted, in `alertChannelId` (`logChannelID`), mentioning `alertUserId` (`ownerID`) with `allowedMentions` limited to that user. Information-only notices are marked delivered without a message.
- Delivery is durable: `delivery_started` is saved before sending, the message carries a deterministic `nonce` with `enforceNonce`, and `message_id` and `delivered_version` are saved after; an uncertain send is found again in the channel history. Edits never ping and go through a `DiscordEditPacer` (fixed 5.5 s route and 6.5 s same-message delays). `ALERT_RENDER_VERSION` refreshes old layouts gradually, after new alerts; a deleted alert is posted again only when a case that needs review changes. When joins arrive while alerts are sent, `sendAlerts` ends after the current one, so that `step()` compares invite uses in time.
- A decided case shows the decision and reason, and its Review button is turned off.

## Live leaderboards

- `publishLeaderboard`, `updateLeaderboard`, `unregisterLeaderboard`, `refreshLiveBoard`, `refreshLeaderboard` (periodic, under `boardLock`), `checkLeaderboard` and `removeDeletedLeaderboard`. At most `MAX_LIVE_LEADERBOARDS` (3); each board has a `publication_id`, and a board with identical settings in the same channel is reused.
- A board that reaches its end, or is unregistered, is edited to its final standings. Multi-page final standings are kept in `ended_leaderboards` for **Show More**; deleting the message or channel removes the registration or archive. Boards with required roles wait for the member list (`membersLoadedForBoards`) and never finalize while the gateway is suspended.

## Panels

- `PanelSessions` keeps private panels in memory for 15 minutes after their last use (at most 200). Custom IDs are `invites:p:<kind>:<token>:<seq>:<action>` (kinds `r` review, `c` config, `l` leaderboard, `v` preview); each new config screen advances `seq`, so controls of a replaced screen get `ENDED_TEXT`. Review and exclusion forms are `invites:f:<kind>:<token>:<form ID>`; an exclusion form is refused once its screen was replaced, and the settings forms are stateless (`invites:s:<group>:<owner ID>`).
- Review forms send `expectedRevision`; an entry that changed after the form opened raises `ReviewConflict` and nothing is saved.

## Tests

Each suite defines the tracker, guild, channel and member doubles it uses (`trackerFixture`, `member`, `addReferral` and the rest); several suites carry the same doubles, so change a shared one in every suite that has it. `uniqueNow()` keeps join times strictly increasing with the real clock, so never create members or referrals while `Date` is mocked to another time: create them first, as the footer-timestamp and cutoff tests do. Suites: `inviteRisk`, `inviteRanking`, `inviteStore`, `inviteTracking`, `inviteRecovery`, `inviteDelivery` (embeds, alerts, live boards) and `inviteCommands` (command, panels, forms, router and listener).

```sh
node --test "test/invite*.test.js"
```
