// File: services/leadcapture/adReporting/metaConversions.js
// Tells Meta (Facebook / Instagram lead ads) which of its leads became
// qualified, visited the site or booked, through Meta's Conversions API, using
// the company's OWN dataset (pixel) id and access key from Meta Events Manager.
//
// Rules:
//   - nothing is sent unless the company switched it on (settings.meta.enabled);
//   - only leads that came from Facebook / Instagram are reported;
//   - only stages reached after it was switched on and within Meta's 7-day limit;
//   - email and phone are normalised and SHA-256 hashed as Meta requires; the
//     Meta lead id is sent as is; nothing else about the buyer is sent;
//   - each (lead, stage) is sent once; failures are retried with growing waits
//     and given up after five tries; everything is logged in LeadCaptureAdEvent;
//   - the access key is decrypted only to send, and never logged.

import crypto from 'crypto';
import axios from 'axios';
import LeadCaptureAdSettings, { AD_STAGES, AD_STAGE_KEYS } from '../../../models/leadCaptureAdSettingsModel.js';
import LeadCaptureAdEvent from '../../../models/leadCaptureAdEventModel.js';
import LeadCaptureItem from '../../../models/leadCaptureItemModel.js';
import Lead from '../../../models/leadModel.js';
import { decrypt } from '../../../utils/encryption.js';
import { stageReachedAt } from './stages.js';

export const META_CHANNELS = ['Facebook', 'Instagram'];
export const LEAD_EVENT_SOURCE = 'PropVantage';
const SEVEN_DAYS = 7 * 86400000;
const BACKOFF_MINUTES = [15, 60, 240, 720];
export const MAX_ATTEMPTS = 5;

export const graphVersion = () => process.env.META_GRAPH_VERSION || 'v23.0';

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/** Meta: email trimmed and lower-cased, then SHA-256. */
export function hashEmail(email) {
  const s = String(email || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? sha256(s) : null;
}

/** Meta: digits only with the country code, no leading zeros, then SHA-256. */
export function hashPhone(phone) {
  let digits = String(phone || '').replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length === 10 && /^[6-9]/.test(digits)) digits = `91${digits}`;
  return digits.length >= 8 && digits.length <= 15 ? sha256(digits) : null;
}

/** One Conversions API event for a CRM lead stage. Pure. */
export function buildMetaEvent({ eventName, eventTime, metaLeadId, email, phone }) {
  const userData = {};
  if (metaLeadId && /^\d{10,20}$/.test(String(metaLeadId))) userData.lead_id = String(metaLeadId);
  const em = hashEmail(email);
  const ph = hashPhone(phone);
  if (em) userData.em = [em];
  if (ph) userData.ph = [ph];
  return {
    event_name: eventName,
    event_time: Math.floor(new Date(eventTime).getTime() / 1000),
    action_source: 'system_generated',
    custom_data: { event_source: 'crm', lead_event_source: LEAD_EVENT_SOURCE },
    user_data: userData,
  };
}

/** Plain words for a failed send. Never includes the key. */
export function metaErrorWords(err) {
  const e = err?.response?.data?.error;
  if (e) {
    if (e.code === 190 || e.type === 'OAuthException') {
      return 'Meta says the access key is not valid or has expired. Paste a new key from Events Manager.';
    }
    if ([4, 17, 32, 613, 80004].includes(e.code)) return 'Meta asked us to slow down. We will try again later.';
    if (e.code === 100 && /dataset|pixel|object with id/i.test(e.message || '')) {
      return 'Meta could not find that dataset id. Check the id in Events Manager.';
    }
    const said = String(e.error_user_msg || e.message || '').replace(/access_token=\S+/gi, '').slice(0, 200);
    return `Meta did not accept it: ${said || 'no reason given'}.`;
  }
  if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT') return 'Meta did not answer in time. We will try again.';
  return 'We could not reach Meta. We will try again.';
}

