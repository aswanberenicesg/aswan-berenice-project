'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld, gmailMessage, FAKE } = require('./harness');

function ready(extra, opts) {
  const w = createWorld(opts);
  w.configure(extra);
  w.run('setup()');
  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  return w;
}

test('lock: a run that finds another run active does nothing (no double processing)', () => {
  const shared = { held: false };
  const a = ready({}, { sharedLock: shared });
  a.gmail.deliver(gmailMessage({ subject: 'parallel', text: 'x' }));
  shared.held = true; // another execution is running
  const report = a.run('tick()');
  assert.equal(Object.keys(report).length, 0);
  assert.equal(a.sentTexts().length, 0);
  shared.held = false;
  a.run('tick()');
  assert.equal(a.sentTexts().length, 1);
  assert.equal(shared.held, false, 'lock released after the run');
});

test('lock is released even when a run fails', () => {
  const shared = { held: false };
  const w = ready({}, { sharedLock: shared });
  w.gmail.failNext.push({ op: 'history', message: 'boom unexpected' });
  w.run('tick()');
  assert.equal(shared.held, false);
});

test('two worlds sharing one lock: concurrent ticks never both work', () => {
  const shared = { held: false };
  const w = ready({}, { sharedLock: shared });
  // Simulate a second trigger firing while the first is inside telegramPoll_.
  let nested = null;
  const orig = w.ctx.telegramPoll_;
  w.ctx.telegramPoll_ = function (cfg) { nested = w.run('tick()'); return orig(cfg); };
  w.run('tick()');
  assert.equal(Object.keys(nested).length, 0, 'second run exited immediately');
});

test('time budget: a run stops starting new work near the limit and the next run resumes', () => {
  const w = ready({ GMAIL_MAX_PER_RUN: '100' });
  for (let i = 0; i < 30; i++) w.gmail.deliver(gmailMessage({ subject: 'budget ' + i, text: 'x' }));
  // each Telegram call takes 20 s of (fake) time
  const origFetch = w.ctx.UrlFetchApp.fetch;
  w.ctx.UrlFetchApp.fetch = function (url, opts) { w.clock.advance(20000); return origFetch(url, opts); };
  w.run('tick()');
  const first = w.sentTexts().length;
  assert.ok(first > 0 && first < 30, `sent ${first} in the first run`);
  for (let i = 0; i < 5; i++) w.run('tick()');
  const subjects = w.sentTexts().map((t) => (/budget (\d+)/.exec(t) || [])[1]).filter(Boolean);
  assert.equal(subjects.length, 30);
  assert.equal(new Set(subjects).size, 30);
});

test('daily quota exhausted: the run stops, nothing is lost, the owner is alerted after repeated failures', () => {
  const w = ready({ ALERT_AFTER_FAILURES: '2' });
  w.gmail.deliver(gmailMessage({ subject: 'quota mail', text: 'x' }));
  for (let i = 0; i < 2; i++) {
    w.gmail.failNext.push({ op: 'history', message: 'Exception: Service invoked too many times for one day: gmail.' });
    w.run('tick()');
  }
  const alerts = w.sentTexts().filter((t) => t.includes('تنبيه'));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /حصة Google Apps Script اليومية/);
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('quota mail')).length, 1);
});

test('repeated failures alert once per cooldown, then a recovery message', () => {
  const w = ready({ ALERT_AFTER_FAILURES: '3' });
  w.gmail.failNext.push({ op: 'history', message: 'API call to gmail.users.history.list failed with error: Login Required', times: 6 });
  for (let i = 0; i < 6; i++) { w.run('tick()'); w.clock.advance(300000); }
  let alerts = w.sentTexts().filter((t) => t.includes('تنبيه: تكرر فشل Gmail'));
  assert.equal(alerts.length, 1, 'one alert, not six');
  assert.match(alerts[0], /انتهى تفويض Google/);
  w.run('tick()');
  assert.ok(w.sentTexts().some((t) => t.includes('عاد Gmail للعمل')));
  assert.equal(JSON.parse(w.props['health.gmail']).fails, 0);
});

test('one failing component does not stop the others', () => {
  const w = ready();
  w.gmail.failNext.push({ op: 'history', message: 'totally unexpected', times: 1 });
  w.drive.put({ id: 'z', name: 'still-works.pdf' });
  w.telegram.pushText(FAKE.ownerId, '/help');
  w.run('tick()');
  const t = w.sentTexts();
  assert.ok(t.some((x) => x.includes('still-works.pdf')));
  assert.ok(t.some((x) => x.includes('الأوامر المتاحة')));
});

