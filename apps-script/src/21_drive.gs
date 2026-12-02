/**
 * Google Drive monitoring with the Drive API v3 Changes feed (Advanced Service).
 * Scope: drive.metadata.readonly (metadata only, file contents are never read) plus drive.appdata
 * (the app's own hidden folder, where the state file lives).
 *
 * State file "aswan-drive-state.json" in appDataFolder holds, in ONE atomic write:
 *   token (change page token), snapshots of every known file (to detect rename/move/share), the
 *   pending event list, and the initial-baseline progress. Writing token + snapshots + pending
 *   together means a run that dies at any point either redoes the same page (same event keys,
 *   deduplicated) or continues after it; nothing is lost and nothing is notified twice.
 * Scope: My Drive only (includeItemsFromAllDrives=false); Shared Drives are ignored.
 */

var DRIVE_STATE_NAME = 'aswan-drive-state.json';
var DRIVE_KEYS = {
  fileId: 'state.drive.fileId',
  tokenHint: 'state.drive.tokenHint',
  pending: 'state.drive.pendingCount',
  baselineDone: 'state.drive.baselineDone',
  sent: 'ring.drive.sent',
};

var CHANGE_LIST_ARGS = {
  spaces: 'drive',
  includeRemoved: true,
  includeItemsFromAllDrives: false,
  supportsAllDrives: false,
  restrictToMyDrive: false,
};

// ----------------------------------------------------------------------------- state file (appData)

function driveStateFileId_() {
  var id = props_().getProperty(DRIVE_KEYS.fileId);
  if (id) return id;
  var res = withRetry_(function () {
    return Drive.Files.list({ spaces: 'appDataFolder', q: "name = '" + DRIVE_STATE_NAME + "'", fields: 'files(id)', pageSize: 10 });
  }, 'drive.appdata.find');
  var f = (res.files || [])[0];
  if (f) props_().setProperty(DRIVE_KEYS.fileId, f.id);
  return f ? f.id : null;
}

function loadDriveState_() {
  var id = driveStateFileId_();
  if (!id) return null;
  var res = fetchJson_('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?alt=media', {
    method: 'get', headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
  });
  if (res.status === 404) {
    props_().deleteProperty(DRIVE_KEYS.fileId);
    return null;
  }
  if (!res.ok || !res.body || res.body.v !== 1) throw new Error('Drive state file unreadable (HTTP ' + res.status + ')');
  return res.body;
}

function saveDriveState_(state) {
  var blob = Utilities.newBlob(JSON.stringify(state), 'application/json', DRIVE_STATE_NAME);
  var id = driveStateFileId_();
  if (id) {
    withRetry_(function () { return Drive.Files.update({}, id, blob); }, 'drive.appdata.update');
  } else {
    var created = withRetry_(function () {
      return Drive.Files.create({ name: DRIVE_STATE_NAME, parents: ['appDataFolder'], mimeType: 'application/json' }, blob, { fields: 'id' });
    }, 'drive.appdata.create');
    props_().setProperty(DRIVE_KEYS.fileId, created.id);
  }
  var map = {};
  map[DRIVE_KEYS.tokenHint] = state.token;
  map[DRIVE_KEYS.pending] = String((state.pending || []).length);
  map[DRIVE_KEYS.baselineDone] = state.baselineDone ? 'true' : 'false';
  commit_(map);
}

// ----------------------------------------------------------------------------- init / baseline

function newDriveState_() {
  var token = withRetry_(function () { return Drive.Changes.getStartPageToken({ supportsAllDrives: false }); }, 'drive.startPageToken');
  var root = withRetry_(function () { return Drive.Files.get('root', { fields: 'id' }); }, 'drive.root');
  return {
    v: 1,
    token: String(token.startPageToken),
    rootId: root.id,
    baselineAt: new Date().toISOString(),
    baselineDone: false,
    baselinePageToken: null,
    snap: {},
    pending: [],
    cool: {},
  };
}

/** Start (or restart) Drive monitoring from NOW. Existing files are recorded silently. */
function driveInit_() {
  var state = newDriveState_();
  // Record existing files right away (as far as the time budget allows) to keep the window small
  // in which a change to an old file could not be compared with its earlier state.
  driveBaselineStep_(state);
  saveDriveState_(state);
  logInfo_('drive state initialized');
  return state;
}

/**
 * Record existing files (no notifications) so later renames/moves/shares of old files are recognized.
 * Resumable: stops when the run budget is used and continues on the next run.
 */
