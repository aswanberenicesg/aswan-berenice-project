'use strict';
/**
 * Database tests against a real PostgreSQL with the migrations applied.
 * Connects as the least-privilege application role (aswan_app) to also verify grants.
 *
 *   TEST_DATABASE_URL=postgres://aswan_app:pw@127.0.0.1:55432/aswan
 *   TEST_ADMIN_DATABASE_URL=postgres://admin:pw@127.0.0.1:55432/aswan   (for reset only)
 *
 * Skipped when TEST_DATABASE_URL is not set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL || URL;
const skip = !URL && 'TEST_DATABASE_URL not set';

let pg;
let db;
let admin;

async function q(sql, params) {
  return (await db.query(sql, params)).rows;
}
async function call(fn, arg) {
  const rows = await q(`SELECT aswan.${fn}($1::jsonb) AS r`, [JSON.stringify(arg)]);
  return rows[0].r;
}

test.before(async () => {
  if (skip) return;
  pg = require('pg');
  db = new pg.Client({ connectionString: URL });
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await db.connect();
  await admin.connect();
  await admin.query(`TRUNCATE aswan.gmail_messages, aswan.drive_files, aswan.drive_events, aswan.processed_events,
    aswan.notification_deliveries, aswan.workflow_errors, aswan.unauthorized_attempts, aswan.monitoring_cursors RESTART IDENTITY`);
  await admin.query(`SELECT aswan.set_config('telegram_owner_id', '"111222333"')`);
});

test.after(async () => {
  if (db) await db.end();
  if (admin) await admin.end();
});

test('config defaults and owner id', { skip }, async () => {
  const cfg = (await q('SELECT aswan.get_config() AS c'))[0].c;
  assert.equal(cfg.timezone, 'Africa/Cairo');
  assert.equal(cfg.daily_summary.hour, 21);
  assert.equal(cfg.ai.enabled, false, 'AI is opt-in');
  assert.equal((await q('SELECT aswan.owner_chat_id() AS o'))[0].o, '111222333');
});

test('migration 004: provider defaults (Gemini preferred, AI still off, no legacy model key)', { skip }, async () => {
  const cfg = (await q('SELECT aswan.get_config() AS c'))[0].c;
  assert.equal(cfg.ai.provider, 'gemini');
  assert.equal(cfg.ai.gemini_model, 'gemini-3.5-flash-lite');
  assert.equal(cfg.ai.openai_model, 'gpt-6-luna');
  assert.equal(cfg.ai.enabled, false);
  assert.equal(cfg.ai.max_input_chars, 12000);
  assert.ok(cfg.ai.max_output_tokens >= 2000);
  assert.ok(!('model' in cfg.ai), 'single-provider ai.model removed');
  assert.equal(cfg.api.gemini_base, 'https://generativelanguage.googleapis.com');
  assert.ok(cfg.api.openai_base, 'OpenAI base URL kept');
});

test('app role cannot alter migrations table or create tables (least privilege)', { skip }, async () => {
  await assert.rejects(q("INSERT INTO aswan.schema_migrations (version) VALUES ('x')"), /permission denied/);
  await assert.rejects(q('CREATE TABLE aswan.evil (x int)'), /permission denied/);
});

test('gmail enqueue: duplicates ignored and cursor advances atomically', { skip }, async () => {
  let r = await call('gmail_enqueue', { ids: ['m1', 'm2', 'm2'], source: 'history', history_id: '100' });
  assert.equal(r.inserted, 2);
  r = await call('gmail_enqueue', { ids: ['m2', 'm3'], source: 'history', history_id: '101' });
  assert.equal(r.inserted, 1);
  assert.equal((await q("SELECT aswan.get_cursor('gmail_history_id') AS c"))[0].c, '101');
  r = await call('gmail_enqueue', { ids: ["bad'; DROP TABLE x;--"], source: 'history' });
  assert.equal(r.inserted, 0, 'invalid ids are rejected');
});

test('gmail claim/complete lifecycle with retry backoff and lease recovery', { skip }, async () => {
  const claimed = (await q('SELECT aswan.gmail_claim(10, 10) AS r'))[0].r;
  assert.deepEqual(claimed.map((c) => c.message_id), ['m1', 'm2', 'm3']);
  assert.deepEqual((await q('SELECT aswan.gmail_claim(10, 10) AS r'))[0].r, [], 'claimed rows are leased');

  await call('gmail_complete', { results: [
    { message_id: 'm1', status: 'notified', data: { senderName: 'Sara', senderEmail: 's@x', subject: 'Hi', receivedAt: new Date().toISOString(), attachmentCount: 1, attachments: [{ filename: 'a.pdf' }], labelIds: ['INBOX'] },
      summary: { summary: 'ملخص', importance: 'high', required_actions: ['رد'], requires_response: true } },
    { message_id: 'm2', status: 'skipped', skip_reason: 'not_incoming' },
    { message_id: 'm3', status: 'failed', error: 'HTTP 500' },
  ] });
  const rows = await q('SELECT message_id, status, attempts, next_attempt_at > now() AS backoff, ai_status, attachment_count FROM aswan.gmail_messages ORDER BY message_id');
  assert.deepEqual(rows.map((x) => x.status), ['notified', 'skipped', 'failed']);
  assert.equal(rows[0].ai_status, 'ok');
  assert.equal(rows[0].attachment_count, 1);
  assert.equal(rows[2].backoff, true, 'failed message waits before retry');
  assert.equal((await q("SELECT count(*)::int AS n FROM aswan.processed_events WHERE kind='gmail'"))[0].n, 2);

  // Failed message becomes claimable after its backoff; still stored, never lost.
  await admin.query("UPDATE aswan.gmail_messages SET next_attempt_at = now() - interval '1 second' WHERE message_id='m3'");
  const again = (await q('SELECT aswan.gmail_claim(10, 10) AS r'))[0].r;
  assert.deepEqual(again.map((c) => [c.message_id, c.attempts]), [['m3', 2]]);

  // Crash simulation: lease expires -> message is reclaimed (restart recovery).
  await admin.query("UPDATE aswan.gmail_messages SET lease_until = now() - interval '1 second' WHERE message_id='m3'");
  const recovered = (await q('SELECT aswan.gmail_claim(10, 10) AS r'))[0].r;
  assert.deepEqual(recovered.map((c) => c.message_id), ['m3']);
});

test('delivery dedupe: a notification is sent at most once', { skip }, async () => {
  const item = { dedupe_key: 'gmail:m1', event_type: 'gmail', event_ref: 'm1', text: 'hello', details_callback: 'g:m1' };
  let r = await call('delivery_begin', { items: [item] });
  assert.equal(r[0].should_send, true);
  assert.equal(r[0].chat_id, '111222333');
  // Second dispatcher run while the first is in flight must not send again.
  r = await call('delivery_begin', { items: [item] });
  assert.equal(r[0].should_send, false);
  let fin = await call('delivery_finish', { results: [{ id: r[0].id, ok: true, telegram_message_id: 77 }] });
  assert.equal(fin[0].status, 'sent');
  r = await call('delivery_begin', { items: [item] });
  assert.equal(r[0].should_send, false);
  assert.equal(r[0].status, 'duplicate');

  // Failed deliveries are retried later.
  const it2 = { dedupe_key: 'drive:x', event_type: 'drive', text: 't' };
  r = await call('delivery_begin', { items: [it2] });
  fin = await call('delivery_finish', { results: [{ id: r[0].id, ok: false, error: 'Telegram 502' }] });
  assert.equal(fin[0].status, 'failed');
  assert.deepEqual((await q('SELECT aswan.delivery_retry_candidates(10) AS r'))[0].r, [], 'respects backoff');
  await admin.query("UPDATE aswan.notification_deliveries SET next_attempt_at = now() - interval '1 second' WHERE dedupe_key='drive:x'");
  const cands = (await q('SELECT aswan.delivery_retry_candidates(10) AS r'))[0].r;
  assert.deepEqual(cands.map((c) => c.dedupe_key), ['drive:x']);
  r = await call('delivery_begin', { items: cands });
  assert.equal(r[0].should_send, true);
});

test('delivery without configured owner is held as failed (not lost)', { skip }, async () => {
  await admin.query("SELECT aswan.set_config('telegram_owner_id', 'null')");
  const r = await call('delivery_begin', { items: [{ dedupe_key: 'sys:1', event_type: 'system', text: 'x' }] });
  assert.equal(r[0].should_send, false);
  assert.equal(r[0].status, 'failed');
  await admin.query(`SELECT aswan.set_config('telegram_owner_id', '"111222333"')`);
});

test('drive init is silent, then events are recorded idempotently with folder paths', { skip }, async () => {
  await call('drive_init', {
    token: 'tok1', root: { file_id: 'root1', name: 'My Drive' }, baseline_at: '2026-12-01T00:00:00Z',
    files: [
      { file_id: 'fA', name: 'Projects', mime_type: 'application/vnd.google-apps.folder', is_folder: true, parents: ['root1'] },
      { file_id: 'fB', name: '2026', mime_type: 'application/vnd.google-apps.folder', is_folder: true, parents: ['fA'] },
      { file_id: 'doc', name: 'Plan', mime_type: 'application/vnd.google-apps.document', parents: ['fB'], modified_time: '2026-12-01T01:00:00Z', permission_ids: ['o'] },
      // 12 levels of nested folders under 2026: every depth of My Drive is part of the snapshot.
      ...Array.from({ length: 12 }, (_, i) => ({ file_id: `deep${i + 1}`, name: `L${i + 1}`, mime_type: 'application/vnd.google-apps.folder', is_folder: true, parents: [i ? `deep${i}` : 'fB'] })),
    ],
  });
  assert.equal((await q('SELECT count(*)::int AS n FROM aswan.drive_events'))[0].n, 0, 'no historical notifications');
  const snaps = (await q(`SELECT aswan.drive_snapshots('{"file_ids":["doc","nope"]}') AS r`))[0].r;
  assert.equal(snaps.root_id, 'root1');
  assert.equal(snaps.baseline_at, '2026-12-01T00:00:00Z');
  assert.equal(snaps.snapshots.doc.name, 'Plan');
  assert.equal(snaps.snapshots.nope, undefined);
  assert.equal((await q("SELECT aswan.drive_folder_path(ARRAY['fB']) AS p"))[0].p, 'ملفاتي / Projects / 2026');
  assert.equal((await q("SELECT aswan.drive_folder_path(ARRAY['deep12']) AS p"))[0].p,
    'ملفاتي / Projects / 2026 / ' + Array.from({ length: 12 }, (_, i) => `L${i + 1}`).join(' / '), 'nested folders resolve to the full path');

  const ev = {
    event_key: 'drive:doc:moved:x', file_id: 'doc', operation: 'moved', file_name: 'Plan',
    mime_type: 'application/vnd.google-apps.document', parents: ['fA'], previous_parents: ['fB'],
    change_time: new Date().toISOString(), web_view_link: 'https://docs.google.com/document/d/doc',
  };
  let r = await call('drive_record', { events: [ev], snapshots: [{ file_id: 'doc', name: 'Plan', mime_type: 'application/vnd.google-apps.document', parents: ['fA'] }], cursor: 'tok2' });
  assert.equal(r.inserted, 1);
  r = await call('drive_record', { events: [ev], snapshots: [], cursor: 'tok3' });
  assert.equal(r.inserted, 0, 'same event key is not recorded twice');
  assert.equal((await q("SELECT aswan.get_cursor('drive_page_token') AS c"))[0].c, 'tok3');

  const claimed = (await q('SELECT aswan.drive_claim(10, 10) AS r'))[0].r;
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].folder_path, 'ملفاتي / Projects');
  assert.equal(claimed[0].previous_folder_path, 'ملفاتي / Projects / 2026');
  await call('drive_complete', { results: [{ id: claimed[0].id, status: 'notified' }] });
  assert.equal((await q("SELECT status FROM aswan.drive_events WHERE id=$1", [claimed[0].id]))[0].status, 'notified');
});

test('drive: repeated Google Doc modifications inside the cooldown are suppressed', { skip }, async () => {
  const mk = (k) => ({ event_key: `drive:doc:modified:${k}`, file_id: 'doc', operation: 'modified', file_name: 'Plan', parents: ['fA'] });
  let r = await call('drive_record', { events: [mk('t1')] });
  assert.equal(r.inserted, 1);
  r = await call('drive_record', { events: [mk('t2'), mk('t3')] });
  assert.equal(r.suppressed, 2);
  const rows = await q("SELECT status, count(*)::int AS n FROM aswan.drive_events WHERE operation='modified' GROUP BY status ORDER BY status");
  assert.deepEqual(rows, [{ status: 'pending', n: 1 }, { status: 'suppressed', n: 2 }]);
});

test('drive tombstones keep deleted file metadata', { skip }, async () => {
  await call('drive_record', { tombstones: ['doc'] });
  const row = (await q("SELECT name, deleted_at IS NOT NULL AS deleted FROM aswan.drive_files WHERE file_id='doc'"))[0];
  assert.deepEqual(row, { name: 'Plan', deleted: true });
  const ids = (await q('SELECT aswan.drive_all_ids() AS r'))[0].r;
  assert.ok(!ids.includes('doc'));
  assert.ok(!ids.includes('root1'));
});

test('error logging throttles repeated alerts', { skip }, async () => {
  const e = { fingerprint: 'wf1:node:google', workflow_name: '01', message: 'invalid_grant', severity: 'critical' };
  let r = await call('log_error', e);
  assert.equal(r.should_alert, true);
  r = await call('log_error', e);
  assert.equal(r.should_alert, false);
  assert.equal(r.occurrences, 2);
  assert.equal((await q('SELECT count(*)::int AS n FROM aswan.workflow_errors'))[0].n, 2);
});

test('unauthorized attempts are logged and replies rate-limited', { skip }, async () => {
  let r = await call('log_unauthorized', { user_id: '999', username: 'stranger', text_preview: '/status' });
  assert.equal(r.should_reply, true);
  r = await call('log_unauthorized', { user_id: '999', text_preview: '/gmail' });
  assert.equal(r.should_reply, false);
  assert.equal((await q('SELECT count(*)::int AS n FROM aswan.unauthorized_attempts'))[0].n, 2);
});

test('daily stats, sent-once flag, and bot queries', { skip }, async () => {
  const day = (await q("SELECT to_char(now() AT TIME ZONE 'Africa/Cairo', 'YYYY-MM-DD') AS d"))[0].d;
  const s = await call('daily_stats', { day, tz: 'Africa/Cairo' });
  assert.equal(s.already_sent, false);
  assert.equal(s.gmail.total, 2, 'notified + failed, skipped excluded');
  assert.equal(s.gmail.important, 1);
  assert.equal(s.gmail.with_attachments, 1);
  assert.deepEqual(s.ai.actions, ['رد']);
  assert.ok(s.drive.modified >= 1);
  assert.ok(s.drive.other >= 1);

  const d = await call('delivery_begin', { items: [{ dedupe_key: `daily:${day}`, event_type: 'daily', text: 'x' }] });
  await call('delivery_finish', { results: [{ id: d[0].id, ok: true }] });
  assert.equal((await call('daily_stats', { day, tz: 'Africa/Cairo' })).already_sent, true);

  const st = await call('bot_query', { action: 'status' });
  assert.equal(st.cursors.gmail_history_id.value, 'set');
  assert.equal(st.ai.enabled, false);
  assert.equal(st.ai.provider, 'gemini');
  const gm = await call('bot_query', { action: 'gmail' });
  assert.ok(gm.some((m) => m.message_id === 'm1'));
  const det = await call('bot_query', { action: 'details_gmail', ref: 'm1' });
  assert.equal(det.summary.summary, 'ملخص');
  assert.equal(det.label_ids, undefined);
  const dr = await call('bot_query', { action: 'drive' });
  assert.ok(dr.length >= 1);
  const dd = await call('bot_query', { action: 'details_drive', ref: String(dr[0].id) });
  assert.equal(dd.file_id, 'doc');
  assert.equal(await call('bot_query', { action: 'details_drive', ref: '1 OR 1=1' }), null);
  const today = await call('bot_query', { action: 'today' });
  assert.ok(today.recent_gmail.length >= 1);
});

test('health check reports stale cursors and is throttled', { skip }, async () => {
  await admin.query("UPDATE aswan.monitoring_cursors SET last_success_at = now() - interval '2 hours' WHERE name = 'gmail_history_id'");
  let r = (await q('SELECT aswan.health_check() AS r'))[0].r;
  assert.ok(r.issues.some((i) => i.code === 'gmail_stale'));
  assert.equal(r.should_alert, true);
  r = (await q('SELECT aswan.health_check() AS r'))[0].r;
  assert.equal(r.should_alert, false);
});

test('data persists across a new connection (restart of the client)', { skip }, async () => {
  const c2 = new pg.Client({ connectionString: URL });
  await c2.connect();
  const n = (await c2.query('SELECT count(*)::int AS n FROM aswan.gmail_messages')).rows[0].n;
  await c2.end();
  assert.equal(n, 3);
});

test('retention purge runs', { skip }, async () => {
  const r = (await q('SELECT aswan.purge_old() AS r'))[0].r;
  assert.equal(typeof r.errors_deleted, 'number');
});
