# Known limitations

These come from the Google, Telegram and AI provider (Gemini or OpenAI) APIs or from design choices. They are stated plainly so nothing is over-promised.

## Google Drive

### What is covered

* **All of My Drive, at every depth.** The change feed (`changes.list`) is account-wide, not folder-based, and the initial snapshot (`files.list`, `corpora=user`) has no folder filter. Every folder and nested sub-folder in My Drive is therefore included automatically, including folders created later. There is no per-folder include or exclude list. Folder paths are built from stored snapshots and are tested to 12+ levels; path display climbs at most 30 levels.
* **Files shared with you** (owned by someone else) are included when they appear in your Drive or "Shared with me" (`restrictToMyDrive=false`).
* **Shared Drives (Team Drives) are NOT monitored.** Requests use `includeItemsFromAllDrives=false`, so files that live in a Shared Drive never produce notifications, even if you are a member. A test (`tests/workflows/workflows.test.js` "Drive scope") fails if this changes. Monitoring Shared Drives would need one change feed per drive (`driveId`) and is not implemented.
* **Not covered:** the hidden Application Data folder, Google Photos, and other accounts.

### Behaviour

* **Changes are snapshots, not diffs.** The Changes API says *that* a file changed and returns its *current* metadata. The operation (created, renamed, moved, …) is inferred by comparing with the snapshot stored in PostgreSQL.
* **Intermediate edits are not visible.** Polling happens every minute. Several edits to the same file between two polls arrive as one change. For example, a file renamed twice is reported as one rename from the first name to the last.
* **Google Docs/Sheets/Slides edits.** These files have no checksum. A newer `modifiedTime` with no other detected change is reported as "modified". Live editing produces many changes, so repeated "modified" events for the same file within `drive.modify_cooldown_minutes` (default 10) are stored but not notified. Only the first one in the window sends a message. All of them count in the daily summary.
* **Who changed it.** `lastModifyingUser` is shown when Google provides it. Google does not report who renamed, moved or shared a file.
* **Sharing and permissions.** Detected by comparing `permissionIds` (and the `shared` flag) between snapshots. For files owned by someone else, Google often hides permissions, so only "became shared" can be detected. Whom it was shared with is not reported, because that requires the broader `drive.readonly`-level permission APIs.
* **Trash vs. permanent delete.** Moving to trash is detected ("نقل إلى سلة المهملات"). A permanent delete (or losing access) arrives as `removed: true` with no metadata. The notification uses the last stored snapshot (name, type, folder), and the link may no longer work.
* **Files that existed before setup** are stored silently during initial sync. A rename or move of such a file is still detected correctly because a snapshot exists.
* **Folder paths** come from stored folder snapshots. When a parent folder is not visible to you (for example a file shared from another account), the path shows only the folders you can see. If none are visible, the folder shows as "غير معروف".
* **Bulk changes.** When more than `drive.burst_threshold` (default 15) events are pending at once, one aggregated message is sent instead of many. Each event is still recorded, viewable via `/drive`, and counted in the daily summary.

## Gmail

* **History retention.** Gmail keeps history for a limited time (typically about a week). After a longer outage the History API returns 404. The system then falls back to `messages.list` since the last successful run, and dedupe prevents repeats. Mail deleted during the outage cannot be recovered.
* **"Incoming"** means everything except drafts, chats, mail you sent (unless it is also in INBOX), spam and trash. Spam and trash can be enabled in `system_config.gmail`.
* **Charsets.** UTF-8 and common legacy Arabic encodings (windows-1256, ISO-8859-6) are decoded. Rare encodings fall back to UTF-8.
* **Attachments** are listed by name, type and size only. They are never downloaded, opened or executed.
* **Gmail link** opens `https://mail.google.com/mail/u/0/#all/<id>`. If the browser is signed into several Google accounts, set `system_config.gmail.account_index`.

## AI summaries

* The summary is produced by an external model (Google Gemini or OpenAI, whichever you select). The prompt forbids invented facts, the output is schema-validated, and malformed fields are dropped. Even so, any language model can misread an email. The notification always links to the original.
* **Off by default.** With `AI_ENABLED=false` (default) nothing is sent to any AI provider and notifications show Gmail's short snippet. With AI enabled, the sender, subject, date, attachment *names* and the email text (at most 12,000 characters) are sent to the selected provider for every incoming email. See [privacy.md](privacy.md).
* **One provider at a time, no fallback.** If the selected provider is down or out of quota, emails keep the snippet until it recovers; they are not summarized later.
* Gemini model prices: `gemini-3.5-flash-lite` had no price listed on Google's pricing page when checked (2026-12-01). Check your billing console.
* "Important" means the model marked the email `high` or found an explicit request for a reply.

## Telegram

* One owner only, private chat only. Group chats are refused.
* Webhook mode needs a public HTTPS domain. Without it the bot cannot receive commands, but notifications are still sent.
* A message is limited to 4096 characters. Long content is truncated on a line boundary.

## Operations

* n8n runs Code nodes with its **internal** task runner. n8n 3.4.1 marks internal mode as deprecated in favour of a separate runner container. It works in 3.4.1, which is pinned here. Switching to external runners is recommended before upgrading n8n.
* n8n 3.4.1 lists PostgreSQL 17+ as supported, so the stack uses PostgreSQL 17.
* Execution data for successful runs of the Gmail/Drive/AI/Dispatcher/Commands workflows is not saved, so email content does not stay in n8n's execution log. Failed executions are kept for 7 days for debugging and can include email content.
