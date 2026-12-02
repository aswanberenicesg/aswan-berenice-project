'use strict';
/** Arabic bot replies for /start, /help, /status, /today, /gmail, /drive and details. */

const text = require('../common/text');
const time = require('../common/time');
const drive = require('../drive/classify');
const fmt = require('../notifications/format');

const esc = text.escapeHtml;
const PROJECT = 'Aswan Berenice Project';

function start() {
  return [
    `👋 <b>مرحبًا بك في ${PROJECT}</b>`,
    '',
    'هذا البوت يراقب حساب Gmail وGoogle Drive المرتبطين ويرسل لك:',
    '• إشعارًا بكل رسالة بريد جديدة مع ملخص عربي ذكي.',
    '• إشعارًا بكل تغيير في ملفات Google Drive.',
    '• ملخصًا يوميًا في الساعة 9:00 مساءً بتوقيت القاهرة.',
    '',
    'اكتب /help لعرض الأوامر المتاحة.',
  ].join('\n');
}

function help() {
  return [
    '📖 <b>الأوامر المتاحة</b>',
    '',
    '/start - رسالة الترحيب والتعريف بالنظام',
    '/status - حالة Gmail وDrive والذكاء الاصطناعي وقاعدة البيانات وسير العمل',
    '/today - نشاط اليوم',
    '/gmail - آخر إشعارات البريد',
    '/drive - آخر أحداث Google Drive',
    '/help - عرض هذه القائمة',
    '',
    'اضغط زر «التفاصيل» أسفل أي إشعار لعرض معلومات إضافية.',
  ].join('\n');
}

function unauthorized(route) {
  const lines = ['⛔ غير مصرح لك باستخدام هذا البوت.'];
  if (!route.owner_configured && route.user_id) {
    lines.push('', `معرّف Telegram الخاص بك: <code>${esc(route.user_id)}</code>`,
      'إذا كنت مالك النظام، ضع هذا المعرّف في إعداد TELEGRAM_OWNER_ID ثم أعد تشغيل الإعداد.');
  }
  return lines.join('\n');
}

function unknown() {
  return '❓ لم أفهم هذا الأمر. اكتب /help لعرض الأوامر المتاحة.';
}

function ageText(ts, tz) {
  if (!ts) return 'لم يعمل بعد';
  const mins = Math.floor((Date.now() - Date.parse(ts)) / 60000);
  if (mins < 1) return 'منذ أقل من دقيقة';
  if (mins < 60) return `منذ ${mins} دقيقة`;
  return time.formatDateTime(ts, tz);
}

function statusIcon(ok) {
  return ok ? '🟢' : '🔴';
}

/** `s` from aswan.bot_query('status'). */
function status(s, tz) {
  const c = s.cursors || {};
  const g = c.gmail_history_id || {};
  const d = c.drive_page_token || {};
  const lines = [`📡 <b>حالة النظام - ${PROJECT}</b>`, ''];
  const line = (label, cur) => {
    const healthy = cur.value && cur.healthy;
    let l = `${statusIcon(healthy)} <b>${label}:</b> ${cur.value ? `آخر نجاح ${esc(ageText(cur.last_success_at, tz))}` : 'لم تتم التهيئة بعد'}`;
    if (cur.last_error && !healthy) l += `\n   آخر خطأ: ${esc(text.truncate(cur.last_error, 150))}`;
    return l;
  };
  lines.push(line('Gmail', g));
  lines.push(line('Google Drive', d));
  const ai = s.ai || {};
  const aiOk = ai.enabled && ai.last_status !== 'unavailable';
  const providerName = { gemini: 'Google Gemini', openai: 'OpenAI' }[ai.provider] || '';
  const aiState = !ai.enabled ? 'معطل' : ai.last_status ? (aiOk ? 'يعمل' : 'غير متاح حاليًا (تُرسل الإشعارات بمقتطف قصير)') : 'لم يُستخدم بعد';
  lines.push(`${ai.enabled ? statusIcon(aiOk) : '⚪'} <b>الذكاء الاصطناعي:</b> ${aiState}${ai.enabled && providerName ? ` (${providerName})` : ''}`);
  lines.push(`🟢 <b>قاعدة البيانات:</b> متصلة`);
  const q = s.queue || {};
  const backlog = (q.gmail_pending || 0) + (q.drive_pending || 0) + (q.deliveries_failed || 0);
  lines.push(`${backlog ? '🟡' : '🟢'} <b>سير العمل:</b> ${backlog ? `قيد المعالجة: بريد ${q.gmail_pending || 0}، درايف ${q.drive_pending || 0}، إشعارات فاشلة ${q.deliveries_failed || 0}` : 'لا توجد عناصر معلقة'}`);
  lines.push(`${(s.errors_24h || 0) ? '🟡' : '🟢'} <b>أخطاء آخر 24 ساعة:</b> ${s.errors_24h || 0}`);
  lines.push('', `<i>${esc(time.formatDateTime(new Date(), tz))}</i>`);
  return lines.join('\n');
}