test('error text shown to the owner is redacted', () => {
  const w = createWorld();
  w.configure();
  const leaked = 'failed https://api.telegram.org/bot' + FAKE.botToken + '/sendMessage key=' + FAKE.geminiKey + ' Bearer ya29.abcdefghijklmnop';
  w.ctx.__e = leaked;
  const r = w.run('redact_(__e)');
  assert.ok(!r.includes(FAKE.botToken));
  assert.ok(!r.includes(FAKE.geminiKey));
  assert.ok(!r.includes('ya29.abcdefghijklmnop'));
});

test('Script Properties stay small: 500 emails and 500 Drive changes keep every value under 9 KB and total under 500 KB', () => {
  const w = ready({ GMAIL_MAX_PER_RUN: '100', DRIVE_BURST_THRESHOLD: '1000' });
  for (let i = 0; i < 500; i++) w.gmail.deliver(gmailMessage({ subject: 'عنوان طويل جدًا للرسالة رقم ' + i + ' '.padEnd(80, 'ـ'), text: 'يرجى الرد قبل 10/12/2026 على الطلب رقم ' + i }));
  for (let i = 0; i < 500; i++) w.drive.put({ id: 'f' + i, name: 'ملف باسم طويل جدًا رقم ' + i + '.pdf' });
  for (let i = 0; i < 20; i++) { w.run('tick()'); w.clock.advance(300000); }
  const sizes = Object.entries(w.props).map(([k, v]) => [k, Buffer.byteLength(v)]);
  for (const [k, n] of sizes) assert.ok(n <= 9 * 1024, `${k} is ${n} bytes`);
  const total = sizes.reduce((s, [k, n]) => s + n + k.length, 0);
  assert.ok(total < 100 * 1024, `total ${total} bytes`);
  assert.equal(JSON.parse(w.props['stats.day']).g.total, 400, 'all queued mail counted (queue cap 400)');
});

test('pause and resume: commands still answered while paused; backlog delivered after resume', () => {
  const w = ready();
  w.run('pauseMonitoring()');
  w.gmail.deliver(gmailMessage({ subject: 'while paused', text: 'x' }));
  w.telegram.pushText(FAKE.ownerId, '/status');
  w.run('tick()');
  assert.equal(w.sentTexts().length, 1);
  assert.match(w.sentTexts()[0], /المراقبة متوقفة مؤقتًا/);
  w.run('resumeMonitoring()');
  w.run('tick()');
  assert.ok(w.sentTexts().some((t) => t.includes('while paused')));
});

test('skipBacklogAndResumeFromNow discards what happened before', () => {
  const w = ready();
  w.run('pauseMonitoring()');
  w.gmail.deliver(gmailMessage({ subject: 'skipped mail', text: 'x' }));
  w.drive.put({ id: 'skip', name: 'skipped.pdf' });
  w.run('tick()');
  w.run('skipBacklogAndResumeFromNow()');
  w.gmail.deliver(gmailMessage({ subject: 'fresh mail', text: 'x' }));
  w.run('tick()');
  const t = w.sentTexts();
  assert.ok(!t.some((x) => x.includes('skipped')));
  assert.ok(t.some((x) => x.includes('fresh mail')));
});

test('uninstall removes the trigger; setup again keeps cursors (nothing re-sent)', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'only once', text: 'x' }));
  w.run('tick()');
  w.run('uninstall()');
  assert.equal(w.triggers.length, 0);
  w.run('setup()');
  assert.equal(w.triggers.length, 1);
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('only once')).length, 1);
});

test('Telegram timeout after delivery: not retried, not re-sent next run (no duplicate), counted as uncertain', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'Timeout case', text: 'x' }));
  w.telegram.calls.length = 0;
  w.telegram.timeoutAfterDelivery = 1;
  w.run('tick()');
  w.clock.advance(300000);
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('Timeout case')).length, 1, 'delivered exactly once');
  assert.equal(w.telegram.calls.filter((c) => c.method === 'sendMessage').length, 1, 'no automatic retry of an ambiguous send');
  assert.equal(JSON.parse(w.props['state.counters'])['telegram.uncertain'], 1);
});

test('Telegram unreachable (definite network failure): kept queued and delivered on a later run', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'Network down case', text: 'x' }));
  w.networkDown = true;
  w.run('tick()');
  w.networkDown = false;
  w.clock.advance(300000);
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('Network down case')).length, 1);
});
