'use strict';
/**
 * Timezone handling without a date library.
 *
 * Rule in this codebase: the database stores instants in UTC, and the clinic's
 * schedule is expressed as (local date, minute-of-day). Converting between them
 * has to survive DST transitions — a naive `new Date(date + 'T' + time)` on a
 * server running in UTC silently books everyone an hour off twice a year.
 */
const config = require('../config');
const TZ = config.clinic.timezone;

const pad = (n, w = 2) => String(n).padStart(w, '0');

const partsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  hour12: false,
});

const labelFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  weekday: 'short', day: '2-digit', month: 'short',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

const weekdayFormatter = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' });
const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localParts(date) {
  const out = {};
  for (const p of partsFormatter.formatToParts(date)) {
    if (p.type !== 'literal') out[p.type] = p.value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour === '24' ? '00' : out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
  };
}

/** Offset of the clinic timezone, in minutes, at a given instant. */
function offsetMinutesAt(date) {
  const p = localParts(date);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

/**
 * (clinic-local date, minute-of-day) -> Date (UTC instant).
 * Two-pass fixed point: guess with a first offset, then re-read the offset at the
 * guessed instant. Handles the spring-forward gap and the autumn overlap.
 */
function localToUtc(dateStr, minuteOfDay) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const hour = Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;
  const naive = Date.UTC(y, m - 1, d, hour, minute, 0, 0);
  let guess = new Date(naive - offsetMinutesAt(new Date(naive)) * 60000);
  const refined = new Date(naive - offsetMinutesAt(guess) * 60000);
  if (refined.getTime() !== guess.getTime()) guess = refined;
  return guess;
}

/** Date -> { date: 'YYYY-MM-DD', minute: 0..1439 } in clinic-local terms. */
function utcToLocal(date) {
  const p = localParts(date);
  return {
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`,
    minute: p.hour * 60 + p.minute,
  };
}

function localDateOf(date) {
  return utcToLocal(date).date;
}

function weekdayOfLocalDate(dateStr) {
  const noon = localToUtc(dateStr, 12 * 60); // noon avoids DST edge weirdness
  return WEEKDAY_INDEX[weekdayFormatter.format(noon)];
}

/** "Tue 14 Mar, 09:30" in clinic time — the only format shown to humans. */
function humanLabel(iso) {
  const d = iso instanceof Date ? iso : new Date(iso);
  return labelFormatter.format(d).replace(/,? (\d{2}:\d{2})$/, ', $1');
}

function minutesToHHMM(minute) {
  return `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
}

function hhmmToMinutes(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (h > 23 || mm > 59) return null;
  return h * 60 + mm;
}

function addDaysLocal(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

function isValidLocalDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

const nowIso = () => new Date().toISOString();
const isoPlusSeconds = (seconds, from = Date.now()) => new Date(from + seconds * 1000).toISOString();
const todayLocal = () => localDateOf(new Date());

module.exports = {
  TZ,
  localToUtc,
  utcToLocal,
  localDateOf,
  weekdayOfLocalDate,
  humanLabel,
  minutesToHHMM,
  hhmmToMinutes,
  addDaysLocal,
  isValidLocalDate,
  offsetMinutesAt,
  nowIso,
  isoPlusSeconds,
  todayLocal,
};
