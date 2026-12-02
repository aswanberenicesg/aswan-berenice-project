'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMessage, parseAddress, isIncoming } = require('../../src/gmail/parse');
const history = require('../../src/gmail/history');
const fx = require('../fixtures/gmail');

test('new plain-text English email without attachments', () => {
  const p = parseMessage(fx.message({ body: fx.textPart('text/plain', 'Please review the report by Friday.') }));
  assert.equal(p.messageId, '18c0ffee00000001');
  assert.equal(p.threadId, '18c0ffee00000001');
  assert.equal(p.senderName, 'Ahmed Ali');
  assert.equal(p.senderEmail, 'ahmed@example.com');
  assert.equal(p.subject, 'Test subject');
  assert.equal(p.body, 'Please review the report by Friday.');
  assert.equal(p.bodyFormat, 'plain');
  assert.equal(p.attachmentCount, 0);
  assert.deepEqual(p.attachmentNames, []);
  assert.equal(p.receivedAt, new Date(1796149800000).toISOString());
  assert.equal(p.gmailUrl, 'https://mail.google.com/mail/u/0/#all/18c0ffee00000001');
  assert.equal(p.language, 'en');
});

test('Arabic email body, subject and sender name (UTF-8)', () => {
  const p = parseMessage(fx.message({
    from: '"شركة أسوان" <info@aswan.example>',
    subject: 'طلب اعتماد الميزانية',
    body: fx.textPart('text/plain', 'السلام عليكم، نرجو اعتماد الميزانية قبل يوم الخميس.'),
  }));
  assert.equal(p.senderName, 'شركة أسوان');
  assert.equal(p.subject, 'طلب اعتماد الميزانية');
  assert.match(p.body, /نرجو اعتماد الميزانية/);
  assert.equal(p.language, 'ar');
});

test('Arabic legacy charset windows-1256 is decoded', () => {
  // "مرحبا" in windows-1256
  const bytes = Buffer.from([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]);
  const p = parseMessage(fx.message({ body: fx.textPart('text/plain', bytes, 'windows-1256') }));
  assert.equal(p.body, 'مرحبا');
});

test('RFC 2047 encoded headers are decoded', () => {
  const p = parseMessage(fx.message({
    from: '=?UTF-8?B?2YXYrdmF2K8=?= <m@example.com>',
    subject: '=?utf-8?Q?Invoice_=E2=82=AC100?=',
  }));
  assert.equal(p.senderName, 'محمد');
  assert.equal(p.subject, 'Invoice €100');
});

test('HTML-only email is converted to text, scripts and styles removed', () => {
  const html = '<html><head><style>p{color:red}</style></head><body><script>alert(1)</script>' +
    '<p>Hello&nbsp;<b>team</b>,</p><ul><li>Item one</li><li>Item &amp; two</li></ul><p>Thanks</p></body></html>';
  const p = parseMessage(fx.message({ body: fx.textPart('text/html', html) }));
  assert.equal(p.bodyFormat, 'html');
  assert.ok(!p.body.includes('alert'));
  assert.ok(!p.body.includes('color:red'));
  assert.match(p.body, /Hello team,/);
  assert.match(p.body, /• Item & two/);
});

test('multipart/alternative prefers text/plain', () => {
  const p = parseMessage(fx.message({
    mimeType: 'multipart/alternative',
    parts: [fx.textPart('text/plain', 'Plain version'), fx.textPart('text/html', '<p>HTML version</p>')],
  }));
  assert.equal(p.body, 'Plain version');
});

test('email with one attachment', () => {
  const p = parseMessage(fx.message({
    parts: [fx.textPart('text/plain', 'See attached'), fx.attachmentPart('report.pdf', 'application/pdf', 20480)],
  }));
  assert.equal(p.attachmentCount, 1);
  assert.deepEqual(p.attachmentNames, ['report.pdf']);
  assert.equal(p.attachments[0].size, 20480);
});

