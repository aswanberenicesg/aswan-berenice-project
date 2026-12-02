# AI summaries: Google Gemini or OpenAI

AI summaries are **optional and off by default** (`AI_ENABLED=false`). When they are off, no request goes to any AI provider and each email notification shows Gmail's short snippet. Read [privacy.md](privacy.md) before turning them on.

When they are on, exactly **one** provider is used: Google Gemini (the default) or OpenAI. You choose it in `.env`. Changing providers needs no code or workflow change.

## Architecture

```
workflow 01 (Gmail) ──▶ workflow 03 "AI Email Summarization"
                         │
                         ├─ Prepare requests (Code, src/ai/summarize.js)
                         │    reads aswan.system_config.ai → enabled? provider? model?
                         │    builds ONE provider-independent input (sender, subject, date,
                         │    attachment names, text ≤ 12,000 chars), then the adapter for the
                         │    selected provider turns it into that provider's request
                         │
                         ├─ IF "AI enabled?" ── false ──▶ Fallback summaries (Gmail snippet only)
                         │        │ true
                         ├─ IF "Provider is Gemini?" ── true ──▶ HTTP "Gemini generateContent"
                         │        │ false                          (credential: Aswan Gemini API Key)
                         ├─ IF "Provider is OpenAI?" ── true ──▶ HTTP "OpenAI chat completion"
                         │                                        (credential: Aswan OpenAI API Key)
                         └─ Validate summaries (Code): the adapter of the SAME provider parses the
                              response, the shared validator checks it against one schema, and any
                              failure becomes the snippet fallback with ai_error "<provider>:<kind>"
```

| Part | File | Role |
|---|---|---|
| Policy, schema, validation, error classes | `src/ai/summarize.js` | Provider-independent. Decides enabled/provider/model, caps the input, validates every summary, builds the fallback. |
| Gemini adapter | `src/ai/providers/gemini.js` | `POST {gemini_base}/v1beta/models/<model>:generateContent` with the `x-goog-api-key` header; JSON output with `responseJsonSchema`. |
| OpenAI adapter | `src/ai/providers/openai.js` | `POST {openai_base}/v1/chat/completions` with `Authorization: Bearer`; strict `json_schema` Structured Outputs. |

Both providers answer with the same structure: Arabic summary, important information, required actions, deadlines and dates, whether a reply is requested, and importance (high, normal or low). Fields that fail validation are dropped. Nothing is invented to fill them.

**No automatic fallback.** If the selected provider fails, the notification is still sent once with Gmail's snippet and the reason ("الملخص الذكي غير متاح"). The other provider is never called. The stored `summary.ai_error` names the selected provider, for example `gemini:rate_limit`.

**Retries and duplicates.** Each HTTP node tries at most 3 times, 5 seconds apart, with a 60-second timeout. A response that arrives but is malformed is not retried. Notifications are deduplicated by Gmail message id in PostgreSQL, so retries never produce a second Telegram message.

## Configuration

| `.env` variable | Default | Meaning |
|---|---|---|
| `AI_ENABLED` | `false` | Only `true` turns AI on. Anything other than `true` or `false` stops `migrate` with an error. |
| `AI_PROVIDER` | `gemini` | `gemini` or `openai`. Anything else stops `migrate` with an error. |
| `GEMINI_API_KEY` | empty | Needed only when `AI_ENABLED=true` and `AI_PROVIDER=gemini`. |
| `GEMINI_MODEL` | empty → `gemini-3.5-flash-lite` | Gemini model id. |
| `OPENAI_API_KEY` | empty | Needed only when `AI_ENABLED=true` and `AI_PROVIDER=openai`. |
| `OPENAI_MODEL` | empty → `gpt-6-luna` | OpenAI model id. |

You never need both keys. With AI enabled, `migrate` refuses to start if the **selected** provider's key is empty, so email data is never sent with a missing key. The `migrate` container only learns whether each key is set, never its value. The keys themselves go only into the encrypted n8n credentials.

## Verified models (checked 2026-12-01)

