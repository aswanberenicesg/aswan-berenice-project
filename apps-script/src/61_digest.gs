/**
 * Daily digest at DAILY_DIGEST_HOUR:DAILY_DIGEST_MINUTE (default 21:00 Africa/Cairo).
 * Checked on every trigger run, so it is sent by the first run after the scheduled time (normally within
 * POLL_INTERVAL_MINUTES, but Apps Script does not guarantee exact trigger times). A digest that was
 * missed entirely (e.g. triggers paused) is sent late, marked as late. At most one digest per day:
 * state.digest.lastDay plus the in-flight marker prevent a second one even after a crash.
 */

function formatDigest_(dg, targetDay, late, cfg) {
  var tz = cfg.tz;
  var L = [];
  L.push('📊 <b>الملخص اليومي</b> - ' + APP_NAME);
  L.push('<i>' + escapeHtml_(formatDate_(targetDay + 'T12:00:00Z', 'UTC')) + '</i>' + (late ? ' ⏳ <i>(أُرسل متأخرًا)</i>' : ''));
  L.push('<i>الفترة منذ: ' + escapeHtml_(formatDateTime_(dg.since, tz)) + '</i>');
  L.push('');
  L.push('📧 <b>Gmail:</b> رسائل جديدة ' + dg.g.total + ' (مهمة: ' + dg.g.important + '، بمرفقات: ' + dg.g.attach + ')');
  L.push('📁 <b>Google Drive:</b> تغييرات ' + dg.d.total + ' (جديدة: ' + dg.d.created + '، معدلة: ' + dg.d.modified +
    '، محذوفة: ' + dg.d.deleted + '، مشاركة/صلاحيات: ' + dg.d.shared + '، أخرى: ' + dg.d.other + ')');
  if ((dg.top || []).length) {
    L.push('', '⭐ <b>أهم الرسائل:</b>');
    dg.top.slice(0, 6).forEach(function (m) {
      L.push('• ' + (m.i ? '🔴 ' : '') + escapeHtml_(m.f || '') + ': ' + escapeHtml_(m.s || ''));
    });
  }
  L.push('', '📝 <b>الإجراءات المطلوبة:</b>');
  if ((dg.actions || []).length) dg.actions.slice(0, 8).forEach(function (a, i) { L.push((i + 1) + '. ' + escapeHtml_(a)); });
  else L.push(cfg.ai.enabled ? 'لا توجد إجراءات مستخرجة.' : 'لا توجد إجراءات مستخرجة (الاستخراج محلي لأن الذكاء الاصطناعي معطّل).');
  L.push('', '⏰ <b>المواعيد النهائية:</b>');
  if ((dg.deadlines || []).length) dg.deadlines.slice(0, 8).forEach(function (x) { L.push('• ' + escapeHtml_(x.d) + (x.t ? ': ' + escapeHtml_(x.t) : '')); });
  else L.push('لا توجد مواعيد نهائية مذكورة.');
  if ((dg.driveTop || []).length) {
    L.push('', '📌 <b>أبرز أحداث Drive:</b>');
    dg.driveTop.slice(0, 6).forEach(function (e) { L.push('• ' + escapeHtml_(operationLabel_(e.o)) + ': ' + escapeHtml_(e.n)); });
  }
  if (dg.aiFail) L.push('', '⚠️ تعذر التلخيص بالذكاء الاصطناعي لـ ' + dg.aiFail + ' رسالة (استُخدم الملخص الاحتياطي).');
  if (!dg.g.total && !dg.d.total) L.push('', '✨ لا توجد أحداث جديدة في هذه الفترة.');
  return fitMessage_(L.join('\n'));
}

/** Send the digest if due. Returns 'sent' | 'not_due' | 'recovered'. */
function digestTick_(cfg, now) {
  var p = props_();
  var t = now || new Date();
  var last = p.getProperty('state.digest.lastDay');
  var d = digestDue_(t, last, cfg);
  if (!d.due) return 'not_due';
  var key = 'digest:' + d.targetDay;
  var finish = {};
  finish['state.digest.lastDay'] = d.targetDay;
  finish['stats.digest'] = freshDigest_(t.toISOString());
  finish[inflightKey_('digest')] = null;
  if (p.getProperty(inflightKey_('digest')) === key) {
    // A previous run may have sent it and died before recording: never send twice.
    commit_(finish);
    bumpCounter_('uncertainDeliveries');
    return 'recovered';
  }
  if (deliveryPaused_()) return 'deferred';
  var html = formatDigest_(loadDigest_(), d.targetDay, d.late, cfg);
  markInflight_('digest', key);
  var res = telegramSend_(cfg, cfg.ownerId, html);
  if (!res.ok && !res.drop) {
    p.deleteProperty(inflightKey_('digest'));
    throw telegramError_(res);
  }
  commit_(finish);
  return 'sent';
}
