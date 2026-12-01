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

## 6. Verify

```bash
docker compose ps
docker compose logs --tail 50 n8n
curl -I https://aswan.example.com/            # 401 (basic auth) means Caddy is protecting the editor
curl -s https://api.telegram.org/bot<TOKEN>/getWebhookInfo   # url = https://aswan.example.com/webhook/...
```
Reboot test: `sudo reboot`, then once the server is back, `docker compose ps` shows everything running and `/status` in Telegram answers.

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
- [ ] Firewall enabled, SSH key-only
- [ ] Off-site backups configured, and `N8N_ENCRYPTION_KEY` stored separately in a password manager
