// File: services/import/vocab.js
// Description: Maps the everyday words people type into a workbook ("Residential",
//   "Under construction", "Walk-in", "Website", "Phone call") to the values the platform
//   stores. Generous with case, spaces, hyphens and common synonyms. Pure, no I/O.
//
//   Each mapper returns { value, mapped }:
//     - mapped: true   → value is the stored word for what was written;
//     - mapped: false  → nothing matched; value is the sensible default (or '' where there
//                        is none) and the caller adds a plain note for the person.

import { text } from './normalize.js';

/** "Walk-In", "walk in", "WALK_IN" → "walk in" */
const norm = (v) => text(v).toLowerCase().replace(/[‐-―_\-/.,&()+:;|]+/g, ' ').replace(/\s+/g, ' ').trim();
/** "walk in" / "walkin" compare equal. */
const squash = (s) => s.replace(/\s+/g, '');

/**
 * @param {Array<[string, string[], string[]?]>} rules  [stored value, exact words, word fragments]
 *   Exact words are tried across every rule first, then fragments rule by rule (order matters).
 *   A fragment of three letters or fewer must be a whole word ("cp", "ads"), longer ones may
 *   appear anywhere ("broker" in "sub-broker").
 */
function mapper(rules, fallback = '') {
  const exact = new Map();
  for (const [value, words] of rules) for (const w of words) { const k = squash(norm(w)); if (!exact.has(k)) exact.set(k, value); }
  return (raw) => {
    const n = norm(raw);
    if (!n) return { value: fallback, mapped: false, blank: true };
    const hit = exact.get(squash(n));
    if (hit) return { value: hit, mapped: true };
    const words = new Set(n.split(' '));
    for (const [value, , fragments = []] of rules) {
      if (fragments.some((f) => (f.length <= 3 ? words.has(f) : n.includes(f)))) return { value, mapped: true };
    }
    return { value: fallback, mapped: false };
  };
}

export const projectType = mapper([
  ['villa', ['villa', 'villas', 'row house', 'row houses', 'bungalow', 'bungalows', 'independent house', 'independent houses', 'twin house', 'duplex'], ['villa', 'bungalow', 'row house', 'rowhouse', 'independent house']],
  ['plot', ['plot', 'plots', 'plotted', 'plotted development', 'land', 'layout', 'na plot', 'na plots'], ['plot', 'land']],
  ['apartment', ['apartment', 'apartments', 'flat', 'flats', 'residential', 'residential apartments', 'high rise', 'highrise', 'tower', 'towers', 'condominium', 'group housing', 'housing', 'residence', 'residences'], ['apartment', 'flat', 'residential', 'high rise', 'highrise', 'housing', 'condo']],
  ['commercial', ['commercial', 'office', 'offices', 'retail', 'shop', 'shops', 'showroom', 'showrooms', 'mall', 'it park', 'business park', 'co working'], ['commercial', 'office', 'retail', 'shop', 'showroom', 'mall']],
], 'apartment');

export const projectStatus = mapper([
  ['planning', ['planning', 'planned', 'upcoming', 'proposed', 'design', 'designing', 'awaiting approvals', 'approvals pending', 'not launched', 'yet to launch'], ['planning', 'upcoming', 'propos', 'yet to launch', 'not launched']],
  ['pre-launch', ['pre launch', 'prelaunch', 'soft launch', 'eoi', 'eoi stage', 'pre sales', 'presales'], ['pre launch', 'prelaunch', 'soft launch', 'presale', 'pre sale']],
  ['on-hold', ['on hold', 'hold', 'paused', 'stalled', 'suspended', 'stopped'], ['hold', 'pause', 'stall', 'suspend', 'stopped']],
  ['under-construction', ['under construction', 'uc', 'construction', 'in construction', 'construction in progress', 'being built', 'work in progress', 'wip', 'in progress', 'ongoing construction'], ['under construction', 'being built', 'in progress', 'construction ongoing', 'ongoing construction', 'uc', 'wip']],
  ['completed', ['completed', 'complete', 'ready', 'ready to move', 'ready to move in', 'rtm', 'ready possession', 'oc received', 'possession', 'possession given', 'handed over', 'delivered', 'finished', 'built'], ['ready', 'complet', 'possession', 'handed over', 'handover', 'deliver', 'occupanc']],
  ['under-construction', [], ['construct']],
  ['launched',['launched', 'launch', 'new launch', 'selling', 'on sale', 'sales open', 'open', 'active', 'live', 'ongoing', 'booking open', 'bookings open'], ['launch', 'selling', 'on sale']],
], 'launched');

