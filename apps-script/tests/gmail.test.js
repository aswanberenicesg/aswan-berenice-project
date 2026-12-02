'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld, gmailMessage, b64url, toSigned } = require('./harness');

function ready(extra) {
  const w = createWorld();
  w.configure(extra);
  w.run('setup()');
  w.telegram.sent.length = 0; // drop the welcome message
  w.clock.advance(60000);
  return w;
}

// ------------------------------------------------------------------------------------------- parsing

test('parse: plain text, sender, subject, attachments, link', () => {
  const w = createWorld();
  const msg = Object.assign({ id: 'abc123', internalDate: String(Date.parse('2026-12-01T19:05:00Z')) }, gmailMessage({
    from: '"شركة برنيس" <contracts@berenice.example>', subject: 'طلب اعتماد العقد', text: 'نرجو اعتماد العقد.',
    attachments: [{ filename: 'العقد النهائي.pdf' }, { filename: 'الملحق (1).docx', mimeType: 'application/msword' }],
  }));
  w.ctx.__m = msg;
  const p = w.run('parseMessage_(__m, {})');
  assert.equal(p.senderName, 'شركة برنيس');
  assert.equal(p.senderEmail, 'contracts@berenice.example');
  assert.equal(p.subject, 'طلب اعتماد العقد');
  assert.equal(p.body, 'نرجو اعتماد العقد.');
  assert.equal(p.bodyFormat, 'plain');
  assert.equal(p.attachmentCount, 2);
  assert.deepEqual(Array.from(p.attachmentNames), ['العقد النهائي.pdf', 'الملحق (1).docx']);
  assert.equal(p.gmailUrl, 'https://mail.google.com/mail/u/0/#all/abc123');
  assert.equal(p.language, 'ar');
  assert.equal(p.receivedAt, '2026-12-01T19:05:00.000Z');
});

test('parse: HTML only body becomes text, scripts and styles removed', () => {
  const w = createWorld();
  w.ctx.__m = Object.assign({ id: 'h1' }, gmailMessage({ html: '<html><head><style>p{}</style></head><body><p>Dear team,</p><script>alert(1)</script><ul><li>Review &amp; sign</li></ul><p>Thanks&nbsp;you</p></body></html>' }));
  const p = w.run('parseMessage_(__m, {})');
  assert.equal(p.bodyFormat, 'html');
  assert.match(p.body, /Dear team,/);
  assert.match(p.body, /• Review & sign/);
  assert.doesNotMatch(p.body, /alert|p\{\}/);
  assert.equal(p.language, 'en');
});

test('parse: multipart/alternative prefers text/plain', () => {
  const w = createWorld();
  w.ctx.__m = { id: 'alt', snippet: 's', payload: { mimeType: 'multipart/alternative', headers: [{ name: 'Subject', value: 'x' }], parts: [
    { mimeType: 'text/plain', body: { data: b64url('plain version') } },
    { mimeType: 'text/html', body: { data: b64url('<b>html version</b>') } },
  ] } };
  assert.equal(w.run('parseMessage_(__m, {}).body'), 'plain version');
});

