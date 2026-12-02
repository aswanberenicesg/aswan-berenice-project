/**
 * State storage on Script Properties. Only cursors, small work queues, dedupe rings and compact
 * counters live here (never message bodies or a full event history). Each value stays under 9 KB.
 *
 * Keys (internal, do not edit by hand):
 *   state.gmail.historyId   Gmail cursor          q.gmail            Gmail work queue (message ids)
 *   ring.gmail.seen         notified message ids  ring.drive.sent    notified Drive event hashes
 *   state.inflight.<kind>   item being delivered  state.drive.*      Drive state file id / token hint
 *   state.tg.offset         Telegram update offset
 *   recent.gmail / recent.drive   last 10 items for /gmail and /drive
 *   stats.day / stats.digest      counters for /today and the daily digest
 *   health.<component>            last success / failure per component
 */

function getJson_(key, def) {
  var v = props_().getProperty(key);
  if (v === null || v === undefined || v === '') return def;
  try {
    return JSON.parse(v);
  } catch (e) {
    logWarn_('corrupt property ignored', { key: key });
    return def;
  }
}

/** Serialize for a property value; throws if it would exceed the per-value limit. */
function toJsonValue_(key, value) {
  var s = JSON.stringify(value);
  if (byteLength_(s) > LIMITS.PROP_VALUE_MAX_BYTES) throw new Error('Property value too large: ' + key);
  return s;
}

function setJson_(key, value) {
  props_().setProperty(key, toJsonValue_(key, value));
}

/**
 * Write several keys in ONE call (setProperties) so that related state (e.g. a cursor and its work
 * queue) changes together. `null` deletes a key.
 */
function commit_(map) {
  var p = props_();
  var set = {};
  var del = [];
  Object.keys(map).forEach(function (k) {
    var v = map[k];
    if (v === null) del.push(k);
    else set[k] = typeof v === 'string' ? v : toJsonValue_(k, v);
  });
  if (Object.keys(set).length) p.setProperties(set, false);
  del.forEach(function (k) { p.deleteProperty(k); });
}

/** Append to a bounded list, dropping the oldest entries to respect both count and byte limits. */
function pushBounded_(list, items, maxCount, maxBytes) {
  var out = (list || []).concat(items || []);
  if (out.length > maxCount) out = out.slice(out.length - maxCount);
  var limit = maxBytes || LIMITS.PROP_VALUE_MAX_BYTES - 200;
  while (out.length && byteLength_(JSON.stringify(out)) > limit) out.shift();
  return out;
}

// ------------------------------------------------------------------------------------------- logging

/** Structured log without message content or secrets. */
function log_(level, msg, meta) {
  var line = '[' + level + '] ' + msg + (meta ? ' ' + redact_(JSON.stringify(meta)) : '');
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
}
function logInfo_(m, x) { log_('INFO', m, x); }
function logWarn_(m, x) { log_('WARN', m, x); }
function logError_(m, x) { log_('ERROR', m, x); }

// ------------------------------------------------------------------------------------------- run budget

var RUN_ = { start: 0, budget: LIMITS.RUN_BUDGET_MS };

function startRun_(budgetMs) {
  RUN_.start = Date.now();
  RUN_.budget = budgetMs || LIMITS.RUN_BUDGET_MS;
  RUN_.tgFailed = false;
}

/** True while there is still time to start another unit of work in this execution. */
function hasTime_(reserveMs) {
  if (!RUN_.start) return true;
  return Date.now() - RUN_.start < RUN_.budget - (reserveMs || 0);
}

// ------------------------------------------------------------------------------------------- locking

/**
 * Run fn under the script lock. If another execution holds it, return 'busy' immediately instead of
 * queueing (the next trigger run will pick the work up).
 */