export const leadSource = mapper([
  ['Channel Partner', ['channel partner', 'channel partners', 'cp', 'cps', 'broker', 'brokers', 'sub broker', 'agent', 'agents', 'partner', 'channel', 'ipc', 'property consultant', 'real estate agent'], ['broker', 'channel', 'partner', 'agent', 'cp', 'ipc']],
  ['Referral', ['referral', 'referrals', 'reference', 'ref', 'referred', 'existing client', 'existing customer', 'customer referral', 'client referral', 'loyalty', 'friend', 'friends', 'family', 'word of mouth', 'employee referral'], ['refer', 'existing', 'friend', 'loyal', 'word of mouth', 'ref']],
  ['Management', ['management', 'mgmt', 'promoter', 'promoters', 'director', 'directors', 'chairman', 'md', 'management reference', 'mgmt reference'], ['mgmt', 'management', 'promoter', 'director', 'chairman']],
  ['Cold Calling', ['cold calling', 'cold call', 'cold calls', 'cold', 'telecalling', 'tele calling', 'telecaller', 'tele caller', 'outbound call', 'outbound calling', 'calling', 'call centre', 'call center', 'database', 'database calling', 'data calling'], ['cold', 'telecall', 'tele call', 'database']],
  ['Marketing', ['marketing', 'website', 'web', 'online', 'digital', 'internet', 'facebook', 'fb', 'instagram', 'insta', 'google', 'google ads', 'adwords', 'ads', 'ad', 'advertisement', 'advert', 'newspaper', 'newspaper ad', 'print', 'hoarding', 'hoardings', 'billboard', 'banner', 'event', 'events', 'exhibition', 'expo', 'property expo', 'portal', 'property portal', '99acres', '99 acres', 'magicbricks', 'magic bricks', 'housing com', 'nobroker', 'no broker', 'square yards', 'squareyards', 'commonfloor', 'social media', 'social', 'email', 'email campaign', 'emailer', 'mailer', 'sms', 'sms campaign', 'whatsapp campaign', 'radio', 'tv', 'television', 'campaign', 'landing page', 'meta', 'youtube', 'linkedin', 'leaflet', 'flyer', 'pamphlet'],
    ['market', 'web', 'online', 'digital', 'facebook', 'instagram', 'google', 'advert', 'newspaper', 'hoarding', 'billboard', 'portal', 'acres', 'magicbricks', 'housing', 'social', 'campaign', 'exhibition', 'expo', 'event', 'mailer', 'youtube', 'linkedin', 'fb', 'ads', 'ad', 'sms', 'tv']],
  ['Direct', ['direct', 'walk in', 'walk ins', 'walkin', 'site walk in', 'direct walk in', 'self', 'organic', 'call in', 'inbound call', 'inbound', 'office visit', 'sales office', 'site visit', 'direct call'], ['walk', 'direct', 'organic']],
], 'Direct');

export const leadStatus = mapper([
  ['Lost', ['lost', 'dead', 'closed lost', 'not interested', 'ni', 'junk', 'spam', 'unqualified', 'disqualified', 'dropped', 'drop', 'invalid', 'closed', 'cancelled', 'canceled', 'rejected', 'fake', 'wrong number', 'lost to competitor', 'booked elsewhere', 'bought elsewhere'], ['lost', 'dead', 'not interested', 'junk', 'unqualif', 'disqualif', 'cancel', 'dropped', 'elsewhere']],
  ['Revived', ['revived', 'reactivated', 're engaged', 'reengaged', 're opened', 'reopened'], ['reviv', 'reactivat', 'reopen', 're open']],
  ['Booked', ['booked', 'booking', 'booking done', 'sold', 'won', 'closed won', 'converted', 'registered'], ['book', 'sold', 'won', 'convert']],
  ['Negotiating', ['negotiating', 'negotiation', 'in negotiation', 'under negotiation', 'eoi', 'expression of interest', 'blocked', 'token', 'token received', 'closure', 'closing', 'price discussion', 'on hold', 'hold'], ['negotiat', 'eoi', 'token', 'closure']],
  ['Site Visit Completed', ['site visit completed', 'site visit done', 'site visited', 'visited', 'visit done', 'visit completed', 'sv done', 'svd', 'revisit', 're visit', 'revisited', 'site visit'], ['visited', 'visit done', 'visit completed', 'revisit', 're visit', 'sv done']],
  ['Qualified', ['qualified', 'interested', 'hot', 'warm', 'cold', 'prospect', 'prospective', 'site visit scheduled', 'site visit planned', 'visit scheduled', 'visit planned', 'sv scheduled', 'sv planned', 'planned'], ['qualif', 'interest', 'hot', 'warm', 'prospect', 'schedul']],
  ['New', ['new', 'fresh', 'open', 'enquiry', 'inquiry', 'new enquiry', 'new lead', 'lead', 'contacted', 'not contacted', 'uncontacted', 'attempted', 'follow up', 'followup', 'call back', 'callback', 'pending', 'in progress', 'ringing', 'no answer', 'not reachable'], ['new', 'fresh', 'follow', 'contact', 'enquir', 'inquir']],
], 'New');

