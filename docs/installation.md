# Installation

This guide installs the complete system on a Linux server. For VPS sizing, DNS, firewall and hardening, see [deployment.md](deployment.md).

## Requirements

* Linux VPS (Ubuntu 24.04 LTS or Debian 12 recommended), 2 vCPU, 2 GB RAM minimum (4 GB recommended), 20 GB disk
* Docker Engine 24+ with the Compose plugin (`docker compose version`)
* A domain or subdomain pointing to the VPS (A record), with ports 80 and 443 open
* A Google account to monitor, a Telegram account, and optionally a Google Gemini or OpenAI API key (one is enough)

## Steps

```bash
# 1. Get the code
git clone https://github.com/aswanberenicesg/aswan-berenice-project.git
cd aswan-berenice-project

# 2. Create .env and generate internal secrets (database passwords, n8n encryption key)
scripts/init-env.sh

# 3. Admin password for the editor (basic auth in front of n8n)
docker run --rm caddy:2.10.2-alpine caddy hash-password --plaintext 'choose-a-strong-password'
#    put the hash in ADMIN_BASIC_AUTH_HASH, writing every $ as $$

# 4. Fill in .env: N8N_DOMAIN, ACME_EMAIL, TELEGRAM_BOT_TOKEN, GOOGLE_OAUTH_CLIENT_ID/SECRET
#    Optional AI (off by default): AI_PROVIDER=gemini|openai, that provider's key, AI_ENABLED=true
nano .env

# 5. Start
docker compose up -d
docker compose ps        # postgres/n8n/caddy "running (healthy)"; migrate and n8n-bootstrap "exited (0)"
```

Then:

1. **Telegram owner.** Send `/start` to your bot, copy the id it replies with into `TELEGRAM_OWNER_ID` in `.env`, and run `docker compose up -d` again ([telegram-setup.md](telegram-setup.md)).
2. **Google.** Open `https://<N8N_DOMAIN>/`, create the n8n owner account, then go to Credentials → *Aswan Google OAuth2* → **Sign in with Google** ([google-oauth.md](google-oauth.md)).
3. Within about a minute the initial sync runs on its own. Check with `/status` in Telegram or `scripts/aswan-ctl.sh status`.
4. Send yourself a test email and create a test file in Drive. Notifications arrive within about a minute.

## What `docker compose up -d` does

1. `postgres` starts. On first start, `database/init/01-init.sh` creates the `n8n` and `aswan` databases and roles.
2. `migrate` applies the SQL migrations and writes settings from `.env` (owner id, timezone, AI model, Gmail start point, daily summary time).
3. `n8n-bootstrap` creates the n8n credentials from `.env` and imports and publishes the 8 workflows.
4. `n8n` starts and activates the workflows. `caddy` obtains the TLS certificate.

Running `docker compose up -d` again is safe. Migrations are tracked. Postgres, Telegram, Gemini and OpenAI credentials are refreshed from `.env`. The Google credential and its tokens are preserved. Workflows are re-imported only when the files changed.

## Updating

```bash
scripts/backup.sh
git pull
docker compose pull
docker compose up -d
```

## Configuration reference

Behaviour settings live in `.env` (applied by `migrate`) and in the `aswan.system_config` table:

| Setting | Default | Where |
|---|---|---|
| Timezone | `Africa/Cairo` | `ASWAN_TIMEZONE` |
| First Gmail sync start point | `now` (no history) | `GMAIL_START_FROM=now` or `YYYY-MM-DD` |
| Daily summary time | 21:00 | `DAILY_SUMMARY_HOUR`, `DAILY_SUMMARY_MINUTE` |
| AI on/off | **off** | `AI_ENABLED` (read [privacy.md](privacy.md)) |
| AI provider | `gemini` | `AI_PROVIDER=gemini` (needs `GEMINI_API_KEY`) or `openai` (needs `OPENAI_API_KEY`); see [ai-providers.md](ai-providers.md) |
| AI model | `gemini-3.5-flash-lite` / `gpt-6-luna` | `GEMINI_MODEL`, `OPENAI_MODEL` (empty = default) |
| Include spam/trash | off | `system_config.gmail.include_spam/include_trash` |
| Drive bulk threshold | 15 events | `system_config.drive.burst_threshold` |
| Google Doc edit cooldown | 10 min | `system_config.drive.modify_cooldown_minutes` |
| Health alert threshold | 15 min without success | `system_config.health.stale_minutes` |
| Data retention | 180 days | `system_config.health.retention_days` |

Change a JSON setting with, for example:
```bash
scripts/aswan-ctl.sh psql
SELECT aswan.merge_config('drive', '{"burst_threshold": 25}');
```

## Development

```bash
npm ci
npm test                   # unit + workflow checks
npm run build:workflows    # regenerate n8n/workflows/ after editing src/ or scripts/build-workflows.js
npm run test:db            # needs TEST_DATABASE_URL (see tests/db/db.test.js)
npm run test:e2e           # full stack in Docker with mocked Google/Gemini/OpenAI/Telegram
```
