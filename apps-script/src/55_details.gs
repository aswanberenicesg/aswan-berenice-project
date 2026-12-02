/**
 * «ℹ️ التفاصيل» button under every Gmail and Drive notification (and /g_<id>, /d_<ref> commands).
 *
 * Works without hosting: the button is a Telegram inline keyboard button; pressing it creates a
 * callback_query that the scheduled run reads with getUpdates (polling), so the answer arrives on the
 * next run (within POLL_INTERVAL_MINUTES).
 *
 * The details shown are kept in a BOUNDED log file "aswan-details.json" in the private appDataFolder
 * (at most 200 emails and 200 Drive events, at most 14 days old): subject, sender, summary or snippet,
 * extracted actions and deadlines, attachment names/sizes; for Drive the event fields. No email body.
 * Entries are buffered during a run and written once at the end of the run.
 * If an email is no longer in the log, its details are rebuilt from Gmail (read-only) with the LOCAL
 * summary only: pressing the button never sends anything to an AI provider.
 */

var DETAILS_FILE = 'aswan-details.json';
var DETAILS_KEY = 'state.details.fileId';
var DETAILS_MAX_PER_KIND = 200;
var DETAILS_MAX_AGE_MS = 14 * 86400000;
var DETAILS_BUFFER_ = { g: {}, d: {} };
var GMAIL_REF_RE = /^[A-Za-z0-9]{6,40}$/;
var DRIVE_REF_RE = /^[0-9a-f]{16}$/;

/** 16 hex characters of MD5: short reference for a Drive event (fits callback_data and /d_ commands). */
function hex16_(str) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(str), Utilities.Charset.UTF_8);
  return bytes.slice(0, 8).map(function (b) { return ((b < 0 ? b + 256 : b) + 0x100).toString(16).slice(1); }).join('');
}

function driveRef_(e) {
  return hex16_(e.event_key);
}

function detailsButton_(kind, ref) {
  return { reply_markup: { inline_keyboard: [[{ text: 'ℹ️ التفاصيل', callback_data: kind + ':' + ref }]] } };
}

function rememberGmailDetails_(parsed, summary) {
  DETAILS_BUFFER_.g[parsed.messageId] = {
    at: Date.now(),
    s: truncate_(parsed.subject, 300),
    f: truncate_(parsed.senderName || '', 120),
    e: truncate_(parsed.senderEmail || '', 120),
    t: parsed.receivedAt,
    u: parsed.gmailUrl,
    lab: (parsed.labelIds || []).slice(0, 10),
    att: (parsed.attachments || []).slice(0, 30).map(function (a) { return { n: truncate_(a.filename, 150), m: a.mimeType, z: a.size }; }),
    sum: {
      src: summary.source, prov: summary.provider || null, err: summary.ai_status === 'unavailable' ? truncate_(String(summary.ai_error || ''), 60) : null,
      topic: summary.main_topic || '', text: summary.summary || '', snip: summary.snippet || '',
      act: (summary.required_actions || []).slice(0, 6), dl: (summary.deadlines || []).slice(0, 6),
      resp: !!summary.requires_response, imp: summary.importance || 'normal',
    },
  };
}

function rememberDriveDetails_(e) {
  DETAILS_BUFFER_.d[driveRef_(e)] = {
    at: Date.now(),
    id: e.file_id, n: truncate_(e.file_name || '', 300), o: e.operation, m: e.mime_type,
    p: e.folder_path || '', pp: e.previous_folder_path || '', pn: e.previous_name || '',
    a: e.actor_name || '', ae: e.actor_email || '', mt: e.modified_time, ct: e.change_time,
    u: e.web_view_link, src: e.source || 'changes', det: e.details || null,
  };
}

function pruneKind_(map) {
  var cutoff = Date.now() - DETAILS_MAX_AGE_MS;
  var keys = Object.keys(map).filter(function (k) { return map[k] && map[k].at >= cutoff; })
    .sort(function (a, b) { return map[b].at - map[a].at; }).slice(0, DETAILS_MAX_PER_KIND);
  var out = {};
  keys.forEach(function (k) { out[k] = map[k]; });
  return out;
}

