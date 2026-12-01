'use strict';
/** System alerts (errors, health) and daily-summary scheduling decisions. */

const text = require('../common/text');
const time = require('../common/time');

const esc = text.escapeHtml;

const SEVERITY_ICON = { critical: '🚨', error: '⚠️', warning: '⚠️' };

/** Arabic alert for a workflow failure (input from errors.fromErrorTrigger). */
function errorAlert(e, opts) {
  const tz = (opts && opts.tz) || time.DEFAULT_TZ;
  const lines = [
    `${SEVERITY_ICON[e.severity] || '⚠️'} <b>تنبيه: ${e.severity === 'critical' ? 'خطأ حرج' : 'خطأ'} في النظام</b>`,
    '',
    `<b>الوصف:</b> ${esc(e.arabic)}`,
    `<b>سير العمل:</b> ${esc(e.workflow_name || '')}`,
  ];
  if (e.node_name) lines.push(`<b>الخطوة:</b> ${esc(e.node_name)}`);
  lines.push(`<b>التفاصيل التقنية:</b> <code>${esc(text.truncate(e.message || '', 300))}</code>`);
  if (e.occurrences && e.occurrences > 1) lines.push(`<b>عدد التكرارات خلال فترة التنبيه:</b> ${e.occurrences}`);
  lines.push('', `<b>الوقت:</b> ${esc(time.formatDateTime(new Date(), tz))}`);
  return lines.join('\n');
}

/** Arabic alert for health-check findings from aswan.health_check(). */
function healthAlert(issues, opts) {
  const tz = (opts && opts.tz) || time.DEFAULT_TZ;
  const labels = {
    gmail_stale: 'لم تنجح مراقبة Gmail منذ فترة طويلة.',
    drive_stale: 'لم تنجح مراقبة Google Drive منذ فترة طويلة.',
    gmail_backlog: 'توجد رسائل بريد متعثرة في المعالجة بعد عدة محاولات.',
    drive_backlog: 'توجد أحداث Drive متعثرة في المعالجة بعد عدة محاولات.',
    delivery_backlog: 'توجد إشعارات Telegram فشل إرسالها بعد عدة محاولات.',
  };
  const lines = ['🩺 <b>تنبيه من فحص سلامة النظام</b>', ''];
  for (const i of issues) {
    lines.push(`• ${esc(labels[i.code] || i.code)}${i.detail ? ` (${esc(String(i.detail))})` : ''}`);
  }
  lines.push('', 'ستستمر إعادة المحاولة تلقائيًا. استخدم /status لمتابعة الحالة.');
  lines.push(`<b>الوقت:</b> ${esc(time.formatDateTime(new Date(), tz))}`);
  return lines.join('\n');
}

/**
 * Is the daily summary due? It is due once the configured local time has passed today;
 * the dispatcher's dedupe key (daily:<date>) guarantees at most one send per day, and a
 * VPS that was down at 21:00 still sends the summary when it comes back the same day.
 */
function dailyDue(now, cfg) {
  const tz = (cfg && cfg.timezone) || time.DEFAULT_TZ;
  const hour = cfg && Number.isInteger(cfg.daily_summary_hour) ? cfg.daily_summary_hour : 21;
  const minute = cfg && Number.isInteger(cfg.daily_summary_minute) ? cfg.daily_summary_minute : 0;
  const p = time.zonedParts(now, tz);
  const due = p.hour > hour || (p.hour === hour && p.minute >= minute);
  return { due, day: time.dateKey(now, tz), timezone: tz };
}

module.exports = { errorAlert, healthAlert, dailyDue };
