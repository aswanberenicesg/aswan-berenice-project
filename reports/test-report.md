# Test report

Date: 2026-12-02 (updated for the Gemini/OpenAI provider change and the scanner review). Environment: Linux container, Node.js 22, Docker, n8n 3.4.1 (`n8nio/n8n:3.4.1`), PostgreSQL 17.12.

**Summary.** All logic, database code and workflows were tested, including the full stack running in real n8n. **No real Google, Gemini, OpenAI or Telegram API calls were made.** No real credentials were available or used, and none were invented. Those integrations were exercised against a local mock that implements their request and response shapes. The mock shows that the workflows behave correctly given those shapes. It does not prove that the live services accept the requests.

## 1. Results

| Suite | Command | What runs | Result |
|---|---|---|---|
| Unit | `npm run test:unit` | `src/` business logic (Gmail parsing, history, Drive classification, **AI provider configuration, Gemini and OpenAI adapters, privacy of both requests, error classification and fallback**, Arabic formatting, Telegram routing and views, error explanation and redaction, `migrate.sh` AI validation, **secret-scanner regression tests for every rule**) | **120 / 120 passed** |
| Workflow checks | `npm run test:workflows` | The 8 generated n8n exports: structure, node types and versions, connections, credential references by id only, no secrets, error workflow wiring, bundled code compiles and runs, **only workflow 03 reaches an AI provider, one HTTP node per provider, each behind the AI gate and its provider check; disabled routes to neither; provider switch needs no workflow change**, **Drive scope (no folder filter, Shared Drives excluded)** | **43 / 43 passed** |
| Database | `npm run test:db` | Migrations and stored functions against a real PostgreSQL 17, as the least-privilege `aswan_app` role, including AI default off, **migration 004 provider defaults** and 12-level nested folder paths | **16 / 16 passed** |
| End-to-end | `npm run test:e2e` | Full Docker Compose stack: real PostgreSQL, migrations, bootstrap, real n8n 3.4.1 running all 8 published workflows. Google, **Gemini**, OpenAI and Telegram are replaced by `tests/e2e/mock-server.js`, which records every request it receives. | **23 / 23 passed** |
| Secret scan | `npm run scan:secrets` | Every tracked file and every blob in the full Git history (all refs, including deleted files and binary `.pyc` files), plus commit messages, against 14 rules (Telegram tokens also inside `bot<token>` URLs) for Telegram, OpenAI, Google API keys (including Gemini `AIza…` keys), Google OAuth, private keys, GitHub, AWS, Slack, bcrypt, database URLs and this project's secret variables | **No secrets found.** Final verified CI scan: **8 commits across 3 refs** (run 46784433723, commit 953a86b) |

`npm run check:workflows` confirms the committed workflow JSON matches `scripts/build-workflows.js`.

## 2. End-to-end scenarios

