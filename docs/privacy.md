# Privacy and data flow

This page lists exactly which data leaves your server, where it goes, and how to control it.

## AI summaries are off by default

`AI_ENABLED=false` is the shipped default. In this mode:

* **Nothing is sent to Google Gemini or to OpenAI.** Workflow 03 builds no request and neither AI HTTP node is reached, whatever `AI_PROVIDER` says. This is enforced in code (`src/ai/summarize.js` → `isEnabled`, which accepts only an explicit `true`) and checked by tests that record outgoing requests (see below).
* No AI key is needed.
* Each email notification shows **Gmail's own short snippet** (Gmail generates it, at most about 200 characters, cut to 300 characters by the system) under "مقتطف من الرسالة".
* The daily summary has no AI-extracted actions or deadlines.

To turn AI on, choose **one** provider in `.env` and run `docker compose up -d` (full steps in [ai-providers.md](ai-providers.md)):
```
AI_ENABLED=true
AI_PROVIDER=gemini          # or openai
GEMINI_API_KEY=<key>        # only the selected provider's key is needed
```
`migrate` refuses to start with `AI_ENABLED=true` when the selected provider's key is empty, when `AI_PROVIDER` is not `gemini` or `openai`, or when `AI_ENABLED` is anything other than `true` or `false`. Email data is never sent with a missing key.

## What is sent when AI is enabled

For **every incoming email**, one request (up to 3 attempts if the provider fails) goes to the **selected provider only**:

| `AI_PROVIDER` | Endpoint | Authentication |
|---|---|---|
| `gemini` (default) | `https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent` | `x-goog-api-key` header from the encrypted n8n credential "Aswan Gemini API Key" |
| `openai` | `https://api.openai.com/v1/chat/completions` | `Authorization: Bearer` from the encrypted n8n credential "Aswan OpenAI API Key" |

The request contains, for both providers:

| Data | Detail |
|---|---|
| Sender name and email address | From the `From` header |
| Subject | Full subject |
| Date received | ISO timestamp |
| Attachment file names | Names only. Attachment **contents are never read or sent**. Attachment types and sizes are not sent. |
| Email text | The plain-text body (HTML converted to text), cut to `ai.max_input_chars`: **at most 12,000 characters**. The limit can be lowered but not raised. |
| Fixed instructions and output schema | The system prompt and JSON schema in `src/ai/summarize.js` |
| Model id and output settings | For example `gemini-3.5-flash-lite`, the token limit and temperature |

Never sent: attachment contents, other recipients (To/Cc), raw headers, Drive data of any kind, Telegram data, and no secrets (Google OAuth tokens or client secret, Telegram token, database passwords, n8n encryption key, the other provider's key). Drive monitoring never uses AI.

**There is no automatic fallback between providers.** If the selected provider fails, the email is notified with its snippet. The other provider never receives it.

## Provider data handling

Each provider's own terms govern what it does with the data you send. Check them before enabling AI.

* **Google Gemini:** Google's [pricing page](https://ai.google.dev/gemini-api/docs/pricing) marks content sent on the **free tier** as "Used to improve our products: Yes", and on the **paid tier** (billing enabled on the Cloud project) as "No". **Use a paid-tier project for real email.** The Gemini API Additional Terms of Service on ai.google.dev give the details.
* **OpenAI:** API data handling (retention, training use) is governed by your OpenAI account terms and settings. Check them at platform.openai.com.

To lower what is sent, reduce `max_input_chars`:
```sql
SELECT aswan.merge_config('ai', '{"max_input_chars": 3000}');   -- via scripts/aswan-ctl.sh psql
```

## Logs

Workflow 03 saves no execution data (`saveDataSuccessExecution` and `saveDataErrorExecution` are `none`), so email text and provider responses are not kept in n8n's execution history. Errors are stored as a short class only (`gemini:auth`, `openai:timeout`, …), never with the key or the email content.

## What is stored on your server

* PostgreSQL stores email metadata (sender, subject, date, attachment names, Gmail snippet) and the AI summary if AI is on. **Email bodies are never stored.** The `gmail_messages` table has no body column.
* Drive file metadata snapshots (names, folders, types, permission ids). No file contents.
* Google OAuth tokens live only in the n8n database, encrypted with `N8N_ENCRYPTION_KEY`.

## What is sent to Telegram

The notifications themselves (sender, subject, snippet or summary, attachment names, Drive file names and folders) go to the single owner chat through the Telegram Bot API. Telegram bot chats are not end-to-end encrypted.

## Tests that prove these rules

All AI tests use mocks. No real Gemini or OpenAI request has been made.

| Test | What it proves |
|---|---|
| `tests/unit/ai.test.js` "config: AI is enabled only by an explicit enabled: true" | Missing, `false`, `"true"`, `1` and `null` all count as disabled |
| `tests/unit/ai.test.js` "privacy: AI disabled builds no request for either provider…" | With AI off and either provider selected, no request is built and only the snippet is carried forward |
| `tests/unit/ai.test.js` "config: shipped defaults keep AI off…" | Database seed, `.env.example` and `docker-compose.yml` all default to off |
| `tests/unit/ai.test.js` "config (migrate): …" (4 tests) | Only the selected key is required; a missing selected key, an invalid provider, model or `AI_ENABLED` value stop `migrate` |
| `tests/unit/ai.test.js` "privacy (gemini/openai): the request contains exactly the documented fields" | Field-by-field check of each provider's request: no attachment type, size or content, no To/Cc |
| `tests/unit/ai.test.js` "privacy (gemini/openai): email text is capped at 12,000 characters" | Even with a higher configured limit |
| `tests/unit/ai.test.js` "privacy (gemini/openai): no secrets from the environment ever enter a request" | Keys, tokens and passwords set in the environment never appear in a request |
| `tests/unit/ai.test.js` "failure never switches provider…" | Errors name the configured provider only |
| `tests/workflows/workflows.test.js` "privacy: only workflow 03 talks to an AI provider…" | No other workflow references an AI credential or base URL; one HTTP node per provider, each behind the AI gate and its provider check |
| `tests/workflows/workflows.test.js` "privacy: AI disabled (any provider setting) reaches neither HTTP node…" | The real generated Code node and IF conditions, run with AI off, route to the fallback only |
| `tests/workflows/workflows.test.js` "privacy: workflow 03 stores no execution data…" | Email text is not kept in n8n's execution history |
| `tests/e2e/e2e.test.js` "gmail: AI disabled sends nothing to Gemini or OpenAI…" | In real n8n, with AI off, an email is notified with only the snippet, and the mock Gemini and OpenAI servers receive **zero** requests |
| `tests/e2e/e2e.test.js` "ai (Gemini selected)…" / "ai (switch to OpenAI by environment only)…" | Only the selected provider receives a request; the recorded body has the attachment name but not its content, is capped at 12,000 characters, and contains no fixture secret |
| `tests/e2e/e2e.test.js` "ai (Gemini rate_limit/quota/auth/fail/invalid/empty)…" | Failures fall back to the snippet with one notification and never call OpenAI |
