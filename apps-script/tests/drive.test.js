'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorld } = require('./harness');

const GDOC = 'application/vnd.google-apps.document';
const FOLDER = 'application/vnd.google-apps.folder';

/** Configured project with an existing tree: root / Projects / 2026 / plan.pdf */
function ready(extra) {
  const w = createWorld();
  w.configure(Object.assign({ DRIVE_MODIFY_COOLDOWN_MINUTES: '0' }, extra || {}));
  const d = w.drive;
  d.put({ id: 'fold1', name: 'Projects', mimeType: FOLDER });
  d.put({ id: 'fold2', name: '2026', mimeType: FOLDER, parents: ['fold1'] });
  d.put({ id: 'plan', name: 'plan.pdf', parents: ['fold2'], md5Checksum: 'aaa', headRevisionId: 'r1' });
  d.put({ id: 'doc', name: 'Notes', mimeType: GDOC, parents: ['fold1'] });
  w.clock.advance(3600000);
  w.run('setup()');
  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  return w;
}

const ops = (w) => w.sentTexts().map((t) => (/العملية:<\/b> ([^\n]+)/.exec(t) || [])[1]);

test('existing files are recorded silently at setup (no notifications)', () => {
  const w = ready();
  w.run('tick()');
  assert.equal(w.sentTexts().length, 0);
  const st = w.drive.stateJson();
  assert.equal(st.baselineDone, true);
  assert.ok(st.snap.plan && st.snap.fold2);
});