function withLock_(fn, waitMs) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(waitMs === undefined ? 2000 : waitMs)) {
    logInfo_('another execution holds the lock; skipping');
    return 'busy';
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// ------------------------------------------------------------------------------------------- delivery

/**
 * Exactly-once delivery bookkeeping for one kind ('gmail' | 'drive' | 'digest').
 * Before sending, the item key is written to state.inflight.<kind>. After a confirmed send, the key
 * moves to the "sent" ring in the same write that clears the marker. If an execution dies between the
 * two writes, the next run finds the marker and treats the item as delivered (never resends), so a
 * crash can at worst lose one notification but never duplicate it.
 */
function inflightKey_(kind) {
  return 'state.inflight.' + kind;
}

/** Recover a marker left by a crashed run. Returns the recovered key or null. */
function recoverInflight_(kind, ringKey, ringMax) {
  var key = props_().getProperty(inflightKey_(kind));
  if (!key) return null;
  var map = {};
  map[inflightKey_(kind)] = null;
  if (ringKey) {
    var ring = getJson_(ringKey, []);
    if (ring.indexOf(key) === -1) map[ringKey] = pushBounded_(ring, [key], ringMax);
  }
  commit_(map);
  bumpCounter_('uncertainDeliveries');
  logWarn_('recovered in-flight delivery marker', { kind: kind });
  return key;
}

function markInflight_(kind, key) {
  props_().setProperty(inflightKey_(kind), key);
}

function bumpCounter_(name) {
  var c = getJson_('state.counters', {});
  c[name] = (c[name] || 0) + 1;
  setJson_('state.counters', c);
}

// ------------------------------------------------------------------------------------------- health

var COMPONENT_LABELS = { system: 'النظام (حصص Google)', gmail: 'Gmail', drive: 'Google Drive', telegram: 'Telegram', ai: 'الذكاء الاصطناعي', digest: 'الملخص اليومي' };

function getHealth_(component) {
  return getJson_('health.' + component, { ok: null, lastSuccessAt: null, lastErrorAt: null, lastError: null, fails: 0, alertedAt: null });
}

function recordSuccess_(component) {
  var h = getHealth_(component);
  var wasAlerted = !!h.alertedAt;
  var recovered = h.fails > 0;
  h.ok = true;
  h.lastSuccessAt = new Date().toISOString();
  h.fails = 0;
  h.alertedAt = null;
  setJson_('health.' + component, h);
  if (wasAlerted && recovered && component !== 'telegram') {
    safeNotifyOwner_('✅ <b>عاد ' + escapeHtml_(COMPONENT_LABELS[component] || component) + ' للعمل بشكل طبيعي.</b>');
  }
}

/**
 * Record a failure. After ALERT_AFTER_FAILURES consecutive failures the owner gets an Arabic alert,
 * at most once every 6 hours per component. The stored error text is redacted.
 */
function recordFailure_(component, err) {
  var cfg = getConfig_();
  var h = getHealth_(component);
  var message = truncate_(redact_(err && err.message ? err.message : String(err)), 300);
  h.ok = false;
  h.fails = (h.fails || 0) + 1;
  h.lastErrorAt = new Date().toISOString();
  h.lastError = message;
  var errs = getJson_('state.errors', []);
  setJson_('state.errors', pushBounded_(errs, [Date.now()], 100, 2000));
  var shouldAlert = h.fails >= cfg.alertAfterFailures &&
    (!h.alertedAt || Date.now() - Date.parse(h.alertedAt) > LIMITS.ALERT_COOLDOWN_MS);
  if (shouldAlert) h.alertedAt = new Date().toISOString();
  setJson_('health.' + component, h);
  logError_('component failure', { component: component, fails: h.fails, error: message });
  if (shouldAlert && component !== 'telegram') safeNotifyOwner_(errorAlertText_(component, message, h.fails, cfg));
  return h;
}

function errorsLast24h_() {
  var cutoff = Date.now() - 86400000;
  return getJson_('state.errors', []).filter(function (t) { return t > cutoff; }).length;
}

/** Send a system message to the owner; never throws. */
function safeNotifyOwner_(html) {
  try {
    var cfg = getConfig_();
    if (!cfg.botToken || !cfg.ownerId) return false;
    return telegramSend_(cfg, cfg.ownerId, html).ok;
  } catch (e) {
    logError_('owner alert failed', { error: String(e && e.message) });
    return false;
  }
}
