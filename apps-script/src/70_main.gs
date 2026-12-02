/**
 * Entry points. Functions WITHOUT a trailing underscore appear in the Apps Script editor's "Run" menu:
 *   setup()                  validate settings, initialize cursors (no old mail is sent), install the trigger
 *   tick()                   the scheduled run (installed by setup; do not schedule it yourself)
 *   getMyTelegramId()        show the Telegram user ids that recently wrote to the bot
 *   runIntegrationTests()    real checks against Gmail, Drive, Telegram and the selected AI provider
 *   showStatus()             print the /status text in the execution log
 *   pauseMonitoring() / resumeMonitoring()
 *   skipBacklogAndResumeFromNow()   start again from now (discards anything not yet notified)
 *   sendDailyDigestPreview() send a preview of the digest without affecting the real one
 *   uninstall()              remove the trigger (settings and state are kept)
 */

var TICK_HANDLER = 'tick';

function installTrigger_(minutes) {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === TICK_HANDLER) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger(TICK_HANDLER).timeBased().everyMinutes(minutes).create();
}

function hasTickTrigger_() {
  return ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === TICK_HANDLER; });
}

/**
 * First-time setup (safe to run again: existing cursors are kept, so nothing is re-sent).
 */
function setup() {
  var cfg = getConfig_();
  var problems = validateConfig_(cfg);
  if (problems.length) {
    var msg = 'الإعداد غير مكتمل:\n- ' + problems.join('\n- ');
    console.error(msg);
    throw new Error(msg);
  }
  var result = withLock_(function () {
    startRun_();
    var me = telegramApi_(cfg, 'getMe', {});
    if (!me.ok) throw new Error('رمز بوت Telegram غير صالح أو لا يمكن الوصول إلى Telegram (HTTP ' + me.status + ').');
    telegramApi_(cfg, 'deleteWebhook', { drop_pending_updates: false });
    telegramApi_(cfg, 'setMyCommands', { commands: [
      { command: 'start', description: 'الترحيب والتعريف بالنظام' },
      { command: 'status', description: 'حالة النظام' },
      { command: 'today', description: 'نشاط اليوم' },
      { command: 'gmail', description: 'آخر رسائل البريد' },
      { command: 'drive', description: 'آخر تغييرات Drive' },
      { command: 'help', description: 'المساعدة' },
    ] });

    var p = props_();
    var steps = [];
    if (!p.getProperty(GMAIL_KEYS.cursor)) { gmailInit_(); steps.push('Gmail: بدأت المتابعة من الآن (لن تُرسل الرسائل القديمة).'); }
    else steps.push('Gmail: المتابعة مهيأة مسبقًا، تم الإبقاء على نقطة المتابعة.');
    if (!p.getProperty(DRIVE_KEYS.tokenHint)) { driveInit_(); steps.push('Drive: بدأت المتابعة من الآن، ويجري تسجيل الملفات الحالية بصمت.'); }
    else steps.push('Drive: المتابعة مهيأة مسبقًا، تم الإبقاء على نقطة المتابعة.');
    if (!p.getProperty('state.digest.lastDay')) {
      p.setProperty('state.digest.lastDay', digestDue_(new Date(), null, cfg).targetDay);
      setJson_('stats.digest', freshDigest_());
    }
    installTrigger_(cfg.pollMinutes);
    steps.push('تم إنشاء التشغيل المجدول كل ' + cfg.pollMinutes + ' دقائق.');
    var aiLine = cfg.ai.enabled
      ? 'الذكاء الاصطناعي: مفعّل (' + (cfg.ai.provider === 'openai' ? 'OpenAI' : 'Google Gemini') + ').'
      : 'الذكاء الاصطناعي: معطّل، لن يُرسل أي محتوى لأي مزود.';
    steps.push(aiLine);
    var welcome = '✅ <b>تم إعداد ' + APP_NAME + ' بنجاح</b>\n\n' + steps.map(function (s) { return '• ' + escapeHtml_(s); }).join('\n') +
      '\n\nاكتب /status في أي وقت لمعرفة الحالة.';
    var sent = telegramSend_(cfg, cfg.ownerId, welcome);
    if (!sent.ok) steps.push('تحذير: تعذر إرسال رسالة الترحيب. أرسل /start للبوت من حسابك ثم شغّل setup مرة أخرى.');
    return steps;
  }, 30000);
  if (result === 'busy') throw new Error('تشغيل آخر قيد التنفيذ. انتظر دقيقة ثم أعد المحاولة.');
  console.log('الإعداد اكتمل:\n- ' + result.join('\n- '));
  return result;
}

/** One step of the tick, isolated so that one failing component does not stop the others. */
function runStep_(component, fn, report) {
  if (!hasTime_(20000)) { report[component] = 'skipped_no_time'; return; }
  try {
    report[component] = fn();
    recordSuccess_(component);
  } catch (e) {
    if (e instanceof QuotaError) throw e;
    var comp = e.component === 'telegram' ? 'telegram' : component;
    recordFailure_(comp, e);
    if (comp !== component) recordFailure_(component, e);
    report[component] = 'error';
  }
}