test('parse: body data as byte array (Apps Script advanced service) and windows-1256 charset', () => {
  const w = createWorld();
  // "مرحبا" in windows-1256
  const cp1256 = [0xe3, 0xd1, 0xcd, 0xc8, 0xc7];
  w.ctx.__m = { id: 'b1', payload: { mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="windows-1256"' }, { name: 'Subject', value: 'x' }], body: { data: toSigned(Buffer.from(cp1256)) } } };
  assert.equal(w.run('parseMessage_(__m, {}).body'), 'مرحبا');
  w.ctx.__m2 = Object.assign({ id: 'b2' }, gmailMessage({ text: 'English body', bytes: true }));
  assert.equal(w.run('parseMessage_(__m2, {}).body'), 'English body');
});

test('parse: RFC 2047 subject/from and RFC 2231 attachment names', () => {
  const w = createWorld();
  const subj = '=?UTF-8?B?' + Buffer.from('عرض سعر', 'utf8').toString('base64') + '?=';
  w.ctx.__m = { id: 'r1', payload: { mimeType: 'multipart/mixed', headers: [{ name: 'Subject', value: subj }, { name: 'From', value: '=?UTF-8?Q?Ahmed_=C3=A9?= <a@x.com>' }], parts: [
    { mimeType: 'text/plain', body: { data: b64url('hi') } },
    { mimeType: 'application/pdf', filename: '', headers: [{ name: 'Content-Disposition', value: "attachment; filename*=UTF-8''%D9%81%D8%A7%D8%AA%D9%88%D8%B1%D8%A9.pdf" }], body: { attachmentId: 'x', size: 10 } },
  ] } };
  const p = w.run('parseMessage_(__m, {})');
  assert.equal(p.subject, 'عرض سعر');
  assert.equal(p.senderName, 'Ahmed é');
  assert.deepEqual(Array.from(p.attachmentNames), ['فاتورة.pdf']);
});

test('parse: missing subject, bare address, body truncated to the limit', () => {
  const w = createWorld();
  w.ctx.__m = Object.assign({ id: 't1' }, gmailMessage({ from: 'noreply@x.com', subject: '', text: 'a'.repeat(20000) }));
  const p = w.run('parseMessage_(__m, { bodyMaxChars: 12000 })');
  assert.equal(p.subject, '(بدون موضوع)');
  assert.equal(p.hasSubject, false);
  assert.equal(p.senderEmail, 'noreply@x.com');
  assert.equal(p.bodyTruncated, true);
  assert.ok(Array.from(p.body).length <= 12000);
});

test('isIncoming: drafts, chats, own sent, spam and trash excluded by default', () => {
  const w = createWorld();
  const f = (labels, cfg) => w.run(`isIncoming_(${JSON.stringify(labels)}, ${JSON.stringify(cfg || {})})`);
  assert.equal(f(['INBOX']), true);
  assert.equal(f(['CATEGORY_PROMOTIONS']), true);
  assert.equal(f(['DRAFT']), false);
  assert.equal(f(['CHAT']), false);
  assert.equal(f(['SENT']), false);
  assert.equal(f(['SENT', 'INBOX']), true);
  assert.equal(f(['SPAM']), false);
  assert.equal(f(['SPAM'], { includeSpam: true }), true);
  assert.equal(f(['TRASH']), false);
});

// ------------------------------------------------------------------------------------------- monitoring

test('first run does not send historical mail', () => {
  const w = createWorld();
  w.configure();
  for (let i = 0; i < 5; i++) w.gmail.deliver(gmailMessage({ subject: 'old ' + i, text: 'old' }));
  w.run('setup()');
  w.run('tick()');
  w.run('tick()');
  const texts = w.sentTexts();
  assert.equal(texts.length, 1, 'only the welcome message');
  assert.ok(!texts.some((t) => /old \d/.test(t)));
});

test('new mail is notified exactly once across many runs', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'Invoice 7', text: 'Please pay invoice 7.' }));
  for (let i = 0; i < 4; i++) { w.run('tick()'); w.clock.advance(300000); }
  const hits = w.sentTexts().filter((t) => t.includes('Invoice 7'));
  assert.equal(hits.length, 1);
  assert.match(hits[0], /البريد الإلكتروني:<\/b> sender@example.com/);
  assert.match(hits[0], /فتح الرسالة في Gmail/);
});

test('notification never contains the full body by default', () => {
  const w = ready();
  const secretLine = 'CONFIDENTIAL-LINE-' + 'x'.repeat(10);
  w.gmail.deliver(gmailMessage({ subject: 'Long', text: 'Short start. ' + 'filler '.repeat(400) + secretLine, snippet: 'Short start.' }));
  w.run('tick()');
  const t = w.sentTexts().find((x) => x.includes('Long'));
  assert.ok(t);
  assert.ok(!t.includes(secretLine));
  assert.match(t, /Short start\./);
});

test('history pagination: 1,200 new messages over several pages are all queued, none lost or repeated', () => {
  const w = ready({ GMAIL_MAX_PER_RUN: '100' });
  for (let i = 0; i < 1200; i++) w.gmail.deliver(gmailMessage({ subject: 'bulk ' + i, text: 'x' }));
  w.run('tick()');
  assert.ok(w.gmail.calls.history >= 3, 'history.list paged');
  // queue is capped at 400 newest; the overflow is reported once
  const overflowMsg = w.sentTexts().filter((t) => t.includes('عدد كبير من الرسائل'));
  assert.equal(overflowMsg.length, 1);
  for (let i = 0; i < 10; i++) { w.clock.advance(300000); w.run('tick()'); }
  const subjects = w.sentTexts().map((t) => (/bulk (\d+)/.exec(t) || [])[1]).filter(Boolean);
  assert.equal(subjects.length, 400);
  assert.equal(new Set(subjects).size, 400, 'no duplicates');
  assert.deepEqual(subjects.slice(0, 2), ['800', '801'], 'oldest of the kept messages first');
  assert.equal(subjects[399], '1199');
});

test('per-run limit: a backlog is spread over runs and resumes from the queue', () => {
  const w = ready({ GMAIL_MAX_PER_RUN: '3' });
  for (let i = 0; i < 7; i++) w.gmail.deliver(gmailMessage({ subject: 'q' + i, text: 'x' }));
  w.run('tick()');
  assert.equal(w.sentTexts().length, 3);
  w.run('tick()');
  w.run('tick()');
  assert.equal(w.sentTexts().length, 7);
  assert.equal(JSON.parse(w.props['q.gmail']).length, 0);
});

