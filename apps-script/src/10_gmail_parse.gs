/**
 * Parse a Gmail API message (format=full) into the fields a notification needs. Attachments are only
 * described by name, type and size: their content is never downloaded, opened or executed.
 */

function headerMap_(headers) {
  var map = {};
  (headers || []).forEach(function (h) {
    var k = String(h.name || '').toLowerCase();
    if (!(k in map)) map[k] = String(h.value || '');
  });
  return map;
}

/** Parse "Name <email@x>" / "email@x" / "\"Last, First\" <e>" into {name, email}. */
function parseAddress_(raw) {
  var s = decodeMimeWords_(String(raw || '')).trim();
  if (!s) return { name: '', email: '' };
  var angle = s.match(/^(.*?)<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/);
  if (angle) {
    var name = angle[1].trim().replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"').trim();
    var email = angle[2].trim();
    return { name: name || email.split('@')[0], email: email };
  }
  var bare = s.match(/([^\s<>"]+@[^\s<>"]+)/);
  if (bare) {
    var rest = s.replace(bare[1], '').replace(/[()"]/g, '').trim();
    return { name: rest || bare[1].split('@')[0], email: bare[1] };
  }
  return { name: s, email: '' };
}

function partCharset_(part) {
  var hm = headerMap_(part.headers);
  var ct = hm['content-type'] || part.mimeType || '';
  var m = ct.match(/charset\s*=\s*"?([^";\s]+)"?/i);
  return m ? m[1] : 'UTF-8';
}

function decodePartBody_(part) {
  if (!part || !part.body || part.body.data == null) return '';
  return bytesToString_(toBytes_(part.body.data), partCharset_(part));
}

function isAttachmentPart_(part) {
  if (!part) return false;
  if (part.filename && part.filename.length > 0) return true;
  var cd = headerMap_(part.headers)['content-disposition'] || '';
  return /^\s*attachment/i.test(cd) && !!(part.body && part.body.attachmentId);
}

function attachmentName_(part) {
  if (part.filename) return decodeMimeWords_(part.filename);
  var cd = headerMap_(part.headers)['content-disposition'] || '';
  var ext = cd.match(/filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i);
  if (ext) {
    try { return decodeURIComponent(ext[2]); } catch (e) { return ext[2]; }
  }
  var m = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  return m ? decodeMimeWords_(m[1]) : 'بدون اسم';
}

function walkParts_(part, acc) {
  if (!part) return;
  var mime = String(part.mimeType || '').toLowerCase();
  if (isAttachmentPart_(part)) {
    acc.attachments.push({
      filename: attachmentName_(part),
      mimeType: part.mimeType || 'application/octet-stream',
      size: part.body && typeof part.body.size === 'number' ? part.body.size : null,
    });
    return;
  }
  if (Array.isArray(part.parts) && part.parts.length) {
    part.parts.forEach(function (p) { walkParts_(p, acc); });
    return;
  }
  if (mime === 'text/plain') acc.plain.push(decodePartBody_(part));
  else if (mime === 'text/html') acc.html.push(decodePartBody_(part));
}

function gmailUrl_(messageId, accountIndex) {
  var idx = Number(accountIndex) >= 0 ? Number(accountIndex) : 0;
  return 'https://mail.google.com/mail/u/' + idx + '/#all/' + encodeURIComponent(messageId);
}

/** Incoming = not a draft/chat, not owner-sent (unless also in INBOX), spam/trash only if enabled. */
function isIncoming_(labelIds, gcfg) {
  var labels = labelIds || [];
  var c = gcfg || {};
  var has = function (l) { return labels.indexOf(l) !== -1; };
  if (has('DRAFT') || has('CHAT')) return false;
  if (has('SENT') && !has('INBOX')) return false;
  if (has('SPAM') && !c.includeSpam) return false;
  if (has('TRASH') && !c.includeTrash) return false;
  return true;
}

/**
 * @param {object} msg Gmail API message resource (format=full)
 * @param {{bodyMaxChars?: number, accountIndex?: number}} [opts]
 */
function parseMessage_(msg, opts) {
  var o = opts || {};
  if (!msg || !msg.id) throw new Error('Invalid Gmail message: missing id');
  var payload = msg.payload || {};
  var hm = headerMap_(payload.headers);
  var from = parseAddress_(hm.from || '');
  var acc = { plain: [], html: [], attachments: [] };
  walkParts_(payload, acc);

  var body = '';
  var bodyFormat = 'none';
  var plain = acc.plain.map(function (s) { return s.trim(); }).filter(Boolean).join('\n\n');
  if (plain) {
    body = normalizeWhitespace_(plain);
    bodyFormat = 'plain';
  } else if (acc.html.length) {
    body = htmlToText_(acc.html.join('\n'));
    bodyFormat = 'html';
  }
  var bodyLength = charLength_(body);
  var maxChars = o.bodyMaxChars || LIMITS.AI_MAX_INPUT_CHARS;
  var receivedAt = msg.internalDate ? toDate_(Number(msg.internalDate)) : null;
  if (!receivedAt && hm.date) receivedAt = toDate_(hm.date);
  var subject = decodeMimeWords_(hm.subject || '').trim();
  return {
    messageId: msg.id,
    threadId: msg.threadId || null,
    labelIds: msg.labelIds || [],
    senderName: from.name,
    senderEmail: from.email,
    subject: subject || '(بدون موضوع)',
    hasSubject: !!subject,
    receivedAt: receivedAt ? receivedAt.toISOString() : null,
    snippet: decodeEntities_(msg.snippet || ''),
    body: truncate_(body, maxChars, '\n[…]'),
    bodyFormat: bodyFormat,
    bodyLength: bodyLength,
    bodyTruncated: bodyLength > maxChars,
    attachments: acc.attachments,
    attachmentCount: acc.attachments.length,
    attachmentNames: acc.attachments.map(function (a) { return a.filename; }),
    gmailUrl: gmailUrl_(msg.id, o.accountIndex),
    language: detectLanguage_(subject + '\n' + body),
  };
}
