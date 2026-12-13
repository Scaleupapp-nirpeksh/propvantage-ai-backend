// File: services/calendar/ics.js
// Description: Pure iCalendar (RFC 5545) writer for the "PropVantage diary in
// your own calendar" feature. No database, no clock reads unless passed in.
//
// Every time is written in India time (TZID=Asia/Kolkata) with a matching
// VTIMEZONE block, so Google Calendar, Outlook and the iPhone all place events
// at the same wall-clock time. India has no daylight saving, so one STANDARD
// rule at +05:30 is the whole zone.

export const IST_TZID = 'Asia/Kolkata';
const IST_OFFSET_MS = 330 * 60 * 1000; // +05:30
export const UID_DOMAIN = 'prop-vantage.com';
export const PRODID = '-//PropVantage//Diary 1.0//EN';
const CRLF = '\r\n';
const SEQUENCE_EPOCH = Date.UTC(2024, 0, 1);

const pad = (n, w = 2) => String(n).padStart(w, '0');

const toDate = (v) => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (v == null || v === '') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** The wall-clock parts of a moment, in India time. */
export const istParts = (value) => {
  const d = toDate(value);
  if (!d) return null;
  const s = new Date(d.getTime() + IST_OFFSET_MS);
  return {
    year: s.getUTCFullYear(),
    month: s.getUTCMonth() + 1,
    day: s.getUTCDate(),
    hour: s.getUTCHours(),
    minute: s.getUTCMinutes(),
    second: s.getUTCSeconds(),
  };
};

/** 'YYYY-MM-DD' of a moment, in India time. */
export const istDay = (value) => {
  const p = istParts(value);
  return p ? `${p.year}-${pad(p.month)}-${pad(p.day)}` : null;
};

/** The day after an India-time 'YYYY-MM-DD' (all-day events end the next day). */
export const nextDay = (day) => {
  const [y, m, d] = String(day).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
};

/** Midnight India time at the start of an India-time 'YYYY-MM-DD', as a Date. */
export const istMidnight = (day) => new Date(`${day}T00:00:00+05:30`);

/** True when a moment sits exactly on midnight in India (a date with no time picked). */
export const isIstMidnight = (value) => {
  const p = istParts(value);
  return !!p && p.hour === 0 && p.minute === 0 && p.second === 0;
};

/** 20261214T103000 — local India time, for DTSTART;TZID=Asia/Kolkata. */
export const formatIstDateTime = (value) => {
  const p = istParts(value);
  if (!p) return null;
  return `${p.year}${pad(p.month)}${pad(p.day)}T${pad(p.hour)}${pad(p.minute)}${pad(p.second)}`;
};

/** 20261214 — for VALUE=DATE, from 'YYYY-MM-DD'. */
export const formatDateValue = (day) => String(day).replace(/-/g, '');

/** 20261214T050000Z — UTC, for DTSTAMP / LAST-MODIFIED. */
export const formatUtc = (value) => {
  const d = toDate(value);
  if (!d) return null;
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
};

/**
 * A SEQUENCE number that only ever goes up as the item is edited: seconds since
 * 2024 of the item's last change. Calendars use it to know the newer copy wins.
 */
export const sequenceFrom = (updatedAt) => {
  const d = toDate(updatedAt);
  if (!d) return 0;
  return Math.max(0, Math.floor((d.getTime() - SEQUENCE_EPOCH) / 1000));
};

/** Escape a TEXT value (RFC 5545 §3.3.11). Control characters are dropped. */
export const escapeText = (value) =>
  String(value ?? '')
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');

/**
 * Fold a content line at 75 octets (RFC 5545 §3.1), never splitting a UTF-8
 * character. Continuation lines start with one space, which counts.
 */
export const foldLine = (line) => {
  const out = [];
  let current = '';
  let bytes = 0;
  let limit = 75;
  for (const ch of String(line)) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > limit) {
      out.push(current);
      current = ' ';
      bytes = 1;
      limit = 75;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join(CRLF);
};

/** A URI value may not carry raw line breaks or spaces. */
const cleanUri = (uri) => String(uri || '').replace(/[\s\u0000-\u001F]/g, '');

