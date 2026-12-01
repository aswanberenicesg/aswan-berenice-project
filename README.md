# Aswan Berenice Project

**Intelligent Gmail and Google Drive notifications on Telegram, in Arabic.**

Monitors **one Google account** (all incoming Gmail plus all of My Drive) and sends clear Arabic notifications to **one authorized Telegram user**. Each email gets an AI summary with required actions and deadlines. There is a daily summary at 21:00 Cairo time and a bot to query status and recent activity.

Built with n8n Community Edition 3.4.1, PostgreSQL 17, the Gmail and Google Drive APIs, the Telegram Bot API and OpenAI, deployed with Docker Compose behind HTTPS (Caddy) on a Linux VPS.

```
📧 رسالة بريد إلكتروني جديدة 🔴 مهمة

المرسل: شركة برنيس
البريد الإلكتروني: contracts@berenice.example
الموضوع: طلب اعتماد العقد

ملخص الرسالة:
تطلب الشركة اعتماد العقد النهائي قبل يوم الخميس.

الإجراءات المطلوبة:
• مراجعة العقد واعتماده

عدد المرفقات: 2
أسماء المرفقات:
• العقد النهائي.pdf
• الملحق (1).docx

التاريخ: الثلاثاء، 1 ديسمبر 2026، 9:05 م
🔗 فتح الرسالة في Gmail                 [ ℹ️ التفاصيل ]
```

## Features

* **Gmail:** every incoming message (not just starred or important ones). Sender, subject, date, attachment count and original filenames, direct Gmail link, and an Arabic AI summary covering topic, important information, required actions, deadlines, dates and reply requests. HTML and plain text, Arabic and English. The full body is never forwarded and attachments are never opened.
* **Google Drive:** new, modified, renamed, moved, trashed, restored and deleted files, new and renamed folders, sharing and permission changes. Covers Google Docs, Sheets and Slides, PDF, Word, Excel and other types, with the folder path and a direct link.
* **Telegram bot:** `/start /status /today /gmail /drive /help`, plus a **Details** button on every notification. Only the owner can use it. Others get a rate-limited refusal.
* **Daily summary:** new, important and with-attachment emails, Drive changes by type, and AI-extracted actions, pending requests and deadlines.
* **Reliability:** PostgreSQL-backed cursors and queues, idempotent processing, no duplicates, retries with backoff, recovery after downtime, daily reconciliation, and Arabic error alerts.
* **Security:** read-only Google scopes, OAuth 2.0 (no passwords shared), credentials encrypted in n8n, secrets only in `.env`, HTTPS, basic auth in front of the editor, least-privilege database role, and redaction of tokens in logs.

## Quick start

```bash
git clone https://github.com/aswanberenicesg/aswan-berenice-project.git && cd aswan-berenice-project
scripts/init-env.sh            # creates .env and generates internal secrets
nano .env                      # domain, Telegram token, Google OAuth client, OpenAI key, admin hash
docker compose up -d
```
Then connect Google in the n8n editor and set your Telegram id. See the **[activation checklist](#activation-checklist)**.

## Documentation

| | |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Components, workflows, data model, reliability guarantees |
| [docs/installation.md](docs/installation.md) | Installation, configuration reference, updating, development |
| [docs/google-oauth.md](docs/google-oauth.md) | Google Cloud project, OAuth consent, scopes, connecting the account |
| [docs/telegram-setup.md](docs/telegram-setup.md) | BotFather, owner id, webhook, commands, security model |
| [docs/deployment.md](docs/deployment.md) | VPS, firewall, DNS/HTTPS, reboot behaviour, security checklist |
| [docs/backup-recovery.md](docs/backup-recovery.md) | Backup, encrypted backups, restore, recovery tools |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Common problems and fixes |
| [docs/limitations.md](docs/limitations.md) | What the Google, Telegram and OpenAI APIs can and cannot provide |
| [reports/test-report.md](reports/test-report.md) | What was tested, how, and what still needs real credentials |

## Repository layout

```
docker-compose.yml        production stack (postgres, migrate, n8n-bootstrap, n8n, caddy)
.env.example              configuration template (placeholders only)
n8n/workflows/            the 8 importable workflow exports (generated, no credentials)
database/init/            first-start roles and databases
database/migrations/      schema + stored functions + grants
src/                      tested business logic, inlined into n8n Code nodes
  gmail/ drive/ ai/ telegram/ notifications/ common/
scripts/                  build-workflows, migrate, n8n-bootstrap, init-env, backup, restore, aswan-ctl
deploy/Caddyfile          HTTPS reverse proxy and editor protection
tests/                    unit, workflow, database and end-to-end tests (+ API mock)
docs/                     guides
reports/test-report.md    test results
```

## Tests

```bash
npm ci
npm test               # 68 unit tests + 35 workflow checks
npm run test:db        # 15 tests against real PostgreSQL (see tests/db/db.test.js)
npm run test:e2e       # full Docker stack: real n8n + PostgreSQL, mocked Google/OpenAI/Telegram
```
Results and scope are in [reports/test-report.md](reports/test-report.md). **The real Google, OpenAI and Telegram integrations have not been tested with real credentials yet.** They need your accounts (see the checklist below).

## Activation checklist

Everything that does not need your accounts is built and tested. To go live:

1. [ ] **VPS and domain:** a Linux server with Docker, and a DNS A record for your subdomain → `N8N_DOMAIN`, `ACME_EMAIL` ([deployment.md](docs/deployment.md))
2. [ ] **`.env`:** run `scripts/init-env.sh`, then set `ADMIN_BASIC_AUTH_USER` and `ADMIN_BASIC_AUTH_HASH`
3. [ ] **Telegram:** create the bot with @BotFather → `TELEGRAM_BOT_TOKEN` ([telegram-setup.md](docs/telegram-setup.md))
4. [ ] **Google Cloud:** project, Gmail API and Drive API enabled, consent screen (published or Internal), Web OAuth client with redirect `https://<domain>/rest/oauth2-credential/callback` → `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` ([google-oauth.md](docs/google-oauth.md))
5. [ ] **OpenAI (optional):** API key with billing → `OPENAI_API_KEY`. Confirm `OPENAI_MODEL` is available on your account.
6. [ ] `docker compose up -d`, then check `docker compose ps`
7. [ ] Send `/start` to the bot, put the id it shows in `TELEGRAM_OWNER_ID`, then `docker compose up -d`
8. [ ] Open `https://<domain>/`, create the n8n owner account and enable 2FA, then Credentials → **Aswan Google OAuth2** → **Sign in with Google**
9. [ ] Wait about a minute, then `/status` in Telegram shows Gmail and Drive green
10. [ ] **Live verification:** send a test email (with an attachment), create, rename, move, share and delete a test file in Drive, and try `/today` `/gmail` `/drive` plus the Details button. Then wait for the 21:00 summary.
11. [ ] Schedule `scripts/backup.sh` (cron) and copy backups off-site. Store `N8N_ENCRYPTION_KEY` in a password manager.
