/**
 * Gmail monitoring with the Gmail API (Advanced Service, scope gmail.readonly).
 *
 * Cursor: the mailbox historyId (state.gmail.historyId). First run stores the CURRENT historyId, so
 * old mail is never notified. Each run:
 *   1. reads users.history.list (messageAdded) from the cursor, all pages;
 *   2. writes the new message ids to the work queue AND advances the cursor in one setProperties call;
 *   3. notifies queued messages one by one (oldest first), each removed from the queue and recorded in
 *      the "seen" ring only after Telegram confirmed delivery.
 * If history is too old (404), messages.list since the last successful sync is used instead.
 */

var GMAIL_KEYS = {
  cursor: 'state.gmail.historyId',
  queue: 'q.gmail',
  seen: 'ring.gmail.seen',
  lastSync: 'state.gmail.lastSyncAt',
  overflow: 'state.gmail.overflow',
};

/** Store the current mailbox position. Nothing that already exists will be notified. */
function gmailInit_() {
  var profile = withRetry_(function () { return Gmail.Users.getProfile('me'); }, 'gmail.getProfile');
  var map = {};
  map[GMAIL_KEYS.cursor] = String(profile.historyId);
  map[GMAIL_KEYS.queue] = [];
  map[GMAIL_KEYS.lastSync] = new Date().toISOString();
  map['state.gmail.baselineAt'] = new Date().toISOString(); // the daily reconciliation never looks earlier
  map['state.gmail.ledgerSince'] = new Date().toISOString();
  map['state.gmail.reconcile'] = null;
  map['state.gmail.reconcileDay'] = dateKey_(new Date(), getConfig_().tz); // first daily review: tomorrow
  commit_(map);
  logInfo_('gmail cursor initialized');
  return String(profile.historyId);
}

/** Message ids added since the cursor (drafts and owner-sent mail skipped early). */
function extractAddedIds_(pages) {
  var seen = {};
  var ids = [];
  (pages || []).forEach(function (page) {
    ((page && page.history) || []).forEach(function (h) {
      (h.messagesAdded || []).forEach(function (added) {
        var m = added && added.message;
        if (!m || !m.id || seen[m.id]) return;
        var labels = m.labelIds || [];
        if (labels.indexOf('DRAFT') !== -1) return;
        if (labels.indexOf('SENT') !== -1 && labels.indexOf('INBOX') === -1) return;
        seen[m.id] = true;
        ids.push(m.id);
      });
    });
  });
  return ids;
}

/** Gmail search query for the fallback after an expired history id. */
function gmailFallbackQuery_(sinceEpochSeconds, gcfg) {
  var parts = ['after:' + Math.floor(Number(sinceEpochSeconds)), '-in:sent', '-in:drafts', '-in:chats'];
  if (gcfg && (gcfg.includeSpam || gcfg.includeTrash)) parts.push('in:anywhere');
  return parts.join(' ');
}

/**
 * Read history from the cursor. Returns {ids, cursor} where cursor is the position to store next.
 * If there are more pages than allowed in one run, the cursor stops at the last record read, so the
 * next run continues from there (nothing is skipped).
 */
function gmailCollect_(cursor) {
  var pages = [];
  var pageToken = null;
  var newCursor = cursor;
  for (var i = 0; i < LIMITS.HISTORY_PAGES_MAX; i++) {
    var args = { startHistoryId: cursor, historyTypes: ['messageAdded'], maxResults: 500 };
    if (pageToken) args.pageToken = pageToken;
    var page = withRetry_(function () { return Gmail.Users.History.list('me', args); }, 'gmail.history.list');
    pages.push(page);
    var hist = page.history || [];
    if (hist.length) newCursor = String(hist[hist.length - 1].id);
    pageToken = page.nextPageToken;
    if (!pageToken) {
      if (page.historyId && compareDecimal_(page.historyId, newCursor) > 0) newCursor = String(page.historyId);
      break;
    }
    if (!hasTime_(60000)) break;
  }
  return { ids: extractAddedIds_(pages), cursor: newCursor };
}

