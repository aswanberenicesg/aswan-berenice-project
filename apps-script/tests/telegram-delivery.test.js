'use strict';
/**
 * Telegram delivery reliability: persistent queues, bounded retries with backoff, delivery counters,
 * and the unavoidable ambiguity of a lost response.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld, gmailMessage, FAKE } = require('./harness');

function ready(extra) {
  const w = createWorld();
  w.configure(Object.assign({ DRIVE_MODIFY_COOLDOWN_MINUTES: '0' }, extra || {}));
  w.run('setup()');
  w.telegram.sent.length = 0;
  w.telegram.calls.length = 0;
  w.clock.advance(60000);
  return w;
}
const sends = (w) => w.telegram.calls.filter((c) => c.method === 'sendMessage').length;
const counters = (w) => JSON.parse(w.props['state.counters'] || '{}');

test('Telegram outage: nothing lost, bounded retries, growing backoff, everything delivered once afterwards', () => {
  const w = ready();
  for (let i = 0; i < 5; i++) w.gmail.deliver(gmailMessage({ subject: 'outage-' + i, text: 'x' }));
  w.drive.put({ id: 'f1', name: 'during-outage.pdf' });
  w.telegram.fail.push({ method: 'sendMessage', status: 502, times: 1000 });
  const perRun = [];
  for (let r = 0; r < 8; r++) {
    const before = sends(w);
    w.run('tick()');
    perRun.push(sends(w) - before);
    w.clock.advance(300000);
  }
  // Each attempted run makes at most 3 HTTP attempts for the first item (bounded retry with backoff)
  assert.ok(perRun.every((n) => n <= 3), 'bounded retries per run: ' + perRun);
  assert.ok(perRun.filter((n) => n === 0).length >= 3, 'backoff skips runs while Telegram is down: ' + perRun);
  assert.equal(JSON.parse(w.props['q.gmail']).length, 5, 'all 5 emails still queued');
  assert.ok(w.drive.stateJson().pending.length >= 1, 'Drive event still pending');
  // /status during the outage shows the waiting items (status itself cannot be delivered while down, so render it)
  const status = w.run('viewStatus_(getConfig_())');
  assert.match(status, /رسائل بانتظار الإرسال: 5/);
  assert.match(status, /Telegram لا يستجيب/);
  // Recovery
  w.telegram.fail.length = 0;
  for (let r = 0; r < 14; r++) { w.clock.advance(300000); w.run('tick()'); }
  const texts = w.sentTexts();
  for (let i = 0; i < 5; i++) assert.equal(texts.filter((t) => t.includes('outage-' + i)).length, 1, 'outage-' + i + ' once');
  assert.equal(texts.filter((t) => t.includes('during-outage.pdf')).length, 1);
  const c = counters(w);
  assert.ok(c['tg.failed'] >= 2);
  assert.ok(c['tg.delivered'] >= 6);
  assert.equal(JSON.parse(w.props['state.tg.delivery']).fails, 0, 'backoff cleared after success');
});

test('the daily digest waits during the backoff and is still sent exactly once', () => {
  const w = ready();
  w.clock.set('2026-12-02T18:50:00Z'); // 20:50 Cairo
  w.telegram.fail.push({ method: 'sendMessage', status: 503, times: 1000 });
  w.gmail.deliver(gmailMessage({ subject: 'evening', text: 'x' }));
  for (let r = 0; r < 4; r++) { w.run('tick()'); w.clock.advance(300000); }
  w.telegram.fail.length = 0;
  for (let r = 0; r < 14; r++) { w.run('tick()'); w.clock.advance(300000); }
  assert.equal(w.sentTexts().filter((t) => t.includes('الملخص اليومي')).length, 1);
  assert.equal(w.sentTexts().filter((t) => t.includes('evening')).length >= 1, true);
});

test('lost response after Telegram accepted: no retry, no duplicate, recorded as uncertain with a details command', () => {
  const w = ready();
  const id = w.gmail.deliver(gmailMessage({ subject: 'ambiguous', text: 'x' }));
  w.telegram.timeoutAfterDelivery = 1;
  w.run('tick()');
  w.clock.advance(300000);
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('ambiguous')).length, 1);
  assert.equal(counters(w)['telegram.uncertain'], 1);
  const status = w.run('viewStatus_(getConfig_())');
  assert.match(status, new RegExp('/g_' + id), '/status lists the uncertain item so the owner can check it');
  assert.match(status, /غير مؤكد 1/);
});

test('a message Telegram rejects permanently is counted and skipped; the queue continues', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'rejected', text: 'x' }));
  w.gmail.deliver(gmailMessage({ subject: 'after-rejected', text: 'x' }));
  w.telegram.fail.push({ method: 'sendMessage', status: 400, description: 'Bad Request: message is too long', times: 1 });
  w.run('tick()');
  assert.ok(w.sentTexts().some((t) => t.includes('after-rejected')));
  assert.equal(counters(w)['tg.rejected'], 1);
  assert.equal(JSON.parse(w.props['q.gmail']).length, 0);
});

test('during a backoff, a successful command reply proves Telegram is back: the queue resumes at once', () => {
  const w = ready();
  w.props['state.tg.delivery'] = JSON.stringify({ fails: 3, until: w.clock.now() + 3600000 });
  w.gmail.deliver(gmailMessage({ subject: 'waiting', text: 'x' }));
  w.run('tick()');
  assert.equal(w.sentTexts().length, 0, 'notifications wait while the backoff is active');
  assert.equal(JSON.parse(w.props['q.gmail']).length, 1);
  w.telegram.pushText(FAKE.ownerId, '/status');
  w.clock.advance(300000);
  w.run('tick()');
  assert.match(w.sentTexts()[0], /حالة النظام/);
  assert.ok(w.sentTexts().some((t) => t.includes('waiting')), 'queued email delivered right after');
  assert.equal(JSON.parse(w.props['q.gmail']).length, 0);
});
