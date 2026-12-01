# Test report

Date: 2026-12-01 (updated after the PR #1 review). Environment: Linux container, Node.js 22, Docker, n8n 3.4.1 (`n8nio/n8n:3.4.1`), PostgreSQL 17.12.

**Summary.** All logic, database code and workflows were tested, including the full stack running in real n8n. **No real Google, OpenAI or Telegram API calls were made.** No real credentials were available or used, and none were invented. Those integrations were exercised against a local mock that implements their request and response shapes. The mock shows that the workflows behave correctly given those shapes. It does not prove that the live services accept the requests.

## 1. Results

| Suite | Command | What runs | Result |
|---|---|---|---|
| Unit | `npm run test:unit` | `src/` business logic (Gmail parsing, history, Drive classification, AI request/validation/fallback, **AI opt-in gate and default-off**, Arabic formatting, Telegram routing and views, error explanation and redaction, `migrate.sh` refusing AI without a key, **secret-scanner regression tests**) | **81 / 81 passed** |
| Workflow checks | `npm run test:workflows` | The 8 generated n8n exports: structure, node types and versions, connections, credential references by id only, no secrets, error workflow wiring, bundled code compiles and runs, **only workflow 03 reaches OpenAI and only behind the AI gate**, **Drive scope (no folder filter, Shared Drives excluded)** | **38 / 38 passed** |
| Database | `npm run test:db` | Migrations and stored functions against a real PostgreSQL 17, as the least-privilege `aswan_app` role, including AI default off and 12-level nested folder paths | **15 / 15 passed** |
| End-to-end | `npm run test:e2e` | Full Docker Compose stack: real PostgreSQL, migrations, bootstrap, real n8n 3.4.1 running all 8 published workflows. Google, OpenAI and Telegram are replaced by `tests/e2e/mock-server.js`. | **14 / 14 passed** |
| Secret scan | `npm run scan:secrets` | Every tracked file and every blob in the full Git history (all refs, including deleted files and binary `.pyc` files), plus commit messages, against 14 rules (Telegram tokens also inside `bot<token>` URLs) for Telegram, OpenAI, Google OAuth, private keys, GitHub, AWS, Slack, bcrypt, database URLs and this project's secret variables | **No secrets found** |

`npm run check:workflows` confirms the committed workflow JSON matches `scripts/build-workflows.js`.

## 2. End-to-end scenarios

| # | Scenario | Result |
|---|---|---|
| 1 | Bootstrap imports 4 credentials and 8 workflows. n8n's own database shows **all 8 active with a published version**. Telegram webhook registered with a secret token (16+ chars) for `message` and `callback_query` | Passed |
| 2 | Initial synchronization: Gmail and Drive baselined, no notifications for existing mail or files | Passed |
| 3 | New emails (English plain text, Arabic HTML, attachments with Arabic filenames, very long body, owner-sent mail, duplicated history entry) notified exactly once, in order, in the spec format | Passed |
| 4 | Re-running Gmail monitoring sends no duplicates | Passed |
| 5 | OpenAI failure: notification still sent with "summary unavailable" and a short snippet |
| 5b | **AI disabled: the OpenAI endpoint receives zero requests**, the notification shows only Gmail's snippet, the body is not forwarded, `ai_status = disabled` | Passed | Passed |
| 6 | Drive: create, modify Doc and Sheet, rename, move, share, trash, delete, new folder, with Arabic labels and folder paths | Passed |
| 7 | Bot commands `/start /status /today /gmail /drive /help` and the Details button | Passed |
| 8 | Unauthorized user receives no private data, refusals are rate-limited. Webhook calls **without** the secret token and **with a wrong** secret token are rejected by n8n 3.4.1's Telegram Trigger and trigger no reply. Genuine calls with the registered token are accepted (used by every command test). | Passed |
| 9 | Daily summary sent once, with statistics (6 new emails) and AI-extracted actions | Passed |
| 10 | Telegram send failure: notification kept and retried, not lost | Passed |
| 11 | Restart of n8n and PostgreSQL: no lost state, no re-sends | Passed |
| 12 | Expired Gmail `historyId`: falls back to time-based backfill, no duplicates | Passed |
| 13 | Revoked Google access (403 insufficient scopes): Arabic owner alert via the error workflow, no token in the alert | Passed |

## 3. Changes after the PR #1 review

* **AI is opt-in.** Default `AI_ENABLED=false` in `.env.example`, `docker-compose.yml` and the database seed. Only an explicit `true` enables it. `migrate` refuses `AI_ENABLED=true` without an OpenAI key. With AI off, workflow 03 builds no request and carries only Gmail's snippet. Disclosure added to README and [docs/privacy.md](../docs/privacy.md).
* **Secret scan** added (`scripts/secret-scan.js`, `npm run scan:secrets`) and run in CI with full history. Findings print only rule, file and a masked preview. No history was rewritten.
  * **Exceptions are exact.** Each allowed value is a fixed string, allowed only in the file(s) named for it: `.env.example` placeholders, two documentation examples, the disposable CI database passwords, the e2e fake credentials and two redaction-test fixtures. The only patterns are pure references anchored to the whole value (`${VAR}`, `${VAR:-}`, `${{ secrets.NAME }}`, `$(rand)`, `${VAR:?set`). There are no substring exceptions. The earlier `/E2E|e2e|NOT_REAL|not-real|xxxx/` and prefix exceptions were removed after review. The scan warns if an exception no longer matches anything.
  * **Regression tests** (`tests/unit/secret-scan.test.js`, 7 tests) generate random secrets at run time containing `e2e`, `E2E`, `xxxx`, `NOT_REAL`, `not-real`, `abcdefghijklmnop`, `ci-password`, `placeholder`, `example`, `redacted`, `GENERATE_ME` and `test`, in every rule shape, and assert all are detected (also in `.env.example`). They also check that values that only start like a fixture are reported, that a fixture value in another file is reported, that a reference embedding a value (`${KEY:-<secret>}`) is reported, that Telegram tokens inside `bot<token>` URLs are found, that output is masked, and that a secret committed and then deleted is found in history by a full run.
  * The tightened rule for Telegram tokens closed a gap: tokens directly after `bot` in API URLs were previously missed. The rescan with the stricter rules is still clean.
* **Drive scope** documented (all of My Drive at every depth, Shared Drives not monitored) and locked by tests.
* **Activation checks** strengthened in e2e test 1 and test 8, and an 8-step activation verification added to [deployment.md](../docs/deployment.md#6-activation-verification).
* **OAuth Testing vs Production** documented in [google-oauth.md](../docs/google-oauth.md#testing-vs-production).

## 4. Problems found and fixed during testing

* PostgreSQL 16 is not supported by n8n 3.4.1. Moved to PostgreSQL 17.
* Credential import failed before n8n's first start ("No active encryption key found"). Fixed in the bootstrap environment.
* Sub-workflows must be published before the workflows that call them. Bootstrap publishes in dependency order.
* n8n tried to listen on IPv6 only. `N8N_LISTEN_ADDRESS=0.0.0.0` is set.
* Gmail queue items were claimed out of order. Fixed in `gmail_enqueue` and `gmail_claim`.
* Error-alert throttling counted one occurrence too few. Fixed in `log_error`.
* Telegram commands with digits in the id (`/g_18c…`) were not recognised. Fixed in the router.
* Revoked-scope responses from Google were classified as "unknown". They now produce the Google re-authorisation alert.

## 5. Not tested

These need real accounts, a real server or more time, and **have not been verified**:

* **Google OAuth sign-in** (consent screen, redirect URI, token storage) and **real Gmail and Drive API calls**, including real pagination, real `historyId` expiry and real Drive change tokens.
* **OAuth token refresh.** When Google returns 401, n8n refreshes the token at `oauth2.googleapis.com`. The test environment cannot reach that endpoint, so this path was not exercised. Revoked access was tested with Google's 403 "insufficient scopes" response instead.
* **Real OpenAI calls**, including whether `OPENAI_MODEL` is available on your account and the quality of the Arabic summaries.
* **Real Telegram delivery** and the webhook over public HTTPS. Secret-token validation was verified against the real n8n 3.4.1 Telegram Trigger, but with the mock standing in for Telegram's servers. That Telegram itself sends the header is Telegram's documented behaviour and is checked live by activation step 4.
* **Real Google Drive scope behaviour**: that real `changes.list` returns nested-folder changes and omits Shared Drive files is per Google's API documentation and the request parameters (locked by tests), not observed against a real account.
* **The Google consent-screen rules** (7-day Testing expiry, unverified-app warning) are described from Google's documentation and can change. They were not observed in this environment.
* **Caddy and Let's Encrypt** certificate issuance, and basic auth in front of the editor on a real domain.
* **`scripts/backup.sh` and `scripts/restore.sh`** on a real server.
* **The secret scan covers this repository's Git history as cloned here** (2 commits, all refs). Forks, other clones or CI logs outside the repository were not examined.
* **Reboot behaviour** of a real VPS.
* **Workflow 06's 5-minute health check** over a long period, and the 21:00 schedule on its real timer (the e2e test triggers the daily summary directly).

Steps 10 and 11 of the [activation checklist](../README.md#activation-checklist) covers live verification once credentials are in place.
