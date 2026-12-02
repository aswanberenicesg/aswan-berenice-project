/**
 * Google Drive change classification.
 *
 * The Changes API reports THAT a file changed and its CURRENT metadata, not WHAT changed. The operation
 * is derived by comparing with the previous snapshot of the file (kept in the app's private Drive
 * appDataFolder). Several edits between two runs collapse into one change: intermediate states
 * are not visible to the API.
 */

var FOLDER_MIME = 'application/vnd.google-apps.folder';
var DRIVE_FILE_FIELDS = 'id,name,mimeType,parents,trashed,createdTime,modifiedTime,md5Checksum,headRevisionId,shared,ownedByMe,webViewLink,permissionIds,lastModifyingUser(displayName,emailAddress),driveId';
var DRIVE_CHANGE_FIELDS = 'nextPageToken,newStartPageToken,changes(changeType,removed,fileId,time,driveId,file(' + DRIVE_FILE_FIELDS + '))';
var DRIVE_LIST_FIELDS = 'nextPageToken,files(' + DRIVE_FILE_FIELDS + ')';

function sortedUnique_(arr) {
  var seen = {};
  var out = [];
  (arr || []).forEach(function (x) {
    var s = String(x);
    if (!seen[s]) { seen[s] = true; out.push(s); }
  });
  return out.sort();
}

function driveLink_(id, mime) {
  if (mime === FOLDER_MIME) return 'https://drive.google.com/drive/folders/' + encodeURIComponent(id);
  return 'https://drive.google.com/open?id=' + encodeURIComponent(id);
}

/** Normalize a Drive API File resource into a snapshot. Shared-drive files return null (out of scope). */
function normalizeFile_(file) {
  if (!file || !file.id) return null;
  if (file.driveId) return null; // Shared Drives are not monitored (My Drive only)
  var lm = file.lastModifyingUser || {};
  return {
    file_id: file.id,
    name: file.name || '',
    mime_type: file.mimeType || 'application/octet-stream',
    is_folder: file.mimeType === FOLDER_MIME,
    parents: sortedUnique_(file.parents),
    trashed: file.trashed === true,
    created_time: file.createdTime || null,
    modified_time: file.modifiedTime || null,
    md5: file.md5Checksum || null,
    head_revision_id: file.headRevisionId || null,
    shared: file.shared === true,
    owned_by_me: file.ownedByMe !== false,
    web_view_link: file.webViewLink || driveLink_(file.id, file.mimeType),
    permission_ids: Array.isArray(file.permissionIds) ? sortedUnique_(file.permissionIds) : null,
    last_modifier_name: lm.displayName || null,
    last_modifier_email: lm.emailAddress || null,
  };
}

/** Normalize one Change resource. Shared-drive changes (changeType=drive or driveId set) are ignored. */
function normalizeChange_(change) {
  if (!change) return null;
  if (change.changeType && change.changeType !== 'file') return null;
  if (change.driveId) return null;
  var fileId = change.fileId || (change.file && change.file.id);
  if (!fileId) return null;
  if (!change.removed && change.file && change.file.driveId) return null;
  return {
    file_id: fileId,
    removed: change.removed === true || !change.file,
    time: change.time || null,
    file: change.removed ? null : normalizeFile_(change.file),
  };
}