/** Send events to Meta. Resolves to { ok, received, traceId, message }. */
export async function postToMeta({ datasetId, accessToken, events, testEventCode, http = axios }) {
  const url = `https://graph.facebook.com/${graphVersion()}/${encodeURIComponent(datasetId)}/events`;
  const body = { data: events, access_token: accessToken };
  if (testEventCode) body.test_event_code = testEventCode;
  try {
    const res = await http.post(url, body, { timeout: 15000 });
    const received = Number(res?.data?.events_received || 0);
    return { ok: received > 0, received, traceId: res?.data?.fbtrace_id || '', message: received > 0 ? '' : 'Meta did not record the event.' };
  } catch (err) {
    return { ok: false, received: 0, traceId: err?.response?.data?.error?.fbtrace_id || '', message: metaErrorWords(err), auth: err?.response?.data?.error?.code === 190 };
  }
}

/** The key, decrypted only for sending. */
const keyOf = (settings) => (settings?.meta?.accessTokenEnc ? decrypt(settings.meta.accessTokenEnc) : '');

/** "Send a test event": one event with the company's test code, so it shows in Events Manager → Test events. */
export async function sendMetaTest(settings, { http } = {}) {
  const meta = settings?.meta || {};
  if (!meta.datasetId) return { ok: false, message: 'Enter your dataset id first.' };
  const accessToken = keyOf(settings);
  if (!accessToken) return { ok: false, message: 'Paste your access key from Meta first.' };
  if (!meta.testEventCode) {
    return { ok: false, message: 'Paste the test code from the "Test events" tab in Events Manager, so the test is not counted as a real result.' };
  }
  const eventName = meta.stages?.qualified?.eventName || 'Qualified';
  const event = buildMetaEvent({ eventName, eventTime: new Date(), email: 'test.lead@propvantage.example' });
  const result = await postToMeta({ datasetId: meta.datasetId, accessToken, events: [event], testEventCode: meta.testEventCode, http });
  return result.ok
    ? { ok: true, message: `Meta received the test event "${eventName}". Look for it in Events Manager → Test events.` }
    : { ok: false, message: result.message };
}

// ─── The scheduled sender ─────────────────────────────────────────────────

/** Create a waiting event for every newly reached stage of a Meta lead. */
async function queueNewStages(settings, now) {
  const organization = settings.organization;
  const since = new Date(Math.max(new Date(settings.meta.enabledAt || 0).getTime(), now.getTime() - SEVEN_DAYS));
  const items = await LeadCaptureItem.find({
    organization,
    channel: { $in: META_CHANNELS },
    status: { $in: ['accepted', 'duplicate'] },
    createdAt: { $gte: new Date(now.getTime() - 90 * 86400000) },
    $or: [{ lead: { $ne: null } }, { duplicateOf: { $ne: null } }],
  })
    .select('lead duplicateOf')
    .sort({ createdAt: -1 })
    .limit(2000)
    .lean();
  const itemByLead = new Map();
  for (const i of items) {
    const id = String(i.lead || i.duplicateOf);
    if (!itemByLead.has(id)) itemByLead.set(id, i._id);
  }
  if (!itemByLead.size) return 0;

  const leads = await Lead.find({ organization, _id: { $in: [...itemByLead.keys()] }, statusChangedAt: { $gte: since } })
    .select('status statusHistory statusChangedAt updatedAt')
    .lean();
  if (!leads.length) return 0;
  const existing = await LeadCaptureAdEvent.find({ organization, platform: 'meta', lead: { $in: leads.map((l) => l._id) } })
    .select('lead stage')
    .lean();
  const have = new Set(existing.map((e) => `${e.lead}|${e.stage}`));

  let queued = 0;
  for (const lead of leads) {
    for (const key of AD_STAGE_KEYS) {
      const stage = settings.meta.stages?.[key];
      if (!stage?.on || !stage.eventName || have.has(`${lead._id}|${key}`)) continue;
      const at = stageReachedAt(lead, AD_STAGES[key]);
      if (!at || at < since) continue;
      try {
        await LeadCaptureAdEvent.create({
          organization, platform: 'meta', lead: lead._id, item: itemByLead.get(String(lead._id)),
          stage: key, eventName: stage.eventName, eventTime: at, status: 'waiting', nextAttemptAt: now,
        });
        queued += 1;
      } catch (err) {
        if (err?.code !== 11000) throw err; // already queued by an earlier run
      }
    }
  }
  return queued;
}

