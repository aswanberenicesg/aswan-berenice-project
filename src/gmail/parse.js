'use strict';
/**
 * Parse a Gmail API `users.messages.get?format=full` response into the fields the
 * notification needs. Attachments are only described (name, type, size); their content
 * is never downloaded, opened, or executed.
 */

const text = require('../common/text');

function headerMap(headers) {
  const map = {};
  for (const h of headers || []) {
    const k = String(h.name || '').toLowerCase();
    if (!(k in map)) map[k] = String(h.value || '');
  }
  return map;
}

function getHeader(map, name) {
  return text.decodeMimeWords(map[name.toLowerCase()] || '').trim();
}

/** Parse "Name <email@x>" / "email@x" / "\"Last, First\" <e>" into {name, email}. */
function parseAddress(raw) {
  const s = text.decodeMimeWords(String(raw || '')).trim();
  if (!s) return { name: '', email: '' };
  const angle = s.match(/^(.*?)<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/);
  if (angle) {
    let name = angle[1].trim().replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"').trim();
    const email = angle[2].trim();
    if (!name) name = email.split('@')[0];
    return { name, email };
  }
  const bare = s.match(/([^\s<>"]+@[^\s<>"]+)/);
  if (bare) {
    const email = bare[1];
    const rest = s.replace(bare[1], '').replace(/[()"]/g, '').trim();
    return { name: rest || email.split('@')[0], email };
  }
  return { name: s, email: '' };
}

function partCharset(part) {
  const hm = headerMap(part.headers);
  const ct = hm['content-type'] || part.mimeType || '';
  const m = ct.match(/charset\s*=\s*"?([^";\s]+)"?/i);
  return m ? m[1] : 'utf-8';
}

function decodePartBody(part) {
  if (!part || !part.body || !part.body.data) return '';
  return text.bytesToString(text.base64ToBytes(part.body.data), partCharset(part));
}

function isAttachmentPart(part) {
  if (!part) return false;
  if (part.filename && part.filename.length > 0) return true;
  const hm = headerMap(part.headers);
  const cd = hm['content-disposition'] || '';
  return /^\s*attachment/i.test(cd) && !!(part.body && part.body.attachmentId);
}

function attachmentName(part) {
  if (part.filename) return text.decodeMimeWords(part.filename);
  const hm = headerMap(part.headers);
  const cd = hm['content-disposition'] || '';
  const ext = cd.match(/filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i);
  if (ext) {
    try { return decodeURIComponent(ext[2]); } catch (e) { return ext[2]; }
  }
  const m = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  return m ? text.decodeMimeWords(m[1]) : 'بدون اسم';
}

/** Walk the MIME tree collecting text/plain, text/html and attachment descriptors. */
function walk(part, acc) {
  if (!part) return;
  const mime = String(part.mimeType || '').toLowerCase();
  if (isAttachmentPart(part)) {
    acc.attachments.push({
      filename: attachmentName(part),
      mimeType: part.mimeType || 'application/octet-stream',
      size: part.body && typeof part.body.size === 'number' ? part.body.size : null,
    });
    return;
  }
  if (Array.isArray(part.parts) && part.parts.length) {
    for (const p of part.parts) walk(p, acc);
    return;
  }
  if (mime === 'text/plain') acc.plain.push(decodePartBody(part));
  else if (mime === 'text/html') acc.html.push(decodePartBody(part));
}

function gmailUrl(messageId, accountIndex) {
  const idx = Number.isInteger(accountIndex) ? accountIndex : 0;
  return `https://mail.google.com/mail/u/${idx}/#all/${encodeURIComponent(messageId)}`;
}

/**
 * Decide whether a message counts as "incoming" mail for notifications.
 * Drafts, chats, and mail sent by the account owner (without INBOX) are excluded;
 * spam/trash excluded unless enabled in config.
 */
function isIncoming(labelIds, cfg) {
  const labels = new Set(labelIds || []);
  const c = cfg || {};
  if (labels.has('DRAFT') || labels.has('CHAT')) return false;
  if (labels.has('SENT') && !labels.has('INBOX')) return false;
  if (labels.has('SPAM') && !c.include_spam) return false;
  if (labels.has('TRASH') && !c.include_trash) return false;
  return true;
}

/**
 * @param {object} msg Gmail API message resource (format=full)
 * @param {object} [opts] { bodyMaxChars, accountIndex }
 */
function parseMessage(msg, opts) {
  const o = opts || {};
  if (!msg || !msg.id) throw new Error('Invalid Gmail message: missing id');
  const payload = msg.payload || {};
  const hm = headerMap(payload.headers);
  const from = parseAddress(hm.from || '');
  const acc = { plain: [], html: [], attachments: [] };
  walk(payload, acc);

  let body = '';
  let bodyFormat = 'none';
  const plain = acc.plain.map((s) => s.trim()).filter(Boolean).join('\n\n');
  if (plain) {
    body = text.normalizeWhitespace(plain);
    bodyFormat = 'plain';
  } else if (acc.html.length) {
    body = text.htmlToText(acc.html.join('\n'));
    bodyFormat = 'html';
  }
  const bodyLength = Array.from(body).length;
  const maxChars = o.bodyMaxChars || 12000;
  const internal = msg.internalDate ? new Date(Number(msg.internalDate)) : null;
  let receivedAt = internal && !Number.isNaN(internal.getTime()) ? internal : null;
  if (!receivedAt && hm.date) {
    const d = new Date(hm.date);
    if (!Number.isNaN(d.getTime())) receivedAt = d;
  }
  const subject = getHeader(hm, 'subject');
  return {
    messageId: msg.id,
    threadId: msg.threadId || null,
    historyId: msg.historyId || null,
    labelIds: msg.labelIds || [],
    senderName: from.name,
    senderEmail: from.email,
    subject: subject || '(بدون موضوع)',
    hasSubject: !!subject,
    receivedAt: receivedAt ? receivedAt.toISOString() : null,
    snippet: text.decodeEntities(msg.snippet || ''),
    body: text.truncate(body, maxChars, '\n[…]'),
    bodyFormat,
    bodyLength,
    bodyTruncated: bodyLength > maxChars,
    attachments: acc.attachments,
    attachmentCount: acc.attachments.length,
    attachmentNames: acc.attachments.map((a) => a.filename),
    gmailUrl: gmailUrl(msg.id, o.accountIndex),
    language: text.detectLanguage(`${subject}\n${body}`),
  };
}

module.exports = { parseMessage, parseAddress, isIncoming, gmailUrl, headerMap };
