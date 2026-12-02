/**
 * REAL integration tests. They call the real Gmail, Drive, Telegram and (if enabled) AI APIs with your
 * credentials, so they only run when you start them from the Apps Script editor after setup.
 * They do not change cursors or queues, never send email content anywhere (the AI test uses a
 * synthetic email), and log only PASS/FAIL/SKIP lines.
 */

function runIntegrationTests() {
  startRun_();
  var cfg = getConfig_();
  var results = [];
  function check(name, fn) {
    try {
      var detail = fn();
      if (detail === 'SKIP' || (detail && detail.skip)) results.push({ name: name, status: 'SKIP', detail: detail.skip || '' });
      else results.push({ name: name, status: 'PASS', detail: detail || '' });
    } catch (e) {
      results.push({ name: name, status: 'FAIL', detail: truncate_(redact_(e && e.message ? e.message : String(e)), 200) });
    }
  }
  function assert(cond, msg) { if (!cond) throw new Error(msg); }

  check('config', function () {
    var problems = validateConfig_(cfg);
    assert(!problems.length, problems.join(' | '));
    return 'AI ' + (cfg.ai.enabled ? 'enabled (' + cfg.ai.provider + ')' : 'disabled');
  });
  check('telegram.getMe', function () {
    var r = telegramApi_(cfg, 'getMe', {});
    assert(r.ok, 'HTTP ' + r.status);
    return '@' + r.body.result.username;
  });
  check('telegram.sendMessage', function () {
    var r = telegramSend_(cfg, cfg.ownerId, '🧪 <b>اختبار تكامل</b>: هذه رسالة اختبار من runIntegrationTests.');
    assert(r.ok, 'HTTP ' + r.status + ' ' + (r.description || ''));
    return 'delivered';
  });
  check('telegram.polling (no webhook)', function () {
    var r = telegramApi_(cfg, 'getWebhookInfo', {});
    assert(r.ok, 'HTTP ' + r.status);
    assert(!r.body.result.url, 'a webhook is set; run setup() to remove it');
    return 'ok';
  });
  check('gmail.profile + history', function () {
    var prof = Gmail.Users.getProfile('me');
    assert(prof.historyId, 'no historyId');
    var h = Gmail.Users.History.list('me', { startHistoryId: String(prof.historyId), historyTypes: ['messageAdded'], maxResults: 1 });
    assert(h, 'no history response');
    return 'messagesTotal=' + prof.messagesTotal;
  });
  check('gmail.parse latest message (not sent anywhere)', function () {
    var list = Gmail.Users.Messages.list('me', { maxResults: 1, q: '-in:sent -in:drafts' });
    if (!(list.messages || []).length) return { skip: 'mailbox empty' };
    var parsed = parseMessage_(Gmail.Users.Messages.get('me', list.messages[0].id, { format: 'full' }), {});
    assert(parsed.messageId, 'parse failed');
    return 'format=' + parsed.bodyFormat + ', attachments=' + parsed.attachmentCount;
  });
  check('drive.changes', function () {
    var t = Drive.Changes.getStartPageToken({ supportsAllDrives: false });
    assert(t.startPageToken, 'no startPageToken');
    Drive.Changes.list(String(t.startPageToken), Object.assign({ pageSize: 1, fields: 'newStartPageToken,changes(fileId)' }, CHANGE_LIST_ARGS));
    var root = Drive.Files.get('root', { fields: 'id' });
    assert(root.id, 'no root id');
    return 'ok';
  });
  check('drive.appDataFolder read/write/delete', function () {
    var blob = Utilities.newBlob(JSON.stringify({ v: 1, probe: true }), 'application/json', 'aswan-probe.json');
    var f = Drive.Files.create({ name: 'aswan-probe.json', parents: ['appDataFolder'] }, blob, { fields: 'id' });
    try {
      var r = fetchJson_('https://www.googleapis.com/drive/v3/files/' + f.id + '?alt=media', {
        method: 'get', headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      });
      assert(r.ok && r.body && r.body.probe === true, 'read back failed (HTTP ' + r.status + ')');
    } finally {
      Drive.Files.remove(f.id);
    }
    return 'ok';
  });
  check('drive.state file', function () {
    var s = loadDriveState_();
    if (!s) return { skip: 'not initialized yet (run setup)' };
    return 'files=' + Object.keys(s.snap || {}).length + ', baselineDone=' + s.baselineDone;
  });
  check('ai.selected provider only', function () {
    if (!cfg.ai.enabled) return { skip: 'AI_ENABLED is not true: nothing is sent to any provider' };
    var synthetic = {
      senderName: 'Test', senderEmail: 'test@example.com', subject: 'Contract approval', hasSubject: true,
      receivedAt: new Date().toISOString(), attachmentNames: [],
      body: 'Hello, please review and approve the attached contract before Thursday 10 December. Thanks.',
      snippet: 'Hello, please review and approve the contract',
    };
    var s = summarizeEmail_(synthetic, cfg);
    assert(s.source === 'ai', 'provider ' + cfg.ai.provider + ' failed: ' + (s.ai_error || 'unknown'));
    return cfg.ai.provider + ' ok, actions=' + s.required_actions.length;
  });
  check('trigger installed', function () {
    assert(hasTickTrigger_(), 'no tick trigger: run setup()');
    return 'ok';
  });

  var lines = results.map(function (r) { return r.status + '  ' + r.name + (r.detail ? '  (' + r.detail + ')' : ''); });
  console.log('Integration test results\n' + lines.join('\n'));
  var failed = results.filter(function (r) { return r.status === 'FAIL'; }).length;
  safeNotifyOwner_('🧪 <b>نتائج اختبارات التكامل</b>\n\n<pre>' + escapeHtml_(lines.join('\n')) + '</pre>\n' +
    (failed ? '❌ فشل ' + failed + ' اختبار.' : '✅ لا توجد اختبارات فاشلة.'));
  return results;
}
