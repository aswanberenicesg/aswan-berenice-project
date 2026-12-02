'use strict';
/**
 * Gmail daily review without the old 150-message limit: delivery ledger in appDataFolder, paged
 * listing with checkpoints in Script Properties, resumable across runs, no loss and no duplicates.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld, gmailMessage } = require('./harness');

const DUE = '2026-12-03T01:35:00Z'; // 03:35 Cairo

function ready(extra) {
  const w = createWorld();
  w.configure(extra);
  w.run('setup()');
  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  return w;
}

/** Subject numbers of the Gmail notifications sent so far (digest excluded). */
const sentSubjects = (w, prefix) => w.sentTexts().filter((t) => !t.includes('الملخص اليومي'))
  .map((t) => (new RegExp(prefix + '-(\\d+)').exec(t) || [])[1]).filter(Boolean);

function missed(w, prefix, n) {
  for (let i = 0; i < n; i++) {
    w.gmail.deliver(gmailMessage({ subject: prefix + '-' + i, text: 'x' }));
    w.gmail.history.pop(); // the History feed never reported it
    w.clock.advance(1000);
  }
}

function runUntilQuiet(w, max) {
  let runs = 0;
  for (; runs < max; runs++) {
    w.clock.advance(300000);
    w.run('tick()');
    const q = JSON.parse(w.props['q.gmail'] || '[]');
    if (!q.length && !w.props['state.gmail.reconcile']) break;
  }
  return runs + 1;
}

test('500 messages missed by History: reviewed in pages over several runs, each notified exactly once; 450 earlier messages never repeated', () => {
  const w = ready({ GMAIL_MAX_PER_RUN: '50' });
  // 450 normal messages: more than the 400-id ring, so the oldest notified ids leave it.
  for (let b = 0; b < 3; b++) {
    for (let i = 0; i < 150; i++) w.gmail.deliver(gmailMessage({ subject: 'old-' + (b * 150 + i), text: 'x' }));
    for (let i = 0; i < 4; i++) { w.clock.advance(300000); w.run('tick()'); }
  }
  assert.equal(sentSubjects(w, 'old').length, 450);
  assert.ok(JSON.parse(w.props['ring.gmail.seen']).length <= 400, 'the ring alone cannot cover 450 ids');
  missed(w, 'miss', 500);
  w.clock.set(DUE);
  w.run('tick()');
  const run = JSON.parse(w.props['state.gmail.reconcile'] || 'null');
  assert.ok(run && run.pageToken, 'the review stopped with a checkpoint (queue room) and will continue');
  assert.ok(JSON.parse(w.props['q.gmail']).length <= 400, 'queue never above its cap');
  const runs = runUntilQuiet(w, 40);
  const miss = sentSubjects(w, 'miss');
  assert.equal(miss.length, 500, 'all 500 delivered');
  assert.equal(new Set(miss).size, 500, 'no duplicates');
  assert.equal(sentSubjects(w, 'old').length, 450, 'none of the 450 earlier messages re-sent');
  assert.ok(runs > 5, 'spread over several runs (GMAIL_MAX_PER_RUN)');
  assert.ok(!w.sentTexts().some((t) => t.includes('عدد كبير من الرسائل')), 'no overflow: paging waits for queue room');
  // Next day: nothing new, nothing repeated
  w.clock.set('2026-12-04T01:40:00Z');
  runUntilQuiet(w, 5);
  assert.equal(sentSubjects(w, 'miss').length, 500);
});

test('the review respects the time budget and resumes from the stored page token', () => {
  const w = ready({ GMAIL_MAX_PER_RUN: '100' });
  missed(w, 'slow', 300);
  const realList = w.ctx.Gmail.Users.Messages.list;
  let calls = 0;
  w.ctx.Gmail.Users.Messages.list = (u, a) => { calls++; w.clock.advance(150000); return realList(u, a); }; // slow API
  w.clock.set(DUE);
  w.run('tick()');
  const first = calls;
  assert.ok(first >= 1 && first < 3, 'stopped early because of the run budget');
  assert.ok(JSON.parse(w.props['state.gmail.reconcile']).pageToken);
  runUntilQuiet(w, 20);
  const got = sentSubjects(w, 'slow');
  assert.equal(got.length, 300);
  assert.equal(new Set(got).size, 300);
});

