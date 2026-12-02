/**
 * Telegram Bot API via UrlFetchApp. One bot, one owner.
 *
 * Commands are received by POLLING (getUpdates) from the time-driven trigger, not by a webhook:
 * an Apps Script Web App answers Telegram with a 302 redirect (Telegram then retries the same update)
 * and doPost cannot read Telegram's secret-token header, so a webhook would be both unreliable and
 * unauthenticated. Polling needs no public URL. Commands are answered on the next trigger run.
 */

var TELEGRAM_API = 'https://api.telegram.org';

/** Raw Bot API call. The URL contains the token: it is never logged. */
function telegramApi_(cfg, method, payload, retryOpts) {
  return fetchJson_(TELEGRAM_API + '/bot' + cfg.botToken + '/' + method, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload || {}),
  }, retryOpts);
}

function htmlToPlain_(html) {
  return decodeEntities_(String(html).replace(/<a href="([^"]*)">([^<]*)<\/a>/g, '$2: $1').replace(/<[^>]+>/g, ''));
}

/**
 * Send a message. Result:
 *   ok    delivered
 *   drop  Telegram rejected this one message permanently (e.g. malformed text after the plain-text retry)
 *   otherwise not delivered; retry later (rate limit, 5xx, network, bad token, chat not found)
 */
function telegramSend_(cfg, chatId, html, extra) {
  var r = telegramSendOnce_(cfg, chatId, html, extra);
  noteDelivery_(r);
  return r;
}

function telegramSendOnce_(cfg, chatId, html, extra) {
  var payload = Object.assign({
    chat_id: String(chatId),
    text: html,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  }, extra || {});
  var res = telegramApi_(cfg, 'sendMessage', payload, { noRetryOnTimeout: true });
  if (res.timeout) {
    // Unknown whether Telegram delivered it. Counted as delivered: a missing notification is less
    // harmful than a duplicate, and the item stays visible in /gmail, /drive and the daily digest.
    logWarn_('telegram sendMessage timed out; counted as delivered to avoid a duplicate');
    return { ok: true, uncertain: true, status: 0 };
  }
  if (!res.ok && res.status === 400 && /can't parse entities|unsupported start tag|can't find end/i.test(res.text)) {
    // Formatting problem: retry once as plain text so the notification still arrives.
    delete payload.parse_mode;
    payload.text = htmlToPlain_(html);
    res = telegramApi_(cfg, 'sendMessage', payload, { noRetryOnTimeout: true });
    if (res.timeout) return { ok: true, uncertain: true, status: 0 };
  }
  var description = res.body && res.body.description ? truncate_(redact_(res.body.description), 200) : (res.error || '');
  if (res.ok) return { ok: true, status: res.status, messageId: res.body && res.body.result && res.body.result.message_id };
  var fatal = res.status === 401 || res.status === 403 || (res.status === 400 && /chat not found|user not found|bot was blocked/i.test(description));
  var drop = res.status === 400 && !fatal;
  return { ok: false, drop: drop, fatal: fatal, status: res.status, description: description };
}

// ------------------------------------------------------------------------------------ delivery state

/**
 * Delivery bookkeeping shared by every notification type.
 * Items waiting for delivery are never held in memory: Gmail ids stay in q.gmail and Drive events in
 * the Drive state file until Telegram confirms (those ARE the persistent delivery queues).
 * Here we keep: counters (delivered / failed attempts / rejected / uncertain) and a bounded backoff
 * after consecutive failures, so an outage does not burn the daily UrlFetch quota every 5 minutes.
 */
var DELIVERY_KEY = 'state.tg.delivery';
var DELIVERY_BACKOFF_MIN = [0, 0, 10, 20, 40, 60]; // minutes, by number of consecutive failed runs

function deliveryState_() {
  return getJson_(DELIVERY_KEY, { fails: 0, until: 0 });
}

/** True while notifications should wait (they stay queued; commands are still answered). */
function deliveryPaused_() {
  if (RUN_.tgFailed) return true; // already failed in this run: the other components wait too
  var d = deliveryState_();
  return !!d.until && Date.now() < d.until;
}

