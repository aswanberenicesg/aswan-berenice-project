#!/usr/bin/env bash
# End-to-end test: builds the full Docker Compose stack (PostgreSQL, migrations, n8n bootstrap, n8n 3.4.1
# with all 8 workflows imported and published) plus a mock of Google/OpenAI/Telegram, then drives
# realistic scenarios through the real workflows and checks Telegram output and database state.
#
#   bash tests/e2e/run.sh            # run and tear down
#   KEEP_STACK=1 bash tests/e2e/run.sh   # leave the stack running for inspection
set -euo pipefail
cd "$(dirname "$0")/../.."

PROJECT=aswan-e2e
ENV_FILE=tests/e2e/.env.e2e
rand() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

cat > "$ENV_FILE" <<EOF
N8N_DOMAIN=localhost
ACME_EMAIL=e2e@example.invalid
ADMIN_BASIC_AUTH_USER=e2e
ADMIN_BASIC_AUTH_HASH=unused
POSTGRES_USER=aswan_admin
POSTGRES_PASSWORD=$(rand)
N8N_DB_PASSWORD=$(rand)
ASWAN_DB_PASSWORD=$(rand)
N8N_ENCRYPTION_KEY=$(rand)
TELEGRAM_BOT_TOKEN=123456789:AAE2E_TEST_TOKEN_NOT_REAL_xxxxxxxxxxxx
TELEGRAM_OWNER_ID=111222333
GOOGLE_OAUTH_CLIENT_ID=e2e-client-id.apps.googleusercontent.com
GOOGLE_OAUTH_CLIENT_SECRET=e2e-client-secret
AI_ENABLED=true
AI_PROVIDER=gemini
GEMINI_API_KEY=gemini-e2e-test-key
OPENAI_API_KEY=sk-e2e-test
GMAIL_START_FROM=now
N8N_LOCAL_PORT=15678
COMPOSE_PROFILES=
EOF
chmod 600 "$ENV_FILE"

DC=(docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f docker-compose.yml -f tests/e2e/docker-compose.e2e.yml)

cleanup() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    echo "---- n8n logs (last 80 lines)"; "${DC[@]}" logs --no-color --tail 80 n8n || true
    echo "---- bootstrap logs"; "${DC[@]}" logs --no-color n8n-bootstrap | tail -40 || true
  fi
  if [ -z "${KEEP_STACK:-}" ]; then "${DC[@]}" down -v --remove-orphans >/dev/null 2>&1 || true; rm -f "$ENV_FILE"; fi
  exit "$code"
}
trap cleanup EXIT

"${DC[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
echo "e2e: starting stack"
"${DC[@]}" up -d --wait --wait-timeout 300 postgres mock n8n
echo "e2e: stack healthy"

set -a; . "$ENV_FILE"; set +a
export E2E_COMPOSE="${DC[*]}"
export E2E_DB_URL="postgres://aswan_admin:${POSTGRES_PASSWORD}@127.0.0.1:15432/aswan"
export E2E_MOCK_URL="http://127.0.0.1:18080"
export E2E_N8N_URL="http://127.0.0.1:15678"
node --test --test-concurrency=1 --test-timeout=900000 tests/e2e/e2e.test.js
