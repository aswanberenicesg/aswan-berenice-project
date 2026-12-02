'use strict';
/** Builders for realistic Gmail API `format=full` message resources. */

function b64url(str, encoding) {
  const buf = Buffer.isBuffer(str) ? str : Buffer.from(str, encoding || 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function textPart(mimeType, content, charset) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  return {
    mimeType,
    filename: '',
    headers: [{ name: 'Content-Type', value: `${mimeType}; charset="${charset || 'UTF-8'}"` }],
    body: { size: buf.length, data: b64url(buf) },
  };
}

function attachmentPart(filename, mimeType, size) {
  return {
    mimeType: mimeType || 'application/octet-stream',
    filename,
    headers: [
      { name: 'Content-Type', value: `${mimeType || 'application/octet-stream'}; name="${filename}"` },
      { name: 'Content-Disposition', value: `attachment; filename="${filename}"` },
    ],
    body: { attachmentId: `att-${filename.length}-${size || 1}`, size: size || 1024 },
  };
}

function message(opts) {
  const o = Object.assign({
    id: '18c0ffee00000001', threadId: '18c0ffee00000001', from: 'Ahmed Ali <ahmed@example.com>',
    subject: 'Test subject', date: 'Tue, 1 Dec 2026 18:30:00 +0000', internalDate: '1796149800000',
    labelIds: ['INBOX', 'UNREAD'], snippet: 'Snippet text', parts: null, body: null,
  }, opts || {});
  const headers = [
    { name: 'From', value: o.from },
    { name: 'To', value: 'owner@example.com' },
    { name: 'Date', value: o.date },
  ];
  if (o.subject !== null) headers.push({ name: 'Subject', value: o.subject });
  let payload;
  if (o.parts) {
    payload = { mimeType: o.mimeType || 'multipart/mixed', filename: '', headers, body: { size: 0 }, parts: o.parts };
  } else {
    const p = o.body || textPart('text/plain', 'Hello');
    payload = Object.assign({}, p, { headers: headers.concat(p.headers || []) });
  }
  return { id: o.id, threadId: o.threadId, labelIds: o.labelIds, snippet: o.snippet, historyId: '9001', internalDate: o.internalDate, payload };
}

module.exports = { b64url, textPart, attachmentPart, message };
