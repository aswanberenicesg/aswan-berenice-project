'use strict';
/**
 * Google Drive change classification.
 *
 * The Drive Changes API reports THAT a file changed and its CURRENT metadata, not what
 * changed. We compare the current metadata with the snapshot stored in PostgreSQL to
 * derive the operation (created / modified / renamed / moved / trashed / restored /
 * deleted / shared / permissions_changed / folder_created / folder_renamed / added).
 * Several edits between two polls collapse into one change; see docs/limitations.md.
 */

const FOLDER_MIME = 'application/vnd.google-apps.folder';

/** Fields requested from the Drive API for every file. Keep in sync with workflows. */
const FILE_FIELDS = 'id,name,mimeType,parents,trashed,explicitlyTrashed,createdTime,modifiedTime,version,md5Checksum,headRevisionId,shared,ownedByMe,webViewLink,permissionIds,lastModifyingUser(displayName,emailAddress),size';
const CHANGE_FIELDS = `nextPageToken,newStartPageToken,changes(changeType,removed,fileId,time,file(${FILE_FIELDS}))`;
const LIST_FIELDS = `nextPageToken,files(${FILE_FIELDS})`;

function sortedUnique(arr) {
  return Array.from(new Set((arr || []).map(String))).sort();
}

/** Normalize a Drive API File resource into the snapshot shape stored in the DB. */
function normalizeFile(file) {
  if (!file || !file.id) return null;
  const lm = file.lastModifyingUser || {};
  return {
    file_id: file.id,
    name: file.name || '',
    mime_type: file.mimeType || 'application/octet-stream',
    is_folder: file.mimeType === FOLDER_MIME,
    parents: sortedUnique(file.parents),
    trashed: file.trashed === true,
    created_time: file.createdTime || null,
    modified_time: file.modifiedTime || null,
    version: file.version != null ? String(file.version) : null,
    md5: file.md5Checksum || null,
    head_revision_id: file.headRevisionId || null,
    shared: file.shared === true,
    owned_by_me: file.ownedByMe !== false,
    web_view_link: file.webViewLink || `https://drive.google.com/open?id=${encodeURIComponent(file.id)}`,
    permission_ids: Array.isArray(file.permissionIds) ? sortedUnique(file.permissionIds) : null,
    last_modifier_name: lm.displayName || null,
    last_modifier_email: lm.emailAddress || null,
    size: file.size != null ? String(file.size) : null,
  };
}

/** Normalize one Drive Change resource. Shared-drive (changeType=drive) entries are ignored. */
function normalizeChange(change) {
  if (!change) return null;
  if (change.changeType && change.changeType !== 'file') return null;
  const fileId = change.fileId || (change.file && change.file.id);
  if (!fileId) return null;
  return {
    file_id: fileId,
    removed: change.removed === true || !change.file,
    time: change.time || null,
    file: change.removed ? null : normalizeFile(change.file),
  };
}

