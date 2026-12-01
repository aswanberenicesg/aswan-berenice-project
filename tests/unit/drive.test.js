'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const d = require('../../src/drive/classify');

const BASE = '2026-12-01T00:00:00.000Z';

function file(over) {
  return Object.assign({
    id: 'f1', name: 'report.pdf', mimeType: 'application/pdf', parents: ['folderA'], trashed: false,
    createdTime: '2026-12-01T10:00:00.000Z', modifiedTime: '2026-12-01T10:00:00.000Z', version: '5',
    md5Checksum: 'aaa', headRevisionId: 'rev1', shared: false, ownedByMe: true,
    webViewLink: 'https://drive.google.com/file/d/f1/view', permissionIds: ['owner1'],
    lastModifyingUser: { displayName: 'Owner', emailAddress: 'owner@example.com' },
  }, over || {});
}

function change(f, over) {
  return d.normalizeChange(Object.assign({ changeType: 'file', fileId: f ? f.id : 'f1', removed: false, time: '2026-12-01T12:00:00.000Z', file: f }, over || {}));
}

function snap(f) {
  return d.normalizeFile(f);
}

function ops(r) {
  return r.events.map((e) => e.operation);
}

test('create file', () => {
  const r = d.classifyChange(change(file()), null, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['created']);
  assert.equal(r.events[0].file_name, 'report.pdf');
  assert.equal(r.events[0].web_view_link, 'https://drive.google.com/file/d/f1/view');
  assert.equal(r.snapshot.file_id, 'f1');
});

test('create folder', () => {
  const f = file({ id: 'fo', name: 'Projects', mimeType: d.FOLDER_MIME, md5Checksum: undefined, headRevisionId: undefined });
  const r = d.classifyChange(change(f), null, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['folder_created']);
});

test('modify binary file (checksum changes)', () => {
  const prev = snap(file());
  const r = d.classifyChange(change(file({ md5Checksum: 'bbb', headRevisionId: 'rev2', modifiedTime: '2026-12-01T11:00:00.000Z' })), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['modified']);
});

test('binary metadata-only update (same checksum) is not reported as modified', () => {
  const prev = snap(file());
  const r = d.classifyChange(change(file({ modifiedTime: '2026-12-01T11:00:00.000Z', version: '6' })), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), []);
});

test('update Google Doc (no checksum, newer modifiedTime)', () => {
  const g = { id: 'doc1', name: 'Minutes', mimeType: 'application/vnd.google-apps.document', md5Checksum: undefined, headRevisionId: undefined };
  const prev = snap(file(g));
  const r = d.classifyChange(change(file(Object.assign({}, g, { modifiedTime: '2026-12-01T13:00:00.000Z', version: '9' }))), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['modified']);
  assert.equal(r.events[0].mime_type, 'application/vnd.google-apps.document');
});

test('update Google Sheet', () => {
  const g = { id: 'sh1', name: 'Budget', mimeType: 'application/vnd.google-apps.spreadsheet', md5Checksum: undefined, headRevisionId: undefined };
  const prev = snap(file(g));
  const r = d.classifyChange(change(file(Object.assign({}, g, { modifiedTime: '2026-12-01T14:00:00.000Z' }))), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['modified']);
  assert.equal(d.mimeLabel(r.events[0].mime_type), 'جدول بيانات Google');
});

test('rename file', () => {
  const prev = snap(file());
  const r = d.classifyChange(change(file({ name: 'report-final.pdf', modifiedTime: '2026-12-01T11:00:00.000Z' })), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['renamed']);
  assert.equal(r.events[0].previous_name, 'report.pdf');
});

test('rename folder', () => {
  const f = { id: 'fo', name: 'Old', mimeType: d.FOLDER_MIME, md5Checksum: undefined, headRevisionId: undefined };
  const r = d.classifyChange(change(file(Object.assign({}, f, { name: 'New' }))), snap(file(f)), { baselineAt: BASE });
  assert.deepEqual(ops(r), ['folder_renamed']);
});

test('move file', () => {
  const prev = snap(file());
  const r = d.classifyChange(change(file({ parents: ['folderB'] })), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['moved']);
  assert.deepEqual(r.events[0].previous_parents, ['folderA']);
  assert.deepEqual(r.events[0].parents, ['folderB']);
});

test('rename and move in the same change produce two events', () => {
  const prev = snap(file());
  const r = d.classifyChange(change(file({ parents: ['folderB'], name: 'x.pdf' })), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['renamed', 'moved']);
});

