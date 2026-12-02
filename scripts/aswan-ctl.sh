#!/usr/bin/env bash
# Operator helpers for a running stack.
#   scripts/aswan-ctl.sh status            # queue sizes, cursors, recent errors
#   scripts/aswan-ctl.sh set-owner <id>    # set the authorized Telegram user id
#   scripts/aswan-ctl.sh resync-gmail      # forget the Gmail cursor (next run re-baselines, no history sent)
#   scripts/aswan-ctl.sh resync-drive      # forget the Drive token + snapshot (next run re-baselines silently)
#   scripts/aswan-ctl.sh retry-failed      # make all failed items retry on the next run
#   scripts/aswan-ctl.sh psql              # interactive SQL shell on the app database
set -euo pipefail
cd "$(dirname "$0")/.."
PGUSER=$(grep -E '^POSTGRES_USER=' .env 2>/dev/null | cut -d= -f2- || true)
PGUSER=${PGUSER:-aswan_admin}
sql() { docker compose exec -T postgres psql -U "$PGUSER" -d aswan -v ON_ERROR_STOP=1 "$@"; }

case "${1:-}" in
  status)
    sql -c "SELECT name, CASE WHEN value IS NULL THEN 'not set' ELSE 'set' END AS cursor, last_success_at, left(last_error, 80) AS last_error FROM aswan.monitoring_cursors" \
        -c "SELECT 'gmail' AS kind, status, count(*) FROM aswan.gmail_messages GROUP BY status UNION ALL SELECT 'drive', status, count(*) FROM aswan.drive_events GROUP BY status UNION ALL SELECT 'telegram', status, count(*) FROM aswan.notification_deliveries GROUP BY status ORDER BY 1, 2" \
        -c "SELECT created_at, workflow_name, severity, left(message, 100) AS message FROM aswan.workflow_errors ORDER BY created_at DESC LIMIT 10";;
  set-owner)
    id="${2:?usage: set-owner <numeric telegram id>}"
    [[ "$id" =~ ^[0-9]+$ ]] || { echo "id must be numeric" >&2; exit 1; }
    sql -v id="\"$id\"" -c "SELECT aswan.set_config('telegram_owner_id', :'id'::jsonb);" >/dev/null
    echo "owner set to $id (also put TELEGRAM_OWNER_ID=$id in .env so it survives re-deploys)";;
  resync-gmail)
    sql -c "DELETE FROM aswan.monitoring_cursors WHERE name = 'gmail_history_id';"
    echo "Gmail will re-baseline on the next run (within a minute).";;
  resync-drive)
    sql -c "BEGIN; DELETE FROM aswan.monitoring_cursors WHERE name = 'drive_page_token'; DELETE FROM aswan.drive_files; COMMIT;"
    echo "Drive will re-baseline silently on the next run.";;
  retry-failed)
    sql -c "UPDATE aswan.gmail_messages SET next_attempt_at = now() WHERE status = 'failed'; UPDATE aswan.drive_events SET next_attempt_at = now() WHERE status = 'failed'; UPDATE aswan.notification_deliveries SET next_attempt_at = now() WHERE status = 'failed';";;
  psql)
    docker compose exec postgres psql -U "$PGUSER" -d aswan;;
  *)
    sed -n '2,9p' "$0"; exit 1;;
esac
