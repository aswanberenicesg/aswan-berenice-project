#!/bin/sh
# One-shot n8n setup, run by the n8n-bootstrap service before n8n starts:
#  1. create/update n8n credentials from .env (never written to the repository)
#     - Postgres, Telegram, OpenAI: refreshed on every start (rotating a secret in .env just works)
#     - Google OAuth: created once, then preserved so the tokens from "Sign in with Google" survive
#  2. import the workflows from n8n/workflows/ when they changed, and publish (activate) them
set -eu

WF_DIR=/aswan/workflows
STATE_DIR=/home/node/.n8n
MARKER="$STATE_DIR/.aswan-workflows.sha256"
TMP=$(mktemp -d)
chmod 700 "$TMP"
trap 'rm -rf "$TMP"' EXIT

log() { echo "bootstrap: $*"; }

[ -n "${ASWAN_DB_PASSWORD:-}" ] || { log "ASWAN_DB_PASSWORD is required"; exit 1; }
[ -n "${TELEGRAM_BOT_TOKEN:-}" ] || log "WARNING: TELEGRAM_BOT_TOKEN is empty - notifications cannot be sent until it is set"
# AI keys are optional (AI is off by default). Both credentials always exist so the workflows import
# cleanly; an empty key is stored as a placeholder and is never used because migrate refuses
# AI_ENABLED=true without the selected provider's key.
[ -n "${GEMINI_API_KEY:-}" ] || log "note: GEMINI_API_KEY is empty (needed only with AI_ENABLED=true and AI_PROVIDER=gemini)"
[ -n "${OPENAI_API_KEY:-}" ] || log "note: OPENAI_API_KEY is empty (needed only with AI_ENABLED=true and AI_PROVIDER=openai)"

kinds="postgres telegram openai gemini"
if n8n export:credentials --id=AswanCredGoogle1 --output="$TMP/google-existing.json" >/dev/null 2>&1 \
   && [ -s "$TMP/google-existing.json" ] && [ "${GOOGLE_CREDENTIAL_RESET:-false}" != "true" ]; then
  log "Google credential exists - keeping it (and its OAuth tokens)"
else
  if [ -z "${GOOGLE_OAUTH_CLIENT_ID:-}" ] || [ -z "${GOOGLE_OAUTH_CLIENT_SECRET:-}" ]; then
    log "WARNING: GOOGLE_OAUTH_CLIENT_ID/SECRET empty - creating an empty Google credential to fill in later"
  fi
  kinds="$kinds google"
fi
rm -f "$TMP/google-existing.json"

# shellcheck disable=SC2086
node /aswan/make-credentials.js "$TMP/credentials.json" $kinds
n8n import:credentials --input="$TMP/credentials.json"
rm -f "$TMP/credentials.json"
log "credentials imported: $kinds"

current=$(cat "$WF_DIR"/*.json | sha256sum | cut -d' ' -f1)
previous=$(cat "$MARKER" 2>/dev/null || true)
mode="${ASWAN_WORKFLOW_IMPORT:-on-change}"
if [ "$mode" = "never" ]; then
  log "workflow import disabled (ASWAN_WORKFLOW_IMPORT=never)"
elif [ "$mode" = "always" ] || [ "$current" != "$previous" ]; then
  log "importing workflows"
  n8n import:workflow --separate --input="$WF_DIR"
  # Sub-workflows must be published before the workflows that call them.
  for id in AswanWF04Dispat0 AswanWF03AISumm0 AswanWF08InitSy0 AswanWF06ErrRec0 \
            AswanWF05Daily00 AswanWF01GmailMn AswanWF02DriveMn AswanWF07TgCmds0; do
    n8n publish:workflow --id="$id"
  done
  echo "$current" > "$MARKER"
  log "workflows imported and published"
else
  log "workflows unchanged - skipping import"
fi
log "done"
