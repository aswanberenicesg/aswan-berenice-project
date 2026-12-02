'use strict';
/**
 * End-to-end scenarios against the running stack started by tests/e2e/run.sh.
 * Real: PostgreSQL, migrations, n8n 3.4.1, the 8 imported workflows, the credential bootstrap.
 * Mocked: Gmail API, Drive API, OpenAI API, Telegram Bot API (tests/e2e/mock-server.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execSync } = require('child_process');
const pg = require('pg');
const fx = require('../fixtures/gmail');

const MOCK = process.env.E2E_MOCK_URL;
const N8N = process.env.E2E_N8N_URL;
const COMPOSE = process.env.E2E_COMPOSE;
const OWNER = '111222333';
const skip = !MOCK && 'run via tests/e2e/run.sh';

let db;

async function post(url, body) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(body || {}) });
      return r.json();
    } catch (e) {
      if (i >= 2) throw e;
      await new Promise((res) => setTimeout(res, 500));
    }
  }
}
async function mock(path, body) {
  return post(`${MOCK}/__control/${path}`, body);
}
async function state() {
  return post(`${MOCK}/__control/state`);
}
async function sent() {
  return (await state()).telegram.sent;
}
async function q(sql, params) {
  return (await db.query(sql, params)).rows;
}
function runWorkflow(id) {
  execSync(`${COMPOSE} exec -T -e N8N_RUNNERS_BROKER_PORT=5690 n8n n8n execute --id ${id}`, { stdio: 'pipe', timeout: 180000 });
}
async function waitFor(fn, label, timeoutMs) {
  const end = Date.now() + (timeoutMs || 150000);
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`timeout waiting for ${label}: ${last && last.message ? last.message : JSON.stringify(last)}`);
}
function keyboard(m) {
  const rm = typeof m.reply_markup === 'string' ? JSON.parse(m.reply_markup) : m.reply_markup;
  return rm && rm.inline_keyboard ? rm.inline_keyboard.flat() : [];
}
async function telegramUpdate(update) {
  const st = await state();
  const wh = st.telegram.webhook;
  assert.ok(wh && wh.url, 'Telegram webhook registered by n8n');
  const url = wh.url.replace('http://n8n:5678', N8N);
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': wh.secret_token },
    body: JSON.stringify(update),
  });
  return r.status;
}
let updateId = 1;
function cmd(text, fromId) {
  const id = Number(fromId || OWNER);
  return { update_id: updateId++, message: { message_id: updateId, date: Math.floor(Date.now() / 1000), text, from: { id, is_bot: false, first_name: 'T' }, chat: { id, type: 'private' } } };
}

const now = () => String(Date.now());
const mails = {
  english: fx.message({ id: 'e2e0000000000001', subject: 'Quarterly report', from: 'John Smith <john@example.com>', internalDate: now(),
    body: fx.textPart('text/plain', 'Hello, please find the quarterly numbers below. No action needed.') }),
  arabicHtml: fx.message({ id: 'e2e0000000000002', subject: 'طلب اعتماد العقد', from: '"شركة برنيس" <contracts@berenice.example>', internalDate: now(),
    parts: [
      { mimeType: 'multipart/alternative', filename: '', headers: [], body: { size: 0 }, parts: [fx.textPart('text/html', '<p>السلام عليكم،</p><p>نرجو <b>اعتماد العقد</b> قبل يوم الخميس.</p>')] },
      fx.attachmentPart('العقد النهائي.pdf', 'application/pdf', 52000),
      fx.attachmentPart('الملحق (1).docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 12000),
    ] }),
  oneAttachment: fx.message({ id: 'e2e0000000000003', subject: 'Invoice #4411', from: 'billing@vendor.example', internalDate: now(),
    parts: [fx.textPart('text/plain', 'Invoice attached.'), fx.attachmentPart('invoice-4411.pdf', 'application/pdf', 3000)] }),
  long: fx.message({ id: 'e2e0000000000004', subject: 'Long newsletter', from: 'News <news@example.com>', internalDate: now(),
    body: fx.textPart('text/plain', 'Paragraph. '.repeat(6000)) }),
  sentByOwner: fx.message({ id: 'e2e0000000000005', subject: 'My reply', from: 'owner@example.com', labelIds: ['SENT'], internalDate: now() }),
};

// The restart test kills PostgreSQL under an open connection; without an 'error' listener pg would
// raise an uncaught exception and fail the test file even though every test passed.
async function connectDb() {
  const c = new pg.Client({ connectionString: process.env.E2E_DB_URL });
  c.on('error', () => {});
  await c.connect();
  return c;
}

test.before(async () => {
  if (skip) return;
  db = await connectDb();
});
test.after(async () => { if (db) await db.end(); });

test('stack: 8 workflows imported and published, credentials present, webhook registered', { skip }, async () => {
  const out = execSync(`${COMPOSE} exec -T n8n n8n list:workflow`, { encoding: 'utf8' });
  for (const name of ['01 - Gmail Monitoring', '02 - Google Drive Monitoring', '03 - AI Email Summarization',
    '04 - Telegram Notification Dispatcher', '05 - Daily Summary', '06 - Error Monitoring and Recovery',
    '07 - Telegram Commands', '08 - Initial Synchronization and Recovery']) {
    assert.ok(out.includes(name), `${name} imported`);
  }
  // Every workflow is published (active) in n8n's own database, with a published version where the
  // schema has one (n8n 3.x).
  const raw = execSync(`${COMPOSE} exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d n8n -At -c "SELECT json_agg(w) FROM workflow_entity w"'`, { encoding: 'utf8' });
  const rows = JSON.parse(raw.trim());
  assert.equal(rows.length, 8, 'exactly 8 workflows');
  for (const w of rows) {
    assert.equal(w.active, true, `${w.name} active`);
    if ('activeVersionId' in w) assert.ok(w.activeVersionId, `${w.name} has a published version`);
  }
  const st = await state();
  const wh = st.telegram.webhook;
  assert.ok(wh && wh.secret_token && wh.secret_token.length >= 16, 'webhook registered with a secret token');
  assert.match(wh.url, /^http:\/\/n8n:5678\/webhook\//, 'webhook URL built from N8N_WEBHOOK_URL');
  const allowed = typeof wh.allowed_updates === 'string' ? JSON.parse(wh.allowed_updates) : wh.allowed_updates;
  assert.ok(allowed.includes('message') && allowed.includes('callback_query'), 'receives messages and button presses');
  const health = await fetch(`${N8N}/healthz`);
  assert.equal(health.status, 200);
});

test('initial sync: baseline without notifying historical mail or files', { skip }, async () => {
  // Simulate a fresh install that already has history in Gmail and Drive.
  await mock('gmail/add', { messages: [fx.message({ id: 'hist000000000001', internalDate: String(Date.now() - 86400000) })] });
  await mock('drive/seed', { files: [
    { id: 'fold1', name: 'Projects', mimeType: 'application/vnd.google-apps.folder', parents: ['root'], createdTime: '2025-01-01T00:00:00Z', modifiedTime: '2025-01-01T00:00:00Z', ownedByMe: true, permissionIds: ['owner'] },
    { id: 'doc1', name: 'Plan', mimeType: 'application/vnd.google-apps.document', parents: ['fold1'], createdTime: '2025-01-01T00:00:00Z', modifiedTime: '2025-02-01T00:00:00Z', ownedByMe: true, permissionIds: ['owner'], webViewLink: 'https://docs.google.com/document/d/doc1/edit' },
    { id: 'sheet1', name: 'Budget', mimeType: 'application/vnd.google-apps.spreadsheet', parents: ['fold1'], createdTime: '2025-01-01T00:00:00Z', modifiedTime: '2025-02-01T00:00:00Z', ownedByMe: true, permissionIds: ['owner'] },
    { id: 'pdf1', name: 'old.pdf', mimeType: 'application/pdf', parents: ['root'], createdTime: '2025-01-01T00:00:00Z', modifiedTime: '2025-02-01T00:00:00Z', md5Checksum: 'a1', ownedByMe: true, permissionIds: ['owner'] },
  ] });
  await q(`TRUNCATE aswan.gmail_messages, aswan.drive_files, aswan.drive_events, aswan.processed_events,
           aswan.notification_deliveries, aswan.monitoring_cursors RESTART IDENTITY`);
  runWorkflow('AswanWF08InitSy0');
  await waitFor(async () => (await q("SELECT count(*)::int n FROM aswan.monitoring_cursors WHERE value IS NOT NULL"))[0].n === 2, 'cursors');
  const files = await q('SELECT file_id FROM aswan.drive_files ORDER BY file_id');
  assert.deepEqual(files.map((f) => f.file_id), ['doc1', 'fold1', 'pdf1', 'root', 'sheet1']);
  runWorkflow('AswanWF01GmailMn');
  runWorkflow('AswanWF02DriveMn');
  assert.equal((await sent()).length, 0, 'no notifications for historical data');
  assert.equal((await q('SELECT count(*)::int n FROM aswan.gmail_messages'))[0].n, 0);
});

test('gmail: new emails (English, Arabic HTML, attachments, long, sent-by-owner, duplicate history) are notified once', { skip }, async () => {
  await mock('gmail/add', { messages: [mails.english, mails.arabicHtml, mails.oneAttachment] });
  await mock('gmail/add', { messages: [mails.long], duplicateHistory: true });
  await mock('gmail/add', { messages: [mails.sentByOwner] });
  runWorkflow('AswanWF01GmailMn');
  const msgs = await waitFor(async () => {
    const s = await sent();
    return s.length >= 4 ? s : null;
  }, '4 gmail notifications');
  assert.equal(msgs.length, 4);
  for (const m of msgs) {
    assert.equal(m.chat_id, OWNER);
    assert.equal(m.parse_mode, 'HTML');
    assert.match(m.text, /📧 <b>رسالة بريد إلكتروني جديدة<\/b>/);
    assert.match(m.text, /فتح الرسالة في Gmail/);
  }
  const ar = msgs.find((m) => m.text.includes('طلب اعتماد العقد'));
  assert.ok(ar, 'Arabic email notified');
  assert.match(ar.text, /<b>المرسل:<\/b> شركة برنيس/);
  assert.match(ar.text, /<b>البريد الإلكتروني:<\/b> contracts@berenice\.example/);
  assert.match(ar.text, /<b>عدد المرفقات:<\/b> 2/);
  assert.match(ar.text, /• العقد النهائي\.pdf/);
  assert.match(ar.text, /• الملحق \(1\)\.docx/);
  assert.match(ar.text, /ملخص آلي للرسالة/, 'AI summary included');
  assert.match(ar.text, /الإجراءات المطلوبة/);
  assert.match(ar.text, /🔴 <b>مهمة<\/b>/);
  assert.deepEqual(keyboard(ar).map((b) => b.callback_data), ['g:e2e0000000000002']);
  const en = msgs.find((m) => m.text.includes('Quarterly report'));
  assert.match(en.text, /<b>عدد المرفقات:<\/b> 0/);
  assert.ok(!en.text.includes('أسماء المرفقات'));
  const one = msgs.find((m) => m.text.includes('Invoice #4411'));
  assert.match(one.text, /• invoice-4411\.pdf/);
  const long = msgs.find((m) => m.text.includes('Long newsletter'));
  assert.ok(long.text.length < 4096, 'long email not sent in full');
  assert.ok(!long.text.includes('Paragraph. Paragraph. Paragraph.'), 'body is not forwarded');
  assert.ok(!msgs.some((m) => m.text.includes('My reply')), 'owner-sent mail not notified');

  const rows = await q('SELECT message_id, status, ai_status, attachment_count, summary IS NOT NULL AS has_summary FROM aswan.gmail_messages ORDER BY message_id');
  // Owner-sent mail is filtered out from the History API labels before it is even queued.
  assert.deepEqual(rows.map((r) => [r.message_id, r.status]), [
    ['e2e0000000000001', 'notified'], ['e2e0000000000002', 'notified'],
    ['e2e0000000000003', 'notified'], ['e2e0000000000004', 'notified']]);
  assert.ok(rows.filter((r) => r.status === 'notified').every((r) => r.ai_status === 'ok' && r.has_summary));
  const cols = await q("SELECT column_name FROM information_schema.columns WHERE table_schema='aswan' AND table_name='gmail_messages' AND column_name ILIKE '%body%'");
  assert.deepEqual(cols.map((c) => c.column_name), ['body_length'], 'email bodies are not stored');
});

test('gmail: re-running does not send duplicates', { skip }, async () => {
  const before = (await sent()).length;
  runWorkflow('AswanWF01GmailMn');
  runWorkflow('AswanWF01GmailMn');
  assert.equal((await sent()).length, before);
  assert.equal((await q("SELECT count(*)::int n FROM aswan.notification_deliveries WHERE event_type='gmail'"))[0].n, 4);
});

test('gmail: AI unavailable still delivers the notification with a short snippet', { skip }, async () => {
  // Gemini is the configured provider in this run.
  const openaiCalls0 = (await state()).openai.calls;
  await mock('gemini/mode', { mode: 'fail' });
  await mock('gmail/add', { messages: [fx.message({ id: 'e2e0000000000006', subject: 'Server maintenance', snippet: 'Maintenance window tonight from 1 to 3 AM.', internalDate: now(),
    body: fx.textPart('text/plain', 'Maintenance window tonight from 1 to 3 AM.') })] });
  const before = (await sent()).length;
  runWorkflow('AswanWF01GmailMn');
  const m = await waitFor(async () => (await sent()).slice(before).find((x) => x.text.includes('Server maintenance')), 'fallback notification', 200000);
  assert.match(m.text, /الملخص الذكي غير متاح/);
  assert.match(m.text, /Maintenance window tonight/);
  const row = (await q("SELECT ai_status FROM aswan.gmail_messages WHERE message_id='e2e0000000000006'"))[0];
  assert.equal(row.ai_status, 'unavailable');
  assert.equal((await state()).openai.calls, openaiCalls0, 'no automatic fallback to OpenAI');
  await mock('gemini/mode', { mode: 'ok' });
});

test('gmail: AI disabled sends nothing to Gemini or OpenAI and uses only the Gmail snippet', { skip }, async () => {
  await q(`SELECT aswan.merge_config('ai', '{"enabled": false}')`);
  const st0 = await state();
  const calls0 = st0.openai.calls;
  const gcalls0 = st0.gemini.calls;
  const req0 = st0.requests.length;
  await mock('gmail/add', { messages: [fx.message({ id: 'e2e000000000000a', subject: 'Private matter', snippet: 'Gmail snippet only.', internalDate: now(),
    body: fx.textPart('text/plain', 'Confidential body text that must stay private.') })] });
  const before = (await sent()).length;
  runWorkflow('AswanWF01GmailMn');
  const m = await waitFor(async () => (await sent()).slice(before).find((x) => x.text.includes('Private matter')), 'AI-disabled notification', 200000);
  assert.match(m.text, /مقتطف من الرسالة/);
  assert.match(m.text, /Gmail snippet only\./);
  assert.ok(!m.text.includes('Confidential body'), 'full body never forwarded');
  const st1 = await state();
  assert.equal(st1.openai.calls, calls0, 'no OpenAI call while AI is disabled');
  assert.equal(st1.gemini.calls, gcalls0, 'no Gemini call while AI is disabled');
  assert.ok(!st1.requests.slice(req0).some((r) => r.path.startsWith('/openai') || r.path.startsWith('/gemini')), 'no request reached either AI endpoint');
  const row = (await q("SELECT ai_status FROM aswan.gmail_messages WHERE message_id='e2e000000000000a'"))[0];
  assert.equal(row.ai_status, 'disabled');
  await q(`SELECT aswan.merge_config('ai', '{"enabled": true}')`);
});

test('drive: create, modify Doc/Sheet, rename, move, share, trash, delete, new folder', { skip }, async () => {
  const before = (await sent()).length;
  const t = new Date().toISOString();
  await mock('drive/change', { changes: [
    { fileId: 'new1', file: { id: 'new1', name: 'Report.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', parents: ['fold1'], createdTime: t, modifiedTime: t, md5Checksum: 'n1', ownedByMe: true, permissionIds: ['owner'], webViewLink: 'https://docs.google.com/document/d/new1' } },
    { fileId: 'doc1', file: { id: 'doc1', name: 'Plan', mimeType: 'application/vnd.google-apps.document', parents: ['fold1'], createdTime: '2025-01-01T00:00:00Z', modifiedTime: t, ownedByMe: true, permissionIds: ['owner'], webViewLink: 'https://docs.google.com/document/d/doc1/edit' } },
    { fileId: 'sheet1', file: { id: 'sheet1', name: 'Budget', mimeType: 'application/vnd.google-apps.spreadsheet', parents: ['fold1'], createdTime: '2025-01-01T00:00:00Z', modifiedTime: t, ownedByMe: true, permissionIds: ['owner'] } },
    { fileId: 'pdf1', file: { id: 'pdf1', name: 'renamed.pdf', mimeType: 'application/pdf', parents: ['root'], createdTime: '2025-01-01T00:00:00Z', modifiedTime: t, md5Checksum: 'a1', ownedByMe: true, permissionIds: ['owner'] } },
  ] });
  await mock('drive/change', { changes: [
    { fileId: 'pdf1', file: { id: 'pdf1', name: 'renamed.pdf', mimeType: 'application/pdf', parents: ['fold1'], createdTime: '2025-01-01T00:00:00Z', modifiedTime: t, md5Checksum: 'a1', ownedByMe: true, permissionIds: ['owner', 'anyoneWithLink'], shared: true } },
    { fileId: 'fold2', file: { id: 'fold2', name: 'Archive 2026', mimeType: 'application/vnd.google-apps.folder', parents: ['root'], createdTime: t, modifiedTime: t, ownedByMe: true, permissionIds: ['owner'] } },
    { fileId: 'sheet1', removed: true },
  ] });
  runWorkflow('AswanWF02DriveMn');
  const msgs = await waitFor(async () => {
    const s = (await sent()).slice(before);
    return s.length >= 8 ? s : null;
  }, 'drive notifications');
  const ops = msgs.map((m) => (m.text.match(/<b>العملية:<\/b> ([^\n]+)/) || [])[1]).sort();
  assert.deepEqual(ops, ['إعادة تسمية', 'إنشاء ملف جديد', 'إنشاء مجلد جديد', 'تعديل', 'تعديل', 'حذف', 'مشاركة', 'نقل'].sort(),
    `got ${JSON.stringify(ops)}`);
  const created = msgs.find((m) => m.text.includes('Report.docx'));
  assert.match(created.text, /📁 <b>تحديث Google Drive<\/b>/);
  assert.match(created.text, /<b>نوع الملف:<\/b> مستند Word/);
  assert.match(created.text, /<b>المجلد:<\/b> ملفاتي \/ Projects/);
  assert.match(created.text, /فتح الملف على Google Drive/);
  const moved = msgs.find((m) => /العملية:<\/b> نقل/.test(m.text));
  assert.match(moved.text, /المجلد السابق:<\/b> ملفاتي/);
  const deleted = msgs.find((m) => /العملية:<\/b> حذف/.test(m.text));
  assert.match(deleted.text, /Budget/, 'deleted file keeps its last known name');
  assert.match(deleted.text, /جدول بيانات Google/);
  const doc = msgs.find((m) => /العملية:<\/b> تعديل/.test(m.text));
  assert.match(doc.text, /Plan/);
  assert.match(doc.text, /مستند Google/);

  // the Sheet modification and its deletion happened before the same poll; both are recorded
  const ev = await q('SELECT operation, count(*)::int n FROM aswan.drive_events GROUP BY operation ORDER BY operation');
  assert.ok(ev.find((e) => e.operation === 'modified').n >= 2, 'Doc and Sheet modifications recorded');

  const n = (await sent()).length;
  runWorkflow('AswanWF02DriveMn');
  assert.equal((await sent()).length, n, 'no duplicate Drive notifications');
});

test('telegram commands: owner gets answers, details button works', { skip }, async () => {
  const before = (await sent()).length;
  for (const c of ['/start', '/help', '/status', '/today', '/gmail', '/drive']) {
    assert.equal(await telegramUpdate(cmd(c)), 200);
  }
  const replies = await waitFor(async () => {
    const s = (await sent()).slice(before);
    return s.length >= 6 ? s : null;
  }, 'command replies', 90000);
  const all = replies.map((r) => r.text).join('\n----\n');
  assert.match(all, /مرحبًا بك في Aswan Berenice Project/);
  assert.match(all, /الأوامر المتاحة/);
  assert.match(all, /حالة النظام/);
  assert.match(all, /🟢 <b>Gmail:/);
  assert.match(all, /نشاط اليوم/);
  assert.match(all, /آخر إشعارات البريد/);
  assert.match(all, /\/g_e2e0000000000002/);
  assert.match(all, /آخر أحداث Google Drive/);

  const b2 = (await sent()).length;
  await telegramUpdate({ update_id: updateId++, callback_query: { id: 'cbq-1', data: 'g:e2e0000000000002', from: { id: Number(OWNER), is_bot: false, first_name: 'T' }, message: { message_id: 1, chat: { id: Number(OWNER), type: 'private' } } } });
  const det = await waitFor(async () => (await sent()).slice(b2).find((m) => m.text.includes('تفاصيل الرسالة')), 'details reply', 60000);
  assert.match(det.text, /العقد النهائي\.pdf/);
  assert.match(det.text, /لا يتم فتح المرفقات/);
  await waitFor(async () => (await state()).telegram.answered.some((a) => a.callback_query_id === 'cbq-1'), 'callback answered', 30000);
});

test('telegram security: unauthorized user gets no private data, replies rate-limited', { skip }, async () => {
  const before = (await sent()).length;
  await telegramUpdate(cmd('/gmail', 999000111));
  await telegramUpdate(cmd('/status', 999000111));
  await new Promise((r) => setTimeout(r, 8000));
  const replies = (await sent()).slice(before).filter((m) => m.chat_id === '999000111');
  assert.equal(replies.length, 1, 'one rate-limited refusal');
  assert.match(replies[0].text, /غير مصرح/);
  assert.ok(!/e2e000|Quarterly|اعتماد/.test(replies[0].text), 'no private information leaked');
  assert.equal((await q("SELECT count(*)::int n FROM aswan.unauthorized_attempts WHERE telegram_user_id='999000111'"))[0].n, 2);
  // forged request without Telegram's secret token is rejected by n8n
  const st = await state();
  const r = await fetch(st.telegram.webhook.url.replace('http://n8n:5678', N8N), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cmd('/gmail')) });
  assert.notEqual(r.status, 200, 'request without secret token rejected');
  const before2 = (await sent()).length;
  const wrong = await fetch(st.telegram.webhook.url.replace('http://n8n:5678', N8N), { method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'wrong-secret-value' }, body: JSON.stringify(cmd('/gmail')) });
  assert.notEqual(wrong.status, 200, 'request with a wrong secret token rejected');
  await new Promise((res) => setTimeout(res, 5000));
  assert.equal((await sent()).length, before2, 'forged requests trigger no reply');
});

test('daily summary: sent once with statistics and AI actions', { skip }, async () => {
  await q(`SELECT aswan.merge_config('daily_summary', '{"hour": 0, "minute": 0}')`);
  const before = (await sent()).length;
  runWorkflow('AswanWF05Daily00');
  const m = await waitFor(async () => (await sent()).slice(before).find((x) => x.text.includes('الملخص اليومي')), 'daily summary', 60000);
  assert.match(m.text, /الرسائل الجديدة: 6/);
  assert.match(m.text, /الرسائل المهمة: 1/);
  assert.match(m.text, /رسائل بمرفقات: 2/);
  assert.match(m.text, /ملفات جديدة: 2/);
  assert.match(m.text, /ملفات معدلة: 2/);
  assert.match(m.text, /ملفات محذوفة: 1/);
  assert.match(m.text, /1\. مراجعة الطلب والرد عليه/);
  runWorkflow('AswanWF05Daily00');
  assert.equal((await sent()).filter((x) => x.text.includes('الملخص اليومي')).length, 1, 'sent once per day');
});

test('telegram failure: notification is kept and retried, not lost', { skip }, async () => {
  await mock('telegram/fail', { count: 10 });
  await mock('gmail/add', { messages: [fx.message({ id: 'e2e0000000000007', subject: 'Retry me', internalDate: now() })] });
  runWorkflow('AswanWF01GmailMn');
  await waitFor(async () => (await q("SELECT status FROM aswan.gmail_messages WHERE message_id='e2e0000000000007'"))[0].status === 'failed', 'stored as failed');
  await mock('telegram/fail', { count: 0 });
  await q("UPDATE aswan.gmail_messages SET next_attempt_at = now() WHERE message_id='e2e0000000000007'");
  runWorkflow('AswanWF01GmailMn');
  await waitFor(async () => (await sent()).some((m) => m.text.includes('Retry me')), 'delivered after retry');
  assert.equal((await q("SELECT status FROM aswan.gmail_messages WHERE message_id='e2e0000000000007'"))[0].status, 'notified');
});

test('restart recovery: n8n and PostgreSQL restart without losing state or re-sending', { skip }, async () => {
  const before = (await sent()).length;
  execSync(`${COMPOSE} restart postgres n8n`, { stdio: 'pipe', timeout: 240000 });
  await waitFor(async () => (await fetch(`${N8N}/healthz`)).status === 200, 'n8n healthy', 180000);
  await db.end().catch(() => {});
  await waitFor(async () => { db = await connectDb(); return true; }, 'db reconnect', 60000);
  await mock('gmail/add', { messages: [fx.message({ id: 'e2e0000000000008', subject: 'After restart', internalDate: now() })] });
  runWorkflow('AswanWF01GmailMn');
  await waitFor(async () => (await sent()).some((m) => m.text.includes('After restart')), 'post-restart notification');
  const after = (await sent()).slice(before);
  assert.equal(after.filter((m) => m.text.includes('رسالة بريد إلكتروني جديدة')).length, 1, 'only the new email after restart');
});

test('gmail recovery: expired historyId falls back to a time-based backfill without duplicates', { skip }, async () => {
  const before = (await sent()).length;
  await mock('gmail/expire');
  await mock('gmail/add', { messages: [fx.message({ id: 'e2e0000000000009', subject: 'During outage', internalDate: now() })] });
  runWorkflow('AswanWF01GmailMn'); // 404 -> calls 08 recover_gmail
  runWorkflow('AswanWF01GmailMn'); // processes the recovered queue
  await waitFor(async () => (await sent()).some((m) => m.text.includes('During outage')), 'recovered email notified');
  const newOnes = (await sent()).slice(before).filter((m) => m.text.includes('رسالة بريد إلكتروني جديدة'));
  assert.equal(newOnes.length, 1, 'older emails were not re-sent');
  const src = (await q("SELECT source FROM aswan.gmail_messages WHERE message_id='e2e0000000000009'"))[0].source;
  assert.equal(src, 'recovery');
});

test('error monitoring: revoked Google access produces an Arabic owner alert', { skip }, async () => {
  const before = (await sent()).length;
  await mock('gmail/mode', { mode: 'scope_revoked' });
  // Error workflows run for production (scheduled) executions: wait for the next minute tick.
  const alert = await waitFor(async () => (await sent()).slice(before).find((m) => m.text.includes('تنبيه')), 'error alert', 200000);
  assert.match(alert.text, /تفويض Google/);
  assert.match(alert.text, /01 - Gmail Monitoring/);
  assert.ok(!alert.text.includes('e2e-google-token'), 'token not leaked in alert');
  const errs = await q("SELECT severity, service FROM aswan.workflow_errors WHERE workflow_name = '01 - Gmail Monitoring'");
  assert.ok(errs.some((e) => e.severity === 'critical' && e.service === 'google'));
  await mock('gmail/mode', { mode: 'ok' });
});

// ------------------------------------------------------------------ AI providers (Gemini and OpenAI, both mocked)
const FIXTURE_SECRETS = ['gemini-e2e-test-key', 'sk-e2e-test', 'e2e-google-token', 'e2e-refresh', 'e2e-client-secret', 'AAE2E_TEST_TOKEN_NOT_REAL'];

async function aiEmail(id, subject, bodyText) {
  await mock('gmail/add', { messages: [fx.message({ id, subject, snippet: `${subject} snippet`, internalDate: now(),
    parts: [fx.textPart('text/plain', bodyText), fx.attachmentPart('contract.pdf', 'application/pdf', 4000)] })] });
  const before = (await sent()).length;
  runWorkflow('AswanWF01GmailMn');
  const m = await waitFor(async () => (await sent()).slice(before).find((x) => x.text.includes(subject)), `notification for ${subject}`, 200000);
  await new Promise((r) => setTimeout(r, 3000));
  const all = (await sent()).filter((x) => x.text.includes(subject));
  assert.equal(all.length, 1, `exactly one Telegram notification for ${subject}`);
  return { m, row: (await q('SELECT ai_status, summary FROM aswan.gmail_messages WHERE message_id=$1', [id]))[0] };
}
function migrateWith(env) {
  const flags = Object.entries(env).map(([k, v]) => `-e ${k}=${v}`).join(' ');
  execSync(`${COMPOSE} run --rm --no-deps ${flags} migrate`, { stdio: 'pipe', timeout: 120000 });
}
async function workflowVersions() {
  const raw = execSync(`${COMPOSE} exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d n8n -At -c "SELECT json_agg(w) FROM workflow_entity w"'`, { encoding: 'utf8' });
  return JSON.parse(raw.trim()).map((w) => `${w.id}:${w.versionId}`).sort().join(',');
}

test('ai (Gemini selected): full email processing, Gemini receives the request, OpenAI receives none', { skip }, async () => {
  const cfg = (await q('SELECT aswan.get_config() AS c'))[0].c.ai;
  assert.equal(cfg.provider, 'gemini');
  assert.equal(cfg.enabled, true);
  const st0 = await state();
  const long = `Please review the contract before Thursday. ${'Paragraph text. '.repeat(1500)}`;
  const { m, row } = await aiEmail('e2e00000000000b1', 'Gemini contract review', long);
  const st1 = await state();
  assert.equal(st1.gemini.calls - st0.gemini.calls, 1, 'one Gemini request');
  assert.equal(st1.openai.calls, st0.openai.calls, 'zero OpenAI requests');
  assert.ok(st1.gemini.paths.slice(-1)[0].endsWith('/v1beta/models/gemini-3.5-flash-lite:generateContent'));
  assert.match(m.text, /ملخص آلي للرسالة بعنوان «Gemini contract review»/);
  assert.match(m.text, /مراجعة الطلب والرد عليه/);
  assert.equal(row.ai_status, 'ok');
  assert.equal(row.summary.ai_provider, 'gemini');
  const sentBody = st1.gemini.bodies.slice(-1)[0];
  assert.ok(sentBody.includes('contract.pdf'), 'attachment name is sent (documented)');
  assert.ok(!sentBody.includes('application/pdf') && !sentBody.includes('QUFB'), 'attachment type/content not sent');
  assert.ok((sentBody.match(/Paragraph text\./g) || []).length < 800, 'email text capped at 12,000 characters');
  for (const sec of FIXTURE_SECRETS) assert.ok(!sentBody.includes(sec), 'no credentials in the request body');
});

test('ai (switch to OpenAI by environment only): same workflows, OpenAI receives the request, Gemini none', { skip }, async () => {
  const versions0 = await workflowVersions();
  migrateWith({ AI_PROVIDER: 'openai' });
  assert.equal((await q('SELECT aswan.get_config() AS c'))[0].c.ai.provider, 'openai');
  const st0 = await state();
  const { m, row } = await aiEmail('e2e00000000000b2', 'OpenAI contract review', 'Please sign before Thursday.');
  const st1 = await state();
  assert.equal(st1.openai.calls - st0.openai.calls, 1, 'one OpenAI request');
  assert.equal(st1.gemini.calls, st0.gemini.calls, 'zero Gemini requests');
  const sentBody = JSON.parse(st1.openai.bodies.slice(-1)[0]);
  assert.equal(sentBody.model, 'gpt-6-luna');
  for (const sec of FIXTURE_SECRETS) assert.ok(!JSON.stringify(sentBody).includes(sec), 'no credentials in the request body');
  assert.match(m.text, /ملخص آلي للرسالة بعنوان «OpenAI contract review»/);
  assert.equal(row.summary.ai_provider, 'openai');
  assert.equal(await workflowVersions(), versions0, 'no workflow was changed or re-imported to switch providers');
  migrateWith({ AI_PROVIDER: 'gemini' });
  assert.equal((await q('SELECT aswan.get_config() AS c'))[0].c.ai.provider, 'gemini');
});

test('ai (invalid configuration): migrate refuses an unknown provider and a missing selected key', { skip }, async () => {
  assert.throws(() => migrateWith({ AI_PROVIDER: 'claude' }));
  assert.throws(() => migrateWith({ AI_PROVIDER: 'openai', OPENAI_API_KEY_CONFIGURED: '' }));
  assert.equal((await q('SELECT aswan.get_config() AS c'))[0].c.ai.provider, 'gemini', 'configuration unchanged');
});

for (const [mode, kind, tries] of [['rate_limit', 'rate_limit', 3], ['quota', 'quota', 3], ['auth', 'auth', 3], ['fail', 'server', 3], ['invalid', 'invalid_json', 1], ['empty', 'empty', 1]]) {
  test(`ai (Gemini ${mode}): bounded retries, snippet fallback, one notification, no switch to OpenAI`, { skip }, async () => {
    await mock('gemini/mode', { mode });
    const st0 = await state();
    const id = `e2e00000000000c${['rate_limit', 'quota', 'auth', 'fail', 'invalid', 'empty'].indexOf(mode)}`;
    const subject = `Gemini ${mode} case`;
    const { m, row } = await aiEmail(id, subject, 'Plain text.');
    const st1 = await state();
    assert.equal(st1.gemini.calls - st0.gemini.calls, tries, `${tries} Gemini attempt(s)`);
    assert.equal(st1.openai.calls, st0.openai.calls, 'never falls back to OpenAI');
    assert.match(m.text, /الملخص الذكي غير متاح/);
    assert.match(m.text, new RegExp(`${subject} snippet`));
    assert.equal(row.ai_status, 'unavailable');
    assert.equal(row.summary.ai_error, `gemini:${kind}`);
    await mock('gemini/mode', { mode: 'ok' });
  });
}