function noteDelivery_(res) {
  var d = deliveryState_();
  if (res.ok) {
    bumpCounter_(res.uncertain ? 'telegram.uncertain' : 'tg.delivered');
    if (d.fails || d.until) setJson_(DELIVERY_KEY, { fails: 0, until: 0, lastOkAt: new Date().toISOString() });
    return;
  }
  if (res.drop) { bumpCounter_('tg.rejected'); return; }
  bumpCounter_('tg.failed');
  RUN_.tgFailed = true;
  var fails = (d.fails || 0) + 1;
  var wait = DELIVERY_BACKOFF_MIN[Math.min(fails, DELIVERY_BACKOFF_MIN.length - 1)];
  setJson_(DELIVERY_KEY, { fails: fails, until: wait ? Date.now() + wait * 60000 : 0, lastError: String(res.status || 'network'), lastFailAt: new Date().toISOString() });
}

function telegramError_(res) {
  var e = new Error('Telegram send failed: HTTP ' + res.status + ' ' + (res.description || ''));
  e.component = 'telegram';
  return e;
}

// ------------------------------------------------------------------------------------ routing

var BOT_COMMANDS = {
  start: 'start', help: 'help', status: 'status', today: 'today', gmail: 'gmail', drive: 'drive',
  'مساعدة': 'help', 'الحالة': 'status', 'اليوم': 'today', 'البريد': 'gmail', 'درايف': 'drive',
};

/**
 * Decide what to do with one update. Only the configured owner, in a private chat, is authorized.
 * Everyone else is "unauthorized" before any data is read.
 */
function routeUpdate_(update, ownerId) {
  var u = update || {};
  var cb = u.callback_query || null;
  var msg = cb ? cb.message || {} : u.message || u.edited_message || null;
  if (!msg) return { action: 'ignore' };
  var from = (cb ? cb.from : msg.from) || {};
  var chat = msg.chat || {};
  var userId = from.id != null ? String(from.id) : '';
  var chatId = chat.id != null ? String(chat.id) : userId;
  var base = { chat_id: chatId, user_id: userId };
  if (cb) { base.callback_id = String(cb.id || ''); base.reply_to = msg.message_id; }
  var owner = ownerId == null ? '' : String(ownerId).trim();
  var authorized = owner !== '' && userId === owner && chat.type === 'private' && chatId === owner && !from.is_bot;
  var text = cb ? '' : String(msg.text || '').trim();
  if (!authorized) {
    return Object.assign(base, { action: 'unauthorized', owner_configured: owner !== '', is_start: /^\/start\b/.test(text), private: chat.type === 'private' });
  }
  if (cb) {
    var data = String(cb.data || '').match(/^(g|d):([A-Za-z0-9]{1,40})$/);
    return Object.assign(base, data ? { action: data[1] === 'g' ? 'details_gmail' : 'details_drive', ref: data[2] } : { action: 'ignore_callback' });
  }
  var ref = text.match(/^\/(g|d)_([A-Za-z0-9]{1,40})(?:@[A-Za-z0-9_]+)?$/);
  if (ref) return Object.assign(base, { action: ref[1] === 'g' ? 'details_gmail' : 'details_drive', ref: ref[2] });
  var cmd = text.match(/^\/([A-Za-z][A-Za-z0-9_]*)(?:@[A-Za-z0-9_]+)?(?:\s+.*)?$/);
  if (cmd) return Object.assign(base, { action: BOT_COMMANDS[cmd[1].toLowerCase()] || 'unknown' });
  return Object.assign(base, { action: BOT_COMMANDS[text] || 'unknown' });
}

// ------------------------------------------------------------------------------------ replies

function viewStart_() {
  return [
    '👋 <b>مرحبًا بك في ' + APP_NAME + '</b>',
    '',
    'هذا البوت يراقب حساب Gmail وGoogle Drive (My Drive) ويرسل لك:',
    '• إشعارًا بكل رسالة بريد جديدة مع ملخص عربي.',
    '• إشعارًا بتغييرات ملفات Google Drive.',
    '• ملخصًا يوميًا في المساء بتوقيت القاهرة.',
    '',
    'يعمل النظام على Google Apps Script، فتصل الإشعارات والردود خلال دقائق وليس فورًا.',
    'اكتب /help لعرض الأوامر.',
  ].join('\n');
}