export const VTIMEZONE_LINES = [
  'BEGIN:VTIMEZONE',
  `TZID:${IST_TZID}`,
  `X-LIC-LOCATION:${IST_TZID}`,
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0530',
  'TZOFFSETTO:+0530',
  'TZNAME:IST',
  'DTSTART:19700101T000000',
  'END:STANDARD',
  'END:VTIMEZONE',
];

/**
 * The lines of one VEVENT.
 * @param {object} ev
 *   uid, title, description, location, url, categories (string),
 *   allDay + startDay/endDay ('YYYY-MM-DD', end exclusive)  — or —
 *   start/end (Date|ISO), updatedAt, status ('CONFIRMED'|'CANCELLED'|'TENTATIVE'),
 *   reminderMinutes (number, 0 = none)
 * @param {{ stamp?: Date }} [opts]
 */
export const eventLines = (ev, { stamp } = {}) => {
  const lines = ['BEGIN:VEVENT', `UID:${ev.uid}`];
  const changed = toDate(ev.updatedAt) || toDate(stamp) || new Date(SEQUENCE_EPOCH);
  lines.push(`DTSTAMP:${formatUtc(stamp || changed)}`);
  lines.push(`LAST-MODIFIED:${formatUtc(changed)}`);
  lines.push(`SEQUENCE:${sequenceFrom(changed)}`);

  if (ev.allDay) {
    const startDay = ev.startDay || istDay(ev.start);
    const endDay = ev.endDay || nextDay(startDay);
    lines.push(`DTSTART;VALUE=DATE:${formatDateValue(startDay)}`);
    lines.push(`DTEND;VALUE=DATE:${formatDateValue(endDay)}`);
    lines.push('TRANSP:TRANSPARENT');
  } else {
    lines.push(`DTSTART;TZID=${IST_TZID}:${formatIstDateTime(ev.start)}`);
    lines.push(`DTEND;TZID=${IST_TZID}:${formatIstDateTime(ev.end || ev.start)}`);
    lines.push('TRANSP:OPAQUE');
  }

  lines.push(`SUMMARY:${escapeText(ev.title)}`);
  if (ev.description) lines.push(`DESCRIPTION:${escapeText(ev.description)}`);
  if (ev.location) lines.push(`LOCATION:${escapeText(ev.location)}`);
  if (ev.url) lines.push(`URL;VALUE=URI:${cleanUri(ev.url)}`);
  if (ev.categories) lines.push(`CATEGORIES:${escapeText(ev.categories)}`);
  lines.push(`STATUS:${ev.status || 'CONFIRMED'}`);
  lines.push('CLASS:PRIVATE');

  const minutes = Number(ev.reminderMinutes) || 0;
  if (minutes > 0) {
    lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${escapeText(ev.title)}`);
    // An all-day item has no time: remind at 9 in the morning on the day.
    lines.push(ev.allDay ? 'TRIGGER:PT9H' : `TRIGGER:-PT${Math.round(minutes)}M`);
    lines.push('END:VALARM');
  }
  lines.push('END:VEVENT');
  return lines;
};

/**
 * A whole calendar as text with CRLF line endings.
 * @param {{ name?: string, description?: string, events?: object[], stamp?: Date,
 *           refreshMinutes?: number, method?: string }} cal
 */
export const buildCalendar = ({
  name = 'PropVantage',
  description = '',
  events = [],
  stamp,
  refreshMinutes = 60,
  method = 'PUBLISH',
} = {}) => {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${PRODID}`,
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
    `X-WR-CALNAME:${escapeText(name)}`,
  ];
  if (description) lines.push(`X-WR-CALDESC:${escapeText(description)}`);
  lines.push(`X-WR-TIMEZONE:${IST_TZID}`);
  if (refreshMinutes) {
    lines.push(`REFRESH-INTERVAL;VALUE=DURATION:PT${refreshMinutes}M`);
    lines.push(`X-PUBLISHED-TTL:PT${refreshMinutes}M`);
  }
  lines.push(...VTIMEZONE_LINES);
  for (const ev of events) lines.push(...eventLines(ev, { stamp }));
  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join(CRLF) + CRLF;
};

/** A stable UID for an item: the same item always gets the same UID. */
export const makeUid = (type, id, suffix = '') =>
  `${type}-${String(id)}${suffix ? `-${suffix}` : ''}@${UID_DOMAIN}`;