export const interactionType = mapper([
  ['WhatsApp', ['whatsapp', 'whats app', 'wa', 'whatsapp message', 'whatsapp call'], ['whatsapp', 'whats app']],
  ['Video Call', ['video call', 'video', 'vc', 'zoom', 'google meet', 'gmeet', 'teams', 'video meeting', 'facetime', 'skype', 'online meeting', 'virtual meeting'], ['video', 'zoom', 'virtual', 'online meeting', 'skype', 'facetime', 'vc']],
  ['Meeting', ['meeting', 'meet', 'met', 'office meeting', 'client meeting', 'obm', 'in person', 'face to face', 'f2f', 'home visit', 'office visit', 'lunch', 'dinner', 'coffee'], ['meeting', 'face to face', 'in person', 'obm']],
  ['Site Visit', ['site visit', 'site visits', 'visit', 'sv', 'site', 'ibm', 'walk in', 'walkin', 'revisit', 're visit', 'site revisit', 'sample flat visit', 'show flat visit'], ['site', 'visit', 'walk', 'ibm', 'sv']],
  ['Email', ['email', 'e mail', 'mail', 'emailed', 'mailed'], ['mail']],
  ['SMS', ['sms', 'text', 'text message', 'message', 'msg'], ['sms', 'text']],
  ['Call', ['call', 'calls', 'called', 'phone', 'phone call', 'telephone', 'tele call', 'telecall', 'calling', 'outbound call', 'inbound call', 'missed call', 'voice call'], ['call', 'phone']],
  ['Note', ['note', 'notes', 'remark', 'remarks', 'comment', 'comments', 'other', 'update', 'internal note'], ['note', 'remark', 'comment']],
], 'Note');

export const interactionDirection = mapper([
  ['Inbound', ['inbound', 'in', 'incoming', 'received', 'from client', 'client called', 'they called'], ['inbound', 'incoming', 'received']],
  ['Outbound', ['outbound', 'out', 'outgoing', 'made', 'to client', 'we called', 'called client'], ['outbound', 'outgoing']],
], '');

export const saleStatus = mapper([
  ['Cancelled', ['cancelled', 'canceled', 'cancel', 'cancellation', 'refunded', 'refund', 'terminated', 'withdrawn'], ['cancel', 'refund', 'terminat', 'withdraw']],
  ['Registered', ['registered', 'registration done', 'registration', 'sold registered', 'regd', 'reg'], ['regist', 'regd']],
  ['Agreement Signed', ['agreement signed', 'agreement', 'agreement done', 'agreement executed', 'afs', 'afs signed', 'ats', 'ats signed', 'sale agreement signed', 'agreement for sale signed', 'signed'], ['agreement', 'afs', 'ats', 'signed']],
  ['Completed', ['completed', 'complete', 'possession', 'possession given', 'possession handed over', 'handed over', 'handover', 'delivered', 'closed'], ['possession', 'handover', 'handed over', 'complet']],
  ['Pending Approval', ['pending approval', 'pending', 'awaiting approval', 'for approval', 'approval pending', 'under approval'], ['approval', 'pending']],
  ['Booked', ['booked', 'booking', 'booking done', 'sold', 'confirmed', 'active', 'token received', 'token paid', 'allotted', 'allotment'], ['book', 'sold', 'token', 'allot']],
], 'Booked');

export const unitStatus = mapper([
  ['available', ['available', 'unsold', 'not sold', 'open', 'vacant', 'free', 'for sale', 'unbooked', 'inventory'], ['avail', 'unsold', 'not sold', 'vacant', 'unbooked']],
  ['blocked', ['blocked', 'block', 'hold', 'on hold', 'reserved', 'eoi', 'not for sale', 'management quota', 'mgmt quota', 'blocked by management'], ['block', 'hold', 'reserv', 'eoi', 'quota']],
  ['sold', ['sold', 'registered', 'sold registered', 'agreement signed', 'possession given'], ['sold', 'regist']],
  ['booked', ['booked', 'booking', 'booking done', 'token', 'token received', 'allotted'], ['book', 'token', 'allot']],
], '');

const COMPASS = { n: 'North', s: 'South', e: 'East', w: 'West', ne: 'North-East', nw: 'North-West', se: 'South-East', sw: 'South-West' };
const WORD = { north: 'n', south: 's', east: 'e', west: 'w' };

/** "north east", "NE", "North-East", "northeast", "N-E" → "North-East". */
export function facing(raw) {
  const n = norm(raw).replace(/\bfacing\b/g, '').trim();
  if (!n) return { value: '', mapped: false, blank: true };
  let s = squash(n);
  for (const [w, l] of Object.entries(WORD)) s = s.replace(new RegExp(w, 'g'), l);
  if (s === 'en' || s === 'wn' || s === 'es' || s === 'ws') s = s[1] + s[0]; // "east north" → "ne"
  return COMPASS[s] ? { value: COMPASS[s], mapped: true } : { value: '', mapped: false };
}

/** "under-construction" → "Under construction" — a stored value worded for a person. */
export const asWords = (v) => String(v || '').replace(/[-_]+/g, ' ').replace(/^\w/, (ch) => ch.toUpperCase());
