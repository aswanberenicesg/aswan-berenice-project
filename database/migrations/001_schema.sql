-- Aswan Berenice Project: core schema.
-- Applied by scripts/migrate.sh (tracked in aswan.schema_migrations). Idempotent.

CREATE SCHEMA IF NOT EXISTS aswan;

CREATE TABLE IF NOT EXISTS aswan.schema_migrations (
  version     text PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- Non-secret runtime configuration (secrets live in n8n credentials / .env only).
CREATE TABLE IF NOT EXISTS aswan.system_config (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  description text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Monitoring cursors: Gmail historyId, Drive page token, baselines.
CREATE TABLE IF NOT EXISTS aswan.monitoring_cursors (
  name             text PRIMARY KEY,
  value            text,
  meta             jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_success_at  timestamptz,
  last_error_at    timestamptz,
  last_error       text
);

-- One row per Gmail message seen. message_id UNIQUE = duplicate prevention.
-- Full bodies are NOT stored; only metadata and the AI summary.
CREATE TABLE IF NOT EXISTS aswan.gmail_messages (
  id                bigserial PRIMARY KEY,
  message_id        text NOT NULL UNIQUE,
  thread_id         text,
  source            text NOT NULL DEFAULT 'history'
                    CHECK (source IN ('history', 'backfill', 'recovery', 'reconcile')),
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'processing', 'notified', 'skipped', 'failed')),
  attempts          integer NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz NOT NULL DEFAULT now(),
  lease_until       timestamptz,
  last_error        text,
  sender_name       text,
  sender_email      text,
  subject           text,
  received_at       timestamptz,
  label_ids         text[] NOT NULL DEFAULT '{}',
  attachment_count  integer NOT NULL DEFAULT 0,
  attachments       jsonb NOT NULL DEFAULT '[]'::jsonb,
  language          text,
  body_length       integer,
  summary           jsonb,
  ai_status         text CHECK (ai_status IN ('ok', 'unavailable', 'disabled')),
  importance        text CHECK (importance IN ('high', 'normal', 'low')),
  gmail_url         text,
  skip_reason       text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  notified_at       timestamptz
);
CREATE INDEX IF NOT EXISTS gmail_messages_queue_idx ON aswan.gmail_messages (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS gmail_messages_received_idx ON aswan.gmail_messages (received_at DESC);
CREATE INDEX IF NOT EXISTS gmail_messages_created_idx ON aswan.gmail_messages (created_at DESC);

-- Last known metadata of every Drive file/folder (needed to detect rename/move/delete).
CREATE TABLE IF NOT EXISTS aswan.drive_files (
  file_id              text PRIMARY KEY,
  name                 text NOT NULL DEFAULT '',
  mime_type            text,
  is_folder            boolean NOT NULL DEFAULT false,
  is_root              boolean NOT NULL DEFAULT false,
  parents              text[] NOT NULL DEFAULT '{}',
  trashed              boolean NOT NULL DEFAULT false,
  created_time         timestamptz,
  modified_time        timestamptz,
  version              text,
  md5                  text,
  head_revision_id     text,
  shared               boolean NOT NULL DEFAULT false,
  owned_by_me          boolean NOT NULL DEFAULT true,
  web_view_link        text,
  permission_ids       text[],
  last_modifier_name   text,
  last_modifier_email  text,
  size                 text,
  deleted_at           timestamptz,
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS drive_files_folders_idx ON aswan.drive_files (file_id) WHERE is_folder;

-- Detected Drive events. event_key UNIQUE = idempotency.
CREATE TABLE IF NOT EXISTS aswan.drive_events (
  id                    bigserial PRIMARY KEY,
  event_key             text NOT NULL UNIQUE,
  file_id               text NOT NULL,
  operation             text NOT NULL CHECK (operation IN (
                          'created', 'folder_created', 'modified', 'renamed', 'folder_renamed', 'moved',
                          'trashed', 'restored', 'deleted', 'shared', 'permissions_changed', 'added')),
  file_name             text,
  mime_type             text,
  is_folder             boolean NOT NULL DEFAULT false,
  parents               text[] NOT NULL DEFAULT '{}',
  previous_name         text,
  previous_parents      text[],
  folder_path           text,
  previous_folder_path  text,
  modified_time         timestamptz,
  change_time           timestamptz,
  actor_name            text,
  actor_email           text,
  web_view_link         text,
  details               jsonb NOT NULL DEFAULT '{}'::jsonb,
  source                text NOT NULL DEFAULT 'changes' CHECK (source IN ('changes', 'reconcile')),
  status                text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'processing', 'notified', 'suppressed', 'failed')),
  attempts              integer NOT NULL DEFAULT 0,
  next_attempt_at       timestamptz NOT NULL DEFAULT now(),
  lease_until           timestamptz,
  last_error            text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  notified_at           timestamptz
);
CREATE INDEX IF NOT EXISTS drive_events_queue_idx ON aswan.drive_events (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS drive_events_file_idx ON aswan.drive_events (file_id, operation, created_at DESC);
CREATE INDEX IF NOT EXISTS drive_events_created_idx ON aswan.drive_events (created_at DESC);

-- Ledger of fully processed event ids (gmail:<id>, drive:<key>, daily:<date>).
CREATE TABLE IF NOT EXISTS aswan.processed_events (
  event_key     text PRIMARY KEY,
  kind          text NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now()
);

-- Every Telegram message the system sends. dedupe_key UNIQUE prevents double sends.
CREATE TABLE IF NOT EXISTS aswan.notification_deliveries (
  id                   bigserial PRIMARY KEY,
  dedupe_key           text NOT NULL UNIQUE,
  event_type           text NOT NULL,
  event_ref            text,
  chat_id              text,
  text                 text,
  details_callback     text,
  status               text NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempts             integer NOT NULL DEFAULT 0,
  next_attempt_at      timestamptz NOT NULL DEFAULT now(),
  telegram_message_id  bigint,
  last_error           text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  sent_at              timestamptz
);
CREATE INDEX IF NOT EXISTS deliveries_retry_idx ON aswan.notification_deliveries (status, next_attempt_at);

-- Workflow execution errors (from the n8n Error Trigger and health checks).
CREATE TABLE IF NOT EXISTS aswan.workflow_errors (
  id             bigserial PRIMARY KEY,
  fingerprint    text NOT NULL,
  workflow_id    text,
  workflow_name  text,
  node_name      text,
  execution_id   text,
  message        text,
  service        text,
  severity       text NOT NULL DEFAULT 'error' CHECK (severity IN ('critical', 'error', 'warning')),
  arabic         text,
  context        jsonb NOT NULL DEFAULT '{}'::jsonb,
  alerted        boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workflow_errors_fp_idx ON aswan.workflow_errors (fingerprint, created_at DESC);

-- Telegram users who tried to use the bot without authorization.
CREATE TABLE IF NOT EXISTS aswan.unauthorized_attempts (
  id                bigserial PRIMARY KEY,
  telegram_user_id  text,
  username          text,
  text_preview      text,
  replied           boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS unauthorized_user_idx ON aswan.unauthorized_attempts (telegram_user_id, created_at DESC);

-- Default configuration (never overwrites existing values).
INSERT INTO aswan.system_config (key, value, description) VALUES
  ('timezone', '"Africa/Cairo"', 'IANA timezone for dates and the daily summary'),
  ('language', '"ar"', 'Notification language'),
  ('telegram_owner_id', 'null', 'Numeric Telegram user id of the only authorized user'),
  ('gmail', '{"include_spam": false, "include_trash": false, "batch_size": 20, "body_max_chars": 12000, "start_from": null, "account_index": 0}', 'Gmail monitoring options; start_from = ISO date to backfill from on first sync, null = only new mail'),
  ('drive', '{"burst_threshold": 15, "modify_cooldown_minutes": 10, "batch_size": 30}', 'Drive monitoring options'),
  ('ai', '{"enabled": false, "model": "gpt-4o-mini", "max_input_chars": 12000, "temperature": 0.1, "max_output_tokens": 700}', 'OpenAI summarization options'),
  ('daily_summary', '{"enabled": true, "hour": 21, "minute": 0}', 'Daily summary local time'),
  ('api', '{"gmail_base": "https://gmail.googleapis.com", "drive_base": "https://www.googleapis.com", "openai_base": "https://api.openai.com"}', 'API base URLs (overridden only in automated tests)'),
  ('health', '{"stale_minutes": 15, "alert_throttle_minutes": 30, "max_attempts_alert": 5, "retention_days": 180}', 'Health check and retention options')
ON CONFLICT (key) DO NOTHING;
