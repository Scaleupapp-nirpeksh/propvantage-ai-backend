// File: services/reports/scheduleHelper.js
// Pure scheduling math for report templates. No I/O, no Date.now (caller passes `from`).

const parseTime = (time) => {
  const [h, m] = String(time || '09:00').split(':').map((n) => parseInt(n, 10));
  return { h: Number.isFinite(h) ? h : 9, m: Number.isFinite(m) ? m : 0 };
};

// ─── Time-zone helpers (no dependencies: Intl gives the zone's wall clock) ───

const formatterCache = new Map();
const zoneFormatter = (timeZone) => {
  if (!formatterCache.has(timeZone)) {
    formatterCache.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    }));
  }
  return formatterCache.get(timeZone);
};

/** True when `timeZone` is an IANA name this runtime knows (e.g. 'Asia/Kolkata'). */
export const isValidTimeZone = (timeZone) => {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return false;
  try { zoneFormatter(timeZone); return true; } catch { return false; }
};

/** The wall-clock date and time in `timeZone` at the instant `date`. month is 0-11, weekday 0=Sunday. */
export const zonedParts = (date, timeZone) => {
  const p = {};
  for (const { type, value } of zoneFormatter(timeZone).formatToParts(date)) {
    if (type !== 'literal') p[type] = parseInt(value, 10);
  }
  const hour = p.hour === 24 ? 0 : p.hour;
  return {
    year: p.year, month: p.month - 1, day: p.day, hour, minute: p.minute, second: p.second,
    weekday: new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(),
  };
};

// Milliseconds the zone is ahead of UTC at the instant `date` (+5h30m for Asia/Kolkata).
const zoneOffsetMs = (date, timeZone) => {
  const z = zonedParts(date, timeZone);
  const asUtc = Date.UTC(z.year, z.month, z.day, z.hour, z.minute, z.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
};

/**
 * The instant at which the clock in `timeZone` reads the given date and time.
 * Day/month overflow is normalised (day 35, month 12 → next year). The offset is
 * re-checked at the result so zones with daylight saving come out right; a time
 * skipped by a spring-forward change (02:30 on that night) runs just after the gap.
 */
export const zonedTimeToUtc = (year, month, day, hour, minute, timeZone) => {
  const wall = Date.UTC(year, month, day, hour, minute, 0, 0);
  const first = wall - zoneOffsetMs(new Date(wall), timeZone);
  const second = wall - zoneOffsetMs(new Date(first), timeZone);
  const reads = (ms) => {
    const z = zonedParts(new Date(ms), timeZone);
    return Date.UTC(z.year, z.month, z.day, z.hour, z.minute, 0, 0) === wall;
  };
  if (reads(second)) return new Date(second);
  if (reads(first)) return new Date(first);
  return new Date(Math.max(first, second));
};

const computeNextRunInZone = (schedule, from, timeZone, h, m) => {
  const now = zonedParts(from, timeZone);
  const at = (year, month, day) => zonedTimeToUtc(year, month, day, h, m, timeZone);

  if (schedule.frequency === 'weekly') {
    const target = ((schedule.dayOfWeek ?? 1) % 7 + 7) % 7;
    const delta = (target - now.weekday + 7) % 7;
    let next = at(now.year, now.month, now.day + delta);
    if (next <= from) next = at(now.year, now.month, now.day + delta + 7);
    return next;
  }

  if (schedule.frequency === 'monthly') {
    const day = Math.min(Math.max(schedule.dayOfMonth ?? 1, 1), 28);
    let next = at(now.year, now.month, day);
    if (next <= from) next = at(now.year, now.month + 1, day);
    return next;
  }

  if (schedule.frequency === 'quarterly') {
    const nextQuarterStartMonth = (Math.floor(now.month / 3) + 1) * 3; // 12 rolls into next year
    return at(now.year, nextQuarterStartMonth, 1);
  }

  return null;
};

/**
 * Compute the next run timestamp for a schedule, strictly after `from`.
 * The day and time are read in `schedule.timezone` (IANA name) when it is set
 * and valid — "Monday 09:00 Asia/Kolkata" is 03:30 UTC. With no (or an unknown)
 * zone the server's own clock is used, as before.
 * @param {{ frequency, dayOfWeek?, dayOfMonth?, time?, timezone? }} schedule
 * @param {Date} from
 * @returns {Date|null}
 */
export const computeNextRunAt = (schedule = {}, from = new Date(0)) => {
  const { frequency } = schedule;
  const { h, m } = parseTime(schedule.time);

  if (isValidTimeZone(schedule.timezone)) {
    return computeNextRunInZone(schedule, from, schedule.timezone, h, m);
  }

  if (frequency === 'weekly') {
    const target = ((schedule.dayOfWeek ?? 1) % 7 + 7) % 7;
    const next = new Date(from.getFullYear(), from.getMonth(), from.getDate(), h, m, 0, 0);
    let delta = (target - next.getDay() + 7) % 7;
    if (delta === 0 && next <= from) delta = 7;
    next.setDate(next.getDate() + delta);
    return next;
  }

  if (frequency === 'monthly') {
    const day = Math.min(Math.max(schedule.dayOfMonth ?? 1, 1), 28);
    let next = new Date(from.getFullYear(), from.getMonth(), day, h, m, 0, 0);
    if (next <= from) next = new Date(from.getFullYear(), from.getMonth() + 1, day, h, m, 0, 0);
    return next;
  }

  if (frequency === 'quarterly') {
    const q = Math.floor(from.getMonth() / 3);     // 0..3
    let startMonth = (q + 1) * 3;                   // first month of next quarter
    let year = from.getFullYear();
    if (startMonth > 11) { startMonth = 0; year += 1; }
    return new Date(year, startMonth, 1, h, m, 0, 0);
  }

  return null;
};