test('detects create, folder create, rename, folder rename, move, modify (binary and Google Doc)', () => {
  const w = ready();
  w.drive.put({ id: 'new1', name: 'contract.docx', parents: ['fold2'], mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  w.drive.put({ id: 'f9', name: 'Invoices', mimeType: FOLDER });
  w.run('tick()');
  assert.deepEqual(ops(w), ['إنشاء ملف جديد', 'إنشاء مجلد جديد']);
  assert.match(w.sentTexts()[0], /المسار:<\/b> ملفاتي \/ Projects \/ 2026/);
  assert.match(w.sentTexts()[0], /نوع الملف:<\/b> مستند Word/);
  assert.match(w.sentTexts()[0], /https:\/\/drive\.google\.com\/open\?id=new1/);

  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  w.drive.put({ id: 'plan', name: 'plan-v2.pdf' }, { keepModified: true });
  w.drive.put({ id: 'fold2', name: '2026-archive' }, { keepModified: true });
  w.run('tick()');
  assert.deepEqual(ops(w), ['إعادة تسمية', 'إعادة تسمية مجلد']);
  assert.match(w.sentTexts()[0], /الاسم السابق:<\/b> plan\.pdf/);

  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  w.drive.put({ id: 'plan', parents: ['f9'] }, { keepModified: true });
  w.run('tick()');
  assert.deepEqual(ops(w), ['نقل']);
  assert.match(w.sentTexts()[0], /المسار:<\/b> ملفاتي \/ Invoices/);
  assert.match(w.sentTexts()[0], /المسار السابق:<\/b> ملفاتي \/ Projects \/ 2026-archive/);

  w.telegram.sent.length = 0;
  w.clock.advance(60000);
  w.drive.put({ id: 'plan', md5Checksum: 'bbb', headRevisionId: 'r2' });
  w.drive.put({ id: 'doc' }); // Google Doc: no checksum, newer modifiedTime
  w.run('tick()');
  assert.deepEqual(ops(w), ['تعديل', 'تعديل']);
});

test('detects trash, restore, permanent delete, share and permission removal', () => {
  const w = ready();
  w.drive.put({ id: 'plan', trashed: true });
  w.run('tick()');
  w.clock.advance(60000);
  w.drive.put({ id: 'plan', trashed: false });
  w.run('tick()');
  w.clock.advance(60000);
  w.drive.put({ id: 'doc', shared: true, permissionIds: ['owner1', 'anyone'] }, { keepModified: true });
  w.run('tick()');
  w.clock.advance(60000);
  w.drive.put({ id: 'doc', permissionIds: ['owner1'] }, { keepModified: true });
  w.run('tick()');
  w.clock.advance(60000);
  w.drive.remove('plan');
  w.run('tick()');
  assert.deepEqual(ops(w), ['نقل إلى سلة المهملات', 'استعادة من سلة المهملات', 'مشاركة', 'تغيير الصلاحيات', 'حذف نهائي أو فقدان الوصول']);
  const del = w.sentTexts()[4];
  assert.match(del, /plan\.pdf/, 'deleted file keeps its last known name');
  assert.match(del, /المسار:<\/b> ملفاتي \/ Projects \/ 2026/);
});

test('files shared with me and Shared Drive items: shared-with-me reported, Shared Drives ignored', () => {
  const w = ready();
  w.drive.put({ id: 'ext', name: 'from-colleague.xlsx', ownedByMe: false, createdTime: '2020-01-01T00:00:00Z', mimeType: 'application/vnd.ms-excel' });
  w.drive.put({ id: 'td1', name: 'team.pdf', driveId: 'teamdrive1' });
  w.run('tick()');
  assert.deepEqual(ops(w), ['إضافة (تمت مشاركته معك)']);
  assert.ok(!w.sentTexts().some((t) => t.includes('team.pdf')));
});

test('changes pagination: 1,250 changes across pages are all processed once (burst summary)', () => {
  const w = ready();
  for (let i = 0; i < 1250; i++) w.drive.put({ id: 'bulk' + i, name: 'scan-' + i + '.jpg', mimeType: 'image/jpeg' });
  w.run('tick()');
  assert.ok(w.drive.calls.changes >= 3, 'paged');
  const t = w.sentTexts();
  assert.equal(t.length, 1, 'one aggregated message instead of 1,250');
  assert.match(t[0], /تم رصد <b>1250<\/b> تغييرًا/);
  w.run('tick()');
  assert.equal(w.sentTexts().length, 1, 'not repeated');
  assert.equal(JSON.parse(w.props['stats.day']).d.created, 1250);
});

test('page token persists between runs and the run continues where it stopped', () => {
  const w = ready();
  const t0 = w.drive.stateJson().token;
  w.drive.put({ id: 'a1', name: 'a1.pdf' });
  w.run('tick()');
  const t1 = w.drive.stateJson().token;
  assert.notEqual(t0, t1);
  assert.equal(w.props['state.drive.tokenHint'], t1);
  // idle runs do not read or write the state file
  const updates = w.drive.calls.update;
  w.run('tick()');
  w.run('tick()');
  assert.equal(w.drive.calls.update, updates);
  assert.equal(w.sentTexts().length, 1);
});

test('crash after the state file was saved but before sending: events are sent on the next run, once', () => {
  const w = ready();
  w.drive.put({ id: 'c1', name: 'crash.pdf' });
  w.telegram.fail.push({ method: 'sendMessage', status: 500, times: 10 });
  w.run('tick()');
  assert.equal(w.sentTexts().length, 0);
  assert.equal(w.drive.stateJson().pending.length, 1);
  w.telegram.fail.length = 0;
  w.clock.advance(300000);
  w.run('tick()');
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('crash.pdf')).length, 1);
  assert.equal(w.drive.stateJson().pending.length, 0);
});

test('crash between Telegram delivery and recording it: never duplicated', () => {
  const w = ready();
  w.drive.put({ id: 'c2', name: 'once.pdf' });
  w.failWrites = (k) => k === 'ring.drive.sent';
  w.run('tick()');
  w.failWrites = null;
  w.clock.advance(300000);
  w.run('tick()');
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('once.pdf')).length, 1);
});

test('crash while reading changes (state not saved): the same page is re-read, nothing lost', () => {
  const w = ready();
  w.drive.put({ id: 'r1', name: 'reread.pdf' });
  w.drive.failNext.push({ op: 'update', message: 'Exception: Service invoked too many times for one day: drive.' });
  w.run('tick()');
  assert.equal(w.sentTexts().length, 0);
  w.clock.advance(300000);
  w.run('tick()');
  assert.equal(w.sentTexts().filter((t) => t.includes('reread.pdf')).length, 1);
});