/** Send what is due for one company. */
async function sendDue(settings, now, http) {
  const organization = settings.organization;
  const due = await LeadCaptureAdEvent.find({
    organization, platform: 'meta', status: { $in: ['waiting', 'failed'] }, nextAttemptAt: { $lte: now },
  }).limit(200);
  if (!due.length) return { sent: 0, failed: 0 };

  const sendable = [];
  for (const ev of due) {
    if (now - ev.eventTime > SEVEN_DAYS) {
      ev.status = 'given_up';
      ev.lastError = 'Too old for Meta to accept (Meta takes events up to 7 days old).';
      await ev.save();
    } else {
      sendable.push(ev);
    }
  }
  if (!sendable.length) return { sent: 0, failed: 0 };

  const leads = await Lead.find({ organization, _id: { $in: sendable.map((e) => e.lead) } }).select('email phone').lean();
  const leadById = new Map(leads.map((l) => [String(l._id), l]));
  const items = await LeadCaptureItem.find({ organization, _id: { $in: sendable.map((e) => e.item).filter(Boolean) } })
    .select('details.metaLeadId details.email')
    .lean();
  const itemById = new Map(items.map((i) => [String(i._id), i]));

  const accessToken = keyOf(settings);
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < sendable.length; i += 50) {
    const batch = sendable.slice(i, i + 50);
    const events = batch.map((ev) => {
      const lead = leadById.get(String(ev.lead)) || {};
      const item = itemById.get(String(ev.item)) || {};
      return buildMetaEvent({
        eventName: ev.eventName,
        eventTime: ev.eventTime,
        metaLeadId: item.details?.metaLeadId,
        email: lead.email || item.details?.email,
        phone: lead.phone,
      });
    });
    const result = await postToMeta({ datasetId: settings.meta.datasetId, accessToken, events, http });
    for (const ev of batch) {
      ev.attempts += 1;
      if (result.ok) {
        ev.status = 'sent';
        ev.sentAt = now;
        ev.traceId = result.traceId;
        ev.lastError = '';
        sent += 1;
      } else {
        ev.lastError = result.message;
        ev.status = ev.attempts >= MAX_ATTEMPTS ? 'given_up' : 'failed';
        ev.nextAttemptAt = new Date(now.getTime() + BACKOFF_MINUTES[Math.min(ev.attempts - 1, BACKOFF_MINUTES.length - 1)] * 60000);
        failed += 1;
      }
      await ev.save();
    }
    await LeadCaptureAdSettings.updateOne(
      { _id: settings._id },
      result.ok
        ? { $set: { 'meta.lastSentAt': now, 'meta.lastError': '' } }
        : { $set: { 'meta.lastError': result.message, 'meta.lastErrorAt': now } }
    );
    if (!result.ok && result.auth) break; // a bad key fails every batch; wait for a new one
  }
  return { sent, failed };
}

let running = false;

/** One run of the scheduled sender over every company that switched it on. */
export async function runMetaSender({ now = new Date(), http } = {}) {
  if (running) return null;
  running = true;
  const totals = { companies: 0, queued: 0, sent: 0, failed: 0 };
  try {
    const all = await LeadCaptureAdSettings.find({ 'meta.enabled': true })
      .select('+meta.accessTokenEnc')
      .lean();
    for (const settings of all) {
      if (!settings.meta?.datasetId || !settings.meta?.accessTokenEnc) continue;
      totals.companies += 1;
      try {
        totals.queued += await queueNewStages(settings, now);
        const r = await sendDue(settings, now, http);
        totals.sent += r.sent;
        totals.failed += r.failed;
      } catch (err) {
        console.error('[leadcapture] Meta sender failed for one company:', err.message);
      }
    }
    return totals;
  } finally {
    running = false;
  }
}

/** Try an event again now ("Try again" in the log). */
export async function retryEventNow(organization, eventId) {
  const ev = await LeadCaptureAdEvent.findOne({ _id: eventId, organization, platform: 'meta' });
  if (!ev) return null;
  if (ev.status === 'sent') return ev;
  ev.status = 'failed';
  ev.nextAttemptAt = new Date();
  if (ev.attempts >= MAX_ATTEMPTS) ev.attempts = MAX_ATTEMPTS - 1;
  await ev.save();
  return ev;
}