/** Fallback when the history id expired: list recent messages since the last sync. */
function gmailRecover_(gcfg) {
  // Take the new cursor FIRST so that mail arriving during the listing is not skipped.
  var profile = withRetry_(function () { return Gmail.Users.getProfile('me'); }, 'gmail.getProfile');
  var since = Date.parse(props_().getProperty(GMAIL_KEYS.lastSync) || '') || (Date.now() - 86400000);
  var q = gmailFallbackQuery_(since / 1000 - 300, gcfg);
  var ids = [];
  var pageToken = null;
  for (var i = 0; i < 10; i++) {
    var args = { q: q, maxResults: 100, includeSpamTrash: !!(gcfg.includeSpam || gcfg.includeTrash) };
    if (pageToken) args.pageToken = pageToken;
    var page = withRetry_(function () { return Gmail.Users.Messages.list('me', args); }, 'gmail.messages.list');
    (page.messages || []).forEach(function (m) { if (ids.indexOf(m.id) === -1) ids.push(m.id); });
    pageToken = page.nextPageToken;
    if (!pageToken || !hasTime_(60000)) break;
  }
  logWarn_('gmail history expired; recovered with messages.list', { count: ids.length });
  return { ids: ids.reverse(), cursor: String(profile.historyId) }; // list is newest first
}

/** Merge new ids into the queue, skipping notified ones; keep the newest when over the cap. */
function mergeQueue_(queue, ids, seenRing) {
  var have = {};
  queue.concat(seenRing).forEach(function (id) { have[id] = true; });
  var out = queue.slice();
  ids.forEach(function (id) { if (!have[id]) { have[id] = true; out.push(id); } });
  var overflow = 0;
  var dropped = [];
  if (out.length > LIMITS.GMAIL_PENDING_MAX) {
    overflow = out.length - LIMITS.GMAIL_PENDING_MAX;
    dropped = out.slice(0, overflow);
    out = out.slice(overflow);
  }
  return { queue: out, overflow: overflow, dropped: dropped };
}