/** Write buffered entries (one read + one write per run, only when there is something new). Never throws. */
function flushDetails_() {
  var g = Object.keys(DETAILS_BUFFER_.g).length;
  var d = Object.keys(DETAILS_BUFFER_.d).length;
  if (!g && !d) return 0;
  try {
    var file = appDataLoad_(DETAILS_FILE, DETAILS_KEY) || { v: 1, g: {}, d: {} };
    file.g = pruneKind_(Object.assign(file.g || {}, DETAILS_BUFFER_.g));
    file.d = pruneKind_(Object.assign(file.d || {}, DETAILS_BUFFER_.d));
    appDataSave_(DETAILS_FILE, DETAILS_KEY, file);
    DETAILS_BUFFER_ = { g: {}, d: {} };
    return g + d;
  } catch (e) {
    if (e instanceof QuotaError) throw e;
    logWarn_('details log not saved (details for these items may be unavailable)', { error: String(e && e.message) });
    return 0;
  }
}

function lookupDetails_(kind, ref) {
  if (DETAILS_BUFFER_[kind][ref]) return DETAILS_BUFFER_[kind][ref];
  var file = appDataLoad_(DETAILS_FILE, DETAILS_KEY);
  return file && file[kind] ? file[kind][ref] || null : null;
}

/** Rebuild email details from Gmail when the log no longer has them (local summary only, no AI). */
function gmailDetailsFallback_(id, cfg) {
  var msg;
  try {
    msg = withRetry_(function () { return Gmail.Users.Messages.get('me', id, { format: 'full' }); }, 'gmail.messages.get');
  } catch (e) {
    if (e.kind === 'not_found') return null;
    throw e;
  }
  var parsed = parseMessage_(msg, { bodyMaxChars: cfg.ai.maxInputChars, accountIndex: cfg.gmail.accountIndex });
  var summary = localSummary_(parsed, 'details');
  summary.ai_status = 'local';
  rememberGmailDetails_(parsed, summary);
  var entry = DETAILS_BUFFER_.g[id];
  delete DETAILS_BUFFER_.g[id]; // shown once; not added to the log
  return entry;
}

var LABEL_NAMES = {
  INBOX: 'البريد الوارد', IMPORTANT: 'مهم', STARRED: 'مميز بنجمة', UNREAD: 'غير مقروء', SPAM: 'غير مرغوب',
  TRASH: 'المهملات', CATEGORY_PERSONAL: 'شخصي', CATEGORY_SOCIAL: 'اجتماعي', CATEGORY_PROMOTIONS: 'عروض',
  CATEGORY_UPDATES: 'تحديثات', CATEGORY_FORUMS: 'منتديات', SENT: 'المرسل',
};

function viewGmailDetails_(m, id, cfg) {
  if (!m) return '⚠️ لم يتم العثور على هذه الرسالة (ربما حُذفت).';
  var s = m.sum || {};
  var L = ['📧 <b>تفاصيل الرسالة</b>', ''];
  L.push('<b>الموضوع:</b> ' + escapeHtml_(m.s || ''));
  L.push('<b>المرسل:</b> ' + escapeHtml_(m.f || '') + ' &lt;' + escapeHtml_(m.e || '') + '&gt;');
  L.push('<b>تاريخ الاستلام:</b> ' + escapeHtml_(formatDateTime_(m.t, cfg.tz)));
  var labels = (m.lab || []).map(function (l) { return LABEL_NAMES[l]; }).filter(Boolean);
  if (labels.length) L.push('<b>التصنيفات:</b> ' + escapeHtml_(labels.join('، ')));
  L.push('<b>الأهمية:</b> ' + (s.imp === 'high' ? '🔴 مهمة' : s.imp === 'low' ? 'منخفضة' : 'عادية'));
  if (s.topic) L.push('<b>الموضوع الرئيسي:</b> ' + escapeHtml_(s.topic));
  if (s.text) L.push('', '<b>الملخص:</b>', escapeHtml_(s.text));
  else if (s.snip) L.push('', '<b>مقتطف:</b>', '<i>' + escapeHtml_(s.snip) + '</i>');
  var auto = s.src === 'local' ? ' <i>(استخراج تلقائي)</i>' : '';
  if ((s.act || []).length) L.push('', '<b>الطلبات والإجراءات:</b>' + auto, bulletList_(s.act, 6));
  if ((s.dl || []).length) L.push('', '<b>⏰ المواعيد النهائية:</b>' + auto, datedList_(s.dl, 6));
  if (s.resp) L.push('', '↩️ قد تتطلب ردًا.');
  L.push('', '<b>المرفقات (' + (m.att || []).length + '):</b>');
  (m.att || []).forEach(function (a) {
    L.push('• ' + escapeHtml_(a.n) + ' <i>(' + escapeHtml_(mimeLabel_(a.m)) + (a.z ? '، ' + Math.max(1, Math.ceil(a.z / 1024)) + ' KB' : '') + ')</i>');
  });
  L.push('ℹ️ لا يتم فتح المرفقات أو تنزيلها.');
  L.push('', '<b>مصدر الملخص:</b> ' + (s.src === 'ai' ? 'الذكاء الاصطناعي (' + escapeHtml_(s.prov === 'openai' ? 'OpenAI' : 'Google Gemini') + ')' : 'استخراج محلي بدون ذكاء اصطناعي'));
  L.push('<b>معرّف الرسالة:</b> <code>' + escapeHtml_(id) + '</code>');
  L.push(linkHtml_(m.u, 'فتح الرسالة في Gmail'));
  return fitMessage_(L.join('\n'));
}

