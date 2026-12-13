// File: services/mobileHome/format.js
// Description: Pure wording and date helpers for the phone's home screen.
//   No database, no request. Everything a person reads on the home is built
//   here, in plain words.
//
//   Days are counted on the Indian clock (IST, UTC+5:30), wherever the server
//   itself runs, so "today" and "4:00 pm" mean what the person expects.

import { normalizePhone } from '../voice/helpers.js';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const toDate = (value) => {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

// The same instant shifted so its UTC fields read as the Indian clock.
const istParts = (date) => new Date(date.getTime() + IST_OFFSET_MS);

/** Midnight (IST) at the start of the day `date` falls on. */
export const startOfDayIst = (date = new Date()) => {
  const shifted = istParts(toDate(date));
  const midnight = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  return new Date(midnight - IST_OFFSET_MS);
};

/** The last millisecond (IST) of the day `date` falls on. */
export const endOfDayIst = (date = new Date()) => new Date(startOfDayIst(date).getTime() + DAY_MS - 1);

/** Monday midnight (IST) of the week `date` falls in. */
export const startOfWeekIst = (date = new Date()) => {
  const start = startOfDayIst(date);
  const weekday = istParts(start).getUTCDay(); // 0 = Sunday
  const sinceMonday = (weekday + 6) % 7;
  return new Date(start.getTime() - sinceMonday * DAY_MS);
};

/** Midnight (IST) on the 1st of the month `date` falls in. */
export const startOfMonthIst = (date = new Date()) => {
  const shifted = istParts(toDate(date));
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1) - IST_OFFSET_MS);
};

/** Midnight (IST) on 1 January of the year `date` falls in. */
export const startOfYearIst = (date = new Date()) => {
  const shifted = istParts(toDate(date));
  return new Date(Date.UTC(shifted.getUTCFullYear(), 0, 1) - IST_OFFSET_MS);
};

/** Whole days from `now`'s day to `date`'s day (IST). Negative = in the past. */
export const dayDifferenceIst = (date, now = new Date()) => {
  const d = toDate(date);
  if (!d) return null;
  return Math.round((startOfDayIst(d).getTime() - startOfDayIst(now).getTime()) / DAY_MS);
};

/** "4:00 pm" on the Indian clock. */
export const clockIst = (date) => {
  const d = toDate(date);
  if (!d) return null;
  const shifted = istParts(d);
  const hours24 = shifted.getUTCHours();
  const minutes = String(shifted.getUTCMinutes()).padStart(2, '0');
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${minutes} ${hours24 < 12 ? 'am' : 'pm'}`;
};

const hasClockTime = (date) => {
  const shifted = istParts(date);
  return shifted.getUTCHours() !== 0 || shifted.getUTCMinutes() !== 0;
};

/**
 * The short "when" shown on a home item.
 *   before today            → "Overdue"
 *   today with a clock time → "4:00 pm"
 *   today, no clock time    → "Today"
 *   tomorrow                → "Tomorrow"
 *   later                   → "12 days left"
 *   nothing to say          → null
 */
export const whenText = (date, now = new Date()) => {
  const d = toDate(date);
  if (!d) return null;
  const days = dayDifferenceIst(d, now);
  if (days < 0) return 'Overdue';
  if (days === 0) return hasClockTime(d) ? clockIst(d) : 'Today';
  if (days === 1) return 'Tomorrow';
  return `${days} days left`;
};

/** "today" / "yesterday" / "3 days ago" for a date that is today or earlier. */
export const agoWords = (date, now = new Date()) => {
  const days = dayDifferenceIst(date, now);
  if (days == null) return null;
  if (days >= 0) return 'today';
  if (days === -1) return 'yesterday';
  return `${-days} days ago`;
};

/** "1 day late" / "12 days late"; null when not late. */
export const lateWords = (date, now = new Date()) => {
  const days = dayDifferenceIst(date, now);
  if (days == null || days >= 0) return null;
  return `${plural(-days, 'day')} late`;
};

/** "1 payment" / "3 payments" */
export const plural = (count, one, many) => `${count} ${count === 1 ? one : (many || `${one}s`)}`;

const trimNumber = (value, decimals) => String(Number(value.toFixed(decimals)));
const INDIAN_GROUPS = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

/**
 * Money in short Indian form: ₹2.48 Cr, ₹24.8 L, and below one lakh ₹45,000.
 * Anything that is not a number reads ₹0.
 */
export const rupeesShort = (amount) => {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '₹0';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const lakhs = Number((abs / 100000).toFixed(1));
  if (abs >= 10000000 || lakhs >= 100) return `${sign}₹${trimNumber(abs / 10000000, 2)} Cr`;
  if (abs >= 100000) return `${sign}₹${trimNumber(abs / 100000, 1)} L`;
  return `${sign}₹${INDIAN_GROUPS.format(Math.round(abs))}`;
};

/** "Priya Iyer", or '' when there is no name. */
export const fullName = (person) =>
  [person?.firstName, person?.lastName].map((part) => String(part || '').trim()).filter(Boolean).join(' ');

/** Cut long free text to one short line. */
export const shorten = (text, max = 80) => {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
};

/** Join the parts that exist with " · "; null when none do. */
export const joinParts = (...parts) => {
  const kept = parts.map((p) => String(p || '').trim()).filter(Boolean);
  return kept.length ? kept.join(' · ') : null;
};

/** The one line under the greeting. */
export const summarySentence = (count) => {
  const n = Number(count) || 0;
  if (n <= 0) return 'All done for now';
  return n === 1 ? '1 thing needs you' : `${n} things need you`;
};

/** A phone number the phone can dial (+91…), or null when there is none. */
export const dialablePhone = (raw) => {
  if (!raw) return null;
  const normal = normalizePhone(raw);
  if (normal) return normal;
  const kept = String(raw).trim();
  return /\d{6,}/.test(kept.replace(/\D/g, '')) ? kept : null;
};
