/**
 * Gmail delivery ledger and the Gmail part of the daily reconciliation.
 *
 * Why a ledger: the "seen" ring in Script Properties holds only the last 400 message ids (9 KB value
 * limit). The 2.1.0 daily review therefore refused to run when the 48-hour window held more than 150
 * messages, because older notified ids could have left the ring and been sent again.
 *
 * The ledger is a JSON file in the private appDataFolder ("aswan-gmail-ledger.json") holding every
 * message id handled (notified, skipped or rejected) during the last 7 days, up to 20,000 ids.
 * Ids are buffered during a run and written once at the end of the run (tick → flushLedger_). Ids of
 * a run that died before the flush are still in the ring (written atomically per message), so
 * ring ∪ ledger ∪ queue always covers every handled message.
 *
 * Reconciliation (no size limit any more): pages of messages.list for the window
 * [max(monitoring start, ledger start, now − 48 h), now] are read in order; ids that are in none of
 * ring / ledger / queue are appended to the queue in the SAME setProperties call that stores the next
 * page token (checkpoint). A run stops paging when its time budget is used or the queue is getting
 * full; the next run continues from the stored page token. Normal notification batching
 * (GMAIL_MAX_PER_RUN per run) then delivers the queue over the following runs.
 */

var LEDGER_FILE = 'aswan-gmail-ledger.json';
var LEDGER_KEYS = { fileId: 'state.gmail.ledgerFileId', since: 'state.gmail.ledgerSince' };
var LEDGER_MAX_AGE_MS = 7 * 86400000;
var LEDGER_MAX_IDS = 20000;
var LEDGER_BUFFER_ = {};
var GMAIL_RECONCILE_WINDOW_MS = 48 * 3600000;
var GMAIL_RECONCILE_PAGE = 100;
var GMAIL_RECONCILE_QUEUE_ROOM = 300; // stop paging while the queue holds this many ids (cap 400)

/** Record handled message ids (written at the end of the run). */
function ledgerNote_(ids) {
  var now = Date.now();
  (ids || []).forEach(function (id) { if (id) LEDGER_BUFFER_[id] = now; });
}

/** Write buffered ids: one read + one write, only when something is new. Never throws (except QuotaError). */
function flushLedger_() {
  var ids = Object.keys(LEDGER_BUFFER_);
  if (!ids.length) return 0;
  try {
    var p = props_();
    var file = appDataLoad_(LEDGER_FILE, LEDGER_KEYS.fileId) || { v: 1, ids: {} };
    var all = file.ids || {};
    var oldest = Date.now();
    ids.forEach(function (id) { all[id] = LEDGER_BUFFER_[id]; oldest = Math.min(oldest, LEDGER_BUFFER_[id]); });
    var cutoff = Date.now() - LEDGER_MAX_AGE_MS;
    var keep = Object.keys(all).filter(function (id) { return all[id] >= cutoff; })
      .sort(function (a, b) { return all[b] - all[a]; }).slice(0, LEDGER_MAX_IDS);
    var out = {};
    keep.forEach(function (id) { out[id] = all[id]; });
    file.ids = out;
    appDataSave_(LEDGER_FILE, LEDGER_KEYS.fileId, file);
    // The ledger is complete only from the moment it started: older mail is never re-checked.
    if (!p.getProperty(LEDGER_KEYS.since)) p.setProperty(LEDGER_KEYS.since, new Date(oldest).toISOString());
    LEDGER_BUFFER_ = {};
    return ids.length;
  } catch (e) {
    if (e instanceof QuotaError) throw e;
    logWarn_('gmail ledger not saved; the ring still protects recent messages', { error: String(e && e.message) });
    return 0;
  }
}

/**
 * Read the ledger. Returns {ids} or null when it cannot be trusted (file lost after it existed);
 * throws on read errors so the reconciliation retries later.
 */
function ledgerLoad_() {
  var p = props_();
  var hadFile = !!p.getProperty(LEDGER_KEYS.fileId);
  var file = appDataLoad_(LEDGER_FILE, LEDGER_KEYS.fileId);
  var ids = Object.assign({}, (file && file.ids) || {}, LEDGER_BUFFER_);
  if (!file && hadFile) return null;
  return { ids: ids };
}

/**
 * One step of the Gmail reconciliation (resumable). Returns null when nothing is due, else a report.
 */
