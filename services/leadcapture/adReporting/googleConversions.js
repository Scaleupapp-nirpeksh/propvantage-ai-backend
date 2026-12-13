// File: services/leadcapture/adReporting/googleConversions.js
// The file of conversions Google Ads fetches on a schedule ("Uploads →
// Schedules → HTTPS" in Google Ads). It is Google's offline conversion import
// layout: a time-zone line, then one row per (click, stage):
//
//   Parameters:TimeZone=Asia/Calcutta
//   Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency
//   Cj0KCQ…,PropVantage - Booking,2026-12-12 16:30:00,12500000,INR
//
// Only leads that came with a Google click id (gclid) are listed, and only
// stages reached after the click and within Google's 90-day window. The rows
// say nothing about the buyer: just the click id Google gave, a stage name,
// a time and (optionally) a value.

import LeadCaptureItem from '../../../models/leadCaptureItemModel.js';
import Lead from '../../../models/leadModel.js';
import Sale from '../../../models/salesModel.js';
import { AD_STAGES, AD_STAGE_KEYS } from '../../../models/leadCaptureAdSettingsModel.js';
import { stageReachedAt, formatIndiaTime } from './stages.js';

export const GOOGLE_TIME_ZONE = 'Asia/Calcutta'; // Google's id for India time
export const HEADER = 'Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency';
const WINDOW_MS = 90 * 86400000;

/** A CSV cell: quoted when it holds a comma, a quote or a line break; formula-looking text neutralised. */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  if (/^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The whole file from rows of { gclid, name, at, value, currency }. Pure. */
export function buildGoogleCsv(rows) {
  const lines = [`Parameters:TimeZone=${GOOGLE_TIME_ZONE}`, HEADER];
  for (const r of rows) {
    const hasValue = Number.isFinite(r.value) && r.value > 0;
    lines.push([
      csvCell(r.gclid),
      csvCell(r.name),
      csvCell(formatIndiaTime(r.at)),
      hasValue ? String(Math.round(r.value * 100) / 100) : '',
      hasValue ? csvCell(r.currency || 'INR') : '',
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Pure: the rows for a set of clicks and their leads.
 * @param {{ gclid, clickedAt, leadId }[]} clicks
 * @param {Map<string, object>} leadsById
 * @param {object} google  settings.google
 * @param {Map<string, number>} bookingValues  leadId → sale price
 */
export function conversionRows(clicks, leadsById, google, bookingValues = new Map()) {
  const out = [];
  const seen = new Set();
  for (const click of clicks) {
    const lead = leadsById.get(String(click.leadId));
    if (!lead || !click.gclid) continue;
    for (const key of AD_STAGE_KEYS) {
      const stage = google?.stages?.[key];
      if (!stage?.on || !stage.name) continue;
      const at = stageReachedAt(lead, AD_STAGES[key]);
      if (!at) continue;
      const clicked = new Date(click.clickedAt);
      if (at < clicked || at - clicked > WINDOW_MS) continue;
      const dedupe = `${click.gclid}|${stage.name}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      let value = Number.isFinite(stage.value) ? stage.value : null;
      if (key === 'booked' && stage.useBookingValue && bookingValues.has(String(click.leadId))) {
        value = bookingValues.get(String(click.leadId));
      }
      out.push({ gclid: click.gclid, name: stage.name, at, value, currency: google.currency || 'INR' });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Read the company's clicks, leads and bookings and build the file. */
export async function googleConversionsFile(organization, google, now = new Date()) {
  const items = await LeadCaptureItem.find({
    organization,
    'details.gclid': { $type: 'string' },
    status: { $in: ['accepted', 'duplicate'] },
    createdAt: { $gte: new Date(now.getTime() - WINDOW_MS) },
    $or: [{ lead: { $ne: null } }, { duplicateOf: { $ne: null } }],
  })
    .select('lead duplicateOf details.gclid createdAt')
    .limit(10000)
    .lean();
  const clicks = items.map((i) => ({ gclid: i.details.gclid, clickedAt: i.createdAt, leadId: i.lead || i.duplicateOf }));
  const ids = [...new Set(clicks.map((c) => String(c.leadId)))];
  const leads = ids.length
    ? await Lead.find({ organization, _id: { $in: ids } }).select('status statusHistory statusChangedAt updatedAt').lean()
    : [];
  const leadsById = new Map(leads.map((l) => [String(l._id), l]));

  const bookingValues = new Map();
  if (google?.stages?.booked?.useBookingValue && leads.length) {
    const sales = await Sale.find({ organization, lead: { $in: leads.map((l) => l._id) }, status: { $ne: 'Cancelled' } })
      .select('lead salePrice')
      .lean();
    for (const s of sales) if (Number.isFinite(s.salePrice) && s.salePrice > 0) bookingValues.set(String(s.lead), s.salePrice);
  }
  const rows = conversionRows(clicks, leadsById, google, bookingValues);
  return { csv: buildGoogleCsv(rows), rows: rows.length };
}