function viewHelp_() {
  return [
    '📖 <b>الأوامر المتاحة</b>',
    '',
    '/start - الترحيب والتعريف بالنظام',
    '/status - حالة Gmail وDrive وTelegram والذكاء الاصطناعي',
    '/today - نشاط اليوم',
    '/gmail - آخر رسائل البريد',
    '/drive - آخر تغييرات Google Drive',
    '/help - هذه القائمة',
    '',
    'زر «ℹ️ التفاصيل» تحت كل إشعار، أو الأمر /g_… و/d_… الظاهر في القوائم، يعرض تفاصيل الرسالة أو الحدث.',
    '',
    'ℹ️ تُقرأ الأوامر والأزرار عند كل تشغيل مجدول، لذلك قد يتأخر الرد حتى عدة دقائق.',
  ].join('\n');
}

function viewUnauthorized_(route) {
  var L = ['⛔ غير مصرح لك باستخدام هذا البوت.'];
  if (!route.owner_configured && route.private && route.user_id) {
    L.push('', 'معرّف Telegram الخاص بك: <code>' + escapeHtml_(route.user_id) + '</code>',
      'إذا كنت مالك النظام، ضع هذا الرقم في TELEGRAM_OWNER_ID ضمن Script Properties ثم شغّل setup.');
  }
  return L.join('\n');
}

function ageText_(iso, tz) {
  if (!iso) return 'لم يعمل بعد';
  var mins = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return 'منذ أقل من دقيقة';
  if (mins < 60) return 'منذ ' + mins + ' دقيقة';
  return formatDateTime_(iso, tz);
}

function healthLine_(label, h, tz, extra) {
  var icon = h.ok === null || h.ok === undefined ? '⚪' : h.ok ? '🟢' : '🔴';
  var line = icon + ' <b>' + label + ':</b> ' + (h.lastSuccessAt ? 'آخر نجاح ' + escapeHtml_(ageText_(h.lastSuccessAt, tz)) : 'لم يعمل بعد');
  if (!h.ok && h.lastError) line += '\n   آخر خطأ: ' + escapeHtml_(explainError_(label, h.lastError));
  if (extra) line += '\n   ' + extra;
  return line;
}

function viewStatus_(cfg) {
  var p = props_();
  var tz = cfg.tz;
  var L = ['📡 <b>حالة النظام - ' + APP_NAME + '</b>', ''];
  if (p.getProperty('state.paused') === 'true') L.push('⏸️ <b>المراقبة متوقفة مؤقتًا</b> (شغّل resumeMonitoring للاستئناف).', '');
  var queue = getJson_(GMAIL_KEYS.queue, []).length;
  L.push(healthLine_('Gmail', getHealth_('gmail'), tz, queue ? 'رسائل بانتظار الإرسال: ' + queue : ''));
  var baseline = p.getProperty(DRIVE_KEYS.baselineDone) === 'false' ? 'جارٍ تسجيل الملفات الحالية لأول مرة' : '';
  var dp = Number(p.getProperty(DRIVE_KEYS.pending) || 0);
  L.push(healthLine_('Google Drive', getHealth_('drive'), tz, [baseline, dp ? 'تغييرات بانتظار الإرسال: ' + dp : ''].filter(Boolean).join('، ')));
  L.push(healthLine_('Telegram', getHealth_('telegram'), tz));
  var ai = getJson_('health.ai', null);
  var providerName = cfg.ai.provider === 'openai' ? 'OpenAI' : 'Google Gemini';
  if (!cfg.ai.enabled) L.push('⚪ <b>الذكاء الاصطناعي:</b> معطّل (لا يُرسل أي محتوى لأي مزود)');
  else L.push((ai ? (ai.ok ? '🟢' : '🔴') : '⚪') + ' <b>الذكاء الاصطناعي:</b> ' + providerName +
    (ai ? (ai.ok ? ' يعمل' : ' غير متاح حاليًا (يُستخدم الملخص الاحتياطي)') : ' لم يُستخدم بعد'));
  var lastDigest = p.getProperty('state.digest.lastDay');
  L.push('🗓️ <b>آخر ملخص يومي:</b> ' + escapeHtml_(lastDigest || 'لم يُرسل بعد'));
  if (!cfg.reconcile.enabled) L.push('🔄 <b>المطابقة اليومية:</b> معطّلة');
  else L.push('🔄 <b>المطابقة اليومية:</b> ' + (p.getProperty(RECONCILE_KEYS.driveActive) === 'true' ? 'جارية الآن' :
    'آخرها ' + escapeHtml_(p.getProperty(RECONCILE_KEYS.driveDay) || 'لم تتم بعد')) + ' (يوميًا ' + pad2_(cfg.reconcile.hour) + ':' + pad2_(cfg.reconcile.minute) + ')');
  var c = getJson_('state.counters', {});
  L.push('📨 <b>التسليم:</b> وصل ' + (c['tg.delivered'] || 0) + '، محاولات فاشلة (أُعيدت لاحقًا) ' + (c['tg.failed'] || 0) +
    '، رفضتها Telegram ' + (c['tg.rejected'] || 0) + '، غير مؤكد ' + ((c['telegram.uncertain'] || 0) + (c.uncertainDeliveries || 0)));
  var dl = deliveryState_();
  if (dl.until && Date.now() < dl.until) L.push('⏳ <b>Telegram لا يستجيب:</b> الإشعارات محفوظة وستُرسل بعد ' + escapeHtml_(formatTime_(new Date(dl.until), tz)));
  var unsure = getJson_('ring.tg.uncertain', []).slice(-5).reverse();
  if (unsure.length) L.push('🟡 <b>آخر إشعارات غير مؤكدة الوصول:</b> ' + unsure.map(function (r) { return '/' + r.replace(':', '_'); }).join(' '));
  var errs = errorsLast24h_();
  L.push((errs ? '🟡' : '🟢') + ' <b>أخطاء آخر 24 ساعة:</b> ' + errs);
  L.push('⏱️ <b>التشغيل المجدول:</b> كل ' + cfg.pollMinutes + ' دقائق');
  L.push('', '<i>' + escapeHtml_(formatDateTime_(new Date(), tz)) + '</i>');
  return L.join('\n');
}

