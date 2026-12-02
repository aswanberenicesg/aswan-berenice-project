# VPS deployment guide

## 1. Server

* Any provider (Hetzner, DigitalOcean, OVH, AWS Lightsail, …). Ubuntu 24.04 LTS, 2 vCPU / 4 GB RAM / 40 GB SSD is comfortable. Cost and purchase are your decision. Nothing in this project provisions paid resources.
* Create a non-root sudo user and use SSH keys:
  ```bash
  adduser aswan && usermod -aG sudo aswan
  # copy your public key to /home/aswan/.ssh/authorized_keys, then in /etc/ssh/sshd_config:
  #   PasswordAuthentication no
  #   PermitRootLogin no
  sudo systemctl restart ssh
  ```
* Automatic security updates: `sudo apt install unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades`

## 2. Firewall

```bash
sudo ufw default deny incoming
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp
sudo ufw enable
```
PostgreSQL has no published port. The n8n port is bound to `127.0.0.1` only. Note that Docker-published ports bypass ufw, which is why only Caddy publishes public ports.

## 3. Docker

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker aswan   # log out and back in
sudo systemctl enable --now docker
```
`systemctl enable docker` together with `restart: unless-stopped` on every long-running service means the system **comes back automatically after a reboot**.

## 4. DNS and HTTPS

Create an `A` record (and `AAAA` if you use IPv6) for your subdomain, for example `aswan.example.com`, pointing to the VPS IP. Set `N8N_DOMAIN` and `ACME_EMAIL` in `.env`. Caddy obtains and renews Let's Encrypt certificates automatically. Ports 80 and 443 must be reachable from the internet.

## 5. Install

Follow [installation.md](installation.md).

## 6. Activation verification

Run these checks once after the first `docker compose up -d`, and again after every update. Each step names the expected result.

**1. All services are healthy.**
```bash
docker compose ps
```
`postgres`, `n8n` and `caddy` are `running (healthy)`. `migrate` and `n8n-bootstrap` are `exited (0)`.

**2. Bootstrap imported and published all 8 workflows.**
```bash
docker compose logs n8n-bootstrap | grep -E "imported|published|done"
docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d n8n -c "SELECT name, active FROM workflow_entity ORDER BY name"'
```
The log ends with `bootstrap: workflows imported and published` and `bootstrap: done`. The query lists exactly 8 rows, `01 - Gmail Monitoring` to `08 - Initial Synchronization and Recovery`, all with `active = t`. In the editor, every workflow shows as published. If any is inactive, run `ASWAN_WORKFLOW_IMPORT=always docker compose up -d n8n-bootstrap`.

**3. The Telegram webhook is registered, uses HTTPS and has no errors.**
```bash
curl -s "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
```
Expected: `"url":"https://<N8N_DOMAIN>/webhook/…"`, `"allowed_updates":["message","callback_query"]`, `"pending_update_count":0`, and **no** `last_error_message`. Telegram does not show the secret token. n8n generated it and sent it with `setWebhook`.

**4. Forged webhook calls are rejected (secret-token validation).** Take the `url` from step 3 and send a request without Telegram's secret header:
```bash
curl -s -o /dev/null -w "%{http_code}\n" -X POST -H "content-type: application/json" \
  -H "X-Telegram-Bot-Api-Secret-Token: wrong" -d '{"update_id":1}' "<webhook url from step 3>"
```
Expected: an error status, **not 200**, and the bot does not reply. Then send `/status` to the bot from your own Telegram account. It must answer, which proves genuine Telegram requests (carrying the right secret) are accepted.

**5. The editor is protected; only the webhook is public.**
```bash
curl -s -o /dev/null -w "%{http_code}\n" https://<N8N_DOMAIN>/              # 401 (basic auth)
curl -s -o /dev/null -w "%{http_code}\n" https://<N8N_DOMAIN>/webhook-test/x # 404 (blocked)
```

**6. The bot answers only you.** `/status` shows Gmail and Drive green and AI as you configured it ("معطل" when off). A message from another Telegram account gets only "غير مصرح".

**7. Google is connected In production.** n8n → Credentials → *Aswan Google OAuth2* shows "Account connected", and the Google Cloud consent screen shows **In production** (or Internal). See [google-oauth.md](google-oauth.md#testing-vs-production).

**8. Reboot test.** `sudo reboot`. Once the server is back, `docker compose ps` shows everything running and `/status` answers.

**9. AI provider (only if you enabled AI).** Not tested with a real key before delivery; do this once:
* `/status` shows AI on with the provider you chose (Google Gemini or OpenAI).
* Send yourself a test email with a short request and a deadline, and an attachment. The notification shows "ملخص آلي" with actions and the deadline. If it shows "الملخص الذكي غير متاح", read the reason as described in [ai-providers.md § Troubleshooting](ai-providers.md#troubleshooting).
* In the provider console (Google AI Studio usage, or the OpenAI usage page) one request appears for that email, and none at the other provider.
* To switch provider: change `AI_PROVIDER`, set that key, `docker compose up -d`, and repeat the test email.

Then do the live checks in the README's [activation checklist](../README.md#activation-checklist) (test email, Drive operations, daily summary).

## 7. Backups

Schedule the nightly backup (see [backup-recovery.md](backup-recovery.md)):
```bash
crontab -e
# 03:15 every night, keep 14 days
15 3 * * * cd /home/aswan/aswan-berenice-project && BACKUP_RETENTION_DAYS=14 scripts/backup.sh >> backups/backup.log 2>&1
```
Copy backups off the server (another provider, encrypted). A backup on the same disk does not protect against losing the VPS.

## Security checklist

- [ ] `.env` is `chmod 600` and never committed (`.gitignore` covers it)
- [ ] Strong basic-auth password, plus a strong n8n owner password, and n8n 2FA enabled (Settings → Personal → MFA)
- [ ] `TELEGRAM_OWNER_ID` set
- [ ] Google app published (or Internal), so refresh tokens do not expire after 7 days
- [ ] `AI_ENABLED` decided deliberately after reading [privacy.md](privacy.md) (default off). If on: exactly one `AI_PROVIDER`, only that key set, Gemini on a paid-tier project, and a budget alert at the provider
- [ ] All 8 activation checks above pass
- [ ] `npm run scan:secrets` is clean before any push of local changes
- [ ] Firewall enabled, SSH key-only
- [ ] Off-site backups configured, and `N8N_ENCRYPTION_KEY` stored separately in a password manager
