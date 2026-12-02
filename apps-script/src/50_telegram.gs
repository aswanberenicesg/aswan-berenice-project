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
  var payload = Object.assign({
    chat_id: String(chatId),
    text: html,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  }, extra || {});
  var res = telegramApi_(cfg, 'sendMessage', payload);
  if (!res.ok && res.status === 400 && /can't parse entities|unsupported start tag|can't find end/i.test(res.text)) {
    // Formatting problem: retry once as plain text so the notification still arrives.
    delete payload.parse_mode;
    payload.text = htmlToPlain_(html);
    res = telegramApi_(cfg, 'sendMessage', payload);
  }
  var description = res.body && res.body.description ? truncate_(redact_(res.body.description), 200) : (res.error || '');
  if (res.ok) return { ok: true, status: res.status, messageId: res.body && res.body.result && res.body.result.message_id };
  var fatal = res.status === 401 || res.status === 403 || (res.status === 400 && /chat not found|user not found|bot was blocked/i.test(description));
  var drop = res.status === 400 && !fatal;
  return { ok: false, drop: drop, fatal: fatal, status: res.status, description: description };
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
  var msg = u.message || u.edited_message || null;
  if (!msg) return { action: 'ignore' };
  var from = msg.from || {};
  var chat = msg.chat || {};
  var userId = from.id != null ? String(from.id) : '';
  var chatId = chat.id != null ? String(chat.id) : userId;
  var base = { chat_id: chatId, user_id: userId };
  var owner = ownerId == null ? '' : String(ownerId).trim();
  var authorized = owner !== '' && userId === owner && chat.type === 'private' && chatId === owner && !from.is_bot;
  var text = String(msg.text || '').trim();
  if (!authorized) {
    return Object.assign(base, { action: 'unauthorized', owner_configured: owner !== '', is_start: /^\/start\b/.test(text), private: chat.type === 'private' });
  }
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
    'ℹ️ تُقرأ الأوامر عند كل تشغيل مجدول، لذلك قد يتأخر الرد حتى عدة دقائق.',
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
      L.push('• ' + escapeHtml_(formatTime_(m.t, tz)) + ' - ' + escapeHtml_(truncate_(m.f || m.e || '', 30)) + ': ' + escapeHtml_(truncate_(m.s || '', 60)));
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
    case 'unauthorized': return viewUnauthorized_(route);
    default: return '❓ لم أفهم هذا الأمر. اكتب /help لعرض الأوامر المتاحة.';
  }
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
  var payload = { timeout: 0, limit: 50, allowed_updates: ['message', 'edited_message'] };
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
    if (route.action === 'unauthorized') {
      logWarn_('unauthorized telegram user refused', { user: hashKey_(route.user_id || '') });
      if (route.private && shouldAnswerStranger_(route.user_id)) telegramSend_(cfg, route.chat_id, renderReply_(route, cfg));
      continue;
    }
    var reply;
    try {
      reply = renderReply_(route, cfg);
    } catch (e) {
      logError_('command failed', { action: route.action, error: String(e && e.message) });
      reply = '⚠️ تعذر تنفيذ الأمر حاليًا بسبب خطأ داخلي. حاول مرة أخرى بعد قليل.';
    }
    telegramSend_(cfg, cfg.ownerId, reply);
    handled++;
  }
  return { updates: updates.length, handled: handled };
}
