// File: services/leadcapture/sourceService.js
// Setting up lead sources and "tell the ads" for a company, and the shapes the
// website and the iPhone app read. Private parts are encrypted at rest
// (utils/encryption.js); the Meta access key is never returned, only its last
// four characters.

import mongoose from 'mongoose';
import LeadCaptureSource, { SOURCE_KINDS } from '../../models/leadCaptureSourceModel.js';
import LeadCaptureItem from '../../models/leadCaptureItemModel.js';
import LeadCaptureAdSettings, { AD_STAGE_KEYS, AD_STAGES } from '../../models/leadCaptureAdSettingsModel.js';
import Project from '../../models/projectModel.js';
import Organization from '../../models/organizationModel.js';
import { encrypt, decrypt } from '../../utils/encryption.js';
import {
  newToken, hashToken, addressFor, newGoogleKey, conversionsFileFor, emailDomain,
} from './tokens.js';
import { SOURCE_INFO, FIELD_GUIDE, AD_GUIDES, shareText } from './guides.js';
import { buildSnippets } from './snippets.js';
import { activePeople } from './assignment.js';
import { cleanText } from './normalize.js';

export const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

const idOf = (v) => (v && v._id ? String(v._id) : v ? String(v) : null);
const last4 = (s) => (s ? String(s).slice(-4) : '');

// ─── Views ────────────────────────────────────────────────────────────────

/** What the screens show for one source. `source` must be loaded with +tokenEnc (+googleKeyEnc). */
export function sourceView(kind, source) {
  const info = SOURCE_INFO[kind];
  const base = {
    kind,
    title: info.title,
    blurb: info.blurb,
    addressLabel: info.addressLabel,
    steps: info.steps,
    fieldGuide: kind === 'connector' || kind === 'portal_push' ? FIELD_GUIDE : [],
    addressType: kind === 'portal_email' ? 'email' : 'web',
  };
  if (!source) return { ...base, setUp: false, enabled: false };
  const token = source.tokenEnc ? decrypt(source.tokenEnc) : null;
  const address = token ? addressFor(kind, token) : null;
  const googleKey = kind === 'google_ads' && source.googleKeyEnc ? decrypt(source.googleKeyEnc) : undefined;
  return {
    ...base,
    id: String(source._id),
    setUp: true,
    enabled: Boolean(source.enabled),
    address,
    googleKey,
    shareText: shareText(kind, address, { googleKey }),
    defaultProject: idOf(source.defaultProject),
    assignment: {
      mode: source.assignment?.mode || 'one',
      users: (source.assignment?.users || []).map(idOf),
    },
    allowedSites: source.allowedSites || [],
    thankYouUrl: source.thankYouUrl || '',
    addressMadeAt: source.tokenCreatedAt || source.createdAt,
    lastReceivedAt: source.lastReceivedAt,
    receivedCount: source.receivedCount || 0,
  };
}

const SECRET_FIELDS = '+tokenEnc +googleKeyEnc';

