'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld, gmailMessage } = require('./harness');

function readyAt(iso, extra) {
  const w = createWorld({ now: iso });
  w.configure(extra);
  w.run('setup()');
  w.telegram.sent.length = 0;
  return w;
}
const digests = (w) => w.sentTexts().filter((t) => t.includes('الملخص اليومي'));

test('time: Arabic date formatting in Africa/Cairo (winter UTC+2, summer DST UTC+3)', () => {
  const w = createWorld();
  assert.equal(w.run("formatDateTime_('2026-12-01T19:05:00Z', 'Africa/Cairo')"), 'الثلاثاء، 1 ديسمبر 2026، 9:05 م');
  assert.equal(w.run("formatDateTime_('2026-07-15T18:00:00Z', 'Africa/Cairo')"), 'الأربعاء، 15 يوليو 2026، 9:00 م');
  assert.equal(w.run("formatTime_('2026-12-01T22:30:00Z', 'Africa/Cairo')"), '12:30 ص');
  assert.equal(w.run("dateKey_('2026-12-01T22:30:00Z', 'Africa/Cairo')"), '2026-12-02', 'already the next day in Cairo');
  assert.equal(w.run("dateKey_('2026-12-01T22:30:00Z', 'UTC')"), '2026-12-01');
  assert.equal(w.run("previousDayKey_('2026-03-01')"), '2026-02-28');
  assert.equal(w.run("formatDateTime_(null)"), 'غير معروف');
});

test('digestDue_: before 21:00 Cairo nothing, after 21:00 due once; DST respected', () => {
  const w = createWorld();
  const cfg = 'getConfig_()';
  const due = (iso, last) => w.run(`digestDue_(new Date('${iso}'), ${last ? `'${last}'` : 'null'}, ${cfg})`);
  // winter: 21:00 Cairo = 19:00 UTC
  assert.equal(due('2026-12-02T18:59:00Z', '2026-12-01').due, false);
  assert.equal(due('2026-12-02T19:00:00Z', '2026-12-01').due, true);
  assert.equal(due('2026-12-02T19:00:00Z', '2026-12-01').late, false);
  assert.equal(due('2026-12-02T19:30:00Z', '2026-12-02').due, false, 'already sent today');
  // summer (DST): 21:00 Cairo = 18:00 UTC
  assert.equal(due('2026-07-15T17:59:00Z', '2026-07-14').due, false);
  assert.equal(due('2026-07-15T18:00:00Z', '2026-07-14').due, true);
  // missed day: next morning, yesterday's digest is due and marked late
  const m = due('2026-12-03T06:00:00Z', '2026-12-01');
  assert.equal(m.due, true);
  assert.equal(m.targetDay, '2026-12-02');
  assert.equal(m.late, true);
});

test('setup does not send a digest immediately, even after 21:00', () => {
  const w = readyAt('2026-12-02T20:00:00Z');
  w.run('tick()');
  assert.equal(digests(w).length, 0);
});

test('exactly one digest per day even with many runs after 21:00', () => {
  const w = readyAt('2026-12-02T10:00:00Z');
  w.clock.set('2026-12-02T12:00:00Z');
  w.gmail.deliver(gmailMessage({ subject: 'Urgent: sign contract', text: 'Please sign the contract before Friday 4 December.' }));
  w.drive.put({ id: 'n1', name: 'report.pdf' });
  w.run('tick()');
  w.clock.set('2026-12-02T18:55:00Z');
  w.run('tick()');
  assert.equal(digests(w).length, 0, 'not before 21:00 Cairo');
  for (let i = 0; i < 6; i++) { w.clock.set(`2026-12-02T19:0${i}:00Z`); w.run('tick()'); }
  const d = digests(w);
  assert.equal(d.length, 1);
  assert.match(d[0], /رسائل جديدة 1/);
  assert.match(d[0], /تغييرات 1/);
  assert.match(d[0], /Urgent: sign contract/);
  assert.match(d[0], /المواعيد النهائية/);
  assert.match(d[0], /الأربعاء، 2 ديسمبر 2026/);
  // next day: a new digest covering only the new period
  w.clock.set('2026-12-03T19:01:00Z');
  w.run('tick()');
  const d2 = digests(w);
  assert.equal(d2.length, 2);
  assert.match(d2[1], /رسائل جديدة 0/);
  assert.match(d2[1], /لا توجد أحداث جديدة/);
});

test('digest crash after sending: not sent a second time', () => {
  const w = readyAt('2026-12-02T10:00:00Z');
  w.clock.set('2026-12-02T19:05:00Z');
  w.failWrites = (k) => k === 'state.digest.lastDay';
  w.run('tick()');
  w.failWrites = null;
  assert.equal(digests(w).length, 1);
  w.clock.set('2026-12-02T19:10:00Z');
  w.run('tick()');
  w.run('tick()');
  assert.equal(digests(w).length, 1);
  assert.equal(w.props['state.digest.lastDay'], '2026-12-02');
});

test('Telegram down at 21:00: the digest is retried on the next run and sent once', () => {
  const w = readyAt('2026-12-02T10:00:00Z');
  w.clock.set('2026-12-02T19:01:00Z');
  w.telegram.fail.push({ method: 'sendMessage', status: 503, times: 10 });
  w.run('tick()');
  assert.equal(digests(w).length, 0);
  w.telegram.fail.length = 0;
  w.clock.set('2026-12-02T19:06:00Z');
  w.run('tick()');
  w.run('tick()');
  assert.equal(digests(w).length, 1);
});

test('missed digest (no runs in the evening) is sent late the next morning, marked late', () => {
  const w = readyAt('2026-12-02T10:00:00Z');
  w.clock.set('2026-12-03T05:00:00Z');
  w.run('tick()');
  const d = digests(w);
  assert.equal(d.length, 1);
  assert.match(d[0], /أُرسل متأخرًا/);
  assert.match(d[0], /2 ديسمبر 2026/);
  w.clock.set('2026-12-03T19:00:00Z');
  w.run('tick()');
  assert.equal(digests(w).length, 2, 'the normal digest of the 3rd still follows');
});

test('custom digest hour', () => {
  const w = readyAt('2026-12-02T10:00:00Z', { DAILY_DIGEST_HOUR: '8', DAILY_DIGEST_MINUTE: '30' });
  w.clock.set('2026-12-03T06:29:00Z');
  w.run('tick()');
  assert.equal(digests(w).length, 0);
  w.clock.set('2026-12-03T06:31:00Z');
  w.run('tick()');
  assert.equal(digests(w).length, 1);
});