function today(t, tz) {
  const g = t.gmail || {};
  const d = t.drive || {};
  const lines = ['📅 <b>نشاط اليوم</b>', `<i>${esc(time.formatDate(new Date(), tz))}</i>`, ''];
  lines.push(`📧 رسائل جديدة: <b>${g.total || 0}</b> (مهمة: ${g.important || 0}، بمرفقات: ${g.with_attachments || 0})`);
  lines.push(`📁 أحداث Drive: <b>${d.total || 0}</b> (جديدة: ${d.created || 0}، معدلة: ${d.modified || 0}، محذوفة: ${d.deleted || 0}، مشاركة: ${d.shared || 0})`);
  const recent = t.recent_gmail || [];
  if (recent.length) {
    lines.push('', '<b>آخر الرسائل:</b>');
    recent.slice(0, 5).forEach((m) => lines.push(`• ${esc(time.formatTime(m.received_at, tz))} - ${esc(text.truncate(m.sender_name || m.sender_email || '', 40))}: ${esc(text.truncate(m.subject || '', 60))}`));
  }
  return lines.join('\n');
}

function gmailList(rows, tz) {
  if (!rows || !rows.length) return '📭 لا توجد إشعارات بريد بعد.';
  const lines = ['📧 <b>آخر إشعارات البريد</b>', ''];
  rows.forEach((m) => {
    lines.push(`${m.importance === 'high' ? '🔴 ' : ''}<b>${esc(text.truncate(m.subject || '(بدون موضوع)', 80))}</b>`);
    lines.push(`   ${esc(text.truncate(m.sender_name || '', 40))} &lt;${esc(m.sender_email || '')}&gt;`);
    lines.push(`   ${esc(time.formatDateTime(m.received_at, tz))}${m.attachment_count ? ` · 📎 ${m.attachment_count}` : ''}`);
    lines.push(`   التفاصيل: /g_${esc(m.message_id)}`);
  });
  return fmt.fit(lines.join('\n'));
}

function driveList(rows, tz) {
  if (!rows || !rows.length) return '📂 لا توجد أحداث Drive بعد.';
  const lines = ['📁 <b>آخر أحداث Google Drive</b>', ''];
  rows.forEach((e) => {
    lines.push(`<b>${esc(text.truncate(e.file_name || '', 80))}</b>`);
    lines.push(`   ${esc(drive.operationLabel(e.operation))} · ${esc(drive.mimeLabel(e.mime_type))}`);
    lines.push(`   ${esc(time.formatDateTime(e.change_time || e.created_at, tz))}`);
    lines.push(`   التفاصيل: /d_${esc(String(e.id))}`);
  });
  return fmt.fit(lines.join('\n'));
}