/** One monitoring pass. Returns {queued, notified, skipped, remaining}. */
function gmailTick_(cfg) {
  var p = props_();
  var cursor = p.getProperty(GMAIL_KEYS.cursor);
  if (!cursor) {
    gmailInit_();
    return { queued: 0, notified: 0, skipped: 0, remaining: 0, initialized: true };
  }
  var recovered = recoverInflight_('gmail', GMAIL_KEYS.seen, LIMITS.GMAIL_SEEN_MAX);
  if (recovered) ledgerNote_([recovered]);

  // 1. Collect new ids and advance the cursor together with the queue.
  var collected;
  try {
    collected = gmailCollect_(cursor);
  } catch (e) {
    if (e.kind !== 'not_found') throw e;
    collected = gmailRecover_(cfg.gmail);
  }
  var seenRing = getJson_(GMAIL_KEYS.seen, []);
  var merged = mergeQueue_(getJson_(GMAIL_KEYS.queue, []), collected.ids, seenRing);
  var map = {};
  map[GMAIL_KEYS.queue] = merged.queue;
  map[GMAIL_KEYS.cursor] = collected.cursor;
  map[GMAIL_KEYS.lastSync] = new Date().toISOString();
  if (merged.overflow) map[GMAIL_KEYS.overflow] = String(merged.overflow + Number(p.getProperty(GMAIL_KEYS.overflow) || 0));
  commit_(map);
  // Skipped on purpose (reported to the owner as a count): the daily review must not bring them back.
  if (merged.dropped.length) ledgerNote_(merged.dropped);

  var queue = merged.queue;
  var result = { queued: collected.ids.length, notified: 0, skipped: 0, remaining: queue.length };

  if (deliveryPaused_()) {
    // Telegram failed in the previous runs: wait (bounded backoff); everything stays queued.
    result.deferred = 'telegram_backoff';
    return result;
  }
  var overflow = Number(p.getProperty(GMAIL_KEYS.overflow) || 0);
  if (overflow) {
    var note = '⚠️ <b>وصل عدد كبير من الرسائل دفعة واحدة.</b>\nتم تجاوز ' + overflow +
      ' رسالة أقدم دون إشعار فردي (الحد الأقصى ' + LIMITS.GMAIL_PENDING_MAX + ' رسالة في قائمة الانتظار). راجع صندوق Gmail مباشرة.';
    if (telegramSend_(cfg, cfg.ownerId, note).ok) p.deleteProperty(GMAIL_KEYS.overflow);
  }

  // 2. Notify queued messages, oldest first.
  while (queue.length && result.notified + result.skipped < cfg.gmail.maxPerRun && hasTime_(45000)) {
    var id = queue[0];
    seenRing = getJson_(GMAIL_KEYS.seen, []);
    if (seenRing.indexOf(id) !== -1) {
      queue = queue.slice(1);
      setJson_(GMAIL_KEYS.queue, queue);
      result.skipped++;
      continue;
    }
    var msg;
    try {
      msg = withRetry_(function () { return Gmail.Users.Messages.get('me', id, { format: 'full' }); }, 'gmail.messages.get');
    } catch (e) {
      if (e.kind !== 'not_found') throw e;
      msg = null; // deleted before we could read it
    }
    if (!msg || !isIncoming_(msg.labelIds, cfg.gmail)) {
      queue = queue.slice(1);
      var skip = {};
      skip[GMAIL_KEYS.queue] = queue;
      skip[GMAIL_KEYS.seen] = pushBounded_(seenRing, [id], LIMITS.GMAIL_SEEN_MAX);
      commit_(skip);
      ledgerNote_([id]);
      result.skipped++;
      continue;
    }
    var parsed, summary, html;
    try {
      parsed = parseMessage_(msg, { bodyMaxChars: cfg.ai.maxInputChars, accountIndex: cfg.gmail.accountIndex });
      summary = summarizeEmail_(parsed, cfg);
      html = formatGmailNotification_(parsed, summary, cfg);
      rememberGmailDetails_(parsed, summary);
    } catch (e) {
      if (e instanceof QuotaError) throw e;
      // A message that cannot be parsed must not block the queue forever (old n8n: "gmail_backlog").
      logError_('gmail message could not be parsed; minimal notification sent', { error: String(e && e.message) });
      parsed = { messageId: id, subject: '', senderName: '', senderEmail: '', receivedAt: new Date(Number(msg.internalDate) || Date.now()).toISOString(), attachmentCount: 0, gmailUrl: gmailUrl_(id, cfg.gmail.accountIndex) };
      summary = { importance: 'normal', required_actions: [], deadlines: [], source: 'local' };
      html = '📧 <b>رسالة بريد جديدة</b>\n\nتعذر تحليل محتوى هذه الرسالة، فلم يُعرض ملخصها.\n' + linkHtml_(parsed.gmailUrl, 'فتح الرسالة في Gmail');
    }

    markInflight_('gmail', id);
    var sent = telegramSend_(cfg, cfg.ownerId, html, detailsButton_('g', id));
    if (sent.ok || sent.drop) {
      queue = queue.slice(1);
      var done = sent.ok ? gmailStatsUpdate_(parsed, summary, cfg) : {};
      done[GMAIL_KEYS.queue] = queue;
      done[GMAIL_KEYS.seen] = pushBounded_(getJson_(GMAIL_KEYS.seen, []), [id], LIMITS.GMAIL_SEEN_MAX);
      done[inflightKey_('gmail')] = null;
      if (sent.uncertain) done['ring.tg.uncertain'] = pushBounded_(getJson_('ring.tg.uncertain', []), ['g:' + id], 20);
      commit_(done);
      ledgerNote_([id]);
      if (sent.ok) result.notified++;
      else { result.skipped++; logError_('gmail notification rejected by Telegram; skipped', { status: sent.status }); }
      continue;
    }
    // Not delivered (Telegram down, rate limited, or bad token): keep it queued for the next run.
    p.deleteProperty(inflightKey_('gmail'));
    var err = new Error('Telegram send failed: ' + (sent.description || sent.status));
    err.component = 'telegram';
    throw err;
  }
  result.remaining = queue.length;
  if (hasTime_(60000)) {
    var rec = gmailReconcileStep_(cfg);
    if (rec) { result.reconcile = rec; result.remaining = getJson_(GMAIL_KEYS.queue, []).length; }
  }
  return result;
}
