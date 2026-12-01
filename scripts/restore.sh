#!/usr/bin/env bash
# Restore a backup created by scripts/backup.sh into this checkout.
# WARNING: replaces the current databases and n8n data volume.
#
#   scripts/restore.sh backups/aswan-20261201T210000Z.tar.gz [--yes]
#   BACKUP_PASSPHRASE=... scripts/restore.sh backups/aswan-....tar.gz.gpg --yes
set -euo pipefail
cd "$(dirname "$0")/.."

ARCHIVE="${1:?usage: scripts/restore.sh <backup file> [--yes]}"
[ -f "$ARCHIVE" ] || { echo "restore: $ARCHIVE not found" >&2; exit 1; }
if [ "${2:-}" != "--yes" ]; then
  read -r -p "This REPLACES the current Aswan databases and n8n data. Type RESTORE to continue: " ans
  [ "$ans" = "RESTORE" ] || { echo "aborted"; exit 1; }
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
umask 077
if [[ "$ARCHIVE" == *.gpg ]]; then
  : "${BACKUP_PASSPHRASE:?set BACKUP_PASSPHRASE to decrypt}"
  gpg --batch --yes --pinentry-mode loopback --passphrase "$BACKUP_PASSPHRASE" -d -o "$WORK/backup.tar.gz" "$ARCHIVE"
  tar -C "$WORK" -xzf "$WORK/backup.tar.gz"
else
  tar -C "$WORK" -xzf "$ARCHIVE"
fi
for f in aswan.dump n8n.dump n8n_data.tar.gz env; do
  [ -f "$WORK/$f" ] || { echo "restore: backup is missing $f" >&2; exit 1; }
done

if [ -f .env ] && ! cmp -s .env "$WORK/env"; then
  cp .env ".env.before-restore.$(date -u +%Y%m%dT%H%M%SZ)"
  echo "restore: saved current .env copy"
fi
cp "$WORK/env" .env
chmod 600 .env
PGUSER=$(grep -E '^POSTGRES_USER=' .env | cut -d= -f2- || true)
PGUSER=${PGUSER:-aswan_admin}

echo "restore: stopping n8n"
docker compose stop n8n caddy >/dev/null 2>&1 || true
docker compose up -d --wait postgres

for dbname in aswan n8n; do
  echo "restore: restoring database $dbname"
  docker compose exec -T postgres pg_restore -U "$PGUSER" -d "$dbname" --clean --if-exists --no-owner < "$WORK/$dbname.dump"
done
docker compose exec -T postgres psql -U "$PGUSER" -d n8n -c 'GRANT ALL ON SCHEMA public TO n8n; GRANT ALL ON ALL TABLES IN SCHEMA public TO n8n; GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO n8n;' >/dev/null
docker compose exec -T postgres psql -U "$PGUSER" -d n8n -c "DO \$\$ DECLARE r record; BEGIN FOR r IN SELECT tablename FROM pg_tables WHERE schemaname='public' LOOP EXECUTE format('ALTER TABLE public.%I OWNER TO n8n', r.tablename); END LOOP; END \$\$;" >/dev/null

echo "restore: restoring n8n volume"
docker compose run --rm --no-deps -T --entrypoint sh -v "$WORK:/backup" n8n -c 'rm -rf /home/node/.n8n/* /home/node/.n8n/.[!.]* 2>/dev/null; tar -C /home/node/.n8n -xzf /backup/n8n_data.tar.gz'

echo "restore: starting stack (migrations re-apply grants)"
docker compose up -d
echo "restore: done. Check: docker compose ps && open https://<N8N_DOMAIN>"
