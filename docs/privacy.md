# Privacy and data flow

This page lists exactly which data leaves your server, where it goes, and how to control it.

## AI summaries are off by default

`AI_ENABLED=false` is the shipped default. In this mode:

* **Nothing is sent to OpenAI.** Workflow 03 builds no request and its HTTP node is never reached. This is enforced in code (`src/ai/summarize.js` → `isEnabled`, which accepts only an explicit `true`) and checked by tests (see below).
* Each email notification shows **Gmail's own short snippet** (Gmail generates it, at most about 200 characters, cut to 300 characters by the system) under "مقتطف من الرسالة".
* The daily summary has no AI-extracted actions or deadlines.

To turn AI on, set both values in `.env` and run `docker compose up -d`:
```
OPENAI_API_KEY=sk-...
AI_ENABLED=true
```
`migrate` refuses to start with `AI_ENABLED=true` and an empty `OPENAI_API_KEY`, so email data is never sent with a missing or placeholder key. Any value other than `true` or `false` is also refused.

## What is sent to OpenAI when AI is enabled

For **every incoming email**, one request goes to `https://api.openai.com/v1/chat/completions` containing:

| Data | Detail |
|---|---|
| Sender name and email address | From the `From` header |
| Subject | Full subject |
| Date received | ISO timestamp |
| Attachment file names | Names only. Attachment **contents are never read or sent**. |
| Email text | The plain-text body (HTML converted to text), cut to `ai.max_input_chars`, **12,000 characters by default** |
| Fixed instructions | The system prompt in `src/ai/summarize.js` |

Not sent: attachment contents, other recipients (To/Cc), raw headers, Drive data of any kind, Telegram data. Drive monitoring never uses OpenAI.

OpenAI's handling of API data (retention, training use) is governed by your OpenAI account terms and settings. Check them at platform.openai.com before enabling AI.

To lower what is sent, reduce `max_input_chars`:
```sql
SELECT aswan.merge_config('ai', '{"max_input_chars": 3000}');   -- via scripts/aswan-ctl.sh psql
```

## What is stored on your server

* PostgreSQL stores email metadata (sender, subject, date, attachment names, Gmail snippet) and the AI summary if AI is on. **Email bodies are never stored.** The `gmail_messages` table has no body column.
* Drive file metadata snapshots (names, folders, types, permission ids). No file contents.
* Google OAuth tokens live only in the n8n database, encrypted with `N8N_ENCRYPTION_KEY`.

## What is sent to Telegram

The notifications themselves (sender, subject, snippet or summary, attachment names, Drive file names and folders) go to the single owner chat through the Telegram Bot API. Telegram bot chats are not end-to-end encrypted.

## Tests that prove the AI-disabled behaviour

| Test | What it proves |
|---|---|
| `tests/unit/ai.test.js` "AI is enabled only by an explicit enabled: true" | Missing, `false`, `"true"`, `1` and `null` all count as disabled |
| `tests/unit/ai.test.js` "AI disabled: no request is built…" | No request is built, and only the snippet is carried forward (no sender, subject, date, attachment names) |
| `tests/unit/ai.test.js` "shipped defaults keep AI off" | Database seed, `.env.example` and `docker-compose.yml` all default to off |
| `tests/unit/ai.test.js` "migrate refuses AI_ENABLED=true without an OpenAI key" | Misconfiguration stops the stack instead of sending data |
| `tests/workflows/workflows.test.js` "privacy: only workflow 03 talks to OpenAI…" | No other workflow references OpenAI. The only HTTP node in 03 is reachable only from the TRUE output of the AI gate. |
| `tests/workflows/workflows.test.js` "privacy: workflow 03 builds no OpenAI request…" | The real generated Code node, run with AI off, emits no request and no subject or body |
| `tests/e2e/e2e.test.js` "gmail: AI disabled sends nothing to OpenAI…" | In real n8n, with AI switched off, an email is notified with only the snippet, and the OpenAI endpoint receives **zero** requests |