| # | Scenario | Result |
|---|---|---|
| 1 | Bootstrap imports 5 credentials (Postgres, Google, Telegram, OpenAI, Gemini) and 8 workflows. n8n's own database shows **all 8 active with a published version**. Telegram webhook registered with a secret token (16+ chars) for `message` and `callback_query` | Passed |
| 2 | Initial synchronization: Gmail and Drive baselined, no notifications for existing mail or files | Passed |
| 3 | New emails (English plain text, Arabic HTML, attachments with Arabic filenames, very long body, owner-sent mail, duplicated history entry) notified exactly once, in order, in the spec format | Passed |
| 4 | Re-running Gmail monitoring sends no duplicates | Passed |
| 5 | Gemini failure: notification still sent with "summary unavailable" and a short snippet, **OpenAI not called** | Passed |
| 5b | **AI disabled: the Gemini and OpenAI mocks both receive zero requests**, the notification shows only Gmail's snippet, the body is not forwarded, `ai_status = disabled` | Passed |
| 6 | Drive: create, modify Doc and Sheet, rename, move, share, trash, delete, new folder, with Arabic labels and folder paths | Passed |
| 7 | Bot commands `/start /status /today /gmail /drive /help` and the Details button | Passed |
| 8 | Unauthorized user receives no private data, refusals are rate-limited. Webhook calls **without** the secret token and **with a wrong** secret token are rejected by n8n 3.4.1's Telegram Trigger and trigger no reply. Genuine calls with the registered token are accepted (used by every command test). | Passed |
| 9 | Daily summary sent once, with statistics (6 new emails) and AI-extracted actions | Passed |
| 10 | Telegram send failure: notification kept and retried, not lost | Passed |
| 11 | Restart of n8n and PostgreSQL: no lost state, no re-sends | Passed |
| 12 | Expired Gmail `historyId`: falls back to time-based backfill, no duplicates | Passed |
| 13 | Revoked Google access (403 insufficient scopes): Arabic owner alert via the error workflow, no token in the alert | Passed |
| 14 | **Gemini selected:** one email → exactly one Gemini request to `/v1beta/models/gemini-3.5-flash-lite:generateContent` with the `x-goog-api-key` credential, zero OpenAI requests, Arabic summary stored with `ai_provider = gemini`, one Telegram notification. The recorded body has the attachment name, not its type or content, the text is capped at 12,000 characters, and no fixture secret appears | Passed |
| 15 | **Switch to OpenAI by environment only:** `migrate` re-run with `AI_PROVIDER=openai`; the next email → exactly one OpenAI request (`gpt-6-luna`), zero Gemini requests; n8n workflow ids and version ids unchanged before and after | Passed |
| 16 | **Invalid configuration:** `migrate` refuses `AI_PROVIDER=claude` and `AI_PROVIDER=openai` without its key; stored configuration unchanged | Passed |
| 17–22 | **Gemini failures** (429 rate limit, 429 quota, 400 invalid key, 503, malformed JSON, empty response): 3 attempts for HTTP errors, 1 for a bad response, snippet fallback with `ai_error = gemini:<kind>`, exactly one Telegram notification each, **zero OpenAI requests** | Passed |

## 3. Multi-provider AI (Gemini and OpenAI)

All tests below use mocks. **No real Gemini or OpenAI request was made, and the real integrations are not claimed as tested.**

| Area | Tests | Result |
|---|---|---|
| A. Configuration | Gemini selected; OpenAI selected; invalid provider; invalid model id; missing selected key (also when the other key exists); unselected key absent is fine; disabled by default needs no key; shipped defaults off (`.env.example`, compose, DB seed) — `tests/unit/ai.test.js` "config…" (9), e2e 16 | Passed |
| B. Privacy | Disabled: zero requests to both providers (unit, workflow routing, e2e 5b with recording mocks). Enabled: only the selected provider gets a request (workflow routing for both, e2e 14 and 15). Attachment contents, types and sizes never sent; text capped at 12,000 characters even if configured higher; no secrets from the environment in either request (unit, e2e 14/15 recorded bodies). Workflow 03 saves no execution data. | Passed |
| C. Behaviour | Success for both providers normalized to one schema; malformed fields dropped; invalid structured response, malformed JSON, empty, truncated, Gemini blocked/safety stop and thought parts, OpenAI refusal; HTTP timeout, 429 rate limit, 429 quota, 401/403/400-invalid-key auth, 5xx, network errors classified for both; failures never switch provider; bounded retries (3 tries, 5 s apart, 60 s timeout); one notification per email | Passed |
| D. End-to-end | Gemini mocked (e2e 14, 17–22); OpenAI mocked (e2e 15); AI disabled (5b); provider switching without workflow changes (15) | Passed |

Model ids verified in the official documentation on 2026-12-01: `gemini-3.5-flash-lite` (stable, structured outputs) and `gpt-6-luna` (Chat Completions and Structured Outputs, $0.10 / $0.50 per 1M tokens). See [docs/ai-providers.md](../docs/ai-providers.md).

## 4. Secret scan: history count reconciled

The earlier report said "2 commits" (the local clone when that text was written) while a later scan printed "4 commits". Both were true at different times, and neither was the CI number. The scanner now prints the refs and the commit count it actually walked, and CI prints `git rev-list --all --count` next to it.

