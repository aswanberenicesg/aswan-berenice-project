'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { route } = require('../../src/telegram/router');
const views = require('../../src/telegram/views');

const OWNER = '111222333';
function msg(text, fromId, chatType) {
  const id = fromId || Number(OWNER);
  return { update_id: 1, message: { message_id: 5, text, from: { id, is_bot: false, username: 'u' }, chat: { id, type: chatType || 'private' } } };
}

test('authorized owner commands are routed', () => {
  for (const c of ['start', 'help', 'status', 'today', 'gmail', 'drive']) {
    assert.equal(route(msg(`/${c}`), OWNER).action, c);
  }
  assert.equal(route(msg('/status@AswanBot'), OWNER).action, 'status');
  assert.equal(route(msg('الحالة'), OWNER).action, 'status');
  assert.equal(route(msg('/whatever'), OWNER).action, 'unknown');
  assert.equal(route(msg('hello'), OWNER).action, 'unknown');
});

test('details via command and via callback button', () => {
  const r = route(msg('/g_18c0ffee01'), OWNER);
  assert.deepEqual([r.action, r.ref], ['details_gmail', '18c0ffee01']);
  const cb = route({ callback_query: { id: 'cq1', data: 'd:42', from: { id: Number(OWNER) }, message: { chat: { id: Number(OWNER), type: 'private' } } } }, OWNER);
  assert.deepEqual([cb.action, cb.ref, cb.callback_query_id], ['details_drive', '42', 'cq1']);
});

test('malicious callback data is rejected', () => {
  const cb = route({ callback_query: { id: 'x', data: "g:1' OR 1=1--", from: { id: Number(OWNER) }, message: { chat: { id: Number(OWNER), type: 'private' } } } }, OWNER);
  assert.equal(cb.action, 'unknown');
});

test('unauthorized users are blocked from every command', () => {
  for (const c of ['/start', '/status', '/today', '/gmail', '/drive', '/g_abc', '/help']) {
    const r = route(msg(c, 999), OWNER);
    assert.equal(r.action, 'unauthorized');
    assert.equal(r.ref, undefined);
  }
});

test('owner in a group chat is not authorized (private chat only)', () => {
  const u = msg('/status');
  u.message.chat = { id: -100123, type: 'group' };
  assert.equal(route(u, OWNER).action, 'unauthorized');
});

test('no owner configured: everyone unauthorized, reply reveals only their own id', () => {
  const r = route(msg('/start', 555), '');
  assert.equal(r.action, 'unauthorized');
  assert.equal(r.owner_configured, false);
  const reply = views.render(r);
  assert.match(reply, /555/);
  const r2 = route(msg('/start', 555), OWNER);
  assert.ok(!views.render(r2).includes('555'));
});

test('bots and empty updates are ignored or rejected', () => {
  assert.equal(route({}, OWNER).action, 'ignore');
  const b = msg('/status');
  b.message.from.is_bot = true;
  assert.equal(route(b, OWNER).action, 'unauthorized');
});

test('views render Arabic text for each command', () => {
  assert.match(views.render({ action: 'start' }), /مرحبًا بك في Aswan Berenice Project/);
  assert.match(views.render({ action: 'help' }), /\/today/);
  const st = views.render({ action: 'status' }, {
    cursors: { gmail_history_id: { value: '1', healthy: true, last_success_at: new Date().toISOString() }, drive_page_token: { value: null } },
    ai: { enabled: true, last_status: 'ok' }, queue: {}, errors_24h: 0,
  });
  assert.match(st, /🟢 <b>Gmail:/);
  assert.match(st, /🔴 <b>Google Drive:<\/b> لم تتم التهيئة/);
  assert.match(views.render({ action: 'gmail' }, []), /لا توجد إشعارات بريد/);
  assert.match(views.render({ action: 'gmail' }, [{ message_id: 'm1', subject: 'S', sender_name: 'N', sender_email: 'e@x', received_at: '2026-12-01T10:00:00Z', attachment_count: 1 }]), /\/g_m1/);
  assert.match(views.render({ action: 'drive' }, [{ id: 3, file_name: 'F', operation: 'created', mime_type: 'application/pdf' }]), /\/d_3/);
  assert.match(views.render({ action: 'details_gmail' }, { message_id: 'm1', subject: 'S', attachments: [{ filename: 'a.pdf', size: 2048 }], attachment_count: 1, summary: { summary: 'x', required_actions: ['y'] } }), /لا يتم فتح المرفقات/);
  assert.match(views.render({ action: 'details_drive' }, null), /لم يتم العثور/);
  assert.match(views.render({ action: 'today' }, { gmail: { total: 3 }, drive: { total: 2 } }), /رسائل جديدة: <b>3<\/b>/);
});