function gmailDetails(m, tz) {
  if (!m) return '⚠️ لم يتم العثور على هذه الرسالة.';
  const s = m.summary || {};
  const lines = ['📧 <b>تفاصيل الرسالة</b>', ''];
  lines.push(`<b>الموضوع:</b> ${esc(m.subject || '')}`);
  lines.push(`<b>المرسل:</b> ${esc(m.sender_name || '')} &lt;${esc(m.sender_email || '')}&gt;`);
  lines.push(`<b>التاريخ:</b> ${esc(time.formatDateTime(m.received_at, tz))}`);
  if (s.main_topic) lines.push(`<b>الموضوع الرئيسي:</b> ${esc(s.main_topic)}`);
  if (s.summary) lines.push('', '<b>الملخص:</b>', esc(s.summary));
  if ((s.important_info || []).length) lines.push('', '<b>معلومات مهمة:</b>', fmt.bullets(s.important_info));
  if ((s.required_actions || []).length) lines.push('', '<b>الإجراءات المطلوبة:</b>', fmt.bullets(s.required_actions));
  if ((s.response_requests || []).length) lines.push('', '<b>طلبات تتطلب ردًا:</b>', fmt.bullets(s.response_requests));
  const dated = (arr) => arr.map((d) => `• ${esc(d.description)}${d.date ? `: ${esc(d.date)}` : ''}`).join('\n');
  if ((s.deadlines || []).length) lines.push('', '<b>المواعيد النهائية:</b>', dated(s.deadlines));
  if ((s.important_dates || []).length) lines.push('', '<b>تواريخ مهمة:</b>', dated(s.important_dates));
  if (!s.summary && s.snippet) lines.push('', '<b>مقتطف:</b>', `<i>${esc(s.snippet)}</i>`);
  lines.push('', `<b>المرفقات (${m.attachment_count || 0}):</b>`);
  (m.attachments || []).forEach((a) => lines.push(`• ${esc(a.filename)}${a.size ? ` (${Math.ceil(a.size / 1024)} KB)` : ''}`));
  lines.push('ℹ️ لا يتم فتح المرفقات أو تنزيلها تلقائيًا.');
  lines.push('', `<b>معرّف الرسالة:</b> <code>${esc(m.message_id)}</code>`);
  if (m.gmail_url) lines.push(`🔗 <a href="${esc(m.gmail_url)}">فتح الرسالة في Gmail</a>`);
  return fmt.fit(lines.join('\n'));
}

function driveDetails(e, tz) {
  if (!e) return '⚠️ لم يتم العثور على هذا الحدث.';
  const lines = ['📁 <b>تفاصيل حدث Google Drive</b>', ''];
  lines.push(`<b>اسم الملف:</b> ${esc(e.file_name || '')}`);
  lines.push(`<b>معرّف الملف:</b> <code>${esc(e.file_id)}</code>`);
  lines.push(`<b>العملية:</b> ${esc(drive.operationLabel(e.operation))}`);
  lines.push(`<b>نوع الملف:</b> ${esc(drive.mimeLabel(e.mime_type))} (<code>${esc(e.mime_type || '')}</code>)`);
  lines.push(`<b>المجلد:</b> ${esc(e.folder_path || 'غير معروف')}`);
  if (e.previous_name) lines.push(`<b>الاسم السابق:</b> ${esc(e.previous_name)}`);
  if (e.previous_folder_path) lines.push(`<b>المجلد السابق:</b> ${esc(e.previous_folder_path)}`);
  if (e.actor_name || e.actor_email) lines.push(`<b>آخر تعديل بواسطة:</b> ${esc(e.actor_name || '')} ${e.actor_email ? `(${esc(e.actor_email)})` : ''}`);
  lines.push(`<b>وقت التعديل:</b> ${esc(time.formatDateTime(e.modified_time, tz))}`);
  lines.push(`<b>وقت الرصد:</b> ${esc(time.formatDateTime(e.change_time || e.created_at, tz))}`);
  lines.push(`<b>المصدر:</b> ${e.source === 'reconcile' ? 'مطابقة دورية' : 'واجهة التغييرات'}`);
  if (e.web_view_link) lines.push(`🔗 <a href="${esc(e.web_view_link)}">فتح الملف على Google Drive</a>`);
  return fmt.fit(lines.join('\n'));
}

/** Render the reply for a routed, authorized command given the data from the DB. */
function render(route, data, tz) {
  switch (route.action) {
    case 'start': return start();
    case 'help': return help();
    case 'status': return status(data || {}, tz);
    case 'today': return today(data || {}, tz);
    case 'gmail': return gmailList(data || [], tz);
    case 'drive': return driveList(data || [], tz);
    case 'details_gmail': return gmailDetails(data, tz);
    case 'details_drive': return driveDetails(data, tz);
    case 'unauthorized': return unauthorized(route);
    default: return unknown();
  }
}

/** Plain-Arabic error shown to the owner if a command fails. */
function commandError() {
  return '⚠️ تعذر تنفيذ الأمر حاليًا بسبب خطأ داخلي. تم تسجيل الخطأ وسيتم إشعارك إذا استمر.';
}

module.exports = { start, help, unauthorized, unknown, status, today, gmailList, driveList, gmailDetails, driveDetails, render, commandError };
