'use strict';
/** Helpers for the Gmail History API and messages.list based backfill/reconciliation. */

function bigger(a, b) {
  if (a === null || a === undefined) return b;
  if (b === null || b === undefined) return a;
  try { return BigInt(a) >= BigInt(b) ? String(a) : String(b); } catch (e) { return String(a); }
}

/**
 * Collect message ids added since the cursor across all pages of users.history.list.
 * Returns ids in arrival order (deduplicated) and the newest mailbox historyId.
 */
function extractAddedMessages(pages) {
  const seen = new Set();
  const ids = [];
  let historyId = null;
  for (const page of pages || []) {
    if (!page) continue;
    historyId = bigger(historyId, page.historyId);
    for (const h of page.history || []) {
      for (const added of h.messagesAdded || []) {
        const m = added && added.message;
        if (!m || !m.id || seen.has(m.id)) continue;
        const labels = m.labelIds || [];
        // Skip drafts and owner-sent mail early; final filtering happens after fetch.
        if (labels.includes('DRAFT')) continue;
        if (labels.includes('SENT') && !labels.includes('INBOX')) continue;
        seen.add(m.id);
        ids.push(m.id);
      }
    }
  }
  return { messageIds: ids, historyId };
}

/** Collect ids from paginated users.messages.list responses. */
function extractListedMessages(pages) {
  const seen = new Set();
  const ids = [];
  for (const page of pages || []) {
    for (const m of (page && page.messages) || []) {
      if (m && m.id && !seen.has(m.id)) {
        seen.add(m.id);
        ids.push(m.id);
      }
    }
  }
  // messages.list returns newest first; notify oldest first.
  return ids.reverse();
}

/** Gmail search query for messages received after `sinceEpochSeconds`. */
function buildListQuery(sinceEpochSeconds, cfg) {
  const parts = [`after:${Math.floor(Number(sinceEpochSeconds))}`, '-in:sent', '-in:drafts', '-in:chats'];
  if (cfg && cfg.include_spam) parts.push('in:anywhere');
  return parts.join(' ');
}

/** Classify a Gmail API error response for the history call. */
function classifyHistoryError(statusCode, body) {
  const code = Number(statusCode);
  const reason = JSON.stringify(body || {}).toLowerCase();
  if (code === 404) return 'history_expired';
  if (code === 401 || reason.includes('invalid_grant') || reason.includes('unauthenticated')
    || reason.includes('insufficient authentication scopes') || reason.includes('access_token_scope_insufficient')) return 'auth';
  if (code === 429 || reason.includes('ratelimitexceeded') || reason.includes('userratelimitexceeded')) return 'rate_limit';
  if (code === 403) return 'forbidden';
  if (code >= 500) return 'server';
  return 'unknown';
}

module.exports = { extractAddedMessages, extractListedMessages, buildListQuery, classifyHistoryError, bigger };
