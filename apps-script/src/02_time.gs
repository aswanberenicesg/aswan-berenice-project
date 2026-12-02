/**
 * Date/time helpers. All wall-clock logic uses Utilities.formatDate with the configured
 * timezone (default Africa/Cairo, including Egypt's daylight saving time). Arabic names, Latin digits.
 */

var AR_DAYS = { 1: 'الاثنين', 2: 'الثلاثاء', 3: 'الأربعاء', 4: 'الخميس', 5: 'الجمعة', 6: 'السبت', 7: 'الأحد' };
var AR_MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

function toDate_(value) {
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    var n = Number(value);
    return new Date(n < 1e11 ? n * 1000 : n);
  }
  var d = new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

/** Wall-clock parts {year, month, day, hour, minute, weekday(1=Mon..7=Sun)} in tz. */
function zonedParts_(value, tz) {
  var d = toDate_(value) || new Date();
  // 'EEE' (English short day name) is used rather than 'u' for the broadest SimpleDateFormat support.
  var s = Utilities.formatDate(d, tz || 'Africa/Cairo', 'yyyy|M|d|H|m|EEE');
  var p = s.split('|');
  var wd = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p[5]] || 1;
  return { year: Number(p[0]), month: Number(p[1]), day: Number(p[2]), hour: Number(p[3]), minute: Number(p[4]), weekday: wd };
}

/** 'YYYY-MM-DD' of the date in tz. */
function dateKey_(value, tz) {
  var d = toDate_(value) || new Date();
  return Utilities.formatDate(d, tz || 'Africa/Cairo', 'yyyy-MM-dd');
}

function pad2_(n) {
  return n < 10 ? '0' + n : String(n);
}

function formatTime_(value, tz) {
  var d = toDate_(value);
  if (!d) return '';
  var p = zonedParts_(d, tz);
  var h = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return h + ':' + pad2_(p.minute) + ' ' + (p.hour < 12 ? 'ص' : 'م');
}

/** e.g. "الثلاثاء، 1 ديسمبر 2026" */
function formatDate_(value, tz) {
  var d = toDate_(value);
  if (!d) return 'غير معروف';
  var p = zonedParts_(d, tz);
  return AR_DAYS[p.weekday] + '، ' + p.day + ' ' + AR_MONTHS[p.month - 1] + ' ' + p.year;
}

/** e.g. "الثلاثاء، 1 ديسمبر 2026، 9:05 م" */
function formatDateTime_(value, tz) {
  var d = toDate_(value);
  if (!d) return 'غير معروف';
  return formatDate_(d, tz) + '، ' + formatTime_(d, tz);
}

/** The previous calendar day of a 'YYYY-MM-DD' key. */
function previousDayKey_(key) {
  var p = key.split('-').map(Number);
  var d = new Date(Date.UTC(p[0], p[1] - 1, p[2]) - 86400000);
  return d.getUTCFullYear() + '-' + pad2_(d.getUTCMonth() + 1) + '-' + pad2_(d.getUTCDate());
}

/**
 * Which day's digest should exist by now? After the configured local time it is today,
 * before it, yesterday. A digest is due when the last sent day is older than that.
 * @return {{targetDay: string, due: boolean, late: boolean}}
 */
function digestDue_(now, lastSentDay, cfg) {
  var tz = cfg.tz;
  var p = zonedParts_(now, tz);
  var today = dateKey_(now, tz);
  var minutesNow = p.hour * 60 + p.minute;
  var minutesDue = cfg.digestHour * 60 + cfg.digestMinute;
  var passed = minutesNow >= minutesDue;
  var targetDay = passed ? today : previousDayKey_(today);
  var due = !lastSentDay || lastSentDay < targetDay;
  // More than an hour after the scheduled time (or a day that was missed entirely) counts as late.
  var late = due && (!passed || minutesNow - minutesDue > 60);
  return { targetDay: targetDay, due: due, late: late };
}
