#!/usr/bin/env bash
# Create .env from .env.example and generate the internal secrets (database passwords and the
# n8n encryption key). External credentials (Telegram, Google, OpenAI) are left for you to fill in.
# Safe to re-run: existing values in .env are never overwritten.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  cp .env.example .env
  echo "init-env: created .env from .env.example"
fi
chmod 600 .env

gen() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
for key in POSTGRES_PASSWORD N8N_DB_PASSWORD ASWAN_DB_PASSWORD N8N_ENCRYPTION_KEY; do
  if grep -qE "^${key}=(GENERATE_ME)?$" .env; then
    val=$(gen)
    sed -i.bak "s|^${key}=.*|${key}=${val}|" .env && rm -f .env.bak
    echo "init-env: generated $key"
  fi
done

missing=()
for key in N8N_DOMAIN ACME_EMAIL ADMIN_BASIC_AUTH_HASH TELEGRAM_BOT_TOKEN TELEGRAM_OWNER_ID GOOGLE_OAUTH_CLIENT_ID GOOGLE_OAUTH_CLIENT_SECRET; do
  v=$(grep -E "^${key}=" .env | cut -d= -f2- || true)
  case "$v" in ''|*example.com*|REPLACE_WITH*) missing+=("$key");; esac
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "init-env: still to fill in .env: ${missing[*]}"
  echo "          (TELEGRAM_OWNER_ID can be filled after the first start. AI is off by default; GEMINI_API_KEY or OPENAI_API_KEY is needed only if you enable it)"
fi
