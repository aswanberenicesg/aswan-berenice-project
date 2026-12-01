#!/usr/bin/env bash
# Back up everything needed to restore the system:
#   - PostgreSQL databases "aswan" (events, cursors) and "n8n" (workflows, encrypted credentials, OAuth tokens)
#   - the n8n data volume (instance settings)
#   - .env (contains N8N_ENCRYPTION_KEY, required to decrypt the n8n credentials)
# Output: backups/aswan-<timestamp>.tar.gz (optionally encrypted to .tar.gz.gpg when BACKUP_PASSPHRASE is set)
#
#   scripts/backup.sh                    # create a backup
#   BACKUP_RETENTION_DAYS=14 scripts/backup.sh
#   BACKUP_PASSPHRASE=... scripts/backup.sh   # encrypt with gpg (symmetric AES256)
set -euo pipefail
cd "$(dirname "$0")/.."

DEST="${BACKUP_DIR:-backups}"
KEEP_DAYS="${BACKUP_RETENTION_DAYS:-14}"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
umask 077
mkdir -p "$DEST"

[ -f .env ] || { echo "backup: .env not found" >&2; exit 1; }
# shellcheck disable=SC1091
PGUSER=$(grep -E '^POSTGRES_USER=' .env | cut -d= -f2- || true)
PGUSER=${PGUSER:-aswan_admin}

echo "backup: dumping databases"
for dbname in aswan n8n; do
  docker compose exec -T postgres pg_dump -U "$PGUSER" -d "$dbname" --format=custom --no-owner > "$WORK/$dbname.dump"
done

echo "backup: archiving n8n volume"
docker compose run --rm --no-deps -T --entrypoint sh -v "$WORK:/backup" n8n -c 'tar -C /home/node/.n8n -czf /backup/n8n_data.tar.gz .'

cp .env "$WORK/env"
cat > "$WORK/MANIFEST" <<EOF
created_utc=$STAMP
contents=aswan.dump n8n.dump n8n_data.tar.gz env
restore=scripts/restore.sh <this file>
EOF

OUT="$DEST/aswan-$STAMP.tar.gz"
tar -C "$WORK" -czf "$OUT" .
if [ -n "${BACKUP_PASSPHRASE:-}" ]; then
  gpg --batch --yes --pinentry-mode loopback --passphrase "$BACKUP_PASSPHRASE" --symmetric --cipher-algo AES256 -o "$OUT.gpg" "$OUT"
  rm -f "$OUT"
  OUT="$OUT.gpg"
fi
chmod 600 "$OUT"
echo "backup: wrote $OUT"

find "$DEST" -maxdepth 1 -name 'aswan-*.tar.gz*' -mtime +"$KEEP_DAYS" -print -delete | sed 's/^/backup: removed old /'