function viewDriveDetails_(e, cfg) {
  if (!e) return '⚠️ لم تعد تفاصيل هذا الحدث متاحة (يُحتفظ بآخر ' + DETAILS_MAX_PER_KIND + ' حدث لمدة 14 يومًا).';
  var L = ['📁 <b>تفاصيل حدث Google Drive</b>', ''];
  L.push('<b>اسم الملف:</b> ' + escapeHtml_(e.n));
  L.push('<b>معرّف الملف:</b> <code>' + escapeHtml_(e.id) + '</code>');
  L.push('<b>العملية:</b> ' + escapeHtml_(operationLabel_(e.o)));
  L.push('<b>نوع الملف:</b> ' + escapeHtml_(mimeLabel_(e.m)) + ' (<code>' + escapeHtml_(e.m || '') + '</code>)');
  L.push('<b>المسار:</b> ' + escapeHtml_(e.p || 'غير معروف'));
  if (e.pn) L.push('<b>الاسم السابق:</b> ' + escapeHtml_(e.pn));
  if (e.pp) L.push('<b>المسار السابق:</b> ' + escapeHtml_(e.pp));
  if (e.a || e.ae) L.push('<b>آخر تعديل بواسطة:</b> ' + escapeHtml_(e.a || '') + (e.ae ? ' (' + escapeHtml_(e.ae) + ')' : ''));
  if (e.det && (e.det.added || e.det.removed)) L.push('<b>الصلاحيات:</b> أُضيفت ' + (e.det.added || 0) + '، أُزيلت ' + (e.det.removed || 0));
  L.push('<b>وقت التعديل:</b> ' + escapeHtml_(formatDateTime_(e.mt, cfg.tz)));
  L.push('<b>وقت الرصد:</b> ' + escapeHtml_(formatDateTime_(e.ct, cfg.tz)));
  L.push('<b>المصدر:</b> ' + (e.src === 'reconcile' ? 'المطابقة الدورية' : 'سجل التغييرات (Changes API)'));
  L.push(linkHtml_(e.u, 'فتح الملف على Google Drive'));
  return fitMessage_(L.join('\n'));
}

/** Render the details reply for an authorized request. */
function renderDetails_(route, cfg) {
  if (route.action === 'details_gmail') {
    if (!GMAIL_REF_RE.test(route.ref || '')) return '⚠️ مرجع غير صالح.';
    var m = lookupDetails_('g', route.ref) || gmailDetailsFallback_(route.ref, cfg);
    return viewGmailDetails_(m, route.ref, cfg);
  }
  if (!DRIVE_REF_RE.test(route.ref || '')) return '⚠️ مرجع غير صالح.';
  return viewDriveDetails_(lookupDetails_('d', route.ref), cfg);
}