function gmailReconcileStep_(cfg) {
  var p = props_();
  var run = getJson_(RECONCILE_KEYS.gmailRun, null);
  if (!run) {
    var day = reconcileDueDay_(new Date(), p.getProperty(RECONCILE_KEYS.gmailDay), cfg);
    if (!day) return null;
    var baseline = Date.parse(p.getProperty(RECONCILE_KEYS.gmailBaseline) || '');
    var ledgerSince = Date.parse(p.getProperty(LEDGER_KEYS.since) || '');
    if (isNaN(baseline) || isNaN(ledgerSince)) {
      // Upgraded from an older version: protection starts now, so older mail is never re-notified.
      var init = {};
      if (isNaN(baseline)) init[RECONCILE_KEYS.gmailBaseline] = new Date().toISOString();
      if (isNaN(ledgerSince)) init[LEDGER_KEYS.since] = new Date().toISOString();
      init[RECONCILE_KEYS.gmailDay] = day;
      commit_(init);
      return { skipped: 'protection_starts_now' };
    }
    var since = Math.max(baseline, ledgerSince, Date.now() - GMAIL_RECONCILE_WINDOW_MS);
    run = { day: day, since: Math.floor(since / 1000), pageToken: null, pages: 0, listed: 0, queued: 0, restarts: 0 };
    var start = {};
    start[RECONCILE_KEYS.gmailRun] = run;
    start[RECONCILE_KEYS.gmailDay] = day;
    commit_(start);
  }

  var ledger = ledgerLoad_();
  if (!ledger) {
    // The ledger file disappeared: restart protection from now instead of risking duplicates.
    var lost = {};
    lost[RECONCILE_KEYS.gmailRun] = null;
    lost[LEDGER_KEYS.since] = new Date().toISOString();
    lost[LEDGER_KEYS.fileId] = null;
    commit_(lost);
    logWarn_('gmail ledger missing; reconciliation skipped and protection restarted');
    return { skipped: 'ledger_missing' };
  }

  var q = gmailFallbackQuery_(run.since, cfg.gmail);
  var report = { pages: 0, listed: 0, queued: 0, done: false };
  while (hasTime_(60000)) {
    var queue = getJson_(GMAIL_KEYS.queue, []);
    if (queue.length >= GMAIL_RECONCILE_QUEUE_ROOM) { report.waiting = 'queue_full'; break; }
    var args = { q: q, maxResults: GMAIL_RECONCILE_PAGE, includeSpamTrash: !!(cfg.gmail.includeSpam || cfg.gmail.includeTrash) };
    if (run.pageToken) args.pageToken = run.pageToken;
    var page;
    try {
      page = withRetry_(function () { return Gmail.Users.Messages.list('me', args); }, 'gmail.messages.list');
    } catch (e) {
      if (e.kind !== 'invalid_token' || !run.pageToken || run.restarts >= 3) throw e;
      // Page token expired between runs: start the listing again (already queued/handled ids are skipped).
      run.pageToken = null;
      run.restarts++;
      setJson_(RECONCILE_KEYS.gmailRun, run);
      continue;
    }
    var have = {};
    queue.concat(getJson_(GMAIL_KEYS.seen, [])).forEach(function (id) { have[id] = true; });
    var fresh = [];
    (page.messages || []).forEach(function (m) {
      if (m && m.id && !have[m.id] && !ledger.ids[m.id]) { have[m.id] = true; fresh.push(m.id); }
    });
    fresh.reverse(); // the list is newest first
    run.pages++;
    run.listed += (page.messages || []).length;
    run.queued += fresh.length;
    run.pageToken = page.nextPageToken || null;
    report.pages++;
    report.listed += (page.messages || []).length;
    report.queued += fresh.length;
    // Checkpoint: the new ids and the next page token are stored in ONE write.
    var map = {};
    map[GMAIL_KEYS.queue] = queue.concat(fresh);
    map[RECONCILE_KEYS.gmailRun] = run.pageToken ? run : null;
    commit_(map);
    if (!run.pageToken) { report.done = true; break; }
  }
  if (report.done && run.queued) logWarn_('gmail reconciliation queued missed messages', { count: run.queued, listed: run.listed });
  report.totalQueued = run.queued;
  return report;
}