test('Telegram outage: mail stays queued and is sent once Telegram recovers (no loss, no duplicate)', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'during outage', text: 'x' }));
  w.telegram.fail.push({ method: 'sendMessage', status: 502, times: 50 });
  w.run('tick()');
  assert.equal(w.sentTexts().length, 0);
  assert.equal(JSON.parse(w.props['q.gmail']).length, 1);
  assert.equal(w.props['state.inflight.gmail'], undefined, 'marker cleared after a known failure');
  w.telegram.fail.length = 0;
  w.clock.advance(300000);
  w.run('tick()');
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('during outage')).length, 1);
});

test('crash after Telegram accepted the message but before state was saved: not sent again', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'crash-case', text: 'x' }));
  // Simulate the execution dying right after sendMessage: the commit that records delivery fails.
  w.failWrites = (k) => k === 'ring.gmail.seen';
  w.run('tick()');
  w.failWrites = null;
  assert.equal(w.sentTexts().filter((t) => t.includes('crash-case')).length, 1);
  assert.ok(w.props['state.inflight.gmail'], 'in-flight marker left behind by the crash');
  w.clock.advance(300000);
  w.run('tick()');
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('crash-case')).length, 1, 'never duplicated');
  assert.equal(w.props['state.inflight.gmail'], undefined);
  assert.equal(JSON.parse(w.props['state.counters']).uncertainDeliveries, 1);
});

test('crash before sending (after the queue was saved): message is sent on the next run', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'pre-send-crash', text: 'x' }));
  w.gmail.failNext.push({ op: 'get', message: 'Exception: Service invoked too many times for one day: gmail.' });
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('pre-send-crash')).length, 0);
  w.clock.advance(300000);
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('pre-send-crash')).length, 1);
});

test('expired history id falls back to messages.list without duplicates', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'before expiry', text: 'x' }));
  w.run('tick()');
  w.clock.advance(600000);
  w.gmail.deliver(gmailMessage({ subject: 'after expiry', text: 'x' }));
  w.gmail.minHistoryId = Number(w.gmail.historyId) + 1; // stored cursor is now too old
  w.run('tick()');
  const t = w.sentTexts();
  assert.equal(t.filter((x) => x.includes('after expiry')).length, 1);
  assert.equal(t.filter((x) => x.includes('before expiry')).length, 1);
  assert.ok(w.gmail.calls.list >= 1);
  assert.equal(w.props['state.gmail.historyId'], String(w.gmail.historyId));
});

test('temporary Gmail errors are retried with backoff', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'retry me', text: 'x' }));
  w.gmail.failNext.push({ op: 'history', message: 'API call to gmail.users.history.list failed with error: Backend Error', times: 2 });
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('retry me')).length, 1);
  assert.ok(w.sleeps.length >= 2, 'backed off');
  assert.ok(w.sleeps[1] >= w.sleeps[0] / 2);
});

test('deleted message, spam, own sent mail and drafts are skipped silently', () => {
  const w = ready();
  const gone = w.gmail.deliver(gmailMessage({ subject: 'gone', text: 'x' }));
  delete w.gmail.messages[gone];
  w.gmail.deliver(gmailMessage({ subject: 'spammy', text: 'x' }), ['SPAM']);
  w.gmail.deliver(gmailMessage({ subject: 'mine', text: 'x' }), ['SENT']);
  w.gmail.deliver(gmailMessage({ subject: 'draft', text: 'x' }), ['DRAFT']);
  w.gmail.deliver(gmailMessage({ subject: 'real one', text: 'x' }));
  w.run('tick()');
  const t = w.sentTexts();
  assert.equal(t.length, 1);
  assert.match(t[0], /real one/);
});

test('logs never contain message bodies or subjects', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'Top secret subject', text: 'Very private body text' }));
  w.run('tick()');
  const logs = w.allLogs();
  assert.ok(!logs.includes('Top secret subject'));
  assert.ok(!logs.includes('Very private body text'));
});

test('a message that cannot be parsed does not block the queue (minimal notification, next message still sent)', () => {
  const w = createWorld();
  w.configure();
  w.run('setup()');
  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  const bad = w.gmail.deliver(gmailMessage({ subject: 'Broken', text: 'x' }));
  w.gmail.deliver(gmailMessage({ subject: 'Fine after broken', text: 'x' }));
  w.run(`(function(){ var orig = parseMessage_; parseMessage_ = function (m, o) { if (m.id === '${bad}') throw new Error('boom'); return orig(m, o); }; })()`);
  w.run('tick()');
  const texts = w.sentTexts();
  assert.equal(texts.length, 2);
  assert.match(texts[0], /تعذر تحليل محتوى هذه الرسالة/);
  assert.match(texts[0], new RegExp(bad));
  assert.match(texts[1], /Fine after broken/);
  w.run('tick()');
  assert.equal(w.sentTexts().length, 2, 'not repeated');
});