| Provider | Default | Status in the official docs | Price per 1M tokens (input / output) |
|---|---|---|---|
| Google Gemini | `gemini-3.5-flash-lite` | Stable; supports structured outputs ([model page](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite), [models](https://ai.google.dev/gemini-api/docs/models)) | Not listed on the [pricing page](https://ai.google.dev/gemini-api/docs/pricing) when checked. Check your billing console. |
| OpenAI | `gpt-6-luna` | Current, supports Chat Completions and Structured Outputs, not deprecated ([model page](https://developers.openai.com/api/docs/models/gpt-6-luna), [deprecations](https://developers.openai.com/api/docs/deprecations)) | $0.10 / $0.50 (Standard tier, [pricing](https://developers.openai.com/api/docs/pricing)) |

Other options found in the same docs: `gemini-3.8-flash` (stable, stronger, no price listed when checked), `gemini-3.1-flash-lite` ($0.25 / $1.50, scheduled shutdown 2027-05-07). The previous OpenAI default `gpt-4o-mini` is deprecated with shutdown on 2027-01-14. Migration 004 replaces it automatically if it was still the shipped default. A model you set yourself is kept.

Prices are not used anywhere in the code. Billing is usage-based, set by each provider, and may change. Check the provider's pricing page before enabling and from time to time.

## Set up Google Gemini (default)

1. Sign in to [Google AI Studio](https://aistudio.google.com/) with the account that will pay for usage, and create an API key in a Google Cloud project.
2. **Turn on billing for that project (paid tier) before using real email.** On the free tier, Google may use submitted content to improve its products. See [privacy.md](privacy.md#provider-data-handling).
3. Restrict the key to the Generative Language API in Google Cloud Console → APIs & Services → Credentials.
4. In `.env`:
   ```
   AI_ENABLED=true
   AI_PROVIDER=gemini
   GEMINI_API_KEY=<your key>
   GEMINI_MODEL=            # empty = gemini-3.5-flash-lite
   ```
5. `docker compose up -d`. Then `/status` in Telegram shows AI as on with Google Gemini.

## Set up OpenAI

1. Create an API key at [platform.openai.com](https://platform.openai.com/api-keys) in a project with billing. A project-scoped key with a monthly budget limit is recommended.
2. In `.env`:
   ```
   AI_ENABLED=true
   AI_PROVIDER=openai
   OPENAI_API_KEY=<your key>
   OPENAI_MODEL=            # empty = gpt-6-luna
   ```
3. `docker compose up -d`. `/status` shows AI as on with OpenAI.

## Switch provider

Change `AI_PROVIDER` (and set that provider's key if it is not set yet), then run `docker compose up -d`. `migrate` writes the new provider into the database and workflow 03 uses it from the next email on. No workflow is edited or re-imported. The end-to-end test "switch to OpenAI by environment only" checks this by comparing workflow versions before and after.

Emails that were already processed are not summarized again.

## Change the model

Set `GEMINI_MODEL` or `OPENAI_MODEL` to another model id from the provider's official model list, then `docker compose up -d`. Only letters, digits, `.`, `_` and `-` are accepted. Check that the model supports JSON-schema output (Gemini "structured outputs", OpenAI "Structured Outputs") and Chat Completions for OpenAI.

## Cost control

* AI is off until you turn it on, and only one provider is ever called.
* The email text is cut to 12,000 characters (`ai.max_input_chars`). You can lower it, but not raise it above 12,000:
  `SELECT aswan.merge_config('ai', '{"max_input_chars": 4000}');` (through `scripts/aswan-ctl.sh psql`).
* Output is capped by `ai.max_output_tokens` (2000, because reasoning tokens of current models count against it).
* At most 3 attempts per email. Drive changes never use AI.
* Set a budget or spending alert in Google Cloud Billing or in the OpenAI project.

## Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| `migrate` stops: `AI_PROVIDER must be "gemini" or "openai"` | Typo in `AI_PROVIDER` | Use `gemini` or `openai`. |
| `migrate` stops: `AI_ENABLED=true and AI_PROVIDER=gemini but GEMINI_API_KEY is empty` (or the OpenAI equivalent) | Selected provider has no key | Set that key, choose the other provider, or set `AI_ENABLED=false`. |
| `migrate` stops: invalid model name | `GEMINI_MODEL`/`OPENAI_MODEL` has spaces or other characters | Copy the exact id from the provider's model list. |
| "الملخص الذكي غير متاح" and `ai_error` = `gemini:auth` / `openai:auth` | Key wrong, revoked or restricted to another API | Create a new key, update `.env`, `docker compose up -d`. |
| `…:quota` | Billing not enabled or quota/credit used up | Enable billing or raise the limit in the provider console. |
| `…:rate_limit` | Too many requests per minute | Usually temporary. Check the project's rate limits. |
| `…:bad_request` | Model id not available to the key, or not supporting JSON-schema output | Choose a listed model. |
| `…:timeout`, `…:server`, `…:network` | Provider slow or down, or the VPS cannot reach it | Temporary. Check the provider's status page and outbound HTTPS. |
| `…:invalid_json`, `…:invalid_summary`, `…:empty`, `…:truncated`, `gemini:blocked`, `openai:refusal` | The model returned something unusable | That email keeps the snippet. If frequent, raise `ai.max_output_tokens` or try another model. |

Find the reason with `scripts/aswan-ctl.sh psql` and
`SELECT message_id, summary->>'ai_error' FROM aswan.gmail_messages WHERE ai_status='unavailable' ORDER BY created_at DESC LIMIT 10;`

## What has been tested

Both providers are tested **with mocks only** (unit tests on the adapters and the generated workflow code, and end-to-end tests in real n8n 3.4.1 against a mock Gemini and a mock OpenAI server). **No real Gemini or OpenAI request has been made.** The first real request happens when you enable AI with your own key. See [deployment.md](deployment.md) for the activation checks.
