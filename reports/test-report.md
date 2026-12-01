# Test report

Date: 2026-12-01. Environment: Linux container, Node.js 22, Docker, n8n 3.4.1 (`n8nio/n8n:3.4.1`), PostgreSQL 17.12.

**Summary.** All logic, database code and workflows were tested, including the full stack running in real n8n. **No real Google, OpenAI or Telegram API calls were made.** No real credentials were available or used, and none were invented. Those integrations were exercised against a local mock that implements their request and response shapes. The mock shows that the workflows behave correctly given those shapes. It does not prove that the live services accept the requests.

## 1. Results

| Suite | Command | What runs | Result |
|---|---|---|---|
| Unit | `npm run test:unit` | `src/` business logic (Gmail parsing, history, Drive classification, AI request/validation/fallback, Arabic formatting, Telegram routing and views, error explanation and redaction) | **68 / 68 passed** |
| Workflow checks | `npm run test:workflows` | The 8 generated n8n exports: structure, node types and versions, connections, credential references by id only, no secrets, error workflow wiring, bundled code compiles and runs | **35 / 35 passed** |
| Database | `npm run test:db` | Migrations and stored functions against a real PostgreSQL 17, as the least-privilege `aswan_app` role | **15 / 15 passed** |
| End-to-end | `npm run test:e2e` | Full Docker Compose stack: real PostgreSQL, migrations, bootstrap, real n8n 3.4.1 running all 8 published workflows. Google, OpenAI and Telegram are replaced by `tests/e2e/mock-server.js`. | **13 / 13 passed** |

`npm run check:workflows` confirms the committed workflow JSON matches `scripts/build-workflows.js`.

## 2. End-to-end scenarios

| # | Scenario | Result |
|---|---|---|
| 1 | Bootstrap imports 4 credentials and 8 workflows, publishes all 8 in dependency order, Telegram webhook registered with a secret token | Passed |
| 2 | Initial synchronization: Gmail and Drive baselined, no notifications for existing mail or files | Passed |
| 3 | New emails (English plain text, Arabic HTML, attachments with Arabic filenames, very long body, owner-sent mail, duplicated history entry) notified exactly once, in order, in the spec format | Passed |
| 4 | Re-running Gmail monitoring sends no duplicates | Passed |
| 5 | OpenAI failure: notification still sent with "summary unavailable" and a short snippet | Passed |
| 6 | Drive: create, modify Doc and Sheet, rename, move, share, trash, delete, new folder, with Arabic labels and folder paths | Passed |
| 7 | Bot commands `/start /status /today /gmail /drive /help` and the Details button | Passed |
| 8 | Unauthorized user receives no private data, refusals are rate-limited, webhook calls without the secret token are rejected | Passed |
| 9 | Daily summary sent once, with statistics and AI-extracted actions | Passed |
| 10 | Telegram send failure: notification kept and retried, not lost | Passed |
| 11 | Restart of n8n and PostgreSQL: no lost state, no re-sends | Passed |
| 12 | Expired Gmail `historyId`: falls back to time-based backfill, no duplicates | Passed |
| 13 | Revoked Google access (403 insufficient scopes): Arabic owner alert via the error workflow, no token in the alert | Passed |

## 3. Problems found and fixed during testing

* PostgreSQL 16 is not supported by n8n 3.4.1. Moved to PostgreSQL 17.
* Credential import failed before n8n's first start ("No active encryption key found"). Fixed in the bootstrap environment.
* Sub-workflows must be published before the workflows that call them. Bootstrap publishes in dependency order.
* n8n tried to listen on IPv6 only. `N8N_LISTEN_ADDRESS=0.0.0.0` is set.
* Gmail queue items were claimed out of order. Fixed in `gmail_enqueue` and `gmail_claim`.
* Error-alert throttling counted one occurrence too few. Fixed in `log_error`.
* Telegram commands with digits in the id (`/g_18c…`) were not recognised. Fixed in the router.
* Revoked-scope responses from Google were classified as "unknown". They now produce the Google re-authorisation alert.

## 4. Not tested

These need real accounts, a real server or more time, and **have not been verified**:

* **Google OAuth sign-in** (consent screen, redirect URI, token storage) and **real Gmail and Drive API calls**, including real pagination, real `historyId` expiry and real Drive change tokens.
* **OAuth token refresh.** When Google returns 401, n8n refreshes the token at `oauth2.googleapis.com`. The test environment cannot reach that endpoint, so this path was not exercised. Revoked access was tested with Google's 403 "insufficient scopes" response instead.
* **Real OpenAI calls**, including whether `OPENAI_MODEL` is available on your account and the quality of the Arabic summaries.
* **Real Telegram delivery** and the webhook over public HTTPS.
* **Caddy and Let's Encrypt** certificate issuance, and basic auth in front of the editor on a real domain.
* **`scripts/backup.sh` and `scripts/restore.sh`** on a real server.
* **Reboot behaviour** of a real VPS.
* **Workflow 06's 5-minute health check** over a long period, and the 21:00 schedule on its real timer (the e2e test triggers the daily summary directly).

Step 10 of the [activation checklist](../README.md#activation-checklist) covers live verification once credentials are in place.
