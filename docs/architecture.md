# Architecture

Aswan Berenice Project watches **one Google account** (Gmail + Google Drive) and sends **Arabic** notifications to **one authorized Telegram user**, on **Africa/Cairo** time.

## Components

```
                 ┌──────────────────────────── VPS (Docker Compose) ─────────────────────────────┐
 Telegram ◀────▶ │ caddy (HTTPS, Let's Encrypt, basic auth on the editor; /webhook/* public)      │
                 │   │                                                                          │
                 │   ▼                                                                          │
 Gmail API  ◀──▶ │ n8n 3.4.1 ── 8 workflows ──▶ PostgreSQL 17                                   │
 Drive API  ◀──▶ │   (Code nodes run the tested      ├─ database "n8n"   (n8n internal, encrypted creds) │
 AI API*    ◀──▶ │    logic from src/)               └─ database "aswan" (events, cursors, deliveries)   │
                 │ one-shot: migrate (schema + config) → n8n-bootstrap (credentials + workflow import)    │
                 └──────────────────────────────────────────────────────────────────────────────┘
```

\* Google Gemini **or** OpenAI, one at a time, only when AI summaries are enabled (off by default). See [ai-providers.md](ai-providers.md).

| Service | Image | Role |
|---|---|---|
| `postgres` | `postgres:17.12-alpine` | Two databases with separate roles: `n8n` (n8n's own data) and `aswan` (application data, accessed by n8n as the least-privilege role `aswan_app`). Not exposed to the internet. |
| `migrate` | same | One-shot. Applies `database/migrations/*.sql` (tracked in `aswan.schema_migrations`) and writes non-secret settings from `.env` into `aswan.system_config`. |
| `n8n-bootstrap` | `n8nio/n8n:3.4.1` | One-shot. Creates the n8n credentials from `.env` and imports + publishes the workflows from `n8n/workflows/` when they changed. |
| `n8n` | `n8nio/n8n:3.4.1` | Automation engine. Editor bound to `127.0.0.1:5678` on the host; public access only through Caddy. |
| `caddy` | `caddy:2.10.2-alpine` | HTTPS termination with automatic certificates; HTTP basic auth in front of the editor; only `/webhook/*` is public (for Telegram). |

## Why the logic lives in `src/`

n8n Code nodes cannot import local files. All non-trivial logic (MIME parsing, Drive change classification, AI provider adapters (`src/ai/providers/`) and validation, Arabic message templates, Telegram routing and authorization) is written as plain JavaScript modules in `src/`, unit-tested with Node's test runner, and **inlined into the Code nodes** by `scripts/build-workflows.js`. The same code is therefore tested in Node and executed in n8n. `tests/workflows` fails if the committed workflow files drift from the generator.

All database writes go through SQL functions in schema `aswan` (one parameterized `$1::jsonb` call per Postgres node, never string-built SQL), which keeps every step idempotent and transactional.

## Workflows (`n8n/workflows/`)

| # | Workflow | Trigger | What it does |
|---|---|---|---|
| 01 | Gmail Monitoring | every minute | Gmail History API from the stored `historyId` (all pages) → queue new ids (`gmail_enqueue`, duplicates ignored, cursor advanced in the same transaction) → claim a batch → fetch full message → parse → 03 → format → 04 → mark `notified`. Skips drafts/sent/spam. Errors: 404 → 08 recovery; others → stored + workflow fails → 06 alert. |
| 02 | Google Drive Monitoring | every minute | Drive Changes API from the stored page token (all pages) → load previous snapshots → classify → store events + snapshots + new token atomically (`drive_record`) → claim → format (bulk changes collapse into one message) → 04 → mark `notified`. Invalid token → 08 recovery. |
| 03 | AI Email Summarization | called by 01 | **Only when `ai.enabled` is exactly `true` (off by default); otherwise no request is made and Gmail's snippet is used.** Sends ONE request to the provider selected by `ai.provider`: Google Gemini `generateContent` (default) or OpenAI Chat Completions, each with a JSON schema (Arabic output, facts only, email treated as untrusted). Both answers are normalized to one schema and validated. Up to 3 attempts, never the other provider; on any failure returns a fallback using Gmail's short snippet so the notification still goes out. |
| 04 | Telegram Notification Dispatcher | called by 01/02/05/06 | Records each `dedupe_key` before sending (a sent key is never re-sent), sends to the owner chat only, stores the result. |
| 05 | Daily Summary | every 15 min | After the configured local time (default 21:00 Cairo) builds the day's statistics + AI-extracted actions, sends once per day (`daily:<date>`). |
| 06 | Error Monitoring and Recovery | error trigger + every 5 min | Error workflow of all others: logs to `workflow_errors`, sends a throttled Arabic alert. Health check (stale monitors, stuck queues) and re-dispatch of failed Telegram messages. |
| 07 | Telegram Commands | Telegram webhook | Authorizes the sender (owner id, private chat) **before** any data access; `/start /help /status /today /gmail /drive`, details buttons and `/g_<id>` `/d_<id>`. Strangers get a rate-limited refusal; attempts are logged. |
| 08 | Initial Synchronization and Recovery | manual / called / daily 03:30 | First baseline (no historical notifications; optional Gmail backfill from `GMAIL_START_FROM`), Gmail/Drive recovery, daily reconciliation (catches anything missed), data retention purge. |

## Data model (`aswan` schema)

| Table | Purpose |
|---|---|
| `system_config` | Non-secret settings (timezone, owner id, AI provider and models, thresholds). |
| `monitoring_cursors` | Gmail `historyId`, Drive page token, baselines, last success/error. |
| `gmail_messages` | One row per message id (UNIQUE): status, attempts/backoff, metadata, attachment names, AI summary. **No email bodies.** |
| `drive_files` | Last known metadata of every file/folder (needed for rename/move/delete detection and folder paths). Deleted files keep a tombstone. |
| `drive_events` | Detected events, `event_key` UNIQUE. |
| `processed_events` | Ledger of fully processed ids. |
| `notification_deliveries` | Every Telegram message, `dedupe_key` UNIQUE, status/attempts/backoff. |
| `workflow_errors` | Failures with Arabic explanation, alert throttling. |
| `unauthorized_attempts` | Telegram users who tried the bot without permission. |

## Reliability guarantees

* **No duplicates**: Gmail message id, Drive event key and Telegram dedupe key are UNIQUE; sends are recorded before the API call and a `sent` key is never sent again.
* **No loss on interruption**: cursors only advance in the same transaction that queues the work. Work items are leased; a crash leaves the lease to expire and the item is re-claimed. Failed items stay stored and retry with exponential backoff (max 6 h between attempts) until they succeed.
* **Recovery**: an expired Gmail `historyId` falls back to a time-based `messages.list` since the last success (deduplicated). An invalid Drive token re-baselines and reconciles the full listing against snapshots. A daily reconciliation catches anything else.
* **Restart**: all state is in PostgreSQL volumes; containers restart automatically.