test('trash and restore', () => {
  const prev = snap(file());
  const t = d.classifyChange(change(file({ trashed: true })), prev, { baselineAt: BASE });
  assert.deepEqual(ops(t), ['trashed']);
  const r = d.classifyChange(change(file()), t.snapshot, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['restored']);
});

test('permanent delete keeps the last known metadata', () => {
  const prev = snap(file({ name: 'contract.docx' }));
  const r = d.classifyChange(change(null, { fileId: 'f1', removed: true }), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['deleted']);
  assert.equal(r.events[0].file_name, 'contract.docx');
  assert.equal(r.events[0].mime_type, 'application/pdf');
  assert.equal(r.tombstone, true);
});

test('delete of an unknown file or an already-deleted file emits nothing', () => {
  assert.deepEqual(ops(d.classifyChange(change(null, { fileId: 'zz', removed: true }), null, {})), []);
  const tomb = Object.assign(snap(file()), { deleted_at: '2026-12-01T10:00:00Z' });
  assert.deepEqual(ops(d.classifyChange(change(null, { fileId: 'f1', removed: true }), tomb, {})), []);
});

test('sharing: new permission added', () => {
  const prev = snap(file());
  const r = d.classifyChange(change(file({ permissionIds: ['owner1', 'anyoneWithLink'], shared: true })), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['shared']);
  assert.equal(r.events[0].details.added_permissions, 1);
});

test('permission removed is reported as permissions_changed', () => {
  const prev = snap(file({ permissionIds: ['owner1', 'u2'], shared: true }));
  const r = d.classifyChange(change(file({ permissionIds: ['owner1'], shared: false })), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['permissions_changed']);
});

test('sharing detected via shared flag when permissionIds are not visible', () => {
  const prev = snap(file({ permissionIds: undefined, ownedByMe: false }));
  const r = d.classifyChange(change(file({ permissionIds: undefined, ownedByMe: false, shared: true })), prev, { baselineAt: BASE });
  assert.deepEqual(ops(r), ['shared']);
});

test('file shared with me that existed before monitoring started is "added"', () => {
  const f = file({ id: 'ext', createdTime: '2025-01-01T00:00:00Z', ownedByMe: false });
  assert.deepEqual(ops(d.classifyChange(change(f), null, { baselineAt: BASE })), ['added']);
});

test('no-op change (e.g. viewed/starred) emits nothing', () => {
  const prev = snap(file());
  assert.deepEqual(ops(d.classifyChange(change(file()), prev, { baselineAt: BASE })), []);
});

test('event keys are deterministic (idempotency)', () => {
  const prev = snap(file());
  const a = d.classifyChange(change(file({ name: 'b.pdf' })), prev, {});
  const b = d.classifyChange(change(file({ name: 'b.pdf' })), prev, {});
  assert.equal(a.events[0].event_key, b.events[0].event_key);
});

test('batch: later changes see earlier snapshots; duplicate changes collapse', () => {
  const c1 = change(file());
  const c2 = change(file({ name: 'renamed.pdf' }));
  const r = d.classifyBatch([c1, c2, c2], {}, { baselineAt: BASE });
  assert.deepEqual(r.events.map((e) => e.operation), ['created', 'renamed']);
  assert.equal(r.snapshots.length, 1);
  assert.equal(r.snapshots[0].name, 'renamed.pdf');
});

test('batch delete produces a tombstone and no upsert', () => {
  const r = d.classifyBatch([change(null, { fileId: 'f1', removed: true })], { f1: snap(file()) }, {});
  assert.deepEqual(r.tombstones, ['f1']);
  assert.equal(r.snapshots.length, 0);
});

test('shared drive (changeType=drive) entries are ignored', () => {
  assert.equal(d.normalizeChange({ changeType: 'drive', driveId: 'x' }), null);
});

test('reconciliation finds missed deletions and new files', () => {
  const changes = d.reconcileListing([file({ id: 'new1' })], ['f1', 'root'], { rootId: 'root', now: '2026-12-02T00:00:00Z' });
  const r = d.classifyBatch(changes, { f1: snap(file()) }, { baselineAt: BASE, rootId: 'root', source: 'reconcile' });
  assert.deepEqual(r.events.map((e) => `${e.file_id}:${e.operation}:${e.source}`).sort(), ['f1:deleted:reconcile', 'new1:created:reconcile']);
});

test('mime and operation labels', () => {
  assert.equal(d.mimeLabel('application/vnd.google-apps.document'), 'مستند Google');
  assert.equal(d.mimeLabel('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 'مستند Word');
  assert.equal(d.mimeLabel('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), 'جدول Excel');
  assert.equal(d.mimeLabel('image/png'), 'صورة');
  assert.equal(d.operationLabel('moved'), 'نقل');
});
