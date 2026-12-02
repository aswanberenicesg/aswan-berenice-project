'use strict';
/**
 * Daily reconciliation (ported from the n8n edition's WF08 "Daily reconciliation 03:30" and
 * "recover_drive"): Drive listing vs snapshots, verified removals, resumable, Gmail 48 h re-check.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld, gmailMessage } = require('./harness');

const FOLDER = 'application/vnd.google-apps.folder';
const DUE = '2026-12-03T01:35:00Z'; // 03:35 in Cairo (UTC+2 in December)
const BEFORE_DUE = '2026-12-03T01:20:00Z'; // 03:20 in Cairo

function ready(extra) {
  const w = createWorld();
  w.configure(Object.assign({ DRIVE_MODIFY_COOLDOWN_MINUTES: '0' }, extra || {}));
  const d = w.drive;
  d.put({ id: 'fold1', name: 'Projects', mimeType: FOLDER });
  d.put({ id: 'plan', name: 'plan.pdf', parents: ['fold1'], md5Checksum: 'aaa' });
  d.put({ id: 'memo', name: 'memo.pdf', md5Checksum: 'bbb' });
  d.put({ id: 'old', name: 'old.pdf', md5Checksum: 'ccc' });
  w.clock.advance(3600000);
  w.run('setup()');
  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  return w;
}

/** A change Google made but the Changes feed never reported (what the reconciliation exists for). */
function silently(w, fn) {
  const n = w.drive.changes.length;
  fn();
  w.drive.changes.length = n;
}

/** Notifications only (the 21:00 digest of the previous day is sent late in these tests). */
const notes = (w) => w.sentTexts().filter((t) => !t.includes('الملخص اليومي'));
const ops = (w) => notes(w).map((t) => (/العملية:<\/b> ([^\n]+)/.exec(t) || [])[1]).filter(Boolean);

test('runs once a day after 03:30 Cairo time, even when Drive is idle', () => {
  const w = ready();
  w.run('tick()');
  const lists = () => w.drive.calls.list;
  const start = lists();
  w.clock.set(BEFORE_DUE);
  w.run('tick()');
  assert.equal(lists(), start, 'not due before 03:30');
  w.clock.set(DUE);
  w.run('tick()');
  assert.equal(lists(), start + 1, 'idle fast path did not skip the due reconciliation');
  assert.equal(w.drive.stateJson().rec, null, 'finished in one run');
  assert.equal(w.drive.stateJson().recDay, '2026-12-03');
  w.clock.advance(300000);
  w.run('tick()');
  assert.equal(lists(), start + 1, 'only once per day');
  assert.equal(notes(w).length, 0, 'nothing changed: nothing sent');
});

test('reports changes the feed missed: rename, move, trash, create, and a verified permanent delete', () => {
  const w = ready();
  silently(w, () => {
    w.drive.put({ id: 'plan', name: 'plan-final.pdf' });
    w.drive.put({ id: 'memo', parents: ['fold1'] });
    w.drive.put({ id: 'old', trashed: true });
    w.drive.put({ id: 'sneaky', name: 'new-upload.pdf' });
    delete w.drive.files.fold1; // gone for good (files.get will say 404)
  });
  w.clock.set(DUE);
  w.run('tick()');
  const got = ops(w).sort();
  assert.deepEqual(got, ['إعادة تسمية', 'إنشاء ملف جديد', 'حذف نهائي أو فقدان الوصول', 'نقل', 'نقل إلى سلة المهملات'].sort());
  assert.ok(notes(w).every((t) => t.includes('المطابقة الدورية')), 'every reconciled event says where it came from');
  const del = notes(w).find((t) => t.includes('العملية:</b> حذف'));
  assert.match(del, /Projects/);
});

test('a file missing from the listing but still reachable is NOT reported as deleted', () => {
  const w = ready();
  const realList = w.ctx.Drive.Files.list;
  w.ctx.Drive.Files.list = (args) => {
    const r = realList(args);
    if (args.spaces === 'drive') r.files = r.files.filter((f) => f.id !== 'memo');
    return r;
  };
  w.clock.set(DUE);
  w.run('tick()');
  assert.equal(notes(w).length, 0);
});

test('no duplicates with the Changes feed (same change seen by both, in either order)', () => {
  const w = ready();
  // 1. feed first, then the reconciliation in the same run
  w.drive.put({ id: 'plan', name: 'plan-v2.pdf' });
  w.clock.set(DUE);
  w.run('tick()');
  assert.equal(ops(w).length, 1);
  // 2. reconciliation first, then the late feed record of the same change
  w.telegram.sent.length = 0;
  silently(w, () => w.drive.put({ id: 'memo', name: 'memo-v2.pdf' }));
  w.clock.set('2026-12-04T01:35:00Z');
  w.run('tick()');
  assert.equal(ops(w).length, 1);
  w.drive.changes.push({ seq: w.drive.seq++, fileId: 'memo', removed: false, time: new Date(w.clock.now()).toISOString() });
  w.clock.advance(300000);
  w.run('tick()');
  assert.equal(ops(w).length, 1, 'the later feed record is not notified again');
});

