'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fmt = require('../../src/notifications/format');
const sys = require('../../src/notifications/system');
const errors = require('../../src/common/errors');
const time = require('../../src/common/time');
const text = require('../../src/common/text');

const parsed = {
  messageId: 'abc', senderName: 'Sara <Admin>', senderEmail: 'sara@example.com', subject: 'Budget & plan',
  receivedAt: '2026-12-01T19:05:00.000Z', attachmentCount: 2, attachmentNames: ['a.pdf', 'العقد.docx'],
  gmailUrl: 'https://mail.google.com/mail/u/0/#all/abc',
};
const summary = { summary: 'ملخص قصير.', required_actions: ['مراجعة الملف'], deadlines: [{ description: 'التسليم', date: '5 ديسمبر' }], importance: 'high', requires_response: true };

test('Gmail notification follows the specified Arabic layout', () => {
  const m = fmt.gmailNotification(parsed, summary, { tz: 'Africa/Cairo' });
  const order = ['📧', 'المرسل:', 'البريد الإلكتروني:', 'الموضوع:', 'ملخص الرسالة:', 'الإجراءات المطلوبة:', 'عدد المرفقات:', 'أسماء المرفقات:', 'التاريخ:', 'فتح الرسالة في Gmail'];
  let pos = -1;
  for (const k of order) {
    const i = m.indexOf(k);
    assert.ok(i > pos, `${k} out of order`);
    pos = i;
  }
  assert.match(m, /<b>عدد المرفقات:<\/b> 2/);
  assert.match(m, /• العقد\.docx/);
  assert.match(m, /Sara &lt;Admin&gt;/, 'HTML must be escaped');
  assert.match(m, /Budget &amp; plan/);
  assert.match(m, /9:05/);
  assert.match(m, /<a href="https:\/\/mail\.google\.com\/mail\/u\/0\/#all\/abc">/);
});

test('Gmail notification without attachments or actions omits empty sections', () => {
  const m = fmt.gmailNotification(Object.assign({}, parsed, { attachmentCount: 0, attachmentNames: [] }), { summary: 'x' });
  assert.match(m, /عدد المرفقات:<\/b> 0/);
  assert.ok(!m.includes('أسماء المرفقات'));
  assert.ok(!m.includes('الإجراءات المطلوبة'));
});

test('AI unavailable notification shows warning and snippet only', () => {
  const m = fmt.gmailNotification(parsed, { snippet: 'short snippet', ai_status: 'unavailable' });
  assert.match(m, /الملخص الذكي غير متاح/);
  assert.match(m, /short snippet/);
});

test('notifications always fit in a Telegram message', () => {
  const huge = Object.assign({}, parsed, { attachmentNames: Array.from({ length: 300 }, (_, i) => `file-${i}-${'x'.repeat(100)}.pdf`), attachmentCount: 300 });
  const m = fmt.gmailNotification(huge, { summary: 'y'.repeat(5000), required_actions: Array(50).fill('z'.repeat(300)) });
  assert.ok(Array.from(m).length <= 4096);
  assert.match(m, /فتح الرسالة في Gmail/);
});

test('Drive notification layout and labels', () => {
  const m = fmt.driveNotification({
    file_name: 'Q4 <draft>.docx', operation: 'moved', mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    folder_path: 'ملفاتي / Projects', previous_folder_path: 'ملفاتي', change_time: '2026-12-01T10:00:00Z',
    web_view_link: 'https://docs.google.com/document/d/1/edit',
  });
  for (const k of ['📁', 'اسم الملف:', 'العملية:</b> نقل', 'نوع الملف:</b> مستند Word', 'المجلد:</b> ملفاتي / Projects', 'المجلد السابق:', 'التاريخ:', 'فتح الملف على Google Drive']) {
    assert.ok(m.includes(k), k);
  }
  assert.match(m, /Q4 &lt;draft&gt;/);
});

test('deleted Drive event explains preserved metadata', () => {
  const m = fmt.driveNotification({ file_name: 'x', operation: 'deleted', mime_type: 'application/pdf' });
  assert.match(m, /آخر حالة معروفة/);
});

test('burst notification aggregates many events', () => {
  const evs = Array.from({ length: 40 }, (_, i) => ({ operation: i % 2 ? 'created' : 'modified', file_name: `f${i}` }));
  const m = fmt.driveBurstNotification(evs);
  assert.match(m, /<b>40<\/b>/);
  assert.match(m, /إنشاء ملف جديد: 20/);
});