function driveBaselineStep_(state) {
  for (var i = 0; i < LIMITS.DRIVE_BASELINE_PAGES_PER_RUN && hasTime_(60000); i++) {
    var args = {
      corpora: 'user', spaces: 'drive', includeItemsFromAllDrives: false, supportsAllDrives: false,
      pageSize: 1000, fields: DRIVE_LIST_FIELDS,
    };
    if (state.baselinePageToken) args.pageToken = state.baselinePageToken;
    var page = withRetry_(function () { return Drive.Files.list(args); }, 'drive.files.list');
    var since = ms_(state.baselineAt);
    (page.files || []).forEach(function (f) {
      var n = normalizeFile_(f);
      if (!n || state.snap[n.file_id]) return;
      // Created after monitoring started: leave it to the change feed so it is reported as new.
      if (since !== null && ms_(n.created_time) !== null && ms_(n.created_time) > since) return;
      if (since !== null && ms_(n.modified_time) !== null && ms_(n.modified_time) > since) {
        // Edited after monitoring started: store it as of the start so the edit is still reported.
        n.modified_time = state.baselineAt;
        n.md5 = null;
        n.head_revision_id = null;
      }
      state.snap[n.file_id] = packSnap_(n);
    });
    state.baselinePageToken = page.nextPageToken || null;
    if (!page.nextPageToken) {
      state.baselineDone = true;
      logInfo_('drive baseline complete', { files: Object.keys(state.snap).length });
      return true;
    }
  }
  return false;
}

// ----------------------------------------------------------------------------- change reading

function unpackAll_(packed) {
  var out = {};
  Object.keys(packed || {}).forEach(function (id) { out[id] = unpackSnap_(id, packed[id]); });
  return out;
}

function packAll_(snap) {
  var out = {};
  Object.keys(snap).forEach(function (id) { out[id] = packSnap_(snap[id]); });
  return out;
}

/** Quick check: are there changes after the stored token? (Avoids reading the state file when idle.) */
function driveHasChanges_(token) {
  var res = withRetry_(function () {
    return Drive.Changes.list(token, Object.assign({ pageSize: 1, fields: 'nextPageToken,newStartPageToken,changes(fileId)' }, CHANGE_LIST_ARGS));
  }, 'drive.changes.peek');
  return (res.changes || []).length > 0 || !!res.nextPageToken;
}

/** Read change pages from state.token, classify them and append events to state.pending. */
function driveReadChanges_(state) {
  var snap = unpackAll_(state.snap);
  var keys = {};
  state.pending.forEach(function (e) { keys[e.event_key] = true; });
  var added = 0;
  for (var i = 0; i < LIMITS.DRIVE_CHANGE_PAGES_MAX; i++) {
    var token = state.token;
    var page = withRetry_(function () {
      return Drive.Changes.list(token, Object.assign({ pageSize: 500, fields: DRIVE_CHANGE_FIELDS }, CHANGE_LIST_ARGS));
    }, 'drive.changes.list');
    var changes = (page.changes || []).map(normalizeChange_).filter(Boolean);
    var events = classifyBatch_(changes, snap, { baselineAt: state.baselineAt, rootId: state.rootId });
    events.forEach(function (e) {
      if (!keys[e.event_key] && state.pending.length < LIMITS.DRIVE_PENDING_MAX) {
        keys[e.event_key] = true;
        state.pending.push(e);
        added++;
      }
    });
    state.token = String(page.nextPageToken || page.newStartPageToken || token);
    if (!page.nextPageToken || !hasTime_(90000)) break;
  }
  state.snap = packAll_(snap);
  return added;
}

// ----------------------------------------------------------------------------- dispatch

/** Apply the "modified" cooldown (live editing of Google Docs produces many changes). */
function applyCooldown_(events, cool, minutes) {
  var send = [];
  var quiet = [];
  var windowMs = minutes * 60000;
  events.forEach(function (e) {
    if (e.operation !== 'modified' || !windowMs) { send.push(e); return; }
    var t = ms_(e.modified_time) || Date.now();
    var last = cool[e.file_id];
    if (last && t - last < windowMs) quiet.push(e);
    else { cool[e.file_id] = t; send.push(e); }
  });
  // forget old cooldown entries
  var cutoff = Date.now() - Math.max(windowMs, 3600000) * 2;
  Object.keys(cool).forEach(function (k) { if (cool[k] < cutoff) delete cool[k]; });
  return { send: send, quiet: quiet };
}

/**
 * Send pending events. Returns true if state.pending changed (state must be saved).
 * Each event's hash goes into ring.drive.sent in the same write that clears the in-flight marker.
 */
