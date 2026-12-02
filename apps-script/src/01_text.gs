/** Text helpers (pure JavaScript plus Apps Script Utilities for byte/charset work). */

var NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', zwnj: '‌', zwj: '‍',
  lrm: '‎', rlm: '‏', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–',
  laquo: '«', raquo: '»', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bull: '•',
  middot: '·', trade: '™', euro: '€', pound: '£', times: '×', divide: '÷',
};

function decodeEntities_(str) {
  return String(str == null ? '' : str).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, function (m, ent) {
    if (ent.charAt(0) === '#') {
      var code = ent.charAt(1) === 'x' || ent.charAt(1) === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!isFinite(code) || code < 0 || code > 0x10ffff) return m;
      try { return String.fromCodePoint(code); } catch (e) { return m; }
    }
    var v = NAMED_ENTITIES[ent.toLowerCase()];
    return v === undefined ? m : v;
  });
}

/** Escape for Telegram HTML parse mode. */
function escapeHtml_(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function normalizeWhitespace_(str) {
  return String(str == null ? '' : str)
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v  ]+/g, ' ')
    .replace(/ +\n/g, '\n')
    .replace(/\n +/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Convert an HTML email body to plain text. Scripts and styles are dropped; nothing is executed. */
function htmlToText_(html) {
  var s = String(html == null ? '' : html);
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|head|title|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '\n• ');
  s = s.replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote|section|article|header|footer|ul|ol)\s*>/gi, '\n');
  s = s.replace(/<(p|div|tr|h[1-6]|table|blockquote|hr)\b[^>]*>/gi, '\n');
  s = s.replace(/<\/t[dh]\s*>/gi, ' ');
  s = s.replace(/<[^>]+>/g, '');
  return normalizeWhitespace_(decodeEntities_(s));
}

/** Truncate by Unicode code points (safe for Arabic and emoji). */
function truncate_(str, max, suffix) {
  var sfx = suffix === undefined ? '…' : suffix;
  var chars = Array.from(String(str == null ? '' : str));
  if (chars.length <= max) return chars.join('');
  return chars.slice(0, Math.max(0, max - Array.from(sfx).length)).join('').replace(/\s+$/, '') + sfx;
}

function charLength_(str) {
  return Array.from(String(str == null ? '' : str)).length;
}

/** UTF-8 byte length (used to keep Script Properties values under 9 KB). */
function byteLength_(str) {
  var s = String(str);
  var n = 0;
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

var CHARSET_ALIASES = {
  'utf8': 'UTF-8', 'us-ascii': 'UTF-8', 'ascii': 'UTF-8', 'cp1256': 'windows-1256',
  'arabic': 'ISO-8859-6', 'latin1': 'ISO-8859-1', 'cp1252': 'windows-1252',
};

/**
 * Gmail returns body data either as a web-safe base64 string (REST) or as a byte array
 * (Apps Script advanced service). Returns a byte array in both cases.
 */
function toBytes_(data) {
  if (data == null) return [];
  if (Array.isArray(data)) return data;
  var s = String(data).replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  while (s.length % 4) s += '=';
  try {
    return Utilities.base64DecodeWebSafe(s);
  } catch (e) {
    return [];
  }
}

/** Decode bytes with the given charset; unknown charsets fall back to UTF-8. */
function bytesToString_(bytes, charset) {
  var cs = String(charset || 'UTF-8').trim().replace(/^["']|["']$/g, '');
  cs = CHARSET_ALIASES[cs.toLowerCase()] || cs;
  try {
    return Utilities.newBlob(bytes).getDataAsString(cs);
  } catch (e) {
    return Utilities.newBlob(bytes).getDataAsString('UTF-8');
  }
}

function decodeQuotedPrintableWord_(str) {
  var bytes = [];
  var s = str.replace(/_/g, ' ');
  for (var i = 0; i < s.length; i++) {
    if (s.charAt(i) === '=' && /^[0-9a-f]{2}$/i.test(s.substr(i + 1, 2))) {
      var b = parseInt(s.substr(i + 1, 2), 16);
      bytes.push(b > 127 ? b - 256 : b);
      i += 2;
    } else {
      var c = s.charCodeAt(i) & 0xff;
      bytes.push(c > 127 ? c - 256 : c);
    }
  }
  return bytes;
}

/** Decode RFC 2047 encoded words (=?utf-8?B?...?=) in headers and file names. */
function decodeMimeWords_(str) {
  if (!str || String(str).indexOf('=?') === -1) return str ? String(str) : '';
  return String(str)
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, function (m, cs, enc, txt) {
      var bytes = enc.toUpperCase() === 'B' ? toBytes_(txt) : decodeQuotedPrintableWord_(txt);
      return bytesToString_(bytes, cs.split('*')[0]);
    });
}

/** 'ar' when Arabic letters dominate, 'en' when Latin does, else 'unknown'. */
function detectLanguage_(str) {
  var s = String(str || '');
  var arabic = (s.match(/[؀-ۿݐ-ݿࢠ-ࣿ]/g) || []).length;
  var latin = (s.match(/[A-Za-z]/g) || []).length;
  if (arabic === 0 && latin === 0) return 'unknown';
  return arabic >= latin ? 'ar' : 'en';
}

/** Short stable hash (MD5, web-safe base64, 22 chars) used for dedupe keys. */
function hashKey_(str) {
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(str), Utilities.Charset.UTF_8);
  return Utilities.base64EncodeWebSafe(digest).replace(/=+$/, '');
}

/** Remove anything that looks like a secret before logging or showing an error. */
function redact_(str) {
  return String(str == null ? '' : str)
    .replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, 'bot<redacted>')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '<redacted-token>')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, 'sk-<redacted>')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, 'AIza<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{10,}/gi, '$1<redacted>')
    .replace(/([?&](key|access_token)=)[^&\s"']+/gi, '$1<redacted>')
    .replace(/(access_token|refresh_token|client_secret|password|api_key|x-goog-api-key)(["'=:\s]+)[^"'&\s,}]+/gi, '$1$2<redacted>')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, 'ya29.<redacted>');
}

/** Compare two decimal id strings (Gmail historyId) without BigInt. */
function compareDecimal_(a, b) {
  var x = String(a || '0').replace(/^0+/, '');
  var y = String(b || '0').replace(/^0+/, '');
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
}
