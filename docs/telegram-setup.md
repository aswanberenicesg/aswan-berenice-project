# Telegram bot setup

## 1. Create the bot

1. In Telegram, open **@BotFather** and send `/newbot`.
2. Name: `Aswan Berenice Project`. Username: anything ending in `bot`, for example `aswan_berenice_bot`.
3. BotFather replies with a token like `123456789:AA...`. Put it in `.env`:
   ```
   TELEGRAM_BOT_TOKEN=123456789:AA...
   ```
4. Optional: in BotFather, use `/setcommands` and paste:
   ```
   start - رسالة الترحيب
   status - حالة النظام
   today - نشاط اليوم
   gmail - آخر إشعارات البريد
   drive - آخر أحداث Google Drive
   help - الأوامر المتاحة
   ```
5. Optional but recommended: `/setjoingroups` → **Disable**, so the bot cannot be added to groups.

## 2. Find your Telegram user id

Start the stack with `TELEGRAM_OWNER_ID` empty, open your bot, and send `/start`. While no owner is configured, the bot replies "غير مصرح" together with **your numeric id**. Put it in `.env`:

```
TELEGRAM_OWNER_ID=123456789
```

and run `docker compose up -d` again. The `migrate` step stores it. You can also set it directly with `scripts/aswan-ctl.sh set-owner 123456789`.

## 3. Webhook

Workflow **07 - Telegram Commands** registers the webhook automatically when it is activated: `https://<N8N_DOMAIN>/webhook/<id>/webhook`, with a secret token that Telegram sends back in every request. Requests without the secret are rejected. This requires the HTTPS domain to be live (see `deployment.md`).

Check the registration:
```
curl -s "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
```

## Security model

* Only `TELEGRAM_OWNER_ID`, in a **private chat**, can use commands or see data. The check happens before any database query.
* Anyone else receives a generic refusal, at most once every 10 minutes per user. Every attempt is logged in `aswan.unauthorized_attempts`.
* Notifications are sent only to the owner chat id stored in the database. No workflow takes a chat id from incoming messages to send private data.
* The bot never accepts commands that change monitoring or settings.

## Commands

| Command | Reply |
|---|---|
| `/start` | Welcome and introduction |
| `/help` | Command list |
| `/status` | Gmail, Drive, AI, database and workflow status (last success, queue sizes, errors in 24 h) |
| `/today` | Today's counts and the latest emails |
| `/gmail` | Latest 10 email notifications, each with `/g_<id>` for details |
| `/drive` | Latest 10 Drive events, each with `/d_<id>` for details |
| Button **ℹ️ التفاصيل** | Full AI analysis (important info, actions, deadlines, dates, reply requests) or Drive event details |
