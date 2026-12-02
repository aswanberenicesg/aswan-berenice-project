/**
 * Compact counters for /today and the daily digest, and the "recent" lists for /gmail and /drive.
 * These are the only event data kept, and only in small, bounded form (no message bodies).
 * Functions here return updated objects; callers write them with commit_() together with the
 * delivery bookkeeping, so counters and dedupe state stay consistent.
 */

function emptyCounts_() {
  return { g: { total: 0, important: 0, attach: 0 }, d: { total: 0, created: 0, modified: 0, deleted: 0, shared: 0, other: 0 } };
}

function freshDigest_(sinceIso) {
  return Object.assign(emptyCounts_(), { since: sinceIso || new Date().toISOString(), top: [], actions: [], deadlines: [], driveTop: [], aiFail: 0 });
}

function loadDay_(tz) {
  var today = dateKey_(new Date(), tz);
  var s = getJson_('stats.day', null);
  if (!s || s.day !== today) s = Object.assign(emptyCounts_(), { day: today });
  return s;
}

function loadDigest_() {
  return getJson_('stats.digest', null) || freshDigest_();
}

function driveBucket_(op) {
  if (op === 'created' || op === 'folder_created' || op === 'added') return 'created';
  if (op === 'modified') return 'modified';
  if (op === 'trashed' || op === 'deleted') return 'deleted';
  if (op === 'shared' || op === 'permissions_changed') return 'shared';
  return 'other';
}

/** Shrink lists until the JSON fits in one property value. */
function fitDigest_(dg) {
  var lists = ['deadlines', 'actions', 'driveTop', 'top'];
  var guard = 0;
  while (byteLength_(JSON.stringify(dg)) > LIMITS.PROP_VALUE_MAX_BYTES - 300 && guard++ < 200) {
    var longest = lists.reduce(function (a, b) { return (dg[a] || []).length >= (dg[b] || []).length ? a : b; });
    if (!(dg[longest] || []).length) break;
    dg[longest].pop();
  }
  return dg;
}

/** Updated {stats.day, stats.digest, recent.gmail} after one notified email. */
function gmailStatsUpdate_(parsed, summary, cfg) {
  var day = loadDay_(cfg.tz);
  var dg = loadDigest_();
  var important = summary.importance === 'high';
  [day, dg].forEach(function (s) {
    s.g.total++;
    if (important) s.g.important++;
    if (parsed.attachmentCount > 0) s.g.attach++;
  });
  if (summary.ai_status === 'unavailable') dg.aiFail = (dg.aiFail || 0) + 1;
  var item = { s: truncate_(parsed.subject, 90), f: truncate_(parsed.senderName || parsed.senderEmail || '', 40), i: important ? 1 : 0, t: parsed.receivedAt };
  // Keep the 8 most relevant: important first, then newest.
  dg.top = (dg.top || []).concat([item]).sort(function (a, b) {
    return (b.i - a.i) || String(b.t).localeCompare(String(a.t));
  }).slice(0, 8);
  (summary.required_actions || []).slice(0, 2).forEach(function (a) {
    if ((dg.actions || []).length < 12) dg.actions.push(truncate_(a, 140) + ' — ' + truncate_(parsed.senderName || parsed.senderEmail || '', 25));
  });
  (summary.deadlines || []).slice(0, 2).forEach(function (x) {
    if ((dg.deadlines || []).length < 12) dg.deadlines.push({ d: truncate_(x.description || '', 140), t: truncate_(x.date || '', 40) });
  });
  var recent = pushBounded_(getJson_('recent.gmail', []), [{
    s: truncate_(parsed.subject, 80), f: truncate_(parsed.senderName || '', 40), e: truncate_(parsed.senderEmail || '', 60),
    t: parsed.receivedAt, i: important ? 1 : 0, a: parsed.attachmentCount || 0, u: parsed.gmailUrl, id: parsed.messageId,
  }], LIMITS.RECENT_MAX);
  return { 'stats.day': day, 'stats.digest': fitDigest_(dg), 'recent.gmail': recent };
}

/** Updated {stats.day, stats.digest, recent.drive} after Drive events were handled. */
function driveStatsUpdate_(events, cfg) {
  var day = loadDay_(cfg.tz);
  var dg = loadDigest_();
  var recentItems = [];
  events.forEach(function (e) {
    var b = driveBucket_(e.operation);
    [day, dg].forEach(function (s) { s.d.total++; s.d[b]++; });
    if ((dg.driveTop || []).length < 8 && e.operation !== 'modified') dg.driveTop.push({ n: truncate_(e.file_name || '', 60), o: e.operation });
    recentItems.push({ n: truncate_(e.file_name || '', 70), o: e.operation, m: e.mime_type, t: e.change_time || e.modified_time, p: truncate_(e.folder_path || '', 60), u: e.web_view_link, r: driveRef_(e) });
  });
  var recent = pushBounded_(getJson_('recent.drive', []), recentItems.slice(-LIMITS.RECENT_MAX), LIMITS.RECENT_MAX);
  return { 'stats.day': day, 'stats.digest': fitDigest_(dg), 'recent.drive': recent };
}
