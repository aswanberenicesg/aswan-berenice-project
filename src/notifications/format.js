'use strict';
/**
 * Arabic Telegram message templates (HTML parse mode). Every dynamic value is escaped.
 * Telegram limits a message to 4096 characters; long sections are truncated so the
 * final message always fits.
 */

const text = require('../common/text');
const time = require('../common/time');
const drive = require('../drive/classify');

const MAX_LEN = 4000;
const esc = text.escapeHtml;

function bullets(items, max) {
  return (items || []).slice(0, max || 6).map((s) => `• ${esc(text.truncate(s, 250))}`).join('\n');
}

function link(url, label) {
  if (!url || !/^https:\/\//i.test(url)) return '';
  return `🔗 <a href="${esc(url)}">${esc(label)}</a>`;
}

function fit(msg) {
  if (Array.from(msg).length <= MAX_LEN) return msg;
  // Truncation must not cut through an HTML tag or entity: cut on a line boundary.
  const lines = msg.split('\n');
  const out = [];
  let len = 0;
  const tail = lines.slice(-2); // keep date + link lines
  const tailLen = Array.from(tail.join('\n')).length + 4;
  for (const l of lines.slice(0, -2)) {
    const n = Array.from(l).length + 1;
    if (len + n + tailLen > MAX_LEN) break;
    out.push(l);
    len += n;
  }
  return `${out.join('\n')}\n…\n${tail.join('\n')}`;
}

/**
 * New email notification.
 * @param {object} p parsed message (gmail/parse.js)
 * @param {object} s summary (ai/summarize.js validated summary or fallback)
 * @param {object} [opts] {tz}
 */
function gmailNotification(p, s, opts) {
  const tz = (opts && opts.tz) || time.DEFAULT_TZ;
  const sum = s || {};
  const lines = [];
  lines.push(`📧 <b>رسالة بريد إلكتروني جديدة</b>${sum.importance === 'high' ? ' 🔴 <b>مهمة</b>' : ''}`);
  lines.push('');
  lines.push(`<b>المرسل:</b> ${esc(p.senderName || 'غير معروف')}`);
  lines.push(`<b>البريد الإلكتروني:</b> ${esc(p.senderEmail || 'غير معروف')}`);
  lines.push(`<b>الموضوع:</b> ${esc(text.truncate(p.subject, 300))}`);
  lines.push('');
  if (sum.ai_status === 'disabled') {
    // AI is off: only Gmail's own short snippet is shown, nothing was sent to OpenAI.
    lines.push('<b>مقتطف من الرسالة:</b>');
    lines.push(sum.snippet ? `<i>${esc(sum.snippet)}</i>` : '(لا يوجد مقتطف)');
  } else {
    lines.push('<b>ملخص الرسالة:</b>');
    if (sum.summary) {
      lines.push(esc(sum.summary));
    } else if (sum.snippet) {
      lines.push(`⚠️ الملخص الذكي غير متاح حاليًا. مقتطف قصير من الرسالة:\n<i>${esc(sum.snippet)}</i>`);
    } else {
      lines.push('⚠️ الملخص الذكي غير متاح حاليًا.');
    }
  }
  if ((sum.required_actions || []).length) {
    lines.push('');
    lines.push('<b>الإجراءات المطلوبة:</b>');
    lines.push(bullets(sum.required_actions));
  }
  if ((sum.deadlines || []).length) {
    lines.push('');
    lines.push('<b>⏰ المواعيد النهائية:</b>');
    lines.push(sum.deadlines.slice(0, 5).map((d) => `• ${esc(d.description)}${d.date ? `: ${esc(d.date)}` : ''}`).join('\n'));
  }
  if (sum.requires_response) {
    lines.push('');
    lines.push('↩️ <b>تتطلب هذه الرسالة ردًا.</b>');
  }
  lines.push('');
  lines.push(`<b>عدد المرفقات:</b> ${p.attachmentCount || 0}`);
  if ((p.attachmentNames || []).length) {
    lines.push('<b>أسماء المرفقات:</b>');
    lines.push(p.attachmentNames.slice(0, 20).map((n) => `• ${esc(text.truncate(n, 150))}`).join('\n'));
    if (p.attachmentNames.length > 20) lines.push(`• … و${p.attachmentNames.length - 20} مرفقات أخرى`);
  }
  lines.push('');
  lines.push(`<b>التاريخ:</b> ${esc(time.formatDateTime(p.receivedAt, tz))}`);
  lines.push(link(p.gmailUrl, 'فتح الرسالة في Gmail'));
  return fit(lines.join('\n'));
}

function folderPathText(path) {
  return path && path.length ? path : 'غير معروف';
}

/**
 * Drive event notification.
 * @param {object} e drive event row (with folder_path / previous_folder_path from DB)
 */
function driveNotification(e, opts) {
  const tz = (opts && opts.tz) || time.DEFAULT_TZ;
  const lines = [];
  lines.push('📁 <b>تحديث Google Drive</b>');
  lines.push('');
  lines.push(`<b>اسم الملف:</b> ${esc(text.truncate(e.file_name || 'بدون اسم', 300))}`);
  lines.push(`<b>العملية:</b> ${esc(drive.operationLabel(e.operation))}`);
  lines.push(`<b>نوع الملف:</b> ${esc(drive.mimeLabel(e.mime_type))}`);
  lines.push(`<b>المجلد:</b> ${esc(folderPathText(e.folder_path))}`);
  if (e.previous_name) lines.push(`<b>الاسم السابق:</b> ${esc(e.previous_name)}`);
  if (e.operation === 'moved') lines.push(`<b>المجلد السابق:</b> ${esc(folderPathText(e.previous_folder_path))}`);
  if (e.actor_name || e.actor_email) {
    lines.push(`<b>بواسطة:</b> ${esc(e.actor_name || '')}${e.actor_email ? ` (${esc(e.actor_email)})` : ''}`);
  }
  if (e.operation === 'deleted') lines.push('ℹ️ البيانات المعروضة محفوظة من آخر حالة معروفة للملف، وقد لا يعمل الرابط.');
  if (e.source === 'reconcile') lines.push('ℹ️ تم اكتشاف هذا التغيير أثناء المطابقة الدورية.');
  lines.push('');
  lines.push(`<b>التاريخ:</b> ${esc(time.formatDateTime(e.change_time || e.modified_time, tz))}`);
  lines.push(link(e.web_view_link, 'فتح الملف على Google Drive'));
  return fit(lines.join('\n'));
}

/** One aggregated message when many Drive events arrive at once (bulk upload, reconcile). */
function driveBurstNotification(events, opts) {
  const tz = (opts && opts.tz) || time.DEFAULT_TZ;
  const counts = {};
  for (const e of events) counts[e.operation] = (counts[e.operation] || 0) + 1;
  const lines = ['📁 <b>تحديثات متعددة في Google Drive</b>', '',
    `تم رصد <b>${events.length}</b> تغييرًا دفعة واحدة:`];
  for (const op of Object.keys(counts)) lines.push(`• ${esc(drive.operationLabel(op))}: ${counts[op]}`);
  lines.push('');
  lines.push('<b>أمثلة:</b>');
  for (const e of events.slice(0, 10)) {
    lines.push(`• ${esc(drive.operationLabel(e.operation))}: ${esc(text.truncate(e.file_name || '', 80))}`);
  }
  lines.push('');
  lines.push('استخدم /drive لعرض آخر الأحداث.');
  lines.push(`<b>التاريخ:</b> ${esc(time.formatDateTime(new Date(), tz))}`);
  return fit(lines.join('\n'));
}

/** Daily summary. `stats` comes from aswan.daily_stats(). */
function dailySummary(stats, opts) {
  const tz = (opts && opts.tz) || time.DEFAULT_TZ;
  const g = stats.gmail || {};
  const d = stats.drive || {};
  const ai = stats.ai || {};
  const lines = [];
  lines.push('📊 <b>الملخص اليومي</b> Aswan Berenice Project');
  lines.push(`<i>${esc(time.formatDate(stats.day_start || new Date(), tz))}</i>`);
  lines.push('');
  lines.push('📧 <b>Gmail:</b>');
  lines.push(`الرسائل الجديدة: ${g.total || 0}`);
  lines.push(`الرسائل المهمة: ${g.important || 0}`);
  lines.push(`رسائل بمرفقات: ${g.with_attachments || 0}`);
  lines.push('');
  lines.push('📁 <b>Google Drive:</b>');
  lines.push(`ملفات جديدة: ${d.created || 0}`);
  lines.push(`ملفات معدلة: ${d.modified || 0}`);
  lines.push(`ملفات محذوفة: ${d.deleted || 0}`);
  lines.push(`ملفات تمت مشاركتها: ${d.shared || 0}`);
  lines.push(`تغييرات أخرى: ${d.other || 0}`);
  const actions = ai.actions || [];
  lines.push('');
  lines.push('📝 <b>أهم الإجراءات:</b>');
  if (actions.length) {
    actions.slice(0, 10).forEach((a, i) => lines.push(`${i + 1}. ${esc(text.truncate(a, 200))}`));
  } else {
    lines.push('لا توجد إجراءات مستخرجة اليوم.');
  }
  if ((ai.pending_requests || []).length) {
    lines.push('');
    lines.push('↩️ <b>طلبات بانتظار الرد:</b>');
    ai.pending_requests.slice(0, 8).forEach((r) => lines.push(`• ${esc(text.truncate(r, 200))}`));
  }
  if ((ai.deadlines || []).length) {
    lines.push('');
    lines.push('⏰ <b>المواعيد النهائية المذكورة:</b>');
    ai.deadlines.slice(0, 8).forEach((x) => lines.push(`• ${esc(text.truncate(x.description || '', 150))}${x.date ? `: ${esc(x.date)}` : ''}`));
  }
  if (g.ai_unavailable) {
    lines.push('');
    lines.push(`⚠️ تعذر تلخيص ${g.ai_unavailable} رسالة بالذكاء الاصطناعي.`);
  }
  return fit(lines.join('\n'));
}

module.exports = { gmailNotification, driveNotification, driveBurstNotification, dailySummary, bullets, fit, MAX_LEN };