function sameArray(a, b) {
  if (!a || !b) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function ms(v) {
  const t = v ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? null : t;
}

function makeEvent(op, cur, prev, change, source, extra) {
  const base = cur || prev;
  const stampSource = op === 'deleted' ? change.time || (prev && prev.modified_time)
    : (cur && cur.modified_time) || change.time;
  let stamp = stampSource || 'na';
  if (op === 'shared' || op === 'permissions_changed') stamp = (cur.permission_ids || []).join('.') || stamp;
  if (op === 'moved' || op === 'renamed' || op === 'folder_renamed') {
    stamp = `${stamp}|${op === 'moved' ? (cur.parents || []).join('.') : cur.name}`;
  }
  return Object.assign({
    event_key: `drive:${base.file_id}:${op}:${stamp}`,
    file_id: base.file_id,
    operation: op,
    file_name: base.name,
    mime_type: base.mime_type,
    is_folder: base.is_folder,
    parents: base.parents || [],
    previous_name: null,
    previous_parents: null,
    modified_time: base.modified_time,
    change_time: change.time || null,
    actor_name: cur ? cur.last_modifier_name : null,
    actor_email: cur ? cur.last_modifier_email : null,
    web_view_link: base.web_view_link,
    source: source || 'changes',
  }, extra || {});
}

/**
 * Classify one normalized change against the previous snapshot.
 * @param {object} change   normalized change ({file_id, removed, time, file})
 * @param {object|null} prev previous snapshot row (may include deleted_at)
 * @param {object} [ctx]     {baselineAt: ISO time monitoring started, source}
 * @returns {{events: object[], snapshot: object|null, tombstone: boolean}}
 */
function classifyChange(change, prev, ctx) {
  const c = ctx || {};
  const source = c.source || 'changes';
  const events = [];
  const prevLive = prev && !prev.deleted_at ? prev : null;

  if (change.removed) {
    if (prevLive && !c.isRoot) events.push(makeEvent('deleted', null, prevLive, change, source));
    return { events, snapshot: null, tombstone: !!prevLive };
  }

  const cur = change.file;
  if (!cur) return { events, snapshot: null, tombstone: false };

  if (!prevLive) {
    if (cur.trashed) return { events, snapshot: cur, tombstone: false };
    const baseline = ms(c.baselineAt);
    const created = ms(cur.created_time);
    const existedBefore = baseline !== null && created !== null && created < baseline;
    let op;
    if (prev && prev.deleted_at) op = 'added';
    else if (!existedBefore) op = cur.is_folder ? 'folder_created' : 'created';
    else if (!cur.owned_by_me) op = 'added';
    else op = 'modified';
    if (op === 'modified' && cur.is_folder) return { events, snapshot: cur, tombstone: false };
    events.push(makeEvent(op, cur, null, change, source));
    return { events, snapshot: cur, tombstone: false };
  }

  // Trash state changes take precedence: other diffs are usually side effects.
  if (cur.trashed && !prevLive.trashed) {
    events.push(makeEvent('trashed', cur, prevLive, change, source));
    return { events, snapshot: cur, tombstone: false };
  }
  if (!cur.trashed && prevLive.trashed) {
    events.push(makeEvent('restored', cur, prevLive, change, source));
    return { events, snapshot: cur, tombstone: false };
  }
  if (cur.trashed) return { events, snapshot: cur, tombstone: false };

  if (cur.name !== prevLive.name) {
    events.push(makeEvent(cur.is_folder ? 'folder_renamed' : 'renamed', cur, prevLive, change, source,
      { previous_name: prevLive.name }));
  }
  if (!sameArray(cur.parents, prevLive.parents) && (prevLive.parents || []).length + (cur.parents || []).length > 0) {
    events.push(makeEvent('moved', cur, prevLive, change, source, { previous_parents: prevLive.parents || [] }));
  }
  if (prevLive.permission_ids && cur.permission_ids && !sameArray(cur.permission_ids, prevLive.permission_ids)) {
    const before = new Set(prevLive.permission_ids);
    const added = cur.permission_ids.filter((p) => !before.has(p));
    events.push(makeEvent(added.length ? 'shared' : 'permissions_changed', cur, prevLive, change, source,
      { details: { added_permissions: added.length, removed_permissions: prevLive.permission_ids.filter((p) => !cur.permission_ids.includes(p)).length } }));
  } else if (cur.shared && !prevLive.shared) {
    // permissionIds not visible (e.g. file owned by someone else): fall back to the shared flag.
    events.push(makeEvent('shared', cur, prevLive, change, source));
  }

  if (!cur.is_folder) {
    const contentChanged =
      (cur.md5 && prevLive.md5 && cur.md5 !== prevLive.md5) ||
      (cur.head_revision_id && prevLive.head_revision_id && cur.head_revision_id !== prevLive.head_revision_id);
    const newer = ms(cur.modified_time) !== null && ms(prevLive.modified_time) !== null &&
      ms(cur.modified_time) > ms(prevLive.modified_time);
    // Binary files expose a checksum/revision: trust it. Google Docs/Sheets/Slides have
    // neither, so a newer modifiedTime with no other detected change means "modified".
    const comparable = (cur.md5 || cur.head_revision_id) && (prevLive.md5 || prevLive.head_revision_id);
    if (contentChanged || (!comparable && newer && events.length === 0)) {
      events.push(makeEvent('modified', cur, prevLive, change, source));
    }
  }
  return { events, snapshot: cur, tombstone: false };
}

/**
 * Classify a batch of normalized changes. Later changes for the same file see the
 * snapshot produced by earlier ones.
 * @param {object[]} changes
 * @param {Object<string, object>} snapshots map file_id -> snapshot
 * @param {object} ctx {baselineAt, rootId, source}
 */
function classifyBatch(changes, snapshots, ctx) {
  const c = ctx || {};
  const state = Object.assign({}, snapshots || {});
  const events = [];
  const upserts = {};
  const tombstones = new Set();
  for (const ch of changes) {
    if (!ch) continue;
    const prev = state[ch.file_id] || null;
    const r = classifyChange(ch, prev, Object.assign({}, c, { isRoot: ch.file_id === c.rootId }));
    events.push(...r.events);
    if (r.snapshot) {
      state[ch.file_id] = r.snapshot;
      upserts[ch.file_id] = r.snapshot;
      tombstones.delete(ch.file_id);
    } else if (r.tombstone) {
      state[ch.file_id] = Object.assign({}, prev, { deleted_at: ch.time || new Date().toISOString() });
      tombstones.add(ch.file_id);
      delete upserts[ch.file_id];
    }
  }
  const seen = new Set();
  const unique = events.filter((e) => (seen.has(e.event_key) ? false : (seen.add(e.event_key), true)));
  return { events: unique, snapshots: Object.values(upserts), tombstones: Array.from(tombstones) };
}

/**
 * Periodic reconciliation: turn a complete files.list listing into synthetic changes,
 * including removals for snapshot files that no longer appear.
 */
function reconcileListing(listedFiles, snapshotIds, ctx) {
  const c = ctx || {};
  const now = c.now || new Date().toISOString();
  const changes = [];
  const present = new Set();
  for (const f of listedFiles || []) {
    const n = normalizeFile(f);
    if (!n) continue;
    present.add(n.file_id);
    changes.push({ file_id: n.file_id, removed: false, time: n.modified_time || now, file: n });
  }
  for (const id of snapshotIds || []) {
    if (!present.has(id) && id !== c.rootId) changes.push({ file_id: id, removed: true, time: now, file: null });
  }
  return changes;
}

const MIME_LABELS = {
  'application/vnd.google-apps.document': 'مستند Google',
  'application/vnd.google-apps.spreadsheet': 'جدول بيانات Google',
  'application/vnd.google-apps.presentation': 'عرض تقديمي Google',
  'application/vnd.google-apps.form': 'نموذج Google',
  'application/vnd.google-apps.drawing': 'رسم Google',
  'application/vnd.google-apps.folder': 'مجلد',
  'application/vnd.google-apps.shortcut': 'اختصار',
  'application/pdf': 'ملف PDF',
  'application/msword': 'مستند Word',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'مستند Word',
  'application/vnd.ms-excel': 'جدول Excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'جدول Excel',
  'application/vnd.ms-powerpoint': 'عرض PowerPoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'عرض PowerPoint',
  'text/plain': 'ملف نصي',
  'text/csv': 'ملف CSV',
  'application/zip': 'ملف مضغوط',
  'application/x-rar-compressed': 'ملف مضغوط',
};

function mimeLabel(mime) {
  if (!mime) return 'غير معروف';
  if (MIME_LABELS[mime]) return MIME_LABELS[mime];
  if (mime.startsWith('image/')) return 'صورة';
  if (mime.startsWith('video/')) return 'فيديو';
  if (mime.startsWith('audio/')) return 'ملف صوتي';
  if (mime.startsWith('text/')) return 'ملف نصي';
  if (mime.startsWith('application/vnd.google-apps.')) return 'ملف Google';
  return mime;
}

const OPERATION_LABELS = {
  created: 'إنشاء ملف جديد',
  folder_created: 'إنشاء مجلد جديد',
  modified: 'تعديل',
  renamed: 'إعادة تسمية',
  folder_renamed: 'إعادة تسمية مجلد',
  moved: 'نقل',
  trashed: 'نقل إلى سلة المهملات',
  restored: 'استعادة من سلة المهملات',
  deleted: 'حذف',
  shared: 'مشاركة',
  permissions_changed: 'تغيير الصلاحيات',
  added: 'إضافة (تمت مشاركته معك)',
};

function operationLabel(op) {
  return OPERATION_LABELS[op] || op;
}

module.exports = {
  FOLDER_MIME, FILE_FIELDS, CHANGE_FIELDS, LIST_FIELDS,
  normalizeFile, normalizeChange, classifyChange, classifyBatch, reconcileListing,
  mimeLabel, operationLabel, OPERATION_LABELS,
};
