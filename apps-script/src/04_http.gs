/**
 * Network helpers: retries with exponential backoff and jitter for temporary errors only, and error
 * classification for UrlFetchApp responses and Advanced Service (Gmail/Drive) exceptions.
 */

var RETRY_DEFAULTS = { attempts: 3, baseMs: 1000, maxMs: 16000 };

/** Raised when a daily Apps Script quota is exhausted: the run stops and resumes tomorrow. */
function QuotaError(message) {
  this.name = 'QuotaError';
  this.message = message;
}
QuotaError.prototype = Object.create(Error.prototype);

function isQuotaMessage_(msg) {
  return /Service invoked too many times|too many times for one day|Bandwidth quota exceeded|Service using too much computer time|exceeded maximum execution time|urlfetch.*quota|Limit Exceeded: URLFetch/i.test(String(msg || ''));
}

/** Classify an Advanced Service / Apps Script exception message. */
function classifyServiceError_(err) {
  var m = String(err && err.message ? err.message : err);
  if (isQuotaMessage_(m)) return 'quota';
  if (/\b404\b|not ?found|Requested entity was not found/i.test(m)) return 'not_found';
  if (/invalid_grant|unauthenticated|\b401\b|Login Required|authorization is required/i.test(m)) return 'auth';
  if (/insufficient.*scopes|insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT|has not been used in project|is disabled/i.test(m)) return 'permission';
  if (/\b429\b|rate ?limit|rateLimitExceeded|userRateLimitExceeded|too many requests/i.test(m)) return 'rate_limit';
  if (/\b5\d\d\b|backend ?error|internal error|service unavailable|Empty response|timed? ?out|Address unavailable|DNS error|unexpected error/i.test(m)) return 'transient';
  if (/\b410\b|invalid.*page ?token|pageToken/i.test(m)) return 'invalid_token';
  if (/\b403\b|forbidden/i.test(m)) return 'permission';
  return 'unknown';
}

function backoffMs_(attempt, opts) {
  var o = opts || RETRY_DEFAULTS;
  var exp = Math.min(o.maxMs || 16000, (o.baseMs || 1000) * Math.pow(2, attempt));
  return Math.floor(exp / 2 + Math.random() * exp / 2);
}

/**
 * Call fn() and retry temporary failures (rate limit, 5xx, network) with exponential backoff.
 * Quota exhaustion throws QuotaError at once. Other errors are rethrown with `kind` set.
 */
function withRetry_(fn, label, opts) {
  var o = Object.assign({}, RETRY_DEFAULTS, opts || {});
  var lastErr;
  for (var attempt = 0; attempt < o.attempts; attempt++) {
    try {
      return fn();
    } catch (e) {
      lastErr = e;
      var kind = classifyServiceError_(e);
      if (kind === 'quota') throw new QuotaError(String(e.message || e));
      if ((kind !== 'transient' && kind !== 'rate_limit') || attempt === o.attempts - 1 || !hasTime_(20000)) {
        e.kind = kind;
        throw e;
      }
      logWarn_('retrying after temporary error', { op: label, attempt: attempt + 1, kind: kind });
      Utilities.sleep(backoffMs_(attempt, o));
    }
  }
  throw lastErr;
}

/**
 * UrlFetchApp.fetch with muteHttpExceptions and retries on 429/5xx/network errors.
 * Honors Telegram's parameters.retry_after and HTTP Retry-After (bounded to 30 s).
 * @return {{ok: boolean, status: number, body: any, text: string, error?: string}}
 */
function fetchJson_(url, options, opts) {
  var o = Object.assign({}, RETRY_DEFAULTS, opts || {});
  var req = Object.assign({ muteHttpExceptions: true, followRedirects: true }, options || {});
  var last = { ok: false, status: 0, body: null, text: '', error: 'not_attempted' };
  for (var attempt = 0; attempt < o.attempts; attempt++) {
    var resp;
    try {
      resp = UrlFetchApp.fetch(url, req);
    } catch (e) {
      var msg = String(e && e.message ? e.message : e);
      if (isQuotaMessage_(msg)) throw new QuotaError(msg);
      last = { ok: false, status: 0, body: null, text: '', error: 'network: ' + truncate_(redact_(msg), 200) };
      // A timeout may happen AFTER the server acted (e.g. Telegram delivered the message): callers
      // that must not repeat a side effect ask for no retry and get timeout=true.
      if (o.noRetryOnTimeout && /timeout|timed out/i.test(msg)) { last.timeout = true; return last; }
      if (attempt < o.attempts - 1 && hasTime_(20000)) { Utilities.sleep(backoffMs_(attempt, o)); continue; }
      return last;
    }
    var status = resp.getResponseCode();
    var text = resp.getContentText();
    var body = null;
    try { body = text ? JSON.parse(text) : null; } catch (e2) { body = null; }
    last = { ok: status >= 200 && status < 300, status: status, body: body, text: text };
    if (last.ok) return last;
    var retryable = status === 429 || status >= 500;
    if (!retryable || attempt === o.attempts - 1 || !hasTime_(20000)) return last;
    var wait = backoffMs_(attempt, o);
    var ra = body && body.parameters && body.parameters.retry_after;
    var headers = resp.getHeaders ? resp.getHeaders() || {} : {};
    var hdr = headers['Retry-After'] || headers['retry-after'];
    if (ra || hdr) wait = Math.min(30000, 1000 * Number(ra || hdr) + 250);
    Utilities.sleep(wait);
  }
  return last;
}

/** Arabic, user-safe explanation for an error (no raw content, no secrets). */
function explainError_(component, message) {
  var m = String(message || '');
  if (isQuotaMessage_(m)) return 'تم استهلاك حصة Google Apps Script اليومية. سيستأنف النظام تلقائيًا عند تجدد الحصة دون فقد الأحداث.';
  var kind = classifyServiceError_(m);
  if (kind === 'auth') return 'انتهى تفويض Google أو أُلغي. افتح مشروع Apps Script وشغّل الدالة setup مرة أخرى للموافقة على الصلاحيات.';
  if (kind === 'permission') return 'صلاحيات Google غير كافية أو أن Gmail API / Drive API غير مفعّل. راجع خطوة الخدمات المتقدمة في دليل التثبيت.';
  if (kind === 'rate_limit') return 'تم تجاوز حد الطلبات مؤقتًا. سيعيد النظام المحاولة تلقائيًا.';
  if (kind === 'transient') return 'خطأ مؤقت من خدمة Google أو الشبكة. سيعيد النظام المحاولة تلقائيًا ولن تُفقد الأحداث.';
  if (component === 'telegram') return 'تعذر الاتصال بـ Telegram. تأكد من صحة رمز البوت ومن أنك أرسلت /start للبوت.';
  return 'حدث خطأ غير متوقع. سيعيد النظام المحاولة في التشغيل التالي.';
}