* CI checks out with **`fetch-depth: 0`** (`.github/workflows/ci.yml`), and the scanner walks **`git rev-list --all`**, so every branch, tag and remote ref fetched is included.
* CI run 46760989906 (commit d8d88e5): **3 refs** (`origin/claude/project-thread-yshfaa`, `origin/main`, `refs/pull/1/merge`), **6 commits** (5 on the branch plus GitHub's PR merge commit). No secrets found.
* CI run 46783467984 (commit 5c7791a, the provider change): **3 refs** (same three), **7 commits** (6 on the branch plus the PR merge commit), 69 tracked files, 142 unique blobs. No secrets found.
* CI run 46784433723 (commit 953a86b, report update): **3 refs** (same three), **8 commits** (7 on the branch plus the PR merge commit), 69 tracked files, 144 unique blobs. No secrets found. This is the final verified scan count. Every later push adds its own commits, and every CI log prints the exact refs and count it scanned.
* A regression test builds a repository with a secret only on a side branch and another only behind a tag, and checks that a full run reports 3 refs, 3 commits and both findings.
* Every rule in `RULES` has a regression test with 5 random samples each (Telegram, OpenAI, Google OAuth client secret, Google API key, Google access token, Google refresh token, Google client id, private key, GitHub, AWS, Slack, bcrypt, PostgreSQL URL, secret assignments) that checks detection, the reported line, and that the printed output is masked and contains no recognisable part of the secret. A guard test fails if a rule is added without a case.
* Gemini: `GEMINI_API_KEY=` assignments are now a scanned variable, and Gemini keys (`AIza…`) are covered by the Google API key rule; both have tests. The fake e2e key `gemini-e2e-test-key` is an exact exception for `tests/e2e/run.sh` only.
* The assignment rule no longer reads an empty `KEY=` together with the next line (it matched `GEMINI_MODEL=` in `.env.example`). It now stops at the end of the line; a regression test checks both the false positive and that a real value on the next line is still found.

## 5. Changes after the first PR #1 review

* **AI is opt-in.** Default `AI_ENABLED=false` in `.env.example`, `docker-compose.yml` and the database seed. Only an explicit `true` enables it. `migrate` refuses `AI_ENABLED=true` without an OpenAI key. With AI off, workflow 03 builds no request and carries only Gmail's snippet. Disclosure added to README and [docs/privacy.md](../docs/privacy.md).
* **Secret scan** added (`scripts/secret-scan.js`, `npm run scan:secrets`) and run in CI with full history. Findings print only rule, file and a masked preview. No history was rewritten.
  * **Exceptions are exact.** Each allowed value is a fixed string, allowed only in the file(s) named for it: `.env.example` placeholders, two documentation examples, the disposable CI database passwords, the e2e fake credentials and two redaction-test fixtures. The only patterns are pure references anchored to the whole value (`${VAR}`, `${VAR:-}`, `${{ secrets.NAME }}`, `$(rand)`, `${VAR:?set`). There are no substring exceptions. The earlier `/E2E|e2e|NOT_REAL|not-real|xxxx/` and prefix exceptions were removed after review. The scan warns if an exception no longer matches anything.
  * **Regression tests** (`tests/unit/secret-scan.test.js`, 7 tests) generate random secrets at run time containing `e2e`, `E2E`, `xxxx`, `NOT_REAL`, `not-real`, `abcdefghijklmnop`, `ci-password`, `placeholder`, `example`, `redacted`, `GENERATE_ME` and `test`, in every rule shape, and assert all are detected (also in `.env.example`). They also check that values that only start like a fixture are reported, that a fixture value in another file is reported, that a reference embedding a value (`${KEY:-<secret>}`) is reported, that Telegram tokens inside `bot<token>` URLs are found, that output is masked, and that a secret committed and then deleted is found in history by a full run.
  * The tightened rule for Telegram tokens closed a gap: tokens directly after `bot` in API URLs were previously missed. The rescan with the stricter rules is still clean.
* **Drive scope** documented (all of My Drive at every depth, Shared Drives not monitored) and locked by tests.
* **Activation checks** strengthened in e2e test 1 and test 8, and an 8-step activation verification added to [deployment.md](../docs/deployment.md#6-activation-verification).
* **OAuth Testing vs Production** documented in [google-oauth.md](../docs/google-oauth.md#testing-vs-production).

## 6. Repository cleanup before merge

* **Compiled Python files.** The original WIP scaffold on `main` tracked five `.pyc` files under `src/aswan_monitor/__pycache__/` (plus its `.py` sources). This branch deletes all of them, so merging PR #1 removes them from `main`. No `__pycache__/` directory or `.pyc`/`.pyo`/`.pyd` file is tracked on the branch (`git ls-files` check).
* `.gitignore` now ignores `__pycache__/`, `*.py[cod]` and `*$py.class`, and CI fails if any such file is ever tracked again (step "No compiled Python artifacts tracked").
* The files remain in the history of the first commit, as Git history was not rewritten. The secret scan reads those blobs too and found nothing in them.

## 7. Problems found and fixed during testing

* PostgreSQL 16 is not supported by n8n 3.4.1. Moved to PostgreSQL 17.
* **Gemini quota errors were reported as rate limits** (found by e2e test 19). n8n 3.4.1's HTTP Request node v4.2 replaces the message of any 429 response with a generic hint and drops the body, so "quota used up" and "too many requests" looked the same. The two AI nodes now use v4.5, which also returns the HTTP status and the parsed error body, and the classifier reads those. The real n8n error shapes, captured from n8n 3.4.1, are now unit-test fixtures. The classifier also no longer reads the stack trace, whose line numbers (for example `:433:10`) could be mistaken for a status code. The other HTTP nodes are unchanged.
* Credential import failed before n8n's first start ("No active encryption key found"). Fixed in the bootstrap environment.
* Sub-workflows must be published before the workflows that call them. Bootstrap publishes in dependency order.
* n8n tried to listen on IPv6 only. `N8N_LISTEN_ADDRESS=0.0.0.0` is set.
* Gmail queue items were claimed out of order. Fixed in `gmail_enqueue` and `gmail_claim`.
* Error-alert throttling counted one occurrence too few. Fixed in `log_error`.
* Telegram commands with digits in the id (`/g_18c…`) were not recognised. Fixed in the router.
* Revoked-scope responses from Google were classified as "unknown". They now produce the Google re-authorisation alert.

## 8. Not tested

These need real accounts, a real server or more time, and **have not been verified**:

* **Google OAuth sign-in** (consent screen, redirect URI, token storage) and **real Gmail and Drive API calls**, including real pagination, real `historyId` expiry and real Drive change tokens.
* **OAuth token refresh.** When Google returns 401, n8n refreshes the token at `oauth2.googleapis.com`. The test environment cannot reach that endpoint, so this path was not exercised. Revoked access was tested with Google's 403 "insufficient scopes" response instead.
* **Real Gemini and OpenAI calls.** Both providers were tested only against mocks that follow their documented request and response formats. Not verified: that a real key is accepted, that `gemini-3.5-flash-lite` and `gpt-6-luna` are available to your account and accept the JSON schema as sent, real error bodies for quota and rate limits, real latency, the quality of the Arabic summaries, and actual cost (`gemini-3.5-flash-lite` had no price listed when checked).
* **Real Telegram delivery** and the webhook over public HTTPS. Secret-token validation was verified against the real n8n 3.4.1 Telegram Trigger, but with the mock standing in for Telegram's servers. That Telegram itself sends the header is Telegram's documented behaviour and is checked live by activation step 4.
* **Real Google Drive scope behaviour**: that real `changes.list` returns nested-folder changes and omits Shared Drive files is per Google's API documentation and the request parameters (locked by tests), not observed against a real account.
* **The Google consent-screen rules** (7-day Testing expiry, unverified-app warning) are described from Google's documentation and can change. They were not observed in this environment.
* **Caddy and Let's Encrypt** certificate issuance, and basic auth in front of the editor on a real domain.
* **`scripts/backup.sh` and `scripts/restore.sh`** on a real server.
* **The secret scan covers this repository's Git history as cloned here** (all refs; counts in section 4). Forks, other clones or CI logs outside the repository were not examined.
* **Reboot behaviour** of a real VPS.
* **Workflow 06's 5-minute health check** over a long period, and the 21:00 schedule on its real timer (the e2e test triggers the daily summary directly).

Steps 10 and 11 of the [activation checklist](../README.md#activation-checklist) and [deployment.md step 9](../docs/deployment.md) (AI provider) cover live verification once credentials are in place.