test('email with multiple attachments preserves original (Arabic) filenames', () => {
  const p = parseMessage(fx.message({
    parts: [
      { mimeType: 'multipart/alternative', filename: '', headers: [], body: { size: 0 },
        parts: [fx.textPart('text/plain', 'Files attached'), fx.textPart('text/html', '<p>Files attached</p>')] },
      fx.attachmentPart('العقد النهائي.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      fx.attachmentPart('budget 2027 (v2).xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
      fx.attachmentPart('photo.JPG', 'image/jpeg'),
    ],
  }));
  assert.equal(p.attachmentCount, 3);
  assert.deepEqual(p.attachmentNames, ['العقد النهائي.docx', 'budget 2027 (v2).xlsx', 'photo.JPG']);
  assert.equal(p.body, 'Files attached');
});

test('long email body is truncated for processing but length is recorded', () => {
  const long = 'word '.repeat(10000);
  const p = parseMessage(fx.message({ body: fx.textPart('text/plain', long) }), { bodyMaxChars: 2000 });
  assert.ok(Array.from(p.body).length <= 2000);
  assert.equal(p.bodyTruncated, true);
  assert.ok(p.bodyLength > 40000);
});

test('missing subject and bare sender address', () => {
  const p = parseMessage(fx.message({ subject: null, from: 'noreply@service.example' }));
  assert.equal(p.subject, '(بدون موضوع)');
  assert.equal(p.hasSubject, false);
  assert.equal(p.senderEmail, 'noreply@service.example');
});

test('parseAddress handles quoted commas', () => {
  assert.deepEqual(parseAddress('"Doe, John" <john@x.com>'), { name: 'Doe, John', email: 'john@x.com' });
});

test('isIncoming excludes drafts, owner-sent, spam and trash by default', () => {
  assert.equal(isIncoming(['INBOX']), true);
  assert.equal(isIncoming(['CATEGORY_PROMOTIONS']), true);
  assert.equal(isIncoming(['DRAFT']), false);
  assert.equal(isIncoming(['SENT']), false);
  assert.equal(isIncoming(['SENT', 'INBOX']), true);
  assert.equal(isIncoming(['SPAM']), false);
  assert.equal(isIncoming(['SPAM'], { include_spam: true }), true);
  assert.equal(isIncoming(['TRASH']), false);
});

test('history extraction dedupes ids across pages and keeps newest historyId', () => {
  const pages = [
    { historyId: '200', history: [
      { id: '150', messagesAdded: [{ message: { id: 'a', labelIds: ['INBOX'] } }] },
      { id: '151', messagesAdded: [{ message: { id: 'b', labelIds: ['SENT'] } }] },
    ] },
    { historyId: '205', history: [
      { id: '160', messagesAdded: [{ message: { id: 'a', labelIds: ['INBOX'] } }, { message: { id: 'c', labelIds: ['DRAFT'] } }] },
      { id: '161', messagesAdded: [{ message: { id: 'd', labelIds: ['INBOX', 'UNREAD'] } }] },
    ] },
  ];
  const r = history.extractAddedMessages(pages);
  assert.deepEqual(r.messageIds, ['a', 'd']);
  assert.equal(r.historyId, '205');
});

test('history extraction with no changes still returns the cursor', () => {
  const r = history.extractAddedMessages([{ historyId: '999' }]);
  assert.deepEqual(r.messageIds, []);
  assert.equal(r.historyId, '999');
});

test('messages.list ids are returned oldest first and deduplicated', () => {
  const r = history.extractListedMessages([{ messages: [{ id: '3' }, { id: '2' }] }, { messages: [{ id: '1' }, { id: '2' }] }]);
  assert.deepEqual(r, ['1', '2', '3']);
});

test('list query and history error classification', () => {
  assert.equal(history.buildListQuery(1700000000.7), 'after:1700000000 -in:sent -in:drafts -in:chats');
  assert.equal(history.classifyHistoryError(404, {}), 'history_expired');
  assert.equal(history.classifyHistoryError(401, {}), 'auth');
  assert.equal(history.classifyHistoryError(400, { error: 'invalid_grant' }), 'auth');
  assert.equal(history.classifyHistoryError(429, {}), 'rate_limit');
  assert.equal(history.classifyHistoryError(503, {}), 'server');
  assert.equal(history.classifyHistoryError(403, { error: { message: 'Request had insufficient authentication scopes.' } }), 'auth');
  assert.equal(history.classifyHistoryError(403, { error: { message: 'Daily Limit Exceeded' } }), 'forbidden');
});
