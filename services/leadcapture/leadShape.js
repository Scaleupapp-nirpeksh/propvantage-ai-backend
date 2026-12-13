// File: services/leadcapture/leadShape.js
// From what arrived to what a lead holds: where it came from (channel), the
// campaign, the notes, and the lead's own fields. Pure — no database.

import {
  cleanText, normalizePhone, normalizeEmail, splitName, normalizeBhk, parseBudget, normalizeTimeline, metaPlatform,
} from './normalize.js';
import { PORTALS } from './parsers/portalEmail.js';

export const KIND_LABELS = {
  website: 'Website form',
  google_ads: 'Google Ads lead form',
  connector: 'Lead tool',
  portal_email: 'Portal email',
  portal_push: 'Portal',
  file: 'Lead file',
};

const KIND_MEDIUM = {
  website: 'website form',
  google_ads: 'lead form',
  connector: 'lead ad',
  portal_email: 'portal',
  portal_push: 'portal',
  file: 'lead file',
};

/** "99acres", "Facebook", "Google Ads" … from a free-text source name, or ''. */
export function brandOf(text) {
  const s = cleanText(text, 80);
  if (!s) return '';
  const portal = PORTALS.find((p) => p.brand.test(s));
  if (portal) return portal.label;
  const platform = metaPlatform(s);
  if (platform) return platform;
  if (/google/i.test(s)) return 'Google Ads';
  if (/website|web\s?site|landing/i.test(s)) return 'Website';
  return '';
}

/** The plain name of where an item came from. */
export function channelFor(kind, fields = {}, hint = '') {
  if (kind === 'website') return 'Website';
  if (kind === 'google_ads') return 'Google Ads';
  if (kind === 'connector') {
    return metaPlatform(fields.platform) || brandOf(fields.source) || brandOf(hint) || (fields.metaLeadId ? 'Facebook' : 'Lead tool');
  }
  if (kind === 'portal_push') return brandOf(fields.source) || brandOf(fields.platform) || brandOf(hint) || 'Property portal';
  if (kind === 'portal_email') return hint || 'Property portal';
  if (kind === 'file') return hint || brandOf(fields.source) || 'Lead file';
  return hint || 'Outside source';
}

/** The campaign name to show: the ad's campaign, else the page's utm_campaign, else the campaign id. */
export const campaignOf = (f = {}) => f.campaign || f.utmCampaign || (f.campaignId ? `Campaign ${f.campaignId}` : '');

/**
 * Everything kept about an item, tidied. `fields` are the mapped fields from a parser.
 * @returns {object} the item's `details`
 */
export function detailsFrom(fields = {}, extras = []) {
  const name = splitName(fields.name, fields.firstName, fields.lastName);
  const phone = normalizePhone(fields.phone);
  const budget = parseBudget(fields.budget);
  const t = (v, n = 300) => cleanText(v, n) || undefined;
  // A project id from a website form's list is not something to show as text.
  const projectRaw = fields.projectText || fields.project;
  const projectText = /^[a-f0-9]{24}$/i.test(String(projectRaw || '').trim()) ? undefined : t(projectRaw, 160);
  return {
    name: t([name.firstName, name.lastName].filter(Boolean).join(' '), 120),
    firstName: t(name.firstName, 60),
    lastName: t(name.lastName, 60),
    phone: phone.ok ? phone.phone : t(fields.phone, 40),
    email: normalizeEmail(fields.email) || undefined,
    projectText,
    bhk: normalizeBhk(fields.bhk) || normalizeBhk(projectText) || t(fields.bhk, 40),
    budgetText: t(fields.budget, 80),
    budgetMin: budget.min,
    budgetMax: budget.max,
    timeline: normalizeTimeline(fields.timeline) || undefined,
    city: t(fields.city, 80),
    message: t(fields.message, 2000),
    listingId: t(fields.listingId, 60),
    campaign: t(fields.campaign, 160),
    campaignId: t(fields.campaignId, 40),
    adGroup: t(fields.adGroup, 160),
    adName: t(fields.adName, 160),
    formName: t(fields.formName, 160),
    formId: t(fields.formId, 40),
    keyword: t(fields.keyword, 120),
    utmSource: t(fields.utmSource, 80),
    utmMedium: t(fields.utmMedium, 80),
    utmCampaign: t(fields.utmCampaign, 160),
    utmContent: t(fields.utmContent, 160),
    utmTerm: t(fields.utmTerm, 120),
    page: t(String(fields.page || '').split('?')[0], 300),
    platform: t(fields.platform, 40),
    gclid: t(fields.gclid, 300),
    metaLeadId: t(fields.metaLeadId, 30),
    extras: (extras || []).slice(0, 25).map((e) => ({ label: cleanText(e.label, 60), value: cleanText(e.value, 300) })),
  };
}

/** The notes written on a new lead: the buyer's message and any extra answers. */
export function notesFor(details, channel) {
  const lines = [];
  if (details.message) lines.push(details.message);
  const facts = [];
  if (details.projectText) facts.push(`Asked about: ${details.projectText}`);
  if (details.listingId) facts.push(`Listing: ${details.listingId}`);
  if (details.budgetText && details.budgetMin === undefined && details.budgetMax === undefined) facts.push(`Budget: ${details.budgetText}`);
  if (details.city) facts.push(`City: ${details.city}`);
  for (const e of details.extras || []) facts.push(`${e.label}: ${e.value}`);
  if (facts.length) lines.push(facts.join('\n'));
  lines.push(`Came in from ${channel} on ${new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })}.`);
  return lines.join('\n\n').slice(0, 4000);
}

/** The lead's own fields that say where it came from. */
export function attributionFor(kind, channel, details) {
  const campaign = campaignOf(details);
  const parts = [channel];
  if (kind === 'website' && details.utmSource) parts.push([details.utmSource, details.utmMedium].filter(Boolean).join(' / '));
  if (campaign) parts.push(campaign);
  return {
    attribution: {
      source: channel,
      medium: details.utmMedium || KIND_MEDIUM[kind] || '',
      campaign: campaign || undefined,
      content: details.adName || details.utmContent || undefined,
      term: details.keyword || details.utmTerm || undefined,
      firstTouchpoint: details.formName || details.page || KIND_LABELS[kind] || undefined,
      lastTouchpoint: details.formName || details.page || KIND_LABELS[kind] || undefined,
      touchpointCount: 1,
    },
    sourceDetailText: parts.filter(Boolean).join(' · ').slice(0, 300),
  };
}

/** Requirements and budget for the lead, from the tidied details. */
export function needsFor(details) {
  const requirements = {};
  if (details.bhk) requirements.unitType = details.bhk;
  if (details.timeline) requirements.timeline = details.timeline;
  const budget = {};
  if (details.budgetMin !== undefined) budget.min = details.budgetMin;
  if (details.budgetMax !== undefined) budget.max = details.budgetMax;
  return {
    requirements: Object.keys(requirements).length ? requirements : undefined,
    budget: Object.keys(budget).length ? budget : undefined,
  };
}