function sameArray_(a, b) {
  if (!a || !b) return a === b;
  if (a.length !== b.length) return false;
  for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function ms_(v) {
  var t = v ? Date.parse(v) : NaN;
  return isNaN(t) ? null : t;
}

function makeDriveEvent_(op, cur, prev, change, extra) {
  var base = cur || prev;
  var stamp = (op === 'deleted' ? change.time || (prev && prev.modified_time) : (cur && cur.modified_time) || change.time) || 'na';
  if (op === 'shared' || op === 'permissions_changed') stamp = (cur.permission_ids || []).join('.') || stamp;
  if (op === 'moved') stamp = stamp + '|' + (cur.parents || []).join('.');
  if (op === 'renamed' || op === 'folder_renamed') stamp = stamp + '|' + cur.name;
  return Object.assign({
    event_key: 'drive:' + base.file_id + ':' + op + ':' + stamp,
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
    web_view_link: base.web_view_link || driveLink_(base.file_id, base.mime_type),
  }, extra || {});
}

/**
 * Classify one normalized change against the previous snapshot.
 * @param {object} change {file_id, removed, time, file}
 * @param {object|null} prev previous snapshot
 * @param {{baselineAt?: string, isRoot?: boolean}} [ctx]
 * @return {{events: object[], snapshot: object|null, remove: boolean}}
 */
function classifyChange_(change, prev, ctx) {
  var c = ctx || {};
  var events = [];
  if (change.removed) {
    if (prev && !c.isRoot) events.push(makeDriveEvent_('deleted', null, prev, change));
    return { events: events, snapshot: null, remove: !!prev };
  }
  var cur = change.file;
  if (!cur) return { events: events, snapshot: null, remove: false };

  if (!prev) {
    if (cur.trashed) return { events: events, snapshot: cur, remove: false };
    var baseline = ms_(c.baselineAt);
    var created = ms_(cur.created_time);
    var existedBefore = baseline !== null && created !== null && created < baseline;
    var op;
    if (!existedBefore) op = cur.is_folder ? 'folder_created' : 'created';
    else if (!cur.owned_by_me) op = 'added';
    else op = 'modified';
    if (op === 'modified' && cur.is_folder) return { events: events, snapshot: cur, remove: false };
    events.push(makeDriveEvent_(op, cur, null, change));
    return { events: events, snapshot: cur, remove: false };
  }

  if (cur.trashed && !prev.trashed) {
    events.push(makeDriveEvent_('trashed', cur, prev, change));
    return { events: events, snapshot: cur, remove: false };
  }
  if (!cur.trashed && prev.trashed) {
    events.push(makeDriveEvent_('restored', cur, prev, change));
    return { events: events, snapshot: cur, remove: false };
  }
  if (cur.trashed) return { events: events, snapshot: cur, remove: false };

  if (cur.name !== prev.name) {
    events.push(makeDriveEvent_(cur.is_folder ? 'folder_renamed' : 'renamed', cur, prev, change, { previous_name: prev.name }));
  }
  if (!sameArray_(cur.parents, prev.parents) && (prev.parents || []).length + (cur.parents || []).length > 0) {
    events.push(makeDriveEvent_('moved', cur, prev, change, { previous_parents: prev.parents || [] }));
  }
  if (prev.permission_ids && cur.permission_ids && !sameArray_(cur.permission_ids, prev.permission_ids)) {
    var before = {};
    prev.permission_ids.forEach(function (p) { before[p] = true; });
    var added = cur.permission_ids.filter(function (p) { return !before[p]; }).length;
    var removed = prev.permission_ids.filter(function (p) { return cur.permission_ids.indexOf(p) === -1; }).length;
    events.push(makeDriveEvent_(added ? 'shared' : 'permissions_changed', cur, prev, change, { details: { added: added, removed: removed } }));
  } else if (cur.shared && !prev.shared) {
    events.push(makeDriveEvent_('shared', cur, prev, change));
  } else if (!cur.shared && prev.shared && !(prev.permission_ids && cur.permission_ids)) {
    events.push(makeDriveEvent_('permissions_changed', cur, prev, change));
  }

  if (!cur.is_folder) {
    var contentChanged = (cur.md5 && prev.md5 && cur.md5 !== prev.md5) ||
      (cur.head_revision_id && prev.head_revision_id && cur.head_revision_id !== prev.head_revision_id);
    var newer = ms_(cur.modified_time) !== null && ms_(prev.modified_time) !== null && ms_(cur.modified_time) > ms_(prev.modified_time);
    var comparable = (cur.md5 || cur.head_revision_id) && (prev.md5 || prev.head_revision_id);
    // Google Docs/Sheets/Slides have no checksum: a newer modifiedTime alone means "modified".
    if (contentChanged || (!comparable && newer && events.length === 0)) events.push(makeDriveEvent_('modified', cur, prev, change));
  }
  return { events: events, snapshot: cur, remove: false };
}

/** Folder path like "ملفاتي / مشاريع / 2026" from snapshot folders (climbs at most 30 levels). */
function folderPath_(parents, snap, rootId) {
  var parts = [];
  var id = (parents || [])[0];
  var guard = 0;
  while (id && guard++ < 30) {
    if (id === rootId) { parts.unshift('ملفاتي'); break; }
    var f = snap[id];
    if (!f) { parts.unshift('…'); break; }
    parts.unshift(f.name || '؟');
    id = (f.parents || [])[0];
  }
  return parts.length ? parts.join(' / ') : 'غير معروف';
}

/**
 * Classify a batch of changes. Later changes for the same file see the snapshot from earlier ones.
 * Mutates `snap` (file_id -> snapshot). Events carry their folder paths computed at that moment.
 */
function classifyBatch_(changes, snap, ctx) {
  var c = ctx || {};
  var events = [];
  (changes || []).forEach(function (ch) {
    if (!ch) return;
    var prev = snap[ch.file_id] || null;
    var r = classifyChange_(ch, prev, { baselineAt: c.baselineAt, isRoot: ch.file_id === c.rootId });
    var prevPath = prev ? folderPath_(prev.parents, snap, c.rootId) : null;
    if (r.snapshot) snap[ch.file_id] = r.snapshot;
    else if (r.remove) delete snap[ch.file_id];
    r.events.forEach(function (e) {
      e.folder_path = folderPath_(e.parents, snap, c.rootId);
      if (e.operation === 'moved') e.previous_folder_path = folderPath_(e.previous_parents, snap, c.rootId);
      else if (e.operation === 'deleted') e.folder_path = prevPath || e.folder_path;
      events.push(e);
    });
  });
  var seen = {};
  return events.filter(function (e) { return seen[e.event_key] ? false : (seen[e.event_key] = true); });
}

var MIME_LABELS = {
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

function mimeLabel_(mime) {
  if (!mime) return 'غير معروف';
  if (MIME_LABELS[mime]) return MIME_LABELS[mime];
  if (mime.indexOf('image/') === 0) return 'صورة';
  if (mime.indexOf('video/') === 0) return 'فيديو';
  if (mime.indexOf('audio/') === 0) return 'ملف صوتي';
  if (mime.indexOf('text/') === 0) return 'ملف نصي';
  if (mime.indexOf('application/vnd.google-apps.') === 0) return 'ملف Google';
  return mime;
}

var OPERATION_LABELS = {
  created: 'إنشاء ملف جديد',
  folder_created: 'إنشاء مجلد جديد',
  modified: 'تعديل',
  renamed: 'إعادة تسمية',
  folder_renamed: 'إعادة تسمية مجلد',
  moved: 'نقل',
  trashed: 'نقل إلى سلة المهملات',
  restored: 'استعادة من سلة المهملات',
  deleted: 'حذف نهائي أو فقدان الوصول',
  shared: 'مشاركة',
  permissions_changed: 'تغيير الصلاحيات',
  added: 'إضافة (تمت مشاركته معك)',
};

function operationLabel_(op) {
  return OPERATION_LABELS[op] || op;
}

/** Compact snapshot for storage (drops derivable and empty fields). */
function packSnap_(s) {
  var o = { n: s.name, m: s.mime_type, p: s.parents };
  if (s.trashed) o.t = 1;
  if (s.created_time) o.c = s.created_time;
  if (s.modified_time) o.u = s.modified_time;
  if (s.md5) o.h = s.md5;
  if (s.head_revision_id) o.r = s.head_revision_id;
  if (s.shared) o.s = 1;
  if (!s.owned_by_me) o.x = 1;
  if (s.permission_ids) o.q = s.permission_ids;
  return o;
}

function unpackSnap_(id, o) {
  return {
    file_id: id,
    name: o.n || '',
    mime_type: o.m || 'application/octet-stream',
    is_folder: o.m === FOLDER_MIME,
    parents: o.p || [],
    trashed: o.t === 1,
    created_time: o.c || null,
    modified_time: o.u || null,
    md5: o.h || null,
    head_revision_id: o.r || null,
    shared: o.s === 1,
    owned_by_me: o.x !== 1,
    web_view_link: driveLink_(id, o.m),
    permission_ids: o.q || null,
    last_modifier_name: null,
    last_modifier_email: null,
  };
}
