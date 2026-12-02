'use strict';
/** Date/time helpers. Default timezone Africa/Cairo, Arabic month/day names, Latin digits. */

const DEFAULT_TZ = 'Africa/Cairo';
const AR_LOCALE = 'ar-EG-u-nu-latn';

function toDate(value) {
  if (value instanceof Date) return value;
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const n = Number(value);
    // Gmail internalDate is epoch milliseconds; treat 10-digit values as seconds.
    return new Date(n < 1e11 ? n * 1000 : n);
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** e.g. "الثلاثاء، 1 ديسمبر 2026، 9:05 م" */
function formatDateTime(value, tz) {
  const d = toDate(value);
  if (!d) return 'غير معروف';
  return new Intl.DateTimeFormat(AR_LOCALE, {
    timeZone: tz || DEFAULT_TZ,
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(d);
}

function formatDate(value, tz) {
  const d = toDate(value);
  if (!d) return 'غير معروف';
  return new Intl.DateTimeFormat(AR_LOCALE, {
    timeZone: tz || DEFAULT_TZ, year: 'numeric', month: 'long', day: 'numeric',
  }).format(d);
}

function formatTime(value, tz) {
  const d = toDate(value);
  if (!d) return '';
  return new Intl.DateTimeFormat(AR_LOCALE, {
    timeZone: tz || DEFAULT_TZ, hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(d);
}

/** Wall-clock parts in the given timezone. */
function zonedParts(value, tz) {
  const d = toDate(value) || new Date();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz || DEFAULT_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute') };
}

/** 'YYYY-MM-DD' of the date in the given timezone. */
function dateKey(value, tz) {
  const p = zonedParts(value, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

module.exports = { DEFAULT_TZ, toDate, formatDateTime, formatDate, formatTime, zonedParts, dateKey };