test('a crash while saving a checkpoint loses nothing and duplicates nothing', () => {
  const w = ready({ GMAIL_MAX_PER_RUN: '100' });
  missed(w, 'crash', 250);
  w.clock.set(DUE);
  let n = 0;
  w.failWrites = (k) => k === 'state.gmail.reconcile' && ++n === 2; // dies on the second page
  w.run('tick()');
  w.failWrites = null;
  runUntilQuiet(w, 20);
  const got = sentSubjects(w, 'crash');
  assert.equal(got.length, 250);
  assert.equal(new Set(got).size, 250);
});

test('an expired page token restarts the listing without duplicates', () => {
  const w = ready({ GMAIL_MAX_PER_RUN: '100' });
  missed(w, 'tok', 350);
  w.clock.set(DUE);
  w.run('tick()');
  const run = JSON.parse(w.props['state.gmail.reconcile']);
  assert.ok(run.pageToken);
  const realList = w.ctx.Gmail.Users.Messages.list;
  let expired = true;
  w.ctx.Gmail.Users.Messages.list = (u, a) => {
    if (a.pageToken && expired) { expired = false; throw new Error('API call to gmail.users.messages.list failed with error: Invalid pageToken'); }
    return realList(u, a);
  };
  runUntilQuiet(w, 20);
  const got = sentSubjects(w, 'tok');
  assert.equal(got.length, 350);
  assert.equal(new Set(got).size, 350);
});

test('messages skipped on purpose (queue overflow) are not brought back by the review', () => {
  const w = ready({ GMAIL_MAX_PER_RUN: '100' });
  for (let i = 0; i < 450; i++) w.gmail.deliver(gmailMessage({ subject: 'flood-' + i, text: 'x' }));
  runUntilQuiet(w, 10);
  assert.equal(sentSubjects(w, 'flood').length, 400);
  w.clock.set(DUE);
  runUntilQuiet(w, 10);
  assert.equal(sentSubjects(w, 'flood').length, 400, 'the 50 reported as skipped stay skipped');
});

test('ledger file lost: the review is skipped and protection restarts (no duplicates)', () => {
  const w = ready({ GMAIL_MAX_PER_RUN: '100' });
  for (let b = 0; b < 3; b++) {
    for (let i = 0; i < 150; i++) w.gmail.deliver(gmailMessage({ subject: 'kept-' + (b * 150 + i), text: 'x' }));
    runUntilQuiet(w, 5); // small groups, so the ring rolls over
  }
  const ledger = Object.values(w.drive.appdata).find((f) => f.name === 'aswan-gmail-ledger.json');
  assert.ok(ledger, 'ledger written to appDataFolder');
  delete w.drive.appdata[ledger.id];
  w.clock.set(DUE);
  runUntilQuiet(w, 5);
  assert.equal(sentSubjects(w, 'kept').length, 450, 'nothing re-sent');
});

test('upgrade from 2.1.0 (no ledger yet): the first review only starts protection, nothing old is sent', () => {
  const w = ready();
  w.gmail.deliver(gmailMessage({ subject: 'legacy-1', text: 'x' }));
  w.run('tick()');
  // simulate an installation made by 2.1.0
  for (const k of ['state.gmail.ledgerSince', 'state.gmail.ledgerFileId', 'state.gmail.reconcileDay']) delete w.props[k];
  for (const id of Object.keys(w.drive.appdata)) if (w.drive.appdata[id].name === 'aswan-gmail-ledger.json') delete w.drive.appdata[id];
  w.props['ring.gmail.seen'] = '[]'; // worst case: nothing in the ring either
  w.clock.set(DUE);
  runUntilQuiet(w, 5);
  assert.equal(sentSubjects(w, 'legacy').length, 1);
});

test('the ledger stays bounded (7 days, 20,000 ids) and is written once per run', () => {
  const w = ready();
  w.run(`(function(){ for (var i = 0; i < 20500; i++) LEDGER_BUFFER_['id' + i] = Date.now() - i; LEDGER_BUFFER_['old'] = Date.now() - 8 * 86400000; })()`);
  const writes = w.drive.calls.update + w.drive.calls.create;
  w.run('flushLedger_()');
  assert.equal(w.drive.calls.update + w.drive.calls.create - writes, 1);
  const f = Object.values(w.drive.appdata).find((x) => x.name === 'aswan-gmail-ledger.json');
  const ids = JSON.parse(f.content).ids;
  assert.equal(Object.keys(ids).length, 20000);
  assert.ok(!ids.old && ids.id0 && !ids.id20499);
});
