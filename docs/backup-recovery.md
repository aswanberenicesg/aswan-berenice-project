# Backup and recovery

## What must be backed up

| Item | Why |
|---|---|
| Database `aswan` | Cursors, event history, delivery log, configuration |
| Database `n8n` | Workflows, **encrypted** credentials including the Google OAuth tokens |
| Volume `n8n_data` | n8n instance settings |
| `.env` | All secrets, including `N8N_ENCRYPTION_KEY`. Without it, the credentials in the `n8n` database cannot be decrypted. |

`scripts/backup.sh` captures all four into one archive.

## Create a backup

```bash
scripts/backup.sh                                   # backups/aswan-<UTC timestamp>.tar.gz (chmod 600)
BACKUP_PASSPHRASE='long passphrase' scripts/backup.sh   # encrypted .tar.gz.gpg (AES-256)
BACKUP_RETENTION_DAYS=30 scripts/backup.sh          # delete backups older than 30 days (default 14)
```
The archive contains `.env`, so **use encryption** whenever the file leaves the server, and store the passphrase in a password manager.

Nightly cron example: see [deployment.md](deployment.md#7-backups).

## Restore

On the same or a new server with the repository checked out and Docker installed:
```bash
scripts/restore.sh backups/aswan-20261201T031500Z.tar.gz
# or
BACKUP_PASSPHRASE='…' scripts/restore.sh backups/aswan-20261201T031500Z.tar.gz.gpg
```
The script asks you to type `RESTORE`, puts back `.env` (keeping a copy of the current one), restores both databases and the n8n volume, and starts the stack. Google stays connected because the tokens are in the restored `n8n` database.

If you restore onto a new server with a **different domain**, update `N8N_DOMAIN` and the Google OAuth redirect URI, then run `docker compose up -d`.

## After a restore: what happens to events during the gap

* **Gmail.** If the backup's `historyId` is still within Gmail's history window (about a week), everything since the backup is picked up normally. Otherwise the system falls back to a time-based search since the last successful run (workflow 08, `recover_gmail`). Messages already notified before the backup are skipped by dedupe. Messages notified *after* the backup was taken may be notified once more, because that delivery log was lost with the old server.
* **Drive.** Old page tokens keep working, or are re-baselined with reconciliation (`recover_drive`) if Google rejects them.

## Manual recovery tools

```bash
scripts/aswan-ctl.sh status          # cursors, queues, recent errors
scripts/aswan-ctl.sh retry-failed    # retry all failed items now
scripts/aswan-ctl.sh resync-gmail    # re-baseline Gmail (no historical notifications)
scripts/aswan-ctl.sh resync-drive    # re-baseline Drive silently
```
In the n8n editor you can also open **08 - Initial Synchronization and Recovery** and click *Execute workflow* to run a baseline for anything that is not yet initialized.
