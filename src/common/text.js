'use strict';
/**
 * Text helpers shared by all modules. Pure JavaScript with no Node built-ins so the
 * same code runs inside n8n Code nodes (task runner sandbox) and in unit tests.
 */

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', zwnj: '‌', zwj: '‍',
  lrm: '‎', rlm: '‏', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–',
  laquo: '«', raquo: '»', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bull: '•',
  middot: '·', trade: '™', euro: '€', pound: '£', yen: '¥', times: '×', divide: '÷',
};

function decodeEntities(str) {
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, ent) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m;
      try { return String.fromCodePoint(code); } catch (e) { return m; }
    }
    const v = NAMED_ENTITIES[ent.toLowerCase()];
    return v === undefined ? m : v;
  });
}

/** Escape text for Telegram HTML parse mode (only &, <, > need escaping; quotes in attributes). */
function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizeWhitespace(str) {
  return String(str == null ? '' : str)
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v ]+/g, ' ')
    .replace(/[ ]+\n/g, '\n')
    .replace(/\n[ ]+/g, '\n')
    .replace(/[ ]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Convert an HTML email body into readable plain text. Never executes anything. */
function htmlToText(html) {
  let s = String(html == null ? '' : html);
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|head|title|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '\n• ');
  s = s.replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote|section|article|header|footer|ul|ol)\s*>/gi, '\n');
  s = s.replace(/<(p|div|tr|h[1-6]|table|blockquote|hr)\b[^>]*>/gi, '\n');
  s = s.replace(/<\/t[dh]\s*>/gi, ' ');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  return normalizeWhitespace(s);
}

/** Truncate by Unicode code points (safe for Arabic and emoji). */
function truncate(str, max, suffix) {
  const sfx = suffix === undefined ? '…' : suffix;
  const chars = Array.from(String(str == null ? '' : str));
  if (chars.length <= max) return chars.join('');
  return chars.slice(0, Math.max(0, max - Array.from(sfx).length)).join('').trimEnd() + sfx;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  const t = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i;
  t['-'.charCodeAt(0)] = 62;
  t['_'.charCodeAt(0)] = 63;
  return t;
})();

/** Decode standard or URL-safe base64 into a Uint8Array (pure JS). */
function base64ToBytes(data) {
  const clean = String(data || '').replace(/[^A-Za-z0-9+/\-_]/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buf = 0;
  let bits = 0;
  let n = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = B64_LOOKUP[clean.charCodeAt(i)];
    if (v < 0) continue;
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (buf >> bits) & 0xff;
    }
  }
  return out.subarray(0, n);
}

const CHARSET_ALIASES = {
  'utf8': 'utf-8', 'us-ascii': 'utf-8', 'ascii': 'utf-8', 'cp1256': 'windows-1256',
  'arabic': 'iso-8859-6', 'latin1': 'iso-8859-1', 'cp1252': 'windows-1252',
};

function bytesToString(bytes, charset) {
  let cs = String(charset || 'utf-8').trim().toLowerCase().replace(/^["']|["']$/g, '');
  cs = CHARSET_ALIASES[cs] || cs;
  try {
    return new TextDecoder(cs, { fatal: false }).decode(bytes);
  } catch (e) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function decodeQuotedPrintableWord(str) {
  const bytes = [];
  const s = str.replace(/_/g, ' ');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9a-f]{2}$/i.test(s.substr(i + 1, 2))) {
      bytes.push(parseInt(s.substr(i + 1, 2), 16));
      i += 2;
    } else {
      bytes.push(s.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

/** Decode RFC 2047 encoded words (=?utf-8?B?...?=) that may appear in headers. */
function decodeMimeWords(str) {
  if (!str || str.indexOf('=?') === -1) return str || '';
  return String(str)
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (m, cs, enc, text) => {
      const bytes = enc.toUpperCase() === 'B' ? base64ToBytes(text) : decodeQuotedPrintableWord(text);
      return bytesToString(bytes, cs.split('*')[0]);
    });
}

/** Rough language detection: 'ar' when Arabic letters dominate, else 'en'. */
function detectLanguage(str) {
  const s = String(str || '');
  const arabic = (s.match(/[؀-ۿݐ-ݿࢠ-ࣿ]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  if (arabic === 0 && latin === 0) return 'unknown';
  return arabic >= latin ? 'ar' : 'en';
}

module.exports = {
  decodeEntities,
  escapeHtml,
  normalizeWhitespace,
  htmlToText,
  truncate,
  base64ToBytes,
  bytesToString,
  decodeMimeWords,
  detectLanguage,
};