function driveDispatch_(state, cfg) {
  recoverInflight_('drive', DRIVE_KEYS.sent, LIMITS.DRIVE_SENT_MAX);
  if (!state.pending.length) return false;
  var sentRing = getJson_(DRIVE_KEYS.sent, []);
  var fresh = state.pending.filter(function (e) { return sentRing.indexOf(hashKey_(e.event_key)) === -1; });
  var before = state.pending.length;
  state.pending = fresh;
  if (!fresh.length) return before !== 0;
  state.cool = state.cool || {};
  var split = applyCooldown_(fresh, state.cool, cfg.drive.modifyCooldownMin);

  // Quiet (cooldown) events are counted but not sent.
  if (split.quiet.length) {
    var q = driveStatsUpdate_(split.quiet, cfg);
    q[DRIVE_KEYS.sent] = pushBounded_(getJson_(DRIVE_KEYS.sent, []), split.quiet.map(function (e) { return hashKey_(e.event_key); }), LIMITS.DRIVE_SENT_MAX);
    commit_(q);
    var quietKeys = {};
    split.quiet.forEach(function (e) { quietKeys[e.event_key] = true; });
    state.pending = state.pending.filter(function (e) { return !quietKeys[e.event_key]; });
  }

  var toSend = split.send;
  if (toSend.length > cfg.drive.burstThreshold) {
    var hashes = toSend.map(function (e) { return hashKey_(e.event_key); });
    var burstKey = hashKey_('burst:' + hashes.join(','));
    markInflight_('drive', burstKey);
    var r = telegramSend_(cfg, cfg.ownerId, formatDriveBurst_(toSend, cfg));
    if (!r.ok && !r.drop) {
      props_().deleteProperty(inflightKey_('drive'));
      throw telegramError_(r);
    }
    var m = driveStatsUpdate_(toSend, cfg);
    m[DRIVE_KEYS.sent] = pushBounded_(getJson_(DRIVE_KEYS.sent, []), hashes.concat([burstKey]), LIMITS.DRIVE_SENT_MAX);
    m[inflightKey_('drive')] = null;
    commit_(m);
    state.pending = [];
    return true;
  }

  for (var i = 0; i < toSend.length; i++) {
    if (!hasTime_(30000)) break;
    var e = toSend[i];
    var h = hashKey_(e.event_key);
    markInflight_('drive', h);
    var res = telegramSend_(cfg, cfg.ownerId, formatDriveNotification_(e, cfg));
    if (!res.ok && !res.drop) {
      props_().deleteProperty(inflightKey_('drive'));
      throw telegramError_(res);
    }
    var done = res.ok ? driveStatsUpdate_([e], cfg) : {};
    done[DRIVE_KEYS.sent] = pushBounded_(getJson_(DRIVE_KEYS.sent, []), [h], LIMITS.DRIVE_SENT_MAX);
    done[inflightKey_('drive')] = null;
    commit_(done);
    state.pending = state.pending.filter(function (x) { return x.event_key !== e.event_key; });
  }
  return true;
}

// ----------------------------------------------------------------------------- tick

/** One monitoring pass. Returns a small report. */
function driveTick_(cfg) {
  var p = props_();
  var hint = p.getProperty(DRIVE_KEYS.tokenHint);
  if (!hint) {
    driveInit_();
    return { initialized: true };
  }
  var idle = p.getProperty(DRIVE_KEYS.pending) === '0' && p.getProperty(DRIVE_KEYS.baselineDone) === 'true' &&
    !p.getProperty(inflightKey_('drive'));
  try {
    if (idle && !driveHasChanges_(hint)) return { idle: true };
  } catch (e) {
    if (e.kind !== 'not_found' && e.kind !== 'invalid_token') throw e;
  }

  var state = loadDriveState_();
  if (!state) {
    driveInit_();
    return { initialized: true, note: 'state file missing; restarted from now' };
  }
  state.pending = state.pending || [];
  var report = { baseline: false, added: 0, pending: 0 };

  if (!state.baselineDone) {
    report.baseline = true;
    var done = driveBaselineStep_(state);
    saveDriveState_(state);
    if (!done || !hasTime_(90000)) return report;
  }

  try {
    report.added = driveReadChanges_(state);
  } catch (e) {
    if (e.kind !== 'not_found' && e.kind !== 'invalid_token') throw e;
    // The page token is no longer valid: restart from now and rebuild the baseline silently.
    var fresh = newDriveState_();
    fresh.pending = state.pending;
    saveDriveState_(fresh);
    safeNotifyOwner_('⚠️ <b>أُعيدت تهيئة متابعة Google Drive</b>\nأصبح رمز المتابعة غير صالح، فبدأت المتابعة من الآن. قد تكون بعض التغييرات السابقة لم تُرصد.');
    return { reset: true };
  }
  // Persist token + snapshots + pending BEFORE sending anything.
  saveDriveState_(state);
  if (driveDispatch_(state, cfg)) saveDriveState_(state);
  report.pending = state.pending.length;
  return report;
}