test('a large Drive is reconciled over several runs and resumes where it stopped', () => {
  const w = createWorld();
  w.configure();
  for (let i = 0; i < 2500; i++) w.drive.put({ id: 'f' + i, name: 'f' + i + '.pdf', md5Checksum: 'x' + i });
  w.clock.advance(3600000);
  w.run('setup()');
  w.run('tick()');
  w.telegram.sent.length = 0;
  silently(w, () => w.drive.put({ id: 'f2400', name: 'renamed-late.pdf' }));
  w.run('LIMITS.DRIVE_BASELINE_PAGES_PER_RUN = 1');
  w.clock.set(DUE);
  w.run('tick()');
  const st = w.drive.stateJson();
  assert.ok(st.rec && st.rec.phase === 'list' && st.rec.pageToken, 'progress saved after page 1');
  assert.equal(w.props['state.drive.reconcileActive'], 'true');
  w.clock.advance(300000);
  w.run('tick()');
  w.clock.advance(300000);
  w.run('tick()');
  assert.equal(w.drive.stateJson().rec, null);
  assert.equal(w.props['state.drive.reconcileActive'], 'false');
  assert.deepEqual(ops(w), ['إعادة تسمية']);
});

test('rejected page token: new token, snapshots kept, reconciliation reports what changed in between', () => {
  const w = ready();
  w.run('tick()');
  silently(w, () => w.drive.put({ id: 'plan', name: 'plan-lost.pdf' }));
  w.drive.validFrom = w.drive.seq; // the stored token is now too old
  w.run('tick()');
  const texts = w.sentTexts();
  assert.ok(texts.some((t) => t.includes('أُعيد ضبط متابعة Google Drive')));
  assert.ok(texts.some((t) => t.includes('plan-lost.pdf') && t.includes('إعادة تسمية')), 'the rename made while the token was invalid is reported');
  assert.equal(texts.filter((t) => t.includes('العملية:')).length, 1, 'unchanged files are not reported');
  const st = w.drive.stateJson();
  assert.equal(st.rec, null);
  assert.equal(st.token, String(w.drive.seq));
});

test('DAILY_RECONCILE_TIME: custom time, "off", and invalid values', () => {
  const off = ready({ DAILY_RECONCILE_TIME: 'off' });
  off.run('tick()');
  const n = off.drive.calls.list;
  off.clock.set(DUE);
  off.run('tick()');
  assert.equal(off.drive.calls.list, n);

  const late = ready({ DAILY_RECONCILE_TIME: '05:00' });
  late.run('tick()');
  const m = late.drive.calls.list;
  late.clock.set(DUE);
  late.run('tick()');
  assert.equal(late.drive.calls.list, m, 'not before 05:00');
  late.clock.set('2026-12-03T03:01:00Z');
  late.run('tick()');
  assert.equal(late.drive.calls.list, m + 1);

  const bad = createWorld();
  bad.configure({ DAILY_RECONCILE_TIME: '25:99' });
  assert.match(bad.run('validateConfig_(getConfig_()).join("|")'), /DAILY_RECONCILE_TIME/);
});

test('Gmail: a message the History feed missed in the last 48 h is queued and notified once', () => {
  const w = ready();
  w.run('tick()');
  w.gmail.deliver(gmailMessage({ subject: 'Normal mail', text: 'x' }));
  w.run('tick()');
  w.clock.advance(3600000);
  w.gmail.deliver(gmailMessage({ subject: 'Missed mail', text: 'x' }));
  w.gmail.history.pop(); // never reported by users.history.list
  w.clock.set(DUE);
  w.run('tick()');
  w.clock.advance(300000);
  w.run('tick()');
  const texts = notes(w);
  assert.equal(texts.filter((t) => t.includes('Missed mail')).length, 1);
  assert.equal(texts.filter((t) => t.includes('Normal mail')).length, 1, 'already-notified mail is not sent again');
});

test('Gmail: mail from before monitoring started is never picked up; too many messages -> skipped safely', () => {
  const w = createWorld();
  w.configure();
  w.gmail.deliver(gmailMessage({ subject: 'Before install', text: 'x' }));
  w.gmail.history.pop();
  w.clock.advance(3600000);
  w.run('setup()');
  w.clock.set(DUE);
  w.run('tick()');
  w.clock.advance(300000);
  w.run('tick()');
  assert.ok(!w.sentTexts().some((t) => t.includes('Before install')));

  const busy = ready();
  busy.run('tick()');
  for (let i = 0; i < 160; i++) { busy.gmail.deliver(gmailMessage({ subject: 'Bulk ' + i, text: 'x' })); busy.gmail.history.pop(); }
  busy.clock.set(DUE);
  busy.run('tick()');
  assert.equal(JSON.parse(busy.props['q.gmail'] || '[]').length, 0, 'nothing queued when the window is larger than the safe limit');
  assert.equal(busy.props['state.gmail.reconcileDay'], '2026-12-03');
});