function viewToday_(cfg) {
  var tz = cfg.tz;
  var s = loadDay_(tz);
  var L = ['📅 <b>نشاط اليوم</b>', '<i>' + escapeHtml_(formatDate_(new Date(), tz)) + '</i>', ''];
  L.push('📧 رسائل جديدة: <b>' + s.g.total + '</b> (مهمة: ' + s.g.important + '، بمرفقات: ' + s.g.attach + ')');
  L.push('📁 تغييرات Drive: <b>' + s.d.total + '</b> (جديدة: ' + s.d.created + '، معدلة: ' + s.d.modified +
    '، محذوفة: ' + s.d.deleted + '، مشاركة/صلاحيات: ' + s.d.shared + '، أخرى: ' + s.d.other + ')');
  var today = dateKey_(new Date(), tz);
  var recent = getJson_('recent.gmail', []).filter(function (m) { return m.t && dateKey_(m.t, tz) === today; }).reverse();
  if (recent.length) {
    L.push('', '<b>آخر الرسائل اليوم:</b>');
    recent.slice(0, 5).forEach(function (m) {
      L.push('• ' + escapeHtml_(formatTime_(m.t, tz)) + ' - ' + escapeHtml_(truncate_(m.f || m.e || '', 30)) + ': ' + escapeHtml_(truncate_(m.s || '', 60)) +
        (m.id && GMAIL_REF_RE.test(m.id) ? ' /g_' + m.id : ''));
    });
  }
  return fitMessage_(L.join('\n'));
}