test('large initial Drive is recorded over several runs (resumable baseline)', () => {
  const w = createWorld();
  w.configure();
  for (let i = 0; i < 2500; i++) w.drive.put({ id: 'old' + i, name: 'o' + i + '.pdf' });
  w.clock.advance(3600000);
  // a tiny budget forces setup to stop after the first page
  w.run('LIMITS.DRIVE_BASELINE_PAGES_PER_RUN = 1');
  w.run('setup()');
  w.telegram.sent.length = 0;
  assert.equal(w.drive.stateJson().baselineDone, false);
  w.run('tick()');
  w.run('tick()');
  const st = w.drive.stateJson();
  assert.equal(st.baselineDone, true);
  assert.equal(Object.keys(st.snap).length, 2500);
  assert.equal(w.sentTexts().length, 0, 'no notifications for old files');
});

test('invalid page token: the owner is told and the snapshots are kept (no silent re-baseline)', () => {
  const w = ready();
  w.drive.put({ id: 'x', name: 'x.pdf' });
  w.drive.validFrom = w.drive.seq;
  w.run('tick()');
  assert.ok(w.sentTexts().some((t) => t.includes('أُعيد ضبط متابعة Google Drive')));
  assert.ok(w.sentTexts().some((t) => t.includes('x.pdf')), 'the file created while the token was rejected is still reported (by the reconciliation)');
  assert.ok(w.drive.stateJson().snap.plan, 'snapshots kept');
  w.drive.validFrom = 0;
});

test('modify cooldown: live edits of a Google Doc send one notification per window, all counted', () => {
  const w = ready({ DRIVE_MODIFY_COOLDOWN_MINUTES: '10' });
  for (let i = 0; i < 4; i++) {
    w.drive.put({ id: 'doc' });
    w.run('tick()');
    w.clock.advance(60000);
  }
  assert.equal(ops(w).filter((o) => o === 'تعديل').length, 1);
  assert.equal(JSON.parse(w.props['stats.day']).d.modified, 4);
});

test('classifyChange_ unit: rename + move + share in one change produce three events', () => {
  const w = createWorld();
  w.ctx.__prev = { file_id: 'f', name: 'a', mime_type: 'application/pdf', is_folder: false, parents: ['p1'], trashed: false, modified_time: '2026-01-01T00:00:00Z', md5: 'm', permission_ids: ['o'], shared: false, owned_by_me: true };
  w.ctx.__ch = { file_id: 'f', removed: false, time: '2026-01-02T00:00:00Z', file: Object.assign({}, w.ctx.__prev, { name: 'b', parents: ['p2'], permission_ids: ['o', 'u2'], shared: true }) };
  const r = w.run('classifyChange_(__ch, __prev, {})');
  assert.deepEqual(Array.from(r.events.map((e) => e.operation)), ['renamed', 'moved', 'shared']);
});

test('Shared Drive filter: changes and files with a driveId are dropped at both levels', () => {
  const w = createWorld();
  assert.equal(w.run("normalizeChange_({changeType: 'drive', driveId: 'd1'})"), null);
  assert.equal(w.run("normalizeChange_({changeType: 'file', fileId: 'a', driveId: 'd1', file: {id: 'a', name: 'x'}})"), null);
  assert.equal(w.run("normalizeChange_({changeType: 'file', fileId: 'a', file: {id: 'a', name: 'x', driveId: 'd1'}})"), null);
  assert.equal(w.run("normalizeFile_({id: 'a', name: 'x', driveId: 'd1'})"), null);
  assert.equal(w.run("normalizeChange_({changeType: 'file', fileId: 'a', file: {id: 'a', name: 'x'}}).file_id"), 'a');
  const args = w.run('CHANGE_LIST_ARGS');
  assert.equal(args.includeItemsFromAllDrives, false);
  assert.equal(args.supportsAllDrives, false);
  assert.equal(args.spaces, 'drive');
});

test('re-reading the same change page does not add the same event twice', () => {
  const w = ready();
  w.drive.put({ id: 'dup', name: 'dup.pdf' });
  const st = w.drive.stateJson();
  st.pending = [];
  w.ctx.__st = st;
  const token = st.token;
  w.run('driveReadChanges_(__st)');
  assert.equal(w.ctx.__st.pending.length, 1);
  w.ctx.__st.token = token;
  w.ctx.__st.snap = st.snap; // same snapshot state as before
  const st2 = w.drive.stateJson();
  w.ctx.__st.snap = st2.snap;
  w.run('driveReadChanges_(__st)');
  assert.equal(w.ctx.__st.pending.length, 1);
});
