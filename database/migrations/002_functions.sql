-- Aswan Berenice Project: stored functions called by the n8n workflows.
-- Every function takes/returns jsonb so each n8n Postgres node is a single
-- parameterized call ($1::jsonb) with no string-built SQL.

-- ---------------------------------------------------------------- configuration
CREATE OR REPLACE FUNCTION aswan.get_config() RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb) FROM aswan.system_config;
$$;

CREATE OR REPLACE FUNCTION aswan.set_config(p_key text, p_value jsonb) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO aswan.system_config (key, value) VALUES (p_key, p_value)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
$$;

-- Merge keys into an object-valued config entry.
CREATE OR REPLACE FUNCTION aswan.merge_config(p_key text, p_patch jsonb) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO aswan.system_config (key, value) VALUES (p_key, p_patch)
  ON CONFLICT (key) DO UPDATE SET value = aswan.system_config.value || EXCLUDED.value, updated_at = now();
$$;

CREATE OR REPLACE FUNCTION aswan.owner_chat_id() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT nullif(trim(both '"' from (value #>> '{}')), '')
  FROM aswan.system_config WHERE key = 'telegram_owner_id' AND value <> 'null'::jsonb;
$$;

-- ---------------------------------------------------------------- cursors
CREATE OR REPLACE FUNCTION aswan.get_cursor(p_name text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT value FROM aswan.monitoring_cursors WHERE name = p_name;
$$;

CREATE OR REPLACE FUNCTION aswan.set_cursor(p_name text, p_value text, p_meta jsonb DEFAULT '{}'::jsonb) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO aswan.monitoring_cursors (name, value, meta, updated_at, last_success_at)
  VALUES (p_name, p_value, coalesce(p_meta, '{}'::jsonb), now(), now())
  ON CONFLICT (name) DO UPDATE
    SET value = EXCLUDED.value,
        meta = aswan.monitoring_cursors.meta || EXCLUDED.meta,
        updated_at = now(), last_success_at = now();
$$;

CREATE OR REPLACE FUNCTION aswan.cursor_error(p_name text, p_error text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO aswan.monitoring_cursors (name, value, last_error_at, last_error)
  VALUES (p_name, NULL, now(), left(p_error, 2000))
  ON CONFLICT (name) DO UPDATE SET last_error_at = now(), last_error = left(p_error, 2000);
$$;

CREATE OR REPLACE FUNCTION aswan.cursor_success(p_name text) RETURNS void
LANGUAGE sql AS $$
  UPDATE aswan.monitoring_cursors SET last_success_at = now() WHERE name = p_name;
$$;

-- Load everything a monitoring run needs in one round trip.
CREATE OR REPLACE FUNCTION aswan.run_context(p_cursor text) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'cfg', aswan.get_config(),
    'cursor', c.value,
    'meta', coalesce(c.meta, '{}'::jsonb),
    'last_success_at', c.last_success_at,
    'owner_chat_id', aswan.owner_chat_id())
  FROM (SELECT 1) one
  LEFT JOIN aswan.monitoring_cursors c ON c.name = p_cursor;
$$;

CREATE OR REPLACE FUNCTION aswan.backoff_minutes(p_attempts integer) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
  SELECT least(360, (2 ^ least(greatest(p_attempts, 0), 9))::integer);
$$;

-- ---------------------------------------------------------------- Gmail
-- p: {ids: [...], source: 'history'|'backfill'|'recovery'|'reconcile', history_id?: text, meta?: {}}
-- Inserts new ids (duplicates ignored) and advances the cursor in the SAME transaction,
-- so a crash can never move the cursor past messages that were not queued.
CREATE OR REPLACE FUNCTION aswan.gmail_enqueue(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_inserted integer := 0;
  v_source text := coalesce(p->>'source', 'history');
BEGIN
  WITH ins AS (
    INSERT INTO aswan.gmail_messages (message_id, source)
    SELECT x, v_source FROM (
      SELECT x, min(o) AS o FROM jsonb_array_elements_text(coalesce(p->'ids', '[]'::jsonb)) WITH ORDINALITY AS t(x, o)
      GROUP BY x) s
    WHERE x ~ '^[A-Za-z0-9_-]{1,64}$'
    ORDER BY o
    ON CONFLICT (message_id) DO NOTHING
    RETURNING 1)
  SELECT count(*) INTO v_inserted FROM ins;

  IF p ? 'history_id' AND coalesce(p->>'history_id', '') <> '' THEN
    PERFORM aswan.set_cursor('gmail_history_id', p->>'history_id', coalesce(p->'meta', '{}'::jsonb));
  END IF;
  RETURN jsonb_build_object('inserted', v_inserted, 'requested', jsonb_array_length(coalesce(p->'ids', '[]'::jsonb)));
END $$;

-- Claim messages to process. Stale leases (crash mid-processing) are re-claimed.
CREATE OR REPLACE FUNCTION aswan.gmail_claim(p_limit integer DEFAULT 20, p_lease_minutes integer DEFAULT 10) RETURNS jsonb
LANGUAGE sql AS $$
  WITH picked AS (
    SELECT id FROM aswan.gmail_messages
    WHERE (status = 'pending' AND next_attempt_at <= now())
       OR (status = 'failed' AND next_attempt_at <= now())
       OR (status = 'processing' AND lease_until < now())
    ORDER BY created_at, id
    LIMIT greatest(1, least(p_limit, 100))
    FOR UPDATE SKIP LOCKED),
  upd AS (
    UPDATE aswan.gmail_messages g
    SET status = 'processing', attempts = g.attempts + 1,
        lease_until = now() + make_interval(mins => p_lease_minutes), updated_at = now()
    FROM picked WHERE g.id = picked.id
    RETURNING g.id, g.message_id, g.attempts, g.source, g.created_at)
  SELECT coalesce(jsonb_agg(jsonb_build_object('message_id', message_id, 'attempts', attempts, 'source', source)
         ORDER BY created_at, id), '[]'::jsonb) FROM upd;
$$;

-- p: {results: [{message_id, status: notified|skipped|failed, error?, skip_reason?, data?: {...parsed}, summary?: {...}}]}
CREATE OR REPLACE FUNCTION aswan.gmail_complete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  r jsonb;
  d jsonb;
  s jsonb;
  v_status text;
  n_ok integer := 0;
  n_fail integer := 0;
BEGIN
  FOR r IN SELECT * FROM jsonb_array_elements(coalesce(p->'results', '[]'::jsonb)) LOOP
    v_status := r->>'status';
    d := coalesce(r->'data', '{}'::jsonb);
    s := r->'summary';
    IF v_status NOT IN ('notified', 'skipped', 'failed') THEN
      RAISE EXCEPTION 'invalid gmail status %', v_status;
    END IF;
    UPDATE aswan.gmail_messages g SET
      status = v_status,
      lease_until = NULL,
      last_error = CASE WHEN v_status = 'failed' THEN left(r->>'error', 2000) ELSE NULL END,
      next_attempt_at = CASE WHEN v_status = 'failed'
                             THEN now() + make_interval(mins => aswan.backoff_minutes(g.attempts))
                             ELSE g.next_attempt_at END,
      skip_reason = CASE WHEN v_status = 'skipped' THEN r->>'skip_reason' ELSE g.skip_reason END,
      thread_id = coalesce(d->>'threadId', g.thread_id),
      sender_name = coalesce(d->>'senderName', g.sender_name),
      sender_email = coalesce(d->>'senderEmail', g.sender_email),
      subject = coalesce(d->>'subject', g.subject),
      received_at = coalesce((d->>'receivedAt')::timestamptz, g.received_at),
      label_ids = coalesce(ARRAY(SELECT jsonb_array_elements_text(d->'labelIds')), g.label_ids),
      attachment_count = coalesce((d->>'attachmentCount')::integer, g.attachment_count),
      attachments = coalesce(d->'attachments', g.attachments),
      language = coalesce(d->>'language', g.language),
      body_length = coalesce((d->>'bodyLength')::integer, g.body_length),
      gmail_url = coalesce(d->>'gmailUrl', g.gmail_url),
      summary = coalesce(s, g.summary),
      ai_status = coalesce(CASE WHEN s IS NULL THEN NULL
                                ELSE coalesce(s->>'ai_status', 'ok') END, g.ai_status),
      importance = coalesce(s->>'importance', g.importance),
      notified_at = CASE WHEN v_status = 'notified' THEN now() ELSE g.notified_at END,
      updated_at = now()
    WHERE g.message_id = r->>'message_id';
    IF v_status = 'failed' THEN
      n_fail := n_fail + 1;
    ELSE
      n_ok := n_ok + 1;
      INSERT INTO aswan.processed_events (event_key, kind) VALUES ('gmail:' || (r->>'message_id'), 'gmail')
      ON CONFLICT (event_key) DO NOTHING;
    END IF;
  END LOOP;
  IF n_ok + n_fail > 0 THEN PERFORM aswan.cursor_success('gmail_history_id'); END IF;
  RETURN jsonb_build_object('completed', n_ok, 'failed', n_fail);
END $$;

-- ---------------------------------------------------------------- Drive
CREATE OR REPLACE FUNCTION aswan.drive_snapshot_json(f aswan.drive_files) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object(
    'file_id', f.file_id, 'name', f.name, 'mime_type', f.mime_type, 'is_folder', f.is_folder,
    'parents', to_jsonb(f.parents), 'trashed', f.trashed,
    'created_time', f.created_time, 'modified_time', f.modified_time, 'version', f.version,
    'md5', f.md5, 'head_revision_id', f.head_revision_id, 'shared', f.shared, 'owned_by_me', f.owned_by_me,
    'web_view_link', f.web_view_link, 'permission_ids', to_jsonb(f.permission_ids),
    'last_modifier_name', f.last_modifier_name, 'last_modifier_email', f.last_modifier_email,
    'size', f.size, 'deleted_at', f.deleted_at);
$$;

-- p: {file_ids: [...]} -> {snapshots: {id: snapshot}, root_id, baseline_at}
CREATE OR REPLACE FUNCTION aswan.drive_snapshots(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'snapshots', coalesce((
      SELECT jsonb_object_agg(f.file_id, aswan.drive_snapshot_json(f))
      FROM aswan.drive_files f
      WHERE f.file_id IN (SELECT jsonb_array_elements_text(coalesce(p->'file_ids', '[]'::jsonb)))), '{}'::jsonb),
    'root_id', (SELECT file_id FROM aswan.drive_files WHERE is_root LIMIT 1),
    'baseline_at', (SELECT meta->>'baseline_at' FROM aswan.monitoring_cursors WHERE name = 'drive_page_token'));
$$;

CREATE OR REPLACE FUNCTION aswan.drive_all_ids() RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(file_id), '[]'::jsonb) FROM aswan.drive_files WHERE deleted_at IS NULL AND NOT is_root;
$$;

CREATE OR REPLACE FUNCTION aswan.drive_upsert_snapshot(s jsonb) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO aswan.drive_files AS f (
    file_id, name, mime_type, is_folder, parents, trashed, created_time, modified_time, version, md5,
    head_revision_id, shared, owned_by_me, web_view_link, permission_ids, last_modifier_name,
    last_modifier_email, size, deleted_at, updated_at)
  VALUES (
    s->>'file_id', coalesce(s->>'name', ''), s->>'mime_type', coalesce((s->>'is_folder')::boolean, false),
    coalesce(ARRAY(SELECT jsonb_array_elements_text(coalesce(s->'parents', '[]'::jsonb))), '{}'),
    coalesce((s->>'trashed')::boolean, false), (s->>'created_time')::timestamptz,
    (s->>'modified_time')::timestamptz, s->>'version', s->>'md5', s->>'head_revision_id',
    coalesce((s->>'shared')::boolean, false), coalesce((s->>'owned_by_me')::boolean, true), s->>'web_view_link',
    CASE WHEN jsonb_typeof(s->'permission_ids') = 'array'
         THEN ARRAY(SELECT jsonb_array_elements_text(s->'permission_ids')) END,
    s->>'last_modifier_name', s->>'last_modifier_email', s->>'size', NULL, now())
  ON CONFLICT (file_id) DO UPDATE SET
    name = EXCLUDED.name, mime_type = EXCLUDED.mime_type, is_folder = EXCLUDED.is_folder,
    parents = EXCLUDED.parents, trashed = EXCLUDED.trashed, created_time = EXCLUDED.created_time,
    modified_time = EXCLUDED.modified_time, version = EXCLUDED.version, md5 = EXCLUDED.md5,
    head_revision_id = EXCLUDED.head_revision_id, shared = EXCLUDED.shared, owned_by_me = EXCLUDED.owned_by_me,
    web_view_link = EXCLUDED.web_view_link, permission_ids = EXCLUDED.permission_ids,
    last_modifier_name = EXCLUDED.last_modifier_name, last_modifier_email = EXCLUDED.last_modifier_email,
    size = EXCLUDED.size, deleted_at = NULL, updated_at = now();
$$;

-- Human-readable folder path ("ملفاتي / Projects / 2026") from the first parent.
CREATE OR REPLACE FUNCTION aswan.drive_folder_path(p_parents text[]) RETURNS text
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE up(file_id, name, parent, is_root, depth) AS (
    SELECT f.file_id, f.name, f.parents[1], f.is_root, 1
    FROM aswan.drive_files f WHERE f.file_id = p_parents[1]
    UNION ALL
    SELECT f.file_id, f.name, f.parents[1], f.is_root, up.depth + 1
    FROM aswan.drive_files f JOIN up ON f.file_id = up.parent
    WHERE up.depth < 30 AND NOT up.is_root)
  SELECT CASE
    WHEN p_parents IS NULL OR cardinality(p_parents) = 0 THEN NULL
    WHEN NOT EXISTS (SELECT 1 FROM up) THEN NULL
    ELSE (SELECT string_agg(CASE WHEN is_root THEN 'ملفاتي' ELSE name END, ' / ' ORDER BY depth DESC) FROM up)
  END;
$$;

-- p: {events: [...], snapshots: [...], tombstones: [...], cursor?: text, cursor_meta?: {}}
-- Atomic: events + snapshots + cursor advance commit together.
CREATE OR REPLACE FUNCTION aswan.drive_record(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  e jsonb;
  s jsonb;
  v_cooldown integer := coalesce((aswan.get_config()->'drive'->>'modify_cooldown_minutes')::integer, 10);
  v_status text;
  v_inserted integer := 0;
  v_suppressed integer := 0;
  v_rows integer;
BEGIN
  -- Events first: folder paths are computed from the snapshots as they were BEFORE this batch
  -- for previous_folder_path, and AFTER it for folder_path (below).
  FOR e IN SELECT * FROM jsonb_array_elements(coalesce(p->'events', '[]'::jsonb)) LOOP
    v_status := 'pending';
    IF e->>'operation' = 'modified' AND EXISTS (
        SELECT 1 FROM aswan.drive_events d
        WHERE d.file_id = e->>'file_id' AND d.operation = 'modified'
          AND d.status IN ('pending', 'processing', 'notified')
          AND d.created_at > now() - make_interval(mins => v_cooldown)) THEN
      v_status := 'suppressed';
    END IF;
    INSERT INTO aswan.drive_events (
      event_key, file_id, operation, file_name, mime_type, is_folder, parents, previous_name, previous_parents,
      previous_folder_path, modified_time, change_time, actor_name, actor_email, web_view_link, details, source, status)
    VALUES (
      e->>'event_key', e->>'file_id', e->>'operation', e->>'file_name', e->>'mime_type',
      coalesce((e->>'is_folder')::boolean, false),
      coalesce(ARRAY(SELECT jsonb_array_elements_text(coalesce(e->'parents', '[]'::jsonb))), '{}'),
      e->>'previous_name',
      CASE WHEN jsonb_typeof(e->'previous_parents') = 'array'
           THEN ARRAY(SELECT jsonb_array_elements_text(e->'previous_parents')) END,
      CASE WHEN jsonb_typeof(e->'previous_parents') = 'array'
           THEN aswan.drive_folder_path(ARRAY(SELECT jsonb_array_elements_text(e->'previous_parents'))) END,
      (e->>'modified_time')::timestamptz, coalesce((e->>'change_time')::timestamptz, now()),
      e->>'actor_name', e->>'actor_email', e->>'web_view_link', coalesce(e->'details', '{}'::jsonb),
      coalesce(e->>'source', 'changes'), v_status)
    ON CONFLICT (event_key) DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows > 0 THEN
      IF v_status = 'suppressed' THEN v_suppressed := v_suppressed + 1; ELSE v_inserted := v_inserted + 1; END IF;
    END IF;
  END LOOP;

  FOR s IN SELECT * FROM jsonb_array_elements(coalesce(p->'snapshots', '[]'::jsonb)) LOOP
    PERFORM aswan.drive_upsert_snapshot(s);
  END LOOP;

  UPDATE aswan.drive_files SET deleted_at = now(), updated_at = now()
  WHERE file_id IN (SELECT jsonb_array_elements_text(coalesce(p->'tombstones', '[]'::jsonb)))
    AND deleted_at IS NULL;

  IF coalesce(p->>'cursor', '') <> '' THEN
    PERFORM aswan.set_cursor('drive_page_token', p->>'cursor', coalesce(p->'cursor_meta', '{}'::jsonb));
  ELSIF coalesce((p->>'mark_success')::boolean, false) THEN
    PERFORM aswan.cursor_success('drive_page_token');
  END IF;
  RETURN jsonb_build_object('inserted', v_inserted, 'suppressed', v_suppressed);
END $$;

-- p: {token, root: {file_id, name}, files: [snapshots], baseline_at?}
-- Silent baseline: stores metadata of all existing files without creating events.
CREATE OR REPLACE FUNCTION aswan.drive_init(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  s jsonb;
  n integer := 0;
BEGIN
  IF p ? 'root' AND coalesce(p->'root'->>'file_id', '') <> '' THEN
    INSERT INTO aswan.drive_files (file_id, name, mime_type, is_folder, is_root)
    VALUES (p->'root'->>'file_id', coalesce(p->'root'->>'name', 'My Drive'), 'application/vnd.google-apps.folder', true, true)
    ON CONFLICT (file_id) DO UPDATE SET is_root = true, is_folder = true, deleted_at = NULL, updated_at = now();
  END IF;
  FOR s IN SELECT * FROM jsonb_array_elements(coalesce(p->'files', '[]'::jsonb)) LOOP
    PERFORM aswan.drive_upsert_snapshot(s);
    n := n + 1;
  END LOOP;
  IF coalesce(p->>'token', '') <> '' THEN
    PERFORM aswan.set_cursor('drive_page_token', p->>'token',
      jsonb_build_object('baseline_at', coalesce(p->>'baseline_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))));
  END IF;
  RETURN jsonb_build_object('snapshots', n);
END $$;

CREATE OR REPLACE FUNCTION aswan.drive_event_json(d aswan.drive_events) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT to_jsonb(d) - 'parents' - 'previous_parents' || jsonb_build_object(
    'folder_path', coalesce(d.folder_path, aswan.drive_folder_path(d.parents)));
$$;

CREATE OR REPLACE FUNCTION aswan.drive_claim(p_limit integer DEFAULT 30, p_lease_minutes integer DEFAULT 10) RETURNS jsonb
LANGUAGE sql AS $$
  WITH picked AS (
    SELECT id FROM aswan.drive_events
    WHERE (status IN ('pending', 'failed') AND next_attempt_at <= now())
       OR (status = 'processing' AND lease_until < now())
    ORDER BY created_at, id
    LIMIT greatest(1, least(p_limit, 200))
    FOR UPDATE SKIP LOCKED),
  upd AS (
    UPDATE aswan.drive_events d
    SET status = 'processing', attempts = d.attempts + 1,
        lease_until = now() + make_interval(mins => p_lease_minutes),
        folder_path = coalesce(d.folder_path, aswan.drive_folder_path(d.parents))
    FROM picked WHERE d.id = picked.id
    RETURNING d.*)
  SELECT coalesce(jsonb_agg(aswan.drive_event_json(upd) ORDER BY upd.created_at, upd.id), '[]'::jsonb) FROM upd;
$$;

-- p: {results: [{id, status: notified|failed, error?}]}
CREATE OR REPLACE FUNCTION aswan.drive_complete(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  r jsonb;
  n_ok integer := 0;
  n_fail integer := 0;
BEGIN
  FOR r IN SELECT * FROM jsonb_array_elements(coalesce(p->'results', '[]'::jsonb)) LOOP
    IF r->>'status' = 'notified' THEN
      UPDATE aswan.drive_events SET status = 'notified', notified_at = now(), lease_until = NULL, last_error = NULL
      WHERE id = (r->>'id')::bigint;
      INSERT INTO aswan.processed_events (event_key, kind)
      SELECT event_key, 'drive' FROM aswan.drive_events WHERE id = (r->>'id')::bigint
      ON CONFLICT (event_key) DO NOTHING;
      n_ok := n_ok + 1;
    ELSE
      UPDATE aswan.drive_events d SET status = 'failed', lease_until = NULL, last_error = left(r->>'error', 2000),
        next_attempt_at = now() + make_interval(mins => aswan.backoff_minutes(d.attempts))
      WHERE id = (r->>'id')::bigint;
      n_fail := n_fail + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('completed', n_ok, 'failed', n_fail);
END $$;

-- ---------------------------------------------------------------- Telegram deliveries
-- p: {items: [{dedupe_key, event_type, event_ref?, text, details_callback?}]}
-- Returns one entry per item with should_send. A message already sent is never re-sent.
CREATE OR REPLACE FUNCTION aswan.delivery_begin(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  it jsonb;
  v_chat text := aswan.owner_chat_id();
  v_row aswan.notification_deliveries;
  v_out jsonb := '[]'::jsonb;
  v_send boolean;
BEGIN
  FOR it IN SELECT * FROM jsonb_array_elements(coalesce(p->'items', '[]'::jsonb)) LOOP
    IF coalesce(it->>'dedupe_key', '') = '' THEN
      RAISE EXCEPTION 'delivery item without dedupe_key';
    END IF;
    INSERT INTO aswan.notification_deliveries (dedupe_key, event_type, event_ref, chat_id, text, details_callback, status)
    VALUES (it->>'dedupe_key', coalesce(it->>'event_type', 'system'), it->>'event_ref', v_chat, it->>'text',
            it->>'details_callback', 'pending')
    ON CONFLICT (dedupe_key) DO NOTHING;

    SELECT * INTO v_row FROM aswan.notification_deliveries WHERE dedupe_key = it->>'dedupe_key' FOR UPDATE;
    v_send := v_row.status = 'pending'
           OR (v_row.status = 'failed')
           OR (v_row.status = 'sending' AND v_row.updated_at < now() - interval '10 minutes');
    IF v_send AND v_chat IS NULL THEN
      UPDATE aswan.notification_deliveries SET status = 'failed', last_error = 'owner_not_configured',
        attempts = attempts + 1, next_attempt_at = now() + interval '10 minutes', updated_at = now()
      WHERE id = v_row.id RETURNING * INTO v_row;
      v_send := false;
    ELSIF v_send THEN
      UPDATE aswan.notification_deliveries SET status = 'sending', attempts = attempts + 1, chat_id = v_chat,
        text = coalesce(it->>'text', text), details_callback = coalesce(it->>'details_callback', details_callback),
        updated_at = now()
      WHERE id = v_row.id RETURNING * INTO v_row;
    END IF;
    v_out := v_out || jsonb_build_object(
      'id', v_row.id, 'dedupe_key', v_row.dedupe_key, 'should_send', v_send, 'chat_id', v_row.chat_id,
      'text', v_row.text, 'details_callback', coalesce(v_row.details_callback, ''),
      'status', CASE WHEN v_row.status = 'sent' THEN 'duplicate' ELSE v_row.status END,
      'event_type', v_row.event_type, 'event_ref', v_row.event_ref);
  END LOOP;
  RETURN v_out;
END $$;

-- p: {results: [{id, ok, telegram_message_id?, error?}]} -> [{id, dedupe_key, status}]
CREATE OR REPLACE FUNCTION aswan.delivery_finish(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  r jsonb;
BEGIN
  FOR r IN SELECT * FROM jsonb_array_elements(coalesce(p->'results', '[]'::jsonb)) LOOP
    IF coalesce((r->>'ok')::boolean, false) THEN
      UPDATE aswan.notification_deliveries SET status = 'sent', sent_at = now(), last_error = NULL,
        telegram_message_id = nullif(r->>'telegram_message_id', '')::bigint, updated_at = now()
      WHERE id = (r->>'id')::bigint;
    ELSE
      UPDATE aswan.notification_deliveries d SET status = 'failed', last_error = left(r->>'error', 2000),
        next_attempt_at = now() + make_interval(mins => aswan.backoff_minutes(d.attempts)), updated_at = now()
      WHERE id = (r->>'id')::bigint;
    END IF;
  END LOOP;
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object('id', d.id, 'dedupe_key', d.dedupe_key,
                                        'status', d.status, 'error', d.last_error))
    FROM aswan.notification_deliveries d
    WHERE d.id IN (SELECT (x->>'id')::bigint FROM jsonb_array_elements(coalesce(p->'results', '[]'::jsonb)) x)), '[]'::jsonb);
END $$;

-- Failed deliveries whose backoff elapsed (re-dispatched by workflow 06).
CREATE OR REPLACE FUNCTION aswan.delivery_retry_candidates(p_limit integer DEFAULT 20) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'dedupe_key', dedupe_key, 'event_type', event_type, 'event_ref', event_ref,
      'text', text, 'details_callback', coalesce(details_callback, '')) ORDER BY created_at), '[]'::jsonb)
  FROM (SELECT * FROM aswan.notification_deliveries
        WHERE status = 'failed' AND next_attempt_at <= now() AND text IS NOT NULL
        ORDER BY created_at LIMIT p_limit) d;
$$;

-- ---------------------------------------------------------------- errors & security
-- p: {fingerprint, workflow_id, workflow_name, node_name, execution_id, message, service, severity, arabic, context}
CREATE OR REPLACE FUNCTION aswan.log_error(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_throttle integer := coalesce((aswan.get_config()->'health'->>'alert_throttle_minutes')::integer, 30);
  v_fp text := coalesce(p->>'fingerprint', 'unknown');
  v_last_alert timestamptz;
  v_count integer;
  v_alert boolean;
  v_sev text := CASE WHEN p->>'severity' IN ('critical', 'error', 'warning') THEN p->>'severity' ELSE 'error' END;
BEGIN
  SELECT max(created_at) INTO v_last_alert FROM aswan.workflow_errors WHERE fingerprint = v_fp AND alerted;
  v_alert := v_last_alert IS NULL OR v_last_alert < now() - make_interval(mins => v_throttle);
  SELECT count(*) + 1 INTO v_count FROM aswan.workflow_errors
  WHERE fingerprint = v_fp AND created_at >= coalesce(v_last_alert, now() - make_interval(mins => v_throttle));
  INSERT INTO aswan.workflow_errors (fingerprint, workflow_id, workflow_name, node_name, execution_id, message,
                                     service, severity, arabic, context, alerted)
  VALUES (v_fp, p->>'workflow_id', p->>'workflow_name', p->>'node_name', p->>'execution_id', left(p->>'message', 4000),
          p->>'service', v_sev, p->>'arabic', coalesce(p->'context', '{}'::jsonb), v_alert);
  RETURN jsonb_build_object('should_alert', v_alert AND aswan.owner_chat_id() IS NOT NULL,
                            'occurrences', v_count, 'chat_id', aswan.owner_chat_id());
END $$;

-- Rate-limited reply decision for unauthorized Telegram users (max 1 reply / 10 min / user).
CREATE OR REPLACE FUNCTION aswan.log_unauthorized(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_reply boolean;
BEGIN
  SELECT NOT EXISTS (
    SELECT 1 FROM aswan.unauthorized_attempts
    WHERE telegram_user_id = p->>'user_id' AND replied AND created_at > now() - interval '10 minutes')
  INTO v_reply;
  INSERT INTO aswan.unauthorized_attempts (telegram_user_id, username, text_preview, replied)
  VALUES (p->>'user_id', left(p->>'username', 64), left(p->>'text_preview', 64), v_reply);
  RETURN jsonb_build_object('should_reply', v_reply);
END $$;

-- ---------------------------------------------------------------- reporting
CREATE OR REPLACE FUNCTION aswan.local_day_bounds(p_day date, p_tz text, OUT day_start timestamptz, OUT day_end timestamptz)
LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_day::timestamp AT TIME ZONE p_tz), ((p_day + 1)::timestamp AT TIME ZONE p_tz);
$$;

CREATE OR REPLACE FUNCTION aswan.activity_stats(p_start timestamptz, p_end timestamptz) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  WITH g AS (
    SELECT * FROM aswan.gmail_messages
    WHERE coalesce(received_at, created_at) >= p_start AND coalesce(received_at, created_at) < p_end
      AND status <> 'skipped'),
  d AS (
    SELECT * FROM aswan.drive_events WHERE created_at >= p_start AND created_at < p_end)
  SELECT jsonb_build_object(
    'day_start', p_start,
    'gmail', jsonb_build_object(
      'total', (SELECT count(*) FROM g),
      'important', (SELECT count(*) FROM g WHERE importance = 'high' OR (summary->>'requires_response')::boolean),
      'with_attachments', (SELECT count(*) FROM g WHERE attachment_count > 0),
      'ai_unavailable', (SELECT count(*) FROM g WHERE ai_status = 'unavailable')),
    'drive', jsonb_build_object(
      'total', (SELECT count(*) FROM d),
      'created', (SELECT count(DISTINCT file_id) FROM d WHERE operation IN ('created', 'folder_created', 'added')),
      'modified', (SELECT count(DISTINCT file_id) FROM d WHERE operation = 'modified'),
      'deleted', (SELECT count(DISTINCT file_id) FROM d WHERE operation IN ('deleted', 'trashed')),
      'shared', (SELECT count(DISTINCT file_id) FROM d WHERE operation IN ('shared', 'permissions_changed')),
      'other', (SELECT count(*) FROM d WHERE operation IN ('renamed', 'folder_renamed', 'moved', 'restored'))),
    'ai', jsonb_build_object(
      'actions', coalesce((SELECT jsonb_agg(a) FROM (
          SELECT DISTINCT ON (a) a, imp, ts FROM (
            SELECT jsonb_array_elements_text(coalesce(summary->'required_actions', '[]'::jsonb)) AS a,
                   CASE importance WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END AS imp,
                   coalesce(received_at, created_at) AS ts
            FROM g) x ORDER BY a, imp) y), '[]'::jsonb),
      'pending_requests', coalesce((SELECT jsonb_agg(DISTINCT r) FROM (
          SELECT jsonb_array_elements_text(coalesce(summary->'response_requests', '[]'::jsonb)) AS r FROM g) x), '[]'::jsonb),
      'deadlines', coalesce((SELECT jsonb_agg(dl) FROM (
          SELECT jsonb_array_elements(coalesce(summary->'deadlines', '[]'::jsonb)) AS dl FROM g) x), '[]'::jsonb)));
$$;

-- p: {day: 'YYYY-MM-DD', tz}
CREATE OR REPLACE FUNCTION aswan.daily_stats(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_tz text := coalesce(p->>'tz', 'Africa/Cairo');
  v_day date := (p->>'day')::date;
  b record;
BEGIN
  IF EXISTS (SELECT 1 FROM aswan.notification_deliveries WHERE dedupe_key = 'daily:' || v_day AND status = 'sent') THEN
    RETURN jsonb_build_object('already_sent', true, 'day', v_day);
  END IF;
  SELECT * INTO b FROM aswan.local_day_bounds(v_day, v_tz);
  RETURN aswan.activity_stats(b.day_start, b.day_end) || jsonb_build_object('already_sent', false, 'day', v_day);
END $$;

CREATE OR REPLACE FUNCTION aswan.status_report() RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'cursors', coalesce((SELECT jsonb_object_agg(name, jsonb_build_object(
        'value', CASE WHEN value IS NULL THEN NULL ELSE 'set' END,
        'last_success_at', last_success_at, 'last_error_at', last_error_at, 'last_error', last_error,
        'healthy', value IS NOT NULL AND last_success_at IS NOT NULL
                   AND last_success_at > now() - make_interval(mins => coalesce((aswan.get_config()->'health'->>'stale_minutes')::integer, 15))
                   AND (last_error_at IS NULL OR last_error_at < last_success_at)))
      FROM aswan.monitoring_cursors), '{}'::jsonb),
    'ai', jsonb_build_object(
      'enabled', coalesce((aswan.get_config()->'ai'->>'enabled')::boolean, false),
      'provider', coalesce(aswan.get_config()->'ai'->>'provider', 'gemini'),
      'last_status', (SELECT ai_status FROM aswan.gmail_messages WHERE ai_status IS NOT NULL ORDER BY updated_at DESC LIMIT 1)),
    'queue', jsonb_build_object(
      'gmail_pending', (SELECT count(*) FROM aswan.gmail_messages WHERE status IN ('pending', 'processing', 'failed')),
      'drive_pending', (SELECT count(*) FROM aswan.drive_events WHERE status IN ('pending', 'processing', 'failed')),
      'deliveries_failed', (SELECT count(*) FROM aswan.notification_deliveries WHERE status = 'failed')),
    'errors_24h', (SELECT count(*) FROM aswan.workflow_errors WHERE created_at > now() - interval '24 hours'));
$$;

-- Data for Telegram bot commands. p: {action, ref?, tz?, limit?}
CREATE OR REPLACE FUNCTION aswan.bot_query(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_action text := p->>'action';
  v_tz text := coalesce(p->>'tz', 'Africa/Cairo');
  v_limit integer := least(greatest(coalesce((p->>'limit')::integer, 10), 1), 20);
  b record;
BEGIN
  IF v_action = 'status' THEN
    RETURN aswan.status_report();
  ELSIF v_action = 'today' THEN
    SELECT * INTO b FROM aswan.local_day_bounds((now() AT TIME ZONE v_tz)::date, v_tz);
    RETURN aswan.activity_stats(b.day_start, b.day_end) || jsonb_build_object(
      'recent_gmail', coalesce((SELECT jsonb_agg(x) FROM (
        SELECT message_id, sender_name, sender_email, subject, received_at FROM aswan.gmail_messages
        WHERE coalesce(received_at, created_at) >= b.day_start AND status <> 'skipped'
        ORDER BY coalesce(received_at, created_at) DESC LIMIT 5) x), '[]'::jsonb));
  ELSIF v_action = 'gmail' THEN
    RETURN coalesce((SELECT jsonb_agg(x) FROM (
      SELECT message_id, sender_name, sender_email, subject, received_at, attachment_count, importance, status
      FROM aswan.gmail_messages WHERE status IN ('notified', 'pending', 'processing', 'failed')
      ORDER BY coalesce(received_at, created_at) DESC LIMIT v_limit) x), '[]'::jsonb);
  ELSIF v_action = 'drive' THEN
    RETURN coalesce((SELECT jsonb_agg(x) FROM (
      SELECT id, file_name, operation, mime_type, change_time, created_at, status FROM aswan.drive_events
      ORDER BY created_at DESC, id DESC LIMIT v_limit) x), '[]'::jsonb);
  ELSIF v_action = 'details_gmail' THEN
    RETURN (SELECT to_jsonb(g) - 'label_ids' FROM aswan.gmail_messages g WHERE message_id = p->>'ref');
  ELSIF v_action = 'details_drive' THEN
    IF coalesce(p->>'ref', '') !~ '^\d{1,18}$' THEN RETURN NULL; END IF;
    RETURN (SELECT aswan.drive_event_json(d) FROM aswan.drive_events d WHERE id = (p->>'ref')::bigint);
  END IF;
  RETURN NULL;
END $$;

-- Health check run every few minutes by workflow 06.
CREATE OR REPLACE FUNCTION aswan.health_check() RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  cfg jsonb := aswan.get_config()->'health';
  v_stale integer := coalesce((cfg->>'stale_minutes')::integer, 15);
  v_max integer := coalesce((cfg->>'max_attempts_alert')::integer, 5);
  v_issues jsonb := '[]'::jsonb;
  v_n integer;
  v_alert jsonb;
  c record;
BEGIN
  FOR c IN SELECT * FROM aswan.monitoring_cursors WHERE name IN ('gmail_history_id', 'drive_page_token') AND value IS NOT NULL LOOP
    IF c.last_success_at IS NULL OR c.last_success_at < now() - make_interval(mins => v_stale) THEN
      v_issues := v_issues || jsonb_build_object(
        'code', CASE c.name WHEN 'gmail_history_id' THEN 'gmail_stale' ELSE 'drive_stale' END,
        'detail', coalesce(left(c.last_error, 120), ''));
    END IF;
  END LOOP;
  SELECT count(*) INTO v_n FROM aswan.gmail_messages WHERE status = 'failed' AND attempts >= v_max;
  IF v_n > 0 THEN v_issues := v_issues || jsonb_build_object('code', 'gmail_backlog', 'detail', v_n); END IF;
  SELECT count(*) INTO v_n FROM aswan.drive_events WHERE status = 'failed' AND attempts >= v_max;
  IF v_n > 0 THEN v_issues := v_issues || jsonb_build_object('code', 'drive_backlog', 'detail', v_n); END IF;
  SELECT count(*) INTO v_n FROM aswan.notification_deliveries WHERE status = 'failed' AND attempts >= v_max;
  IF v_n > 0 THEN v_issues := v_issues || jsonb_build_object('code', 'delivery_backlog', 'detail', v_n); END IF;

  IF jsonb_array_length(v_issues) = 0 THEN
    RETURN jsonb_build_object('issues', v_issues, 'should_alert', false);
  END IF;
  v_alert := aswan.log_error(jsonb_build_object(
    'fingerprint', 'health:' || (SELECT string_agg(x->>'code', ',' ORDER BY x->>'code') FROM jsonb_array_elements(v_issues) x),
    'workflow_name', '06 - Error Monitoring and Recovery', 'node_name', 'Health check',
    'message', v_issues::text, 'service', 'health', 'severity', 'warning'));
  RETURN jsonb_build_object('issues', v_issues, 'should_alert', (v_alert->>'should_alert')::boolean,
                            'chat_id', v_alert->>'chat_id');
END $$;

-- Retention: remove old message texts and logs (privacy). Run daily by workflow 08.
CREATE OR REPLACE FUNCTION aswan.purge_old() RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_days integer := coalesce((aswan.get_config()->'health'->>'retention_days')::integer, 180);
  n1 integer; n2 integer; n3 integer;
BEGIN
  UPDATE aswan.notification_deliveries SET text = NULL
  WHERE status = 'sent' AND sent_at < now() - make_interval(days => least(v_days, 90)) AND text IS NOT NULL;
  GET DIAGNOSTICS n1 = ROW_COUNT;
  DELETE FROM aswan.workflow_errors WHERE created_at < now() - make_interval(days => v_days);
  GET DIAGNOSTICS n2 = ROW_COUNT;
  DELETE FROM aswan.unauthorized_attempts WHERE created_at < now() - make_interval(days => v_days);
  GET DIAGNOSTICS n3 = ROW_COUNT;
  RETURN jsonb_build_object('delivery_texts_cleared', n1, 'errors_deleted', n2, 'unauthorized_deleted', n3);
END $$;

-- p: {keys: [...]} -> {dedupe_key: {status, error}}
CREATE OR REPLACE FUNCTION aswan.delivery_status(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_object_agg(dedupe_key, jsonb_build_object('status', status, 'error', last_error)), '{}'::jsonb)
  FROM aswan.notification_deliveries
  WHERE dedupe_key IN (SELECT jsonb_array_elements_text(coalesce(p->'keys', '[]'::jsonb)));
$$;
