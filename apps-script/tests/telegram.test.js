'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld, gmailMessage, FAKE } = require('./harness');

function ready(extra) {
  const w = createWorld();
  w.configure(extra);
  w.run('setup()');
  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  return w;
}

const STRANGER = '999001';

test('routing: only the owner in a private chat is authorized', () => {
  const w = createWorld();
  const route = (from, opts) => {
    w.ctx.__u = { update_id: 1, message: { text: '/status', from: { id: Number(from), is_bot: !!(opts && opts.bot) }, chat: { id: Number((opts && opts.chat) || from), type: (opts && opts.type) || 'private' } } };
    return w.run(`routeUpdate_(__u, '${FAKE.ownerId}').action`);
  };
  assert.equal(route(FAKE.ownerId), 'status');
  assert.equal(route(STRANGER), 'unauthorized');
  assert.equal(route(FAKE.ownerId, { type: 'group', chat: '-100123' }), 'unauthorized', 'owner inside a group');
  assert.equal(route(FAKE.ownerId, { bot: true }), 'unauthorized');
  w.ctx.__u = { update_id: 1, message: { text: '/status', from: { id: Number(FAKE.ownerId) }, chat: { id: Number(FAKE.ownerId), type: 'private' } } };
  assert.equal(w.run("routeUpdate_(__u, '').action"), 'unauthorized', 'no owner configured');
});

test('a stranger gets a refusal with no data, at most once per 10 minutes', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'Private subject', text: 'x' }));
  w.run('tick()');
  w.telegram.sent.length = 0;
  for (const cmd of ['/start', '/status', '/today', '/gmail', '/drive', '/help']) w.telegram.pushText(STRANGER, cmd);
  w.run('tick()');
  const toStranger = w.telegram.sent.filter((s) => s.chat_id === STRANGER);
  assert.equal(toStranger.length, 1);
  assert.match(toStranger[0].text, /غير مصرح لك/);
  assert.ok(!toStranger[0].text.includes('Private subject'));
  assert.ok(!toStranger[0].text.includes(FAKE.ownerId), 'owner id not revealed');
  assert.equal(w.telegram.sent.filter((s) => s.chat_id === FAKE.ownerId).length, 0);
});

test('group chats are never answered (not even with a refusal)', () => {
  const w = ready();
  w.telegram.pushText(STRANGER, '/gmail', { chatType: 'group', chatId: '-100555' });
  w.run('tick()');
  assert.equal(w.telegram.sent.length, 0);
});

test('every command answers the owner in Arabic', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'Quarterly report', from: 'Mona <mona@x.com>', text: 'x', attachments: [{ filename: 'q.pdf' }] }));
  w.drive.put({ id: 'n1', name: 'budget.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  w.run('tick()');
  w.telegram.sent.length = 0;
  const cmds = ['/start', '/help', '/status', '/today', '/gmail', '/drive', 'الحالة', '/unknowncmd'];
  cmds.forEach((c) => w.telegram.pushText(FAKE.ownerId, c));
  w.run('tick()');
  const t = w.sentTexts();
  assert.equal(t.length, cmds.length);
  assert.match(t[0], /مرحبًا بك في Aswan Berenice Project/);
  assert.match(t[1], /\/status - /);
  assert.match(t[2], /حالة النظام/);
  assert.match(t[2], /🟢 <b>Gmail:<\/b> آخر نجاح/);
  assert.match(t[2], /الذكاء الاصطناعي:<\/b> معطّل/);
  assert.match(t[3], /نشاط اليوم/);
  assert.match(t[3], /رسائل جديدة: <b>1<\/b>/);
  assert.match(t[3], /تغييرات Drive: <b>1<\/b>/);
  assert.match(t[4], /Quarterly report/);
  assert.match(t[4], /📎 1/);
  assert.match(t[5], /budget\.xlsx/);
  assert.match(t[5], /جدول Excel/);
  assert.match(t[6], /حالة النظام/);
  assert.match(t[7], /لم أفهم هذا الأمر/);
});

test('empty lists have friendly answers', () => {
  const w = ready();
  w.telegram.pushText(FAKE.ownerId, '/gmail');
  w.telegram.pushText(FAKE.ownerId, '/drive');
  w.run('tick()');
  assert.match(w.sentTexts()[0], /لا توجد رسائل/);
  assert.match(w.sentTexts()[1], /لا توجد تغييرات/);
});

test('offset is saved per update: a command is never answered twice', () => {
  const w = ready();
  w.telegram.pushText(FAKE.ownerId, '/help');
  w.run('tick()');
  w.run('tick()');
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('الأوامر المتاحة')).length, 1);
});

test('webhook left by the old n8n version is removed automatically (409 conflict)', () => {
  const w = ready();
  w.telegram.webhook = 'https://old.example.com/webhook';
  w.telegram.pushText(FAKE.ownerId, '/help');
  w.run('tick()');
  assert.equal(w.telegram.webhook, '');
  assert.equal(w.sentTexts().length, 1);
});

test('Telegram 429 is retried after retry_after; HTML errors fall back to plain text', () => {
  const w = ready();
  w.telegram.fail.push({ method: 'sendMessage', status: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 3 } } });
  w.telegram.pushText(FAKE.ownerId, '/help');
  w.run('tick()');
  assert.equal(w.sentTexts().length, 1);
  assert.ok(w.sleeps.includes(3250));
  w.ctx.__cfg = w.run('getConfig_()');
  const r = w.run("telegramSend_(__cfg, '424242', '<b>ok</b> <unknown>tag</unknown> <a href=\"https://x.com\">link</a>')");
  assert.equal(r.ok, true);
  const last = w.telegram.sent[w.telegram.sent.length - 1];
  assert.equal(last.parse_mode, undefined);
  assert.match(last.text, /link: https:\/\/x\.com/);
});

test('bad bot token is reported, not retried forever', () => {
  const w = ready();
  w.props.TELEGRAM_BOT_TOKEN = ['7000000002', 'AA' + 'W'.repeat(33)].join(':');
  w.gmail.deliver(gmailMessage({ subject: 'waiting', text: 'x' }));
  w.run('tick()');
  const h = JSON.parse(w.props['health.telegram']);
  assert.equal(h.ok, false);
  assert.equal(JSON.parse(w.props['q.gmail']).length, 1, 'mail kept for later');
  assert.ok(!w.allLogs().includes(w.props.TELEGRAM_BOT_TOKEN), 'token never logged');
});

test('when the owner is not configured, /start shows the sender their own id only', () => {
  const w = createWorld();
  w.configure({ TELEGRAM_OWNER_ID: '' });
  w.ctx.__cfg = w.run('getConfig_()');
  w.telegram.pushText(STRANGER, '/start');
  w.run('telegramPoll_(__cfg)');
  assert.match(w.telegram.sent[0].text, new RegExp(STRANGER));
  assert.match(w.telegram.sent[0].text, /TELEGRAM_OWNER_ID/);
});

test('getMyTelegramId lists recent private senders', () => {
  const w = createWorld();
  w.configure({ TELEGRAM_OWNER_ID: '' });
  w.telegram.pushText('123456789', '/start');
  const ids = w.run('getMyTelegramId()');
  assert.deepEqual(Array.from(ids), ['123456789']);
});
