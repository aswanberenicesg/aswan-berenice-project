'use strict';
/**
 * «ℹ️ التفاصيل» button (ported from the n8n edition's WF07 details callback) and /g_ /d_ commands.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld, gmailMessage, FAKE, K } = require('./harness');

const STRANGER = '999001';

function ready(extra) {
  const w = createWorld();
  w.configure(extra);
  w.run('setup()');
  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  return w;
}

function detailsFile(w) {
  const f = Object.values(w.drive.appdata).find((x) => x.name === 'aswan-details.json');
  return f ? JSON.parse(f.content) : null;
}

const button = (msg) => msg.reply_markup && msg.reply_markup.inline_keyboard && msg.reply_markup.inline_keyboard[0][0];

test('every Gmail notification carries a details button and its details are logged', () => {
  const w = ready();
  const id = w.gmail.deliver(gmailMessage({ subject: 'Contract approval', from: 'Mona <mona@x.com>', text: 'Please approve the contract before Thursday. ' + 'filler '.repeat(40) + 'TAIL-MARKER-BODY', attachments: [{ filename: 'contract.pdf', size: 20480 }] }));
  w.run('tick()');
  const note = w.telegram.sent.find((s) => /Contract approval/.test(s.text));
  assert.ok(note, 'notification sent');
  assert.deepEqual(button(note), { text: 'ℹ️ التفاصيل', callback_data: 'g:' + id });
  assert.ok(Buffer.byteLength(button(note).callback_data) <= 64, 'callback_data within Telegram limit');
  const log = detailsFile(w);
  assert.ok(log.g[id], 'details saved in appDataFolder');
  assert.equal(log.g[id].s, 'Contract approval');
  assert.equal(log.g[id].att[0].n, 'contract.pdf');
  assert.ok(!JSON.stringify(log).includes('TAIL-MARKER-BODY'), 'the email body is not stored (only subject, summary/snippet, attachment names)');
});

test('owner presses the button: details arrive on the next run, as a reply to the notification', () => {
  const w = ready();
  const id = w.gmail.deliver(gmailMessage({ subject: 'Invoice 42', from: 'Billing <billing@x.com>', text: 'Invoice attached. Payment due by 2026-12-10.', attachments: [{ filename: 'inv.pdf', size: 3000 }] }));
  w.run('tick()');
  w.telegram.sent.length = 0;
  w.telegram.pushCallback(FAKE.ownerId, 'g:' + id, { messageId: 55 });
  w.run('tick()');
  const answers = w.telegram.calls.filter((c) => c.method === 'answerCallbackQuery');
  assert.equal(answers.length, 1, 'callback acknowledged once');
  assert.equal(w.telegram.sent.length, 1);
  const msg = w.telegram.sent[0];
  assert.equal(msg.chat_id, FAKE.ownerId);
  assert.equal(msg.reply_parameters.message_id, 55);
  assert.match(msg.text, /تفاصيل الرسالة/);
  assert.match(msg.text, /Invoice 42/);
  assert.match(msg.text, /billing@x\.com/);
  assert.match(msg.text, /inv\.pdf/);
  assert.match(msg.text, /استخراج محلي بدون ذكاء اصطناعي/);
  assert.match(msg.text, new RegExp(id));
  // The same press is not answered twice (offset saved).
  w.telegram.sent.length = 0;
  w.run('tick()');
  assert.equal(w.telegram.sent.length, 0);
});

test('a "query is too old" answer from Telegram does not block the details reply', () => {
  const w = ready();
  const id = w.gmail.deliver(gmailMessage({ subject: 'Late press', text: 'x' }));
  w.run('tick()');
  w.telegram.sent.length = 0;
  w.telegram.callbackTooOld = true;
  w.telegram.pushCallback(FAKE.ownerId, 'g:' + id);
  w.run('tick()');
  assert.equal(w.telegram.calls.filter((c) => c.method === 'answerCallbackQuery').length, 1, 'one attempt, no retries');
  assert.equal(w.telegram.sent.length, 1);
  assert.match(w.telegram.sent[0].text, /Late press/);
});

test('a stranger pressing a button gets only "not authorized" on the button, never data', () => {
  const w = ready();
  const id = w.gmail.deliver(gmailMessage({ subject: 'Secret plans', text: 'x' }));
  w.run('tick()');
  w.telegram.sent.length = 0;
  w.telegram.pushCallback(STRANGER, 'g:' + id);
  w.telegram.pushCallback(FAKE.ownerId, 'g:' + id, { chatType: 'group', chatId: '-100777' }); // owner, but inside a group
  w.run('tick()');
  assert.equal(w.telegram.sent.length, 0, 'no message sent to anyone');
  const answers = w.telegram.calls.filter((c) => c.method === 'answerCallbackQuery');
  assert.equal(answers.length, 2);
  answers.forEach((a) => {
    assert.match(a.payload.text, /غير مصرح/);
    assert.ok(!JSON.stringify(a.payload).includes('Secret plans'));
  });
});

test('/g_<id> and /d_<ref> commands from the lists open the same details', () => {
  const w = ready();
  const id = w.gmail.deliver(gmailMessage({ subject: 'Weekly sync', text: 'x' }));
  w.drive.put({ id: 'f1', name: 'plan.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  w.run('tick()');
  w.telegram.sent.length = 0;
  w.telegram.pushText(FAKE.ownerId, '/gmail');
  w.telegram.pushText(FAKE.ownerId, '/drive');
  w.run('tick()');
  const [gm, dr] = w.telegram.sent.map((s) => s.text);
  assert.match(gm, new RegExp('/g_' + id));
  const ref = (/\/d_([0-9a-f]{16})/.exec(dr) || [])[1];
  assert.ok(ref, '/drive list shows a /d_ command');
  w.telegram.sent.length = 0;
  w.telegram.pushText(FAKE.ownerId, '/g_' + id);
  w.telegram.pushText(FAKE.ownerId, '/d_' + ref);
  w.run('tick()');
  assert.match(w.telegram.sent[0].text, /Weekly sync/);
  assert.match(w.telegram.sent[1].text, /تفاصيل حدث Google Drive/);
  assert.match(w.telegram.sent[1].text, /plan\.docx/);
  assert.match(w.telegram.sent[1].text, /<code>f1<\/code>/);
});

test('Drive single notifications carry a button; a burst summary does not', () => {
  const w = ready({ DRIVE_BURST_THRESHOLD: '3' });
  w.drive.put({ id: 'a1', name: 'one.pdf' });
  w.run('tick()');
  const single = w.telegram.sent.find((s) => /one\.pdf/.test(s.text));
  assert.ok(button(single), 'single event has a button');
  assert.match(button(single).callback_data, /^d:[0-9a-f]{16}$/);
  w.telegram.sent.length = 0;
  for (let i = 0; i < 5; i++) w.drive.put({ id: 'b' + i, name: 'bulk' + i + '.pdf' });
  w.run('tick()');
  assert.equal(w.telegram.sent.length, 1, 'one burst message');
  assert.ok(!w.telegram.sent[0].reply_markup, 'burst has no button');
  // but each burst event is still available through /drive -> /d_
  assert.equal(Object.keys(detailsFile(w).d).length, 6);
});

test('pressing the Drive button shows the event details', () => {
  const w = ready();
  w.drive.put({ id: 'r1', name: 'old.txt', mimeType: 'text/plain' });
  w.run('tick()');
  w.drive.put({ id: 'r1', name: 'new.txt' });
  w.clock.advance(60000);
  w.run('tick()');
  const rename = w.telegram.sent.find((s) => /new\.txt/.test(s.text));
  w.telegram.sent.length = 0;
  w.telegram.pushCallback(FAKE.ownerId, button(rename).callback_data);
  w.run('tick()');
  const t = w.telegram.sent[0].text;
  assert.match(t, /new\.txt/);
  assert.match(t, /الاسم السابق:<\/b> old\.txt/);
});

test('email no longer in the log: rebuilt from Gmail with the LOCAL summary only (no AI call)', () => {
  const w = ready({ AI_ENABLED: 'true', [K.GEMINI]: FAKE.geminiKey });
  const id = w.gmail.deliver(gmailMessage({ subject: 'Old message', text: 'Please send the report by Monday.' }));
  // The details log never saw this message (e.g. it is older than 14 days).
  w.telegram.pushText(FAKE.ownerId, '/g_' + id);
  w.props['state.gmail.historyId'] = String(w.gmail.historyId); // monitoring will not pick it up
  const before = w.aiFetches().length;
  w.run('telegramPoll_(getConfig_())');
  assert.equal(w.aiFetches().length, before, 'pressing details never calls the AI provider');
  assert.match(w.telegram.sent.at(-1).text, /Old message/);
  assert.match(w.telegram.sent.at(-1).text, /استخراج محلي/);
});

test('unknown or invalid references are answered safely', () => {
  const w = ready();
  w.telegram.pushText(FAKE.ownerId, '/g_m0000000000000ff');
  w.telegram.pushText(FAKE.ownerId, '/d_0123456789abcdef');
  w.telegram.pushCallback(FAKE.ownerId, 'zz:../../etc');
  w.run('tick()');
  const texts = w.telegram.sent.map((s) => s.text);
  assert.equal(texts.length, 2, 'malformed callback ignored (only acknowledged)');
  assert.match(texts[0], /لم يتم العثور/);
  assert.match(texts[1], /لم تعد تفاصيل هذا الحدث متاحة/);
});

test('the details log is bounded (200 per kind, 14 days) and written once per run', () => {
  const w = ready();
  w.run(`(function(){ for (var i = 0; i < 260; i++) DETAILS_BUFFER_.d['${'0'.repeat(13)}' + (1000 + i).toString(16)] = { at: Date.now() - i * 1000, n: 'f' + i }; })()`);
  w.run(`DETAILS_BUFFER_.d['ffffffffffffffff'] = { at: Date.now() - 15 * 86400000, n: 'expired' }`);
  const updatesBefore = w.drive.calls.update + w.drive.calls.create;
  w.run('flushDetails_()');
  assert.equal(w.drive.calls.update + w.drive.calls.create - updatesBefore, 1, 'one write');
  const log = detailsFile(w);
  assert.equal(Object.keys(log.d).length, 200);
  assert.ok(!log.d.ffffffffffffffff, 'expired entry pruned');
  assert.ok(log.d['0000000000000' + (1000).toString(16)], 'newest kept');
  // nothing new -> no read, no write
  const fetches = w.fetches.length;
  w.run('flushDetails_()');
  assert.equal(w.fetches.length, fetches);
});

test('details log write failure never stops notifications', () => {
  const w = ready();
  w.drive.failNext.push({ op: 'update', message: 'Internal error' }, { op: 'create', message: 'Internal error' });
  w.gmail.deliver(gmailMessage({ subject: 'Still notified', text: 'x' }));
  w.run('tick()');
  assert.ok(w.sentTexts().some((t) => /Still notified/.test(t)));
});