function viewGmail_(cfg) {
  var rows = getJson_('recent.gmail', []).slice().reverse();
  if (!rows.length) return '📭 لا توجد رسائل مسجلة بعد.';
  var L = ['📧 <b>آخر رسائل البريد</b>', ''];
  rows.forEach(function (m) {
    L.push((m.i ? '🔴 ' : '') + '<b>' + escapeHtml_(m.s || '(بدون موضوع)') + '</b>');
    L.push('   ' + escapeHtml_(m.f || '') + ' &lt;' + escapeHtml_(m.e || '') + '&gt;');
    L.push('   ' + escapeHtml_(formatDateTime_(m.t, cfg.tz)) + (m.a ? ' · 📎 ' + m.a : '') +
      (m.u && /^https:\/\//.test(m.u) ? ' · <a href="' + escapeHtml_(m.u) + '">فتح</a>' : ''));
    if (m.id && GMAIL_REF_RE.test(m.id)) L.push('   ℹ️ التفاصيل: /g_' + m.id);
  });
  return fitMessage_(L.join('\n'));
}

function viewDrive_(cfg) {
  var rows = getJson_('recent.drive', []).slice().reverse();
  if (!rows.length) return '📂 لا توجد تغييرات Drive مسجلة بعد.';
  var L = ['📁 <b>آخر تغييرات Google Drive</b>', ''];
  rows.forEach(function (e) {
    L.push('<b>' + escapeHtml_(e.n || '') + '</b>');
    L.push('   ' + escapeHtml_(operationLabel_(e.o)) + ' · ' + escapeHtml_(mimeLabel_(e.m)) + (e.p ? ' · ' + escapeHtml_(e.p) : ''));
    L.push('   ' + escapeHtml_(formatDateTime_(e.t, cfg.tz)) +
      (e.u && /^https:\/\//.test(e.u) ? ' · <a href="' + escapeHtml_(e.u) + '">فتح</a>' : ''));
    if (e.r && DRIVE_REF_RE.test(e.r)) L.push('   ℹ️ التفاصيل: /d_' + e.r);
  });
  return fitMessage_(L.join('\n'));
}

function renderReply_(route, cfg) {
  switch (route.action) {
    case 'start': return viewStart_();
    case 'help': return viewHelp_();
    case 'status': return viewStatus_(cfg);
    case 'today': return viewToday_(cfg);
    case 'gmail': return viewGmail_(cfg);
    case 'drive': return viewDrive_(cfg);
    case 'details_gmail':
    case 'details_drive': return renderDetails_(route, cfg);
    case 'unauthorized': return viewUnauthorized_(route);
    default: return '❓ لم أفهم هذا الأمر. اكتب /help لعرض الأوامر المتاحة.';
  }
}

/**
 * Stop the button's loading indicator. With polling the query is usually older than Telegram accepts
 * ("query is too old"), so this is best effort: one attempt, errors ignored.
 */
function answerCallback_(cfg, id, text) {
  if (!id) return;
  var payload = { callback_query_id: id };
  if (text) { payload.text = text; payload.show_alert = false; }
  telegramApi_(cfg, 'answerCallbackQuery', payload, { attempts: 1 });
}

/** Refuse a non-owner at most once per 10 minutes per user (no data is ever shown). */
function shouldAnswerStranger_(userId) {
  var cache = CacheService.getScriptCache();
  var key = 'refused:' + hashKey_(userId || 'unknown');
  if (cache.get(key)) return false;
  cache.put(key, '1', 600);
  return true;
}

/**
 * Read and answer pending commands. The offset is saved after each update so a crash never answers
 * the same command twice.
 */
function telegramPoll_(cfg) {
  var p = props_();
  var offset = Number(p.getProperty('state.tg.offset') || 0);
  var payload = { timeout: 0, limit: 50, allowed_updates: ['message', 'edited_message', 'callback_query'] };
  if (offset) payload.offset = offset;
  var res = telegramApi_(cfg, 'getUpdates', payload);
  if (res.status === 409) {
    // A webhook is set (e.g. from the old n8n version): polling and webhooks are exclusive.
    telegramApi_(cfg, 'deleteWebhook', { drop_pending_updates: false });
    res = telegramApi_(cfg, 'getUpdates', payload);
  }
  if (!res.ok) throw telegramError_({ status: res.status, description: res.body && res.body.description || res.error });
  var updates = (res.body && res.body.result) || [];
  var handled = 0;
  for (var i = 0; i < updates.length; i++) {
    var u = updates[i];
    p.setProperty('state.tg.offset', String(u.update_id + 1));
    var route = routeUpdate_(u, cfg.ownerId);
    if (route.action === 'ignore') continue;
    if (route.callback_id) answerCallback_(cfg, route.callback_id, route.action === 'unauthorized' ? '⛔ غير مصرح.' : '');
    if (route.action === 'ignore_callback') continue;
    if (route.action === 'unauthorized') {
      logWarn_('unauthorized telegram user refused', { user: hashKey_(route.user_id || '') });
      if (!route.callback_id && route.private && shouldAnswerStranger_(route.user_id)) telegramSend_(cfg, route.chat_id, renderReply_(route, cfg));
      continue;
    }
    var reply;
    try {
      reply = renderReply_(route, cfg);
    } catch (e) {
      logError_('command failed', { action: route.action, error: String(e && e.message) });
      reply = '⚠️ تعذر تنفيذ الأمر حاليًا بسبب خطأ داخلي. حاول مرة أخرى بعد قليل.';
    }
    var extra = route.reply_to ? { reply_parameters: { message_id: route.reply_to, allow_sending_without_reply: true } } : undefined;
    telegramSend_(cfg, cfg.ownerId, reply, extra);
    handled++;
  }
  return { updates: updates.length, handled: handled };
}
