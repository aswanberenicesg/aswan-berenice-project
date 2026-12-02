/**
 * Arabic Telegram message templates (HTML parse mode). Every dynamic value is escaped, links must be
 * https, and every message is cut on a line boundary to stay under Telegram's 4096-character limit.
 */

function bulletList_(items, max) {
  return (items || []).slice(0, max || 6).map(function (s) { return '• ' + escapeHtml_(truncate_(s, 250)); }).join('\n');
}

function linkHtml_(url, label) {
  if (!url || !/^https:\/\//i.test(url)) return '';
  return '🔗 <a href="' + escapeHtml_(url) + '">' + escapeHtml_(label) + '</a>';
}

/** Keep the message under the limit without cutting through a tag: drop middle lines, keep the last 2. */
function fitMessage_(msg) {
  if (charLength_(msg) <= LIMITS.TELEGRAM_MAX_LEN) return msg;
  var lines = msg.split('\n');
  var tail = lines.slice(-2);
  var tailLen = charLength_(tail.join('\n')) + 4;
  var out = [];
  var len = 0;
  for (var i = 0; i < lines.length - 2; i++) {
    var n = charLength_(lines[i]) + 1;
    if (len + n + tailLen > LIMITS.TELEGRAM_MAX_LEN) break;
    out.push(lines[i]);
    len += n;
  }
  return out.join('\n') + '\n…\n' + tail.join('\n');
}

function datedList_(arr, max) {
  return (arr || []).slice(0, max || 5).map(function (d) {
    return '• ' + escapeHtml_(truncate_(d.description || '', 200)) + (d.date ? ': ' + escapeHtml_(d.date) : '');
  }).join('\n');
}

/**
 * New email notification.
 * @param {object} p parsed message   @param {object} s summary   @param {object} cfg config
 */
function formatGmailNotification_(p, s, cfg) {
  var sum = s || {};
  var L = [];
  L.push('📧 <b>رسالة بريد إلكتروني جديدة</b>' + (sum.importance === 'high' ? ' 🔴 <b>مهمة</b>' : ''));
  L.push('');
  L.push('<b>المرسل:</b> ' + escapeHtml_(truncate_(p.senderName || 'غير معروف', 120)));
  L.push('<b>البريد الإلكتروني:</b> ' + escapeHtml_(p.senderEmail || 'غير معروف'));
  L.push('<b>الموضوع:</b> ' + escapeHtml_(truncate_(p.subject, 300)));
  L.push('');
  if (sum.source === 'ai' && sum.summary) {
    L.push('<b>ملخص الرسالة:</b>');
    L.push(escapeHtml_(sum.summary));
  } else {
    if (sum.ai_status === 'unavailable') L.push('⚠️ الملخص الذكي غير متاح حاليًا، تم استخدام الملخص الاحتياطي.');
    L.push('<b>ملخص مختصر:</b>');
    if (cfg.gmail.showSnippet && sum.snippet) L.push('<i>' + escapeHtml_(sum.snippet) + '</i>');
    else L.push(cfg.gmail.showSnippet ? '(لا يوجد مقتطف)' : '(عرض المقتطف معطّل في الإعدادات)');
  }
  var auto = sum.source === 'local' ? ' <i>(استخراج تلقائي، قد لا يكون دقيقًا)</i>' : '';
  if ((sum.required_actions || []).length) {
    L.push('');
    L.push('<b>الطلبات والإجراءات المطلوبة:</b>' + auto);
    L.push(bulletList_(sum.required_actions, 5));
  }
  if ((sum.deadlines || []).length) {
    L.push('');
    L.push('<b>⏰ المواعيد النهائية:</b>' + auto);
    L.push(datedList_(sum.deadlines, 5));
  }
  if (sum.requires_response) {
    L.push('');
    L.push('↩️ <b>قد تتطلب هذه الرسالة ردًا.</b>');
  }
  L.push('');
  L.push('<b>عدد المرفقات:</b> ' + (p.attachmentCount || 0));
  if ((p.attachmentNames || []).length) {
    L.push('<b>أسماء المرفقات:</b>');
    L.push(p.attachmentNames.slice(0, 20).map(function (n) { return '• ' + escapeHtml_(truncate_(n, 150)); }).join('\n'));
    if (p.attachmentNames.length > 20) L.push('• … و' + (p.attachmentNames.length - 20) + ' مرفقات أخرى');
  }
  L.push('');
  L.push('<b>تاريخ الاستلام:</b> ' + escapeHtml_(formatDateTime_(p.receivedAt, cfg.tz)));
  L.push(linkHtml_(p.gmailUrl, 'فتح الرسالة في Gmail'));
  return fitMessage_(L.join('\n'));
}

/** Drive event notification. */
function formatDriveNotification_(e, cfg) {
  var L = [];
  L.push('📁 <b>تحديث Google Drive</b>');
  L.push('');
  L.push('<b>اسم الملف:</b> ' + escapeHtml_(truncate_(e.file_name || 'بدون اسم', 300)));
  L.push('<b>العملية:</b> ' + escapeHtml_(operationLabel_(e.operation)));
  L.push('<b>نوع الملف:</b> ' + escapeHtml_(mimeLabel_(e.mime_type)));
  L.push('<b>المسار:</b> ' + escapeHtml_(e.folder_path || 'غير معروف'));
  if (e.previous_name) L.push('<b>الاسم السابق:</b> ' + escapeHtml_(truncate_(e.previous_name, 200)));
  if (e.operation === 'moved') L.push('<b>المسار السابق:</b> ' + escapeHtml_(e.previous_folder_path || 'غير معروف'));
  if (e.actor_name || e.actor_email) {
    L.push('<b>آخر تعديل بواسطة:</b> ' + escapeHtml_(e.actor_name || '') + (e.actor_email ? ' (' + escapeHtml_(e.actor_email) + ')' : ''));
  }
  if (e.details && (e.details.added || e.details.removed)) {
    L.push('<b>الصلاحيات:</b> أُضيفت ' + (e.details.added || 0) + '، أُزيلت ' + (e.details.removed || 0));
  }
  if (e.operation === 'deleted') L.push('ℹ️ البيانات من آخر حالة معروفة للملف، وقد لا يعمل الرابط.');
  if (e.source === 'reconcile') L.push('ℹ️ رُصد هذا التغيير أثناء المطابقة الدورية لملفاتك، وقد يكون حدث في وقت سابق.');
  if (e.operation === 'access_lost') L.push('ℹ️ لم يعد الملف ظاهرًا لحسابك (حُذف نهائيًا أو أُلغيت مشاركته).');
  L.push('');
  L.push('<b>وقت التغيير:</b> ' + escapeHtml_(formatDateTime_(e.change_time || e.modified_time, cfg.tz)));
  L.push(linkHtml_(e.web_view_link, 'فتح الملف على Google Drive'));
  return fitMessage_(L.join('\n'));
}

/** One aggregated message for a burst of Drive events (bulk upload, catch-up after downtime). */
function formatDriveBurst_(events, cfg) {
  var counts = {};
  events.forEach(function (e) { counts[e.operation] = (counts[e.operation] || 0) + 1; });
  var L = ['📁 <b>تحديثات متعددة في Google Drive</b>', '', 'تم رصد <b>' + events.length + '</b> تغييرًا دفعة واحدة:'];
  Object.keys(counts).forEach(function (op) { L.push('• ' + escapeHtml_(operationLabel_(op)) + ': ' + counts[op]); });
  L.push('', '<b>أمثلة:</b>');
  events.slice(0, 10).forEach(function (e) {
    L.push('• ' + escapeHtml_(operationLabel_(e.operation)) + ': ' + escapeHtml_(truncate_(e.file_name || '', 80)) +
      (e.folder_path ? ' <i>(' + escapeHtml_(truncate_(e.folder_path, 60)) + ')</i>' : ''));
  });
  L.push('', 'استخدم /drive لعرض آخر الأحداث.');
  L.push('<b>الوقت:</b> ' + escapeHtml_(formatDateTime_(new Date(), cfg.tz)));
  return fitMessage_(L.join('\n'));
}

/** Arabic alert for repeated failures of one component. */
function errorAlertText_(component, message, fails, cfg) {
  return [
    '🚨 <b>تنبيه: تكرر فشل ' + escapeHtml_(COMPONENT_LABELS[component] || component) + '</b>',
    '',
    '<b>الوصف:</b> ' + escapeHtml_(explainError_(component, message)),
    '<b>عدد مرات الفشل المتتالية:</b> ' + fails,
    '<b>التفاصيل التقنية:</b> <code>' + escapeHtml_(truncate_(redact_(message), 200)) + '</code>',
    '',
    'استخدم /status لمتابعة الحالة.',
    '<b>الوقت:</b> ' + escapeHtml_(formatDateTime_(new Date(), cfg.tz)),
  ].join('\n');
}