/** Scheduled run. Installed by setup(); runs every POLL_INTERVAL_MINUTES. */
function tick() {
  var report = {};
  var outcome = withLock_(function () {
    startRun_();
    var cfg = getConfig_();
    if (!cfg.botToken || !cfg.ownerId) {
      logError_('tick skipped: TELEGRAM_BOT_TOKEN / TELEGRAM_OWNER_ID missing');
      return 'not_configured';
    }
    try {
      runStep_('telegram', function () { return telegramPoll_(cfg); }, report);
      if (props_().getProperty('state.paused') === 'true') return 'paused';
      runStep_('gmail', function () { return gmailTick_(cfg); }, report);
      runStep_('drive', function () { return driveTick_(cfg); }, report);
      runStep_('digest', function () { return digestTick_(cfg); }, report);
    } catch (e) {
      if (!(e instanceof QuotaError)) throw e;
      recordFailure_('system', e);
      report.quota = 'exhausted';
    } finally {
      try { report.details = flushDetails_(); } catch (e3) { report.details = 'not_saved'; }
      try { report.ledger = flushLedger_(); } catch (e4) { report.ledger = 'not_saved'; }
    }
    return 'ok';
  }, 1000);
  logInfo_('tick finished', { outcome: outcome, report: report });
  return report;
}

/** Print the Telegram user ids that recently messaged the bot (to fill TELEGRAM_OWNER_ID). */
function getMyTelegramId() {
  var cfg = getConfig_();
  if (!cfg.botToken) throw new Error('أدخل TELEGRAM_BOT_TOKEN في Script Properties أولًا.');
  telegramApi_(cfg, 'deleteWebhook', { drop_pending_updates: false });
  var res = telegramApi_(cfg, 'getUpdates', { timeout: 0, limit: 100 });
  if (!res.ok) throw new Error('تعذر قراءة الرسائل من Telegram (HTTP ' + res.status + ').');
  var users = {};
  ((res.body && res.body.result) || []).forEach(function (u) {
    var m = u.message || u.edited_message;
    if (m && m.from && m.chat && m.chat.type === 'private') users[m.from.id] = (m.from.first_name || '') + (m.from.username ? ' @' + m.from.username : '');
  });
  var ids = Object.keys(users);
  if (!ids.length) console.log('لا توجد رسائل حديثة. أرسل /start للبوت من حسابك في Telegram ثم شغّل هذه الدالة مرة أخرى.');
  ids.forEach(function (id) { console.log('Telegram user id: ' + id + '  (' + users[id] + ')'); });
  return ids;
}

function showStatus() {
  var text = htmlToPlain_(viewStatus_(getConfig_()));
  console.log(text);
  return text;
}

function pauseMonitoring() {
  props_().setProperty('state.paused', 'true');
  console.log('تم إيقاف المراقبة مؤقتًا. أوامر Telegram ما زالت تعمل. للاستئناف شغّل resumeMonitoring.');
}

/** Resume and catch up on everything that happened while paused (no duplicates). */
function resumeMonitoring() {
  props_().deleteProperty('state.paused');
  if (!hasTickTrigger_()) installTrigger_(getConfig_().pollMinutes);
  console.log('تم استئناف المراقبة. سيُرسل ما فات منذ الإيقاف في التشغيلات القادمة.');
}

/** Resume from NOW: discard the backlog (useful after a long pause). */
function skipBacklogAndResumeFromNow() {
  withLock_(function () {
    startRun_();
    var map = {};
    map[GMAIL_KEYS.queue] = [];
    map[GMAIL_KEYS.overflow] = null;
    map['state.paused'] = null;
    commit_(map);
    gmailInit_();
    var state = loadDriveState_();
    if (state) {
      var token = withRetry_(function () { return Drive.Changes.getStartPageToken({ supportsAllDrives: false }); }, 'drive.startPageToken');
      state.token = String(token.startPageToken);
      state.pending = [];
      state.rec = null;
      state.recDay = dateKey_(new Date(), getConfig_().tz);
      saveDriveState_(state);
    } else {
      driveInit_();
    }
  }, 30000);
  if (!hasTickTrigger_()) installTrigger_(getConfig_().pollMinutes);
  console.log('بدأت المتابعة من الآن، وتم تجاهل ما لم يُرسل بعد.');
}

function sendDailyDigestPreview() {
  var cfg = getConfig_();
  var html = '🧪 <b>معاينة (ليست الملخص الرسمي)</b>\n\n' + formatDigest_(loadDigest_(), dateKey_(new Date(), cfg.tz), false, cfg);
  var r = telegramSend_(cfg, cfg.ownerId, html);
  console.log(r.ok ? 'تم إرسال المعاينة.' : 'تعذر الإرسال: HTTP ' + r.status);
}

/** Remove the scheduled trigger. Settings, cursors and state are kept, so setup() resumes later. */
function uninstall() {
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === TICK_HANDLER) { ScriptApp.deleteTrigger(t); n++; }
  });
  console.log('تم حذف ' + n + ' من التشغيلات المجدولة. الإعدادات والحالة محفوظة.');
}
