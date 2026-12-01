# Known limitations

These come from the Google, Telegram and OpenAI APIs or from design choices. They are stated plainly so nothing is over-promised.

## Google Drive

* **Changes are snapshots, not diffs.** The Changes API says *that* a file changed and returns its *current* metadata. The operation (created, renamed, moved, …) is inferred by comparing with the snapshot stored in PostgreSQL.
* **Intermediate edits are not visible.** Polling happens every minute. Several edits to the same file between two polls arrive as one change. For example, a file renamed twice is reported as one rename from the first name to the last.
* **Google Docs/Sheets/Slides edits.** These files have no checksum. A newer `modifiedTime` with no other detected change is reported as "modified". Live editing produces many changes, so repeated "modified" events for the same file within `drive.modify_cooldown_minutes` (default 10) are stored but not notified. Only the first one in the window sends a message. All of them count in the daily summary.
* **Who changed it.** `lastModifyingUser` is shown when Google provides it. Google does not report who renamed, moved or shared a file.
* **Sharing and permissions.** Detected by comparing `permissionIds` (and the `shared` flag) between snapshots. For files owned by someone else, Google often hides permissions, so only "became shared" can be detected. Whom it was shared with is not reported, because that requires the broader `drive.readonly`-level permission APIs.
* **Trash vs. permanent delete.** Moving to trash is detected ("نقل إلى سلة المهملات"). A permanent delete (or losing access) arrives as `removed: true` with no metadata. The notification uses the last stored snapshot (name, type, folder), and the link may no longer work.
* **Files that existed before setup** are stored silently during initial sync. A rename or move of such a file is still detected correctly because a snapshot exists.
* **Shared drives (Team Drives)** are not monitored in this version. The spec covers "My Drive and all accessible folders". Files shared with you that appear in your Drive are included.
* **Folder paths** come from stored folder snapshots. A parent folder you cannot see (shared from another account) shows as "غير معروف".
* **Bulk changes.** When more than `drive.burst_threshold` (default 15) events are pending at once, one aggregated message is sent instead of many. Each event is still recorded, viewable via `/drive`, and counted in the daily summary.

## Gmail

* **History retention.** Gmail keeps history for a limited time (typically about a week). After a longer outage the History API returns 404. The system then falls back to `messages.list` since the last successful run, and dedupe prevents repeats. Mail deleted during the outage cannot be recovered.
* **"Incoming"** means everything except drafts, chats, mail you sent (unless it is also in INBOX), spam and trash. Spam and trash can be enabled in `system_config.gmail`.
* **Charsets.** UTF-8 and common legacy Arabic encodings (windows-1256, ISO-8859-6) are decoded. Rare encodings fall back to UTF-8.
* **Attachments** are listed by name, type and size only. They are never downloaded, opened or executed.
* **Gmail link** opens `https://mail.google.com/mail/u/0/#all/<id>`. If the browser is signed into several Google accounts, set `system_config.gmail.account_index`.

## AI summaries

* The summary is produced by an external model (OpenAI). The prompt forbids invented facts, the output is schema-validated, and malformed fields are dropped. Even so, any language model can misread an email. The notification always links to the original.
* **Privacy.** With AI enabled, the email text (truncated to `ai.max_input_chars`) and attachment *names* are sent to OpenAI. Set `AI_ENABLED=false` to never send email content. Notifications then contain only Gmail's short snippet.
* "Important" means the model marked the email `high` or found an explicit request for a reply.

## Telegram

* One owner only, private chat only. Group chats are refused.
* Webhook mode needs a public HTTPS domain. Without it the bot cannot receive commands, but notifications are still sent.
* A message is limited to 4096 characters. Long content is truncated on a line boundary.

## Operations

* n8n runs Code nodes with its **internal** task runner. n8n 3.4.1 marks internal mode as deprecated in favour of a separate runner container. It works in 3.4.1, which is pinned here. Switching to external runners is recommended before upgrading n8n.
* n8n 3.4.1 lists PostgreSQL 17+ as supported, so the stack uses PostgreSQL 17.
* Execution data for successful runs of the Gmail/Drive/AI/Dispatcher/Commands workflows is not saved, so email content does not stay in n8n's execution log. Failed executions are kept for 7 days for debugging and can include email content.
