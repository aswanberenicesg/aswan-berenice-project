# Troubleshooting

Start with:
```bash
docker compose ps
docker compose logs --tail 100 n8n
scripts/aswan-ctl.sh status
```
and `/status` in Telegram.

| Symptom | Likely cause | Fix |
|---|---|---|
| `migrate` or `n8n-bootstrap` exited with an error | Missing or invalid value in `.env` | `docker compose logs migrate n8n-bootstrap`. The message names the variable. |
| Telegram alert "انتهت صلاحية تفويض Google" | Token revoked, password changed, or app in *Testing* (7-day token expiry) | n8n → Credentials → Aswan Google OAuth2 → *Sign in with Google*. Publish the Google app ([google-oauth.md § Testing vs Production](google-oauth.md#testing-vs-production)). Queued work resumes automatically. |
| No notifications at all, and `/status` does not answer | `TELEGRAM_BOT_TOKEN` wrong, or the webhook is unreachable | `curl https://api.telegram.org/bot<TOKEN>/getMe`, `…/getWebhookInfo` (check `last_error_message`). The domain must serve valid HTTPS. |
| Bot replies "غير مصرح" to you | `TELEGRAM_OWNER_ID` not set or wrong | Use the id the bot shows. `scripts/aswan-ctl.sh set-owner <id>`. |
| `migrate` exits with "AI_ENABLED=true and AI_PROVIDER=… but …_API_KEY is empty" | AI switched on without the selected provider's key | Set that key, or set `AI_ENABLED=false` (the default). Then `docker compose up -d`. |
| `migrate` exits with `AI_PROVIDER must be "gemini" or "openai"` | Typo in `AI_PROVIDER` | Use `gemini` or `openai`. |
| Notifications show "مقتطف من الرسالة" instead of a summary | AI is off (the default) | Expected. To enable, read [privacy.md](privacy.md), then follow [ai-providers.md](ai-providers.md). |
| Notifications show "الملخص الذكي غير متاح" | Selected provider failed: key invalid, no billing or quota, rate limit, model not available, or outage | The stored `ai_error` (for example `gemini:quota`) names the cause. See [ai-providers.md § Troubleshooting](ai-providers.md#troubleshooting). The other provider is never used automatically. |
| `/status` shows Gmail or Drive red | API error. See "آخر خطأ" on the status line. | `docker compose logs n8n`, and the n8n editor → Executions (failed runs are kept for 7 days). |
| Drive sends one "تحديثات متعددة" message | Many changes at once (more than the burst threshold) | Expected. Use `/drive` for details, or raise `drive.burst_threshold`. |
| Repeated edits to a Google Doc notify only once | 10-minute cooldown | Expected ([limitations.md](limitations.md)). Adjust `drive.modify_cooldown_minutes`. |
| Daily summary did not arrive | Disabled, wrong time, or Telegram failure | `SELECT aswan.get_config()->'daily_summary'`. Check `notification_deliveries` for `daily:<date>`. |
| Workflows were edited in the n8n UI and the changes disappeared after an update | Bootstrap re-imports changed workflow files | Make changes in `src/` + `scripts/build-workflows.js`, or set `ASWAN_WORKFLOW_IMPORT=never`. |
| n8n log: "Python 3 is missing" | Harmless. Only the JavaScript runner is used. | None. |
| n8n log: "ENOTFOUND api.n8n.io" | n8n trying to reach its template/news services | Harmless. Templates and version notifications are disabled. |
| `Cannot publish workflow … references workflow … which is not published` | Workflows imported in the wrong order by hand | Re-run `docker compose up -d n8n-bootstrap` with `ASWAN_WORKFLOW_IMPORT=always`. |
| Certificate errors | DNS not pointing to the VPS yet, or ports 80/443 blocked | `docker compose logs caddy`. Fix DNS or the firewall. Caddy retries automatically. |

## Inspecting the database

```bash
scripts/aswan-ctl.sh psql
-- latest emails
SELECT message_id, status, subject, attempts, last_error FROM aswan.gmail_messages ORDER BY created_at DESC LIMIT 20;
-- latest drive events
SELECT id, operation, file_name, status FROM aswan.drive_events ORDER BY id DESC LIMIT 20;
-- failed telegram messages
SELECT dedupe_key, attempts, last_error FROM aswan.notification_deliveries WHERE status = 'failed';
-- recent errors
SELECT created_at, workflow_name, node_name, message FROM aswan.workflow_errors ORDER BY id DESC LIMIT 20;
```
