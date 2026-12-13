// File: services/calendar/addLinks.js
// Description: Public "add this to my calendar" web addresses. None of them
// needs a PropVantage account anywhere: Google's and Outlook's own pages open
// with the event filled in, and the person presses Save. Pure.

import { IST_TZID, istParts, formatDateValue } from './ics.js';

const pad = (n) => String(n).padStart(2, '0');

/** 20261214T103000 in India time (Google reads it with ctz=Asia/Kolkata). */
const googleLocal = (value) => {
  const p = istParts(value);
  return `${p.year}${pad(p.month)}${pad(p.day)}T${pad(p.hour)}${pad(p.minute)}${pad(p.second)}`;
};

/** 2026-12-14T10:30:00+05:30 */
const isoIst = (value) => {
  const p = istParts(value);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}+05:30`;
};

/** Google limits how long a link may be; keep the notes short enough. */
const trim = (s, max) => {
  const t = String(s || '');
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/**
 * @param {{ title, notes, location, allDay, start, end, startDay, endDay }} ev  itemJson() shape
 */
export const googleAddLink = (ev) => {
  const dates = ev.allDay
    ? `${formatDateValue(ev.startDay)}/${formatDateValue(ev.endDay)}`
    : `${googleLocal(ev.start)}/${googleLocal(ev.end)}`;
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text: trim(ev.title, 200),
    dates,
    details: trim(ev.notes, 1500),
    location: trim(ev.location, 200),
    ctz: IST_TZID,
  });
  return `https://calendar.google.com/calendar/render?${q.toString()}`;
};

const outlookParams = (ev) => {
  const q = new URLSearchParams({
    path: '/calendar/action/compose',
    rru: 'addevent',
    subject: trim(ev.title, 200),
    body: trim(ev.notes, 1500),
    location: trim(ev.location, 200),
    allday: ev.allDay ? 'true' : 'false',
    startdt: ev.allDay ? ev.startDay : isoIst(ev.start),
    enddt: ev.allDay ? ev.endDay : isoIst(ev.end),
  });
  return q.toString();
};

/** Outlook.com (personal Microsoft accounts). */
export const outlookAddLink = (ev) =>
  `https://outlook.live.com/calendar/0/deeplink/compose?${outlookParams(ev)}`;

/** Outlook with a work or school Microsoft 365 account. */
export const office365AddLink = (ev) =>
  `https://outlook.office.com/calendar/0/deeplink/compose?${outlookParams(ev)}`;

export const addLinksFor = (ev) => ({
  google: googleAddLink(ev),
  outlook: outlookAddLink(ev),
  office365: office365AddLink(ev),
});

/**
 * Ways to subscribe to the private calendar link.
 * @param {string} httpsUrl  https://…/api/calendar/feed/<token>.ics
 * @param {string} name      calendar name shown in the person's calendar
 */
export const subscribeLinksFor = (httpsUrl, name = 'PropVantage') => {
  const webcal = httpsUrl.replace(/^https?:\/\//i, 'webcal://');
  const sub = (host) =>
    `https://${host}/owa?path=${encodeURIComponent('/calendar/action/compose')}&rru=addsubscription` +
    `&url=${encodeURIComponent(httpsUrl)}&name=${encodeURIComponent(name)}`;
  return {
    https: httpsUrl,
    webcal,
    google: `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}`,
    outlook: sub('outlook.live.com'),
    office365: sub('outlook.office.com'),
  };
};
