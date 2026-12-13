// File: services/whatsapp/text.js
// Description: Pure helpers for WhatsApp click-to-chat: Indian phone numbers,
//   filling {fill-in words}, money / date wording, and the WhatsApp addresses.
//   No database access — unit-tested on their own.

import { PLACEHOLDER_KEYS } from './defaultTemplates.js';

export const BLANK = '____';
export const MAX_TEMPLATE_LENGTH = 1500;
export const MAX_MESSAGE_LENGTH = 4000;

// ─── Phone numbers ───────────────────────────────────────────────────────────

/**
 * The number WhatsApp needs: digits only, with the country code, no "+".
 * Indian numbers written any usual way become 91XXXXXXXXXX:
 *   "98765 43210", "098765-43210", "+91 98765 43210", "0091 9876543210", "91-9876543210".
 * A number written with "+" and another country code is kept as it is.
 * Returns null when it cannot be a phone number.
 */
export const normalizePhone = (raw) => {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const hasPlus = text.startsWith('+');
  let digits = text.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2); // 0091… international prefix
  else if (!hasPlus && digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1); // 0 + 10 digits

  if (digits.length === 10) {
    return /^[6-9]/.test(digits) ? `91${digits}` : null;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return /^[6-9]/.test(digits.slice(2)) ? digits : null;
  }
  // Another country, written with + or 00: accept a plausible international length.
  if ((hasPlus || String(raw).trim().startsWith('00')) && digits.length >= 8 && digits.length <= 15 && !digits.startsWith('91')) {
    return digits;
  }
  return null;
};

/** "+91 98765 43210" for an Indian number, "+<digits>" otherwise. */
export const displayPhone = (normalized) => {
  if (!normalized) return null;
  if (normalized.length === 12 && normalized.startsWith('91')) {
    return `+91 ${normalized.slice(2, 7)} ${normalized.slice(7)}`;
  }
  return `+${normalized}`;
};

export const phoneLast4 = (normalized) => (normalized ? String(normalized).slice(-4) : '');

/** Web address that opens WhatsApp with the message ready. */
export const buildWaUrl = (phone, text) =>
  `https://wa.me/${phone || ''}?text=${encodeURIComponent(text || '')}`;

/** Address that opens the WhatsApp app directly on a phone. */
export const buildAppUrl = (phone, text) =>
  phone
    ? `whatsapp://send?phone=${phone}&text=${encodeURIComponent(text || '')}`
    : `whatsapp://send?text=${encodeURIComponent(text || '')}`;

// ─── Fill-in words ───────────────────────────────────────────────────────────

const PLACEHOLDER_RE = /\{([a-zA-Z_]+)\}/g;

/** The fill-in words a text uses, in order of first use. */
export const placeholdersIn = (body) => {
  const found = [];
  for (const m of String(body || '').matchAll(PLACEHOLDER_RE)) {
    if (!found.includes(m[1])) found.push(m[1]);
  }
  return found;
};

/** Fill-in words in a text that we do not know (so cannot fill). */
export const unknownPlaceholders = (body) =>
  placeholdersIn(body).filter((k) => !PLACEHOLDER_KEYS.includes(k));

/**
 * Put the values into the text. A known word with no value becomes ____ and
 * is listed in `missing`, so the person sees what to fill before sending.
 */
export const fillTemplate = (body, values = {}) => {
  const missing = [];
  const text = String(body || '').replace(PLACEHOLDER_RE, (whole, key) => {
    if (!PLACEHOLDER_KEYS.includes(key)) return whole;
    const v = values[key];
    if (v === undefined || v === null || String(v).trim() === '') {
      if (!missing.includes(key)) missing.push(key);
      return BLANK;
    }
    return String(v);
  });
  return { text, missing };
};

/**
 * The server's input cleaner turns "<" into "&lt;" in every request. Message
 * texts are plain text for WhatsApp, never shown as web pages, so put it back.
 */
export const plainText = (value) =>
  String(value ?? '')
    .replace(/&lt;/g, '<')
    .replace(/\r\n/g, '\n');

// ─── Money and dates (Indian style, India time) ─────────────────────────────

export const formatRupees = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  const rounded = Math.round(n * 100) / 100;
  const hasPaise = Math.abs(rounded % 1) > 0.001;
  return `₹${new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: hasPaise ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(rounded)}`;
};

export const formatDay = (value) => {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
};

/** "Sat, 20 Dec 2026" — for a site visit day typed as YYYY-MM-DD or a date. */
export const formatVisitDate = (value) => {
  if (!value) return '';
  const s = String(value).trim();
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const d = ymd ? new Date(Date.UTC(+ymd[1], +ymd[2] - 1, +ymd[3], 6, 30)) : new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 40);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
      .formatToParts(d)
      .map((p) => [p.type, p.value])
  );
  return `${parts.weekday}, ${parts.day} ${parts.month} ${parts.year}`;
};

/** "11:00 am" from "11:00" / "14:30"; anything else is kept as typed. */
export const formatVisitTime = (value) => {
  if (!value) return '';
  const s = String(value).trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return s.slice(0, 20);
  let h = Number(m[1]);
  if (h > 23 || Number(m[2]) > 59) return s.slice(0, 20);
  const ampm = h >= 12 ? 'pm' : 'am';
  h %= 12;
  if (h === 0) h = 12;
  return `${h}:${m[2]} ${ampm}`;
};

/** YYYY-MM-DD and HH:mm of a date, in India time (to prefill inputs). */
export const istDateParts = (value) => {
  if (!value) return { date: '', time: '' };
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return { date: '', time: '' };
  const ist = new Date(d.getTime() + 330 * 60 * 1000);
  const iso = ist.toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
};

/** Midnight today in India time, as a Date. */
export const startOfTodayIST = (now = new Date()) => {
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  const midnightIstAsUtc = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate());
  return new Date(midnightIstAsUtc - 330 * 60 * 1000);
};

export const personName = (p) =>
  p ? [p.firstName, p.lastName].filter(Boolean).join(' ').trim() || p.name || '' : '';

export const unitText = (unit) => {
  if (!unit) return '';
  if (unit.unitNumber) return String(unit.unitNumber);
  return unit.fullAddress || '';
};

/** A Google Maps search for the project, used until the company sets an exact link. */
export const suggestedMapLink = (project) => {
  if (!project) return '';
  const loc = project.location || {};
  const q = [project.name, loc.area, loc.city].filter(Boolean).join(', ');
  return q ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}` : '';
};

export const isWebLink = (value) => /^https?:\/\/[^\s<>"]{3,}$/i.test(String(value || '').trim());