/** Every kind of source, set up or not, plus counts for the top of the screen. */
export async function listSources(organization) {
  const sources = await LeadCaptureSource.find({ organization }).select(SECRET_FIELDS).lean();
  const byKind = new Map(sources.map((s) => [s.kind, s]));
  const since = new Date(Date.now() - 7 * 86400000);
  const [needsYou, recent] = await Promise.all([
    LeadCaptureItem.countDocuments({ organization, status: 'review' }),
    LeadCaptureItem.aggregate([
      { $match: { organization: new mongoose.Types.ObjectId(String(organization)), createdAt: { $gte: since } } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]),
  ]);
  const lastWeek = Object.fromEntries(recent.map((r) => [r._id, r.n]));
  const waiting = await LeadCaptureItem.findOne({ organization, status: 'review', reasonCode: 'confirm_forwarding' })
    .sort({ createdAt: -1 })
    .select('forwardingConfirmation createdAt')
    .lean();
  return {
    sources: SOURCE_KINDS.map((k) => sourceView(k, byKind.get(k))),
    counts: { needsYou, lastWeek },
    forwardingConfirmation: waiting ? { ...waiting.forwardingConfirmation, itemId: String(waiting._id), at: waiting.createdAt } : null,
    emailDomain: emailDomain(),
  };
}

// ─── Setting up ───────────────────────────────────────────────────────────

const assertKind = (kind) => {
  if (!SOURCE_KINDS.includes(kind)) throw httpError(404, 'That lead source does not exist.');
};

function siteOf(value) {
  const s = cleanText(value, 200).toLowerCase();
  if (!s) return '';
  try {
    const url = new URL(/^https?:\/\//.test(s) ? s : `https://${s}`);
    return url.hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function validThankYou(value) {
  const s = cleanText(value, 500);
  if (!s) return '';
  try {
    const url = new URL(s);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('bad');
    return url.toString();
  } catch {
    throw httpError(400, 'The thank-you page must be a full web address, starting with https://');
  }
}

/** Set a source up (makes its private address) and/or change its settings. */
export async function saveSource(organization, kind, user, body = {}) {
  assertKind(kind);
  let source = await LeadCaptureSource.findOne({ organization, kind }).select(SECRET_FIELDS);
  if (!source) {
    const token = newToken();
    source = new LeadCaptureSource({
      organization,
      kind,
      enabled: true,
      tokenHash: hashToken(token),
      tokenEnc: encrypt(token),
      tokenCreatedAt: new Date(),
      assignment: { mode: 'one', users: [user._id] },
      createdBy: user._id,
    });
    if (kind === 'google_ads') {
      const key = newGoogleKey();
      source.googleKeyEnc = encrypt(key);
      source.googleKeyHint = last4(key);
    }
    const projects = await Project.find({ organization }).select('_id').limit(2).lean();
    if (projects.length === 1) source.defaultProject = projects[0]._id;
  }

  if (body.enabled !== undefined) source.enabled = body.enabled === true || body.enabled === 'true';

  if (body.defaultProject !== undefined) {
    if (!body.defaultProject) source.defaultProject = null;
    else {
      if (!mongoose.isValidObjectId(body.defaultProject)) throw httpError(400, 'That project was not found.');
      const ok = await Project.exists({ _id: body.defaultProject, organization });
      if (!ok) throw httpError(400, 'That project was not found.');
      source.defaultProject = body.defaultProject;
    }
  }

  if (body.assignment !== undefined) {
    const mode = body.assignment?.mode === 'turns' ? 'turns' : 'one';
    const wanted = Array.isArray(body.assignment?.users) ? body.assignment.users.slice(0, 50) : [];
    const people = await activePeople(organization, wanted);
    if (!people.length) throw httpError(400, 'Choose at least one person to give new leads to.');
    source.assignment = { mode, users: people, nextIndex: source.assignment?.nextIndex || 0 };
  }

  if (kind === 'website') {
    if (body.allowedSites !== undefined) {
      const list = (Array.isArray(body.allowedSites) ? body.allowedSites : String(body.allowedSites || '').split(/[\s,]+/))
        .map(siteOf).filter(Boolean);
      source.allowedSites = [...new Set(list)].slice(0, 10);
    }
    if (body.thankYouUrl !== undefined) source.thankYouUrl = validThankYou(body.thankYouUrl);
  }

  if (kind === 'google_ads' && body.googleKey !== undefined) {
    const key = String(body.googleKey || '').trim();
    if (!/^[A-Za-z0-9_\-.]{8,100}$/.test(key)) {
      throw httpError(400, 'The key must be 8 to 100 letters, numbers, dashes or dots, with no spaces.');
    }
    source.googleKeyEnc = encrypt(key);
    source.googleKeyHint = last4(key);
  }

  source.updatedBy = user._id;
  await source.save();
  return sourceView(kind, source.toObject());
}

/** "Make a new address": the old one stops working at once. */
export async function newAddress(organization, kind, user) {
  assertKind(kind);
  const source = await LeadCaptureSource.findOne({ organization, kind }).select(SECRET_FIELDS);
  if (!source) throw httpError(404, 'Set this lead source up first.');
  const token = newToken();
  source.tokenHash = hashToken(token);
  source.tokenEnc = encrypt(token);
  source.tokenCreatedAt = new Date();
  source.updatedBy = user._id;
  await source.save();
  return sourceView(kind, source.toObject());
}

/** The ready-made website form and JavaScript, with the company's projects. */
export async function websiteSnippets(organization) {
  const source = await LeadCaptureSource.findOne({ organization, kind: 'website' }).select('+tokenEnc').lean();
  if (!source?.tokenEnc) throw httpError(404, 'Set up the website form first.');
  const [projects, org] = await Promise.all([
    Project.find({ organization }).select('name').sort({ name: 1 }).lean(),
    Organization.findById(organization).select('name').lean(),
  ]);
  const address = addressFor('website', decrypt(source.tokenEnc));
  return { address, ...buildSnippets({ address, projects, companyName: org?.name || '' }) };
}

// ─── Telling the ads ──────────────────────────────────────────────────────

async function adSettingsDoc(organization, secrets = '') {
  const find = () => {
    const q = LeadCaptureAdSettings.findOne({ organization });
    return secrets ? q.select(secrets) : q;
  };
  let doc = await find();
  if (!doc) {
    try {
      await LeadCaptureAdSettings.create({ organization });
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
    doc = await find();
  }
  return doc;
}

export function adSettingsView(doc) {
  const g = doc?.google || {};
  const m = doc?.meta || {};
  const stages = (src, pick) => Object.fromEntries(AD_STAGE_KEYS.map((k) => [k, { status: AD_STAGES[k], ...pick(src?.stages?.[k] || {}) }]));
  return {
    google: {
      ...AD_GUIDES.google,
      enabled: Boolean(g.enabled),
      fileAddress: g.fileTokenEnc ? conversionsFileFor(decrypt(g.fileTokenEnc)) : null,
      currency: g.currency || 'INR',
      stages: stages(g, (s) => ({ on: s.on !== false, name: s.name || '', value: s.value ?? null, useBookingValue: Boolean(s.useBookingValue) })),
      lastFetchedAt: g.lastFetchedAt || null,
      lastFetchRows: g.lastFetchRows || 0,
    },
    meta: {
      ...AD_GUIDES.meta,
      enabled: Boolean(m.enabled),
      datasetId: m.datasetId || '',
      keySaved: Boolean(m.keyHint),
      keyHint: m.keyHint || '',
      testEventCode: m.testEventCode || '',
      stages: stages(m, (s) => ({ on: s.on !== false, eventName: s.eventName || '' })),
      lastSentAt: m.lastSentAt || null,
      lastError: m.lastError || '',
      lastErrorAt: m.lastErrorAt || null,
      lastTest: m.lastTest?.at ? m.lastTest : null,
    },
  };
}

export async function getAdSettings(organization) {
  const doc = await adSettingsDoc(organization, '+google.fileTokenEnc');
  return adSettingsView(doc?.toObject ? doc.toObject() : doc);
}

export async function saveGoogle(organization, user, body = {}) {
  const doc = await adSettingsDoc(organization, '+google.fileTokenEnc');
  if (body.stages && typeof body.stages === 'object') {
    for (const k of AD_STAGE_KEYS) {
      const s = body.stages[k];
      if (!s || typeof s !== 'object') continue;
      const cur = doc.google.stages[k] || {};
      if (s.on !== undefined) cur.on = s.on === true;
      if (s.name !== undefined) cur.name = cleanText(s.name, 100);
      if (s.value !== undefined) {
        const v = s.value === null || s.value === '' ? null : Number(s.value);
        if (v !== null && (!Number.isFinite(v) || v < 0)) throw httpError(400, 'A value must be a number of rupees, or left empty.');
        cur.value = v;
      }
      if (k === 'booked' && s.useBookingValue !== undefined) cur.useBookingValue = s.useBookingValue === true;
      if (cur.on && !cur.name) throw httpError(400, `Give a conversion name for "${AD_STAGES[k]}", exactly as it is in Google Ads.`);
      doc.google.stages[k] = cur;
    }
  }
  if (body.enabled !== undefined) {
    const on = body.enabled === true;
    if (on && !AD_STAGE_KEYS.some((k) => doc.google.stages[k]?.on && doc.google.stages[k]?.name)) {
      throw httpError(400, 'Choose at least one stage to tell Google about.');
    }
    if (on && !doc.google.fileTokenEnc) {
      const token = newToken();
      doc.google.fileTokenHash = hashToken(token);
      doc.google.fileTokenEnc = encrypt(token);
    }
    if (on && !doc.google.enabled) doc.google.enabledAt = new Date();
    doc.google.enabled = on;
  }
  doc.updatedBy = user._id;
  await doc.save();
  return adSettingsView(doc.toObject());
}

export async function newGoogleFileAddress(organization, user) {
  const doc = await adSettingsDoc(organization, '+google.fileTokenEnc');
  const token = newToken();
  doc.google.fileTokenHash = hashToken(token);
  doc.google.fileTokenEnc = encrypt(token);
  doc.updatedBy = user._id;
  await doc.save();
  return adSettingsView(doc.toObject());
}

export async function saveMeta(organization, user, body = {}) {
  const doc = await adSettingsDoc(organization, '+google.fileTokenEnc +meta.accessTokenEnc');
  if (body.datasetId !== undefined) {
    const id = String(body.datasetId || '').trim();
    if (id && !/^\d{8,20}$/.test(id)) throw httpError(400, 'The dataset id is a long number. Copy it from Events Manager.');
    doc.meta.datasetId = id;
  }
  if (body.accessToken !== undefined && String(body.accessToken || '').trim()) {
    const key = String(body.accessToken).trim();
    if (key.length < 20 || key.length > 600 || /\s/.test(key)) throw httpError(400, 'That does not look like an access key from Meta. Copy it again from Events Manager.');
    doc.meta.accessTokenEnc = encrypt(key);
    doc.meta.keyHint = last4(key);
    doc.meta.lastError = '';
  }
  if (body.testEventCode !== undefined) {
    const code = String(body.testEventCode || '').trim();
    if (code && !/^[A-Za-z0-9]{3,30}$/.test(code)) throw httpError(400, 'The test code is letters and numbers, for example TEST12345.');
    doc.meta.testEventCode = code;
  }
  if (body.stages && typeof body.stages === 'object') {
    for (const k of AD_STAGE_KEYS) {
      const s = body.stages[k];
      if (!s || typeof s !== 'object') continue;
      const cur = doc.meta.stages[k] || {};
      if (s.on !== undefined) cur.on = s.on === true;
      if (s.eventName !== undefined) cur.eventName = cleanText(s.eventName, 60);
      if (cur.on && !cur.eventName) throw httpError(400, `Give a name for "${AD_STAGES[k]}".`);
      doc.meta.stages[k] = cur;
    }
  }
  if (body.enabled !== undefined) {
    const on = body.enabled === true;
    if (on && (!doc.meta.datasetId || !doc.meta.accessTokenEnc)) {
      throw httpError(400, 'Paste your dataset id and access key from Meta before switching this on.');
    }
    if (on && !doc.meta.enabled) doc.meta.enabledAt = new Date();
    doc.meta.enabled = on;
  }
  doc.updatedBy = user._id;
  await doc.save();
  return adSettingsView(doc.toObject());
}

export async function forgetMetaKey(organization, user) {
  const doc = await adSettingsDoc(organization, '+google.fileTokenEnc +meta.accessTokenEnc');
  doc.meta.accessTokenEnc = undefined;
  doc.meta.keyHint = '';
  doc.meta.enabled = false;
  doc.updatedBy = user._id;
  await doc.save();
  return adSettingsView(doc.toObject());
}

/** The settings with the Meta key, for sending a test. Internal only. */
export const adSettingsWithKey = (organization) => adSettingsDoc(organization, '+meta.accessTokenEnc');