test('daily summary matches the example structure', () => {
  const m = fmt.dailySummary({
    day_start: '2026-12-01T00:00:00+02:00',
    gmail: { total: 15, important: 4, with_attachments: 6 },
    drive: { created: 3, modified: 8, deleted: 1, shared: 2, other: 1 },
    ai: { actions: ['مراجعة الملف المرسل.', 'الرد على طلب الاعتماد.', 'متابعة المستند المعدل.'], pending_requests: ['الرد على سارة'], deadlines: [{ description: 'تسليم', date: '5 ديسمبر' }] },
  });
  assert.match(m, /📊 <b>الملخص اليومي<\/b> Aswan Berenice Project/);
  assert.match(m, /الرسائل الجديدة: 15/);
  assert.match(m, /الرسائل المهمة: 4/);
  assert.match(m, /رسائل بمرفقات: 6/);
  assert.match(m, /ملفات جديدة: 3/);
  assert.match(m, /ملفات معدلة: 8/);
  assert.match(m, /ملفات محذوفة: 1/);
  assert.match(m, /1\. مراجعة الملف المرسل\./);
  assert.match(m, /3\. متابعة المستند المعدل\./);
});

test('daily summary is due after 21:00 Cairo time only', () => {
  // 18:59 UTC = 20:59 Cairo (UTC+2, no DST in December)
  assert.equal(sys.dailyDue(new Date('2026-12-01T18:59:00Z'), {}).due, false);
  const r = sys.dailyDue(new Date('2026-12-01T19:00:00Z'), {});
  assert.equal(r.due, true);
  assert.equal(r.day, '2026-12-01');
  assert.equal(sys.dailyDue(new Date('2026-12-01T22:30:00Z'), {}).day, '2026-12-02');
  assert.equal(sys.dailyDue(new Date('2026-12-01T22:30:00Z'), {}).due, false);
});

test('error explanations are Arabic and secrets are redacted', () => {
  const e = errors.fromErrorTrigger({
    workflow: { id: 'w1', name: '01 - Gmail Monitoring' },
    execution: { id: 77, lastNodeExecuted: 'Fetch Gmail history', error: { message: 'invalid_grant: Token has been expired or revoked. Bearer ya29.abcdefghijklmnop' } },
  });
  assert.equal(e.severity, 'critical');
  assert.equal(e.service, 'google');
  assert.match(e.arabic, /Google/);
  assert.ok(!e.message.includes('abcdefghijklmnop'));
  const alert = sys.errorAlert(e);
  assert.match(alert, /خطأ حرج/);
  assert.match(alert, /01 - Gmail Monitoring/);
  assert.equal(errors.redact('url https://api.telegram.org/bot123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/sendMessage'), 'url https://api.telegram.org/bot<redacted>/sendMessage');
  assert.equal(errors.redact('key sk-proj-abcdefghijklmnopqrstuvwxyz'), 'key sk-<redacted>');
  assert.equal(errors.explain('getaddrinfo ENOTFOUND gmail.googleapis.com').service, 'network');
  assert.equal(errors.explain('Bad request - please check your parameters: chat not found').service, 'telegram');
  assert.equal(errors.explain('The service is receiving too many requests (429)').service, 'api');
  assert.equal(errors.explain('Gmail history request failed (auth): Request had insufficient authentication scopes.').service, 'google');
  assert.match(errors.explain('Request had insufficient authentication scopes.').arabic, /تفويض Google/);
});

test('health alert lists issues in Arabic', () => {
  const m = sys.healthAlert([{ code: 'gmail_stale', detail: '20 min' }]);
  assert.match(m, /لم تنجح مراقبة Gmail/);
});

test('time helpers use Cairo timezone and Latin digits', () => {
  assert.equal(time.dateKey('2026-12-01T22:30:00Z', 'Africa/Cairo'), '2026-12-02');
  assert.match(time.formatDateTime('2026-12-01T19:05:00Z'), /9:05/);
  assert.match(time.formatDateTime('2026-12-01T19:05:00Z'), /ديسمبر/);
  assert.equal(time.formatDateTime(null), 'غير معروف');
});

test('text helpers', () => {
  assert.equal(text.escapeHtml('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  assert.equal(text.truncate('مرحبا بالعالم', 6), 'مرحبا…');
  assert.equal(text.decodeEntities('&#1605;&#x631;&amp;'), 'مر&');
  assert.equal(text.detectLanguage('Hello مرحبا بكم جميعا'), 'ar');
});

test('AI disabled notification shows only the Gmail snippet', () => {
  const ai = require('../../src/ai/summarize');
  const p = { senderName: 'A', senderEmail: 'a@example.com', subject: 'S', snippet: 'Short Gmail snippet', attachmentNames: [], attachmentCount: 0, receivedAt: '2026-12-01T10:00:00Z', gmailUrl: 'https://mail.google.com/mail/u/0/#all/x' };
  const t = fmt.gmailNotification(p, ai.fallbackSummary({ snippet: p.snippet }, 'disabled'), { tz: 'Africa/Cairo' });
  assert.match(t, /مقتطف من الرسالة/);
  assert.match(t, /Short Gmail snippet/);
  assert.doesNotMatch(t, /ملخص الرسالة|غير متاح/);
});
