/**
 * Daily reconciliation (replaces the n8n edition's WF08 "Daily reconciliation 03:30").
 *
 * The n8n version listed every file once a day (files.list, corpora=user), compared the listing with
 * the stored snapshots (source "reconcile"), turned snapshot files that no longer appear into
 * removals, and re-enqueued Gmail messages of the last 48 hours that had not been processed.
 *
 * Here the same work is split over several scheduled runs because a run may last at most ~4.5 min:
 *   phase "list"   : files.list pages (My Drive, metadata only) classified against the snapshots;
 *   phase "verify" : snapshot files that were not listed are checked one by one with files.get, and
 *                    only a confirmed 404 becomes "deleted" (safer than the old "absent = removed").
 * Progress lives in the Drive state file (state.rec), so a run that stops halfway continues later.
 * Events carry source "reconcile"; they share event keys with the Changes feed, so a change seen by
 * both is notified once (ring.drive.sent).
 *
 * The same reconciliation also starts at once when Google rejects the change page token (the old
 * "recover_drive" mode): a new token is taken, the snapshots are KEPT, and the listing reports
 * whatever changed in between.
 */

var RECONCILE_KEYS = {
  driveDay: 'state.drive.reconcileDay',
  driveActive: 'state.drive.reconcileActive',
  gmailDay: 'state.gmail.reconcileDay',
  gmailBaseline: 'state.gmail.baselineAt',
  gmailRun: 'state.gmail.reconcile',
};

/** Today's key when the daily reconciliation is due (time passed and not yet started today), else null. */
function reconcileDueDay_(now, lastDay, cfg) {
  if (!cfg.reconcile.enabled) return null;
  var p = zonedParts_(now, cfg.tz);
  var today = dateKey_(now, cfg.tz);
  if (p.hour * 60 + p.minute < cfg.reconcile.hour * 60 + cfg.reconcile.minute) return null;
  return !lastDay || lastDay < today ? today : null;
}

/** True when driveTick_ must not take the idle fast path because reconciliation work is waiting. */
function driveReconcilePending_(cfg) {
  var p = props_();
  if (p.getProperty(RECONCILE_KEYS.driveActive) === 'true') return true;
  return !!reconcileDueDay_(new Date(), p.getProperty(RECONCILE_KEYS.driveDay), cfg);
}

function newReconcile_(day, reason) {
  return { day: day, reason: reason, phase: 'list', pageToken: null, seen: {}, missing: null, startedAt: new Date().toISOString(), events: 0 };
}

function addReconcileEvents_(state, events, keys) {
  var added = 0;
  events.forEach(function (e) {
    e.source = 'reconcile';
    if (!keys[e.event_key] && state.pending.length < LIMITS.DRIVE_PENDING_MAX) {
      keys[e.event_key] = true;
      state.pending.push(e);
      added++;
    }
  });
  state.rec.events += added;
  return added;
}

/**
 * Continue (or start) the reconciliation. Returns {phase, added, done}. Mutates state (save it after).
 * Starts only when state.rec exists or the daily time is due.
 */
function driveReconcileStep_(state, cfg) {
  if (!state.rec) {
    var day = reconcileDueDay_(new Date(), state.recDay, cfg);
    if (!day || !state.baselineDone) return null;
    state.rec = newReconcile_(day, 'daily');
    state.recDay = day;
  }
  var rec = state.rec;
  var snap = unpackAll_(state.snap);
  var keys = {};
  state.pending.forEach(function (e) { keys[e.event_key] = true; });
  var added = 0;
  var ctx = { baselineAt: state.baselineAt, rootId: state.rootId };

  if (rec.phase === 'list') {
    for (var i = 0; i < LIMITS.DRIVE_BASELINE_PAGES_PER_RUN && hasTime_(60000); i++) {
      var args = {
        corpora: 'user', spaces: 'drive', includeItemsFromAllDrives: false, supportsAllDrives: false,
        pageSize: 1000, fields: DRIVE_LIST_FIELDS,
      };
      if (rec.pageToken) args.pageToken = rec.pageToken;
      var page = withRetry_(function () { return Drive.Files.list(args); }, 'drive.files.list');
      var changes = [];
      (page.files || []).forEach(function (f) {
        var n = normalizeFile_(f);
        if (!n) return;
        rec.seen[n.file_id] = 1;
        changes.push({ file_id: n.file_id, removed: false, time: n.modified_time, file: n });
      });
      added += addReconcileEvents_(state, classifyBatch_(changes, snap, ctx), keys);
      rec.pageToken = page.nextPageToken || null;
      if (!page.nextPageToken) { rec.phase = 'verify'; break; }
    }
  }

  if (rec.phase === 'verify') {
    if (!rec.missing) {
      rec.missing = Object.keys(snap).filter(function (id) { return !rec.seen[id] && id !== state.rootId; });
      rec.seen = {}; // no longer needed: keep the state file small
    }
    while (rec.missing.length && hasTime_(30000)) {
      var id = rec.missing[0];
      var change;
      try {
        var file = withRetry_(function () { return Drive.Files.get(id, { fields: DRIVE_FILE_FIELDS, supportsAllDrives: false }); }, 'drive.files.get');
        change = normalizeChange_({ fileId: id, removed: false, time: new Date().toISOString(), file: file });
      } catch (e) {
        if (e.kind !== 'not_found') throw e;
        change = { file_id: id, removed: true, time: new Date().toISOString(), file: null };
      }
      if (change) added += addReconcileEvents_(state, classifyBatch_([change], snap, ctx), keys);
      rec.missing.shift();
    }
  }

  state.snap = packAll_(snap);
  var done = rec.phase === 'verify' && rec.missing && rec.missing.length === 0;
  var report = { phase: rec.phase, added: added, done: done, reason: rec.reason };
  if (done) {
    logInfo_('drive reconciliation finished', { reason: rec.reason, events: rec.events });
    state.rec = null;
  }
  return report;
}

/** The change page token was rejected: take a new one, keep the snapshots, reconcile right away. */
function driveTokenReset_(state) {
  var token = withRetry_(function () { return Drive.Changes.getStartPageToken({ supportsAllDrives: false }); }, 'drive.startPageToken');
  state.token = String(token.startPageToken);
  if (!state.baselineDone) return; // the baseline listing still running covers it
  if (!state.rec || state.rec.reason !== 'token_reset') state.rec = newReconcile_(state.recDay || '', 'token_reset');
}

// The Gmail part of the daily reconciliation lives in 12_gmail_ledger.gs.
