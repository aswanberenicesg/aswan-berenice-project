#!/bin/sh
# Apply database/migrations/*.sql in order, once each (tracked in aswan.schema_migrations),
# then apply non-secret settings from the environment to aswan.system_config.
#
# Env: PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE (standard libpq variables)
#      MIGRATIONS_DIR (default: /migrations)
#      Optional config: TELEGRAM_OWNER_ID ASWAN_TIMEZONE AI_ENABLED AI_PROVIDER GEMINI_MODEL OPENAI_MODEL
#                       GMAIL_START_FROM DAILY_SUMMARY_HOUR DAILY_SUMMARY_MINUTE
set -eu

# Validate the AI settings before touching the database (fail fast, nothing half-applied).
#   AI_ENABLED   true|false (default false)
#   AI_PROVIDER  gemini|openai (default gemini). Exactly one provider is ever used; there is no
#                automatic fallback to the other one.
#   Only the SELECTED provider's key is required, and only when AI_ENABLED=true.
valid_model() { case "$1" in ''|[!A-Za-z0-9]*|*[!A-Za-z0-9._-]*) return 1;; esac; [ ${#1} -le 100 ]; }
AI_PROVIDER="${AI_PROVIDER:-gemini}"
case "$AI_PROVIDER" in
  gemini|openai) ;;
  *) echo "migrate: AI_PROVIDER must be gemini or openai (got '$AI_PROVIDER')" >&2; exit 1;;
esac
if [ -n "${GEMINI_MODEL:-}" ] && ! valid_model "$GEMINI_MODEL"; then echo "migrate: invalid GEMINI_MODEL" >&2; exit 1; fi
if [ -n "${OPENAI_MODEL:-}" ] && ! valid_model "$OPENAI_MODEL"; then echo "migrate: invalid OPENAI_MODEL" >&2; exit 1; fi
case "${AI_ENABLED:-false}" in
  true)
    if [ "$AI_PROVIDER" = gemini ] && [ "${GEMINI_API_KEY_CONFIGURED:-}" != "true" ]; then
      echo "migrate: AI_ENABLED=true and AI_PROVIDER=gemini but GEMINI_API_KEY is empty. Set the key, choose another provider, or set AI_ENABLED=false." >&2; exit 1
    fi
    if [ "$AI_PROVIDER" = openai ] && [ "${OPENAI_API_KEY_CONFIGURED:-}" != "true" ]; then
      echo "migrate: AI_ENABLED=true and AI_PROVIDER=openai but OPENAI_API_KEY is empty. Set the key, choose another provider, or set AI_ENABLED=false." >&2; exit 1
    fi;;
  false) ;;
  *) echo "migrate: AI_ENABLED must be true or false" >&2; exit 1;;
esac
# Used by the unit tests: stop after validation, without a database.
if [ "${MIGRATE_VALIDATE_ONLY:-}" = "1" ]; then echo "migrate: configuration valid (provider=$AI_PROVIDER, enabled=${AI_ENABLED:-false})"; exit 0; fi

DIR="${MIGRATIONS_DIR:-/migrations}"
PSQL="psql -v ON_ERROR_STOP=1 -X -q"

echo "migrate: waiting for database ${PGHOST:-localhost}/${PGDATABASE:-}"
i=0
until $PSQL -c 'SELECT 1' >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then echo "migrate: database not reachable" >&2; exit 1; fi
  sleep 2
done

$PSQL -c "CREATE SCHEMA IF NOT EXISTS aswan; CREATE TABLE IF NOT EXISTS aswan.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());"

for f in $(ls "$DIR"/*.sql | sort); do
  v=$(basename "$f" .sql)
  done_already=$($PSQL -tA -v v="$v" <<'SQL'
SELECT 1 FROM aswan.schema_migrations WHERE version = :'v';
SQL
)
  if [ "$done_already" = "1" ]; then
    echo "migrate: $v already applied"
    continue
  fi
  echo "migrate: applying $v"
  { echo "BEGIN;"; cat "$f"; echo; echo "INSERT INTO aswan.schema_migrations (version) VALUES ('$v');"; echo "COMMIT;"; } | $PSQL
done

# Functions and grants are CREATE OR REPLACE / idempotent: re-apply on every start so
# upgrades of function bodies take effect even when the file version did not change.
for f in "$DIR"/002_functions.sql "$DIR"/003_app_role_grants.sql; do
  [ -f "$f" ] && $PSQL -f "$f" >/dev/null
done

# ---- non-secret configuration from environment (only when provided)
setcfg() { # key json
  $PSQL -v k="$1" -v j="$2" >/dev/null <<'SQL'
SELECT aswan.set_config(:'k', :'j'::jsonb);
SQL
}
mergecfg() { # key json-object
  $PSQL -v k="$1" -v j="$2" >/dev/null <<'SQL'
SELECT aswan.merge_config(:'k', :'j'::jsonb);
SQL
}
is_int() { case "$1" in ''|*[!0-9]*) return 1;; *) return 0;; esac; }

if [ -n "${TELEGRAM_OWNER_ID:-}" ]; then
  case "$TELEGRAM_OWNER_ID" in
    *[!0-9]*) echo "migrate: TELEGRAM_OWNER_ID must be the numeric Telegram user id" >&2; exit 1;;
  esac
  setcfg telegram_owner_id "\"$TELEGRAM_OWNER_ID\""
fi
[ -n "${ASWAN_TIMEZONE:-}" ] && setcfg timezone "\"$ASWAN_TIMEZONE\""
mergecfg ai "{\"provider\": \"$AI_PROVIDER\"}"
[ -n "${GEMINI_MODEL:-}" ] && mergecfg ai "{\"gemini_model\": \"$GEMINI_MODEL\"}"
[ -n "${OPENAI_MODEL:-}" ] && mergecfg ai "{\"openai_model\": \"$OPENAI_MODEL\"}"
# AI is opt-in. Anything other than an explicit AI_ENABLED=true leaves it off, so no email data
# is ever sent to an AI provider by default.
case "${AI_ENABLED:-false}" in
  true) mergecfg ai '{"enabled": true}';;
  *) mergecfg ai '{"enabled": false}';;
esac
if [ -n "${GMAIL_START_FROM:-}" ]; then
  if [ "$GMAIL_START_FROM" = "now" ]; then
    mergecfg gmail '{"start_from": null}'
  else
    case "$GMAIL_START_FROM" in
      [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*) mergecfg gmail "{\"start_from\": \"$GMAIL_START_FROM\"}";;
      *) echo "migrate: GMAIL_START_FROM must be 'now' or an ISO date (YYYY-MM-DD)" >&2; exit 1;;
    esac
  fi
fi
if [ -n "${DAILY_SUMMARY_HOUR:-}" ]; then
  is_int "$DAILY_SUMMARY_HOUR" || { echo "migrate: DAILY_SUMMARY_HOUR must be 0-23" >&2; exit 1; }
  mergecfg daily_summary "{\"hour\": $DAILY_SUMMARY_HOUR}"
fi
if [ -n "${DAILY_SUMMARY_MINUTE:-}" ]; then
  is_int "$DAILY_SUMMARY_MINUTE" || { echo "migrate: DAILY_SUMMARY_MINUTE must be 0-59" >&2; exit 1; }
  mergecfg daily_summary "{\"minute\": $DAILY_SUMMARY_MINUTE}"
fi
# Test-only: redirect API base URLs to a mock server. Never set in production.
[ -n "${ASWAN_TEST_API_OVERRIDE:-}" ] && setcfg api "$ASWAN_TEST_API_OVERRIDE"

echo "migrate: done"
