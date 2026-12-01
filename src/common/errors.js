'use strict';
/** Error normalization and plain-Arabic explanations for owner alerts. */

const text = require('./text');

const RULES = [
  { re: /invalid_grant|token has been expired or revoked|unauthenticated|invalid authentication credentials|googleapis[^]*\b401\b|google[^]*\b(401|unauthorized)\b/i, service: 'google',
    severity: 'critical', ar: 'انتهت صلاحية تفويض Google أو تم إلغاؤه. افتح n8n وأعد ربط بيانات اعتماد Google (Sign in with Google).' },
  { re: /insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions/i, service: 'google',
    severity: 'critical', ar: 'صلاحيات تفويض Google غير كافية (ربما أُلغي الوصول إلى Gmail أو Drive). أعد ربط بيانات اعتماد Google في n8n ووافق على جميع الصلاحيات.' },
  { re: /insufficient_quota|billing/i, service: 'openai', severity: 'warning',
    ar: 'رصيد OpenAI غير كافٍ. سيتم إرسال الإشعارات بدون ملخص ذكي حتى يتم شحن الرصيد.' },
  { re: /openai.*(401|invalid_api_key)|incorrect api key/i, service: 'openai', severity: 'warning',
    ar: 'مفتاح OpenAI غير صالح. سيتم إرسال الإشعارات بدون ملخص ذكي.' },
  { re: /bot was blocked|chat not found|bot can't initiate|forbidden: bot/i, service: 'telegram', severity: 'critical',
    ar: 'تعذر الإرسال إلى Telegram: تأكد من أنك بدأت محادثة مع البوت (/start) ومن صحة معرّف المالك.' },
  { re: /telegram.*(401|unauthorized)|not found.*bot/i, service: 'telegram', severity: 'critical',
    ar: 'رمز بوت Telegram غير صالح. حدّث بيانات اعتماد Telegram في n8n.' },
  { re: /429|rate ?limit|quota exceeded|too many requests/i, service: 'api', severity: 'warning',
    ar: 'تم تجاوز حد الطلبات المسموح به مؤقتًا. سيعيد النظام المحاولة تلقائيًا.' },
  { re: /password authentication failed|database|relation .* does not exist|ECONNREFUSED.*5432|postgres/i, service: 'database',
    severity: 'critical', ar: 'مشكلة في الاتصال بقاعدة البيانات. تحقق من تشغيل حاوية PostgreSQL.' },
  { re: /ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|network|timeout/i, service: 'network',
    severity: 'warning', ar: 'انقطاع مؤقت في الشبكة. سيعيد النظام المحاولة تلقائيًا ولن تُفقد الأحداث.' },
  { re: /history_expired|historyId|404/i, service: 'gmail', severity: 'warning',
    ar: 'نقطة متابعة Gmail قديمة جدًا. يجري النظام استرجاعًا تلقائيًا للرسائل الفائتة.' },
  { re: /pageToken|invalid page token|410/i, service: 'drive', severity: 'warning',
    ar: 'رمز متابعة Google Drive غير صالح. يجري النظام مزامنة استرداد تلقائية.' },
  { re: /5\d\d|backend error|internal error|service unavailable/i, service: 'api', severity: 'warning',
    ar: 'خطأ مؤقت من الخدمة الخارجية. سيعيد النظام المحاولة تلقائيًا.' },
];

function explain(message) {
  const m = String(message || '');
  for (const r of RULES) {
    if (r.re.test(m)) return { service: r.service, severity: r.severity, arabic: r.ar };
  }
  return { service: 'workflow', severity: 'error', arabic: 'حدث خطأ غير متوقع أثناء تنفيذ سير العمل. سيتم تسجيله وإعادة المحاولة عند الإمكان.' };
}

/** Remove anything that looks like a secret before storing or sending an error. */
function redact(str) {
  return String(str || '')
    .replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, 'bot<redacted>')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '<redacted-token>')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, 'sk-<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{10,}/gi, '$1<redacted>')
    .replace(/(access_token|refresh_token|client_secret|password|api_key)(["'=:\s]+)[^"'&\s,}]+/gi, '$1$2<redacted>')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, 'ya29.<redacted>');
}

/** Normalize the payload of n8n's Error Trigger node. */
function fromErrorTrigger(payload) {
  const p = payload || {};
  const exec = p.execution || {};
  const err = exec.error || p.trigger && p.trigger.error || {};
  const wf = p.workflow || {};
  const message = redact(err.message || err.description || 'Unknown error');
  const node = exec.lastNodeExecuted || (err.node && err.node.name) || null;
  const ex = explain(`${message} ${err.description || ''} ${err.httpCode || ''}`);
  return {
    workflow_id: wf.id || null,
    workflow_name: wf.name || 'غير معروف',
    node_name: node,
    execution_id: exec.id != null ? String(exec.id) : null,
    execution_url: exec.url || null,
    message: text.truncate(message, 1000),
    service: ex.service,
    severity: ex.severity,
    arabic: ex.arabic,
    fingerprint: `${wf.id || 'wf'}:${node || 'node'}:${ex.service}`,
  };
}

module.exports = { explain, redact, fromErrorTrigger };
