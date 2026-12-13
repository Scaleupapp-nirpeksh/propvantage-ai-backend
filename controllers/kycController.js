// File: controllers/kycController.js
// "Check PAN, Aadhaar and GST": for buyers and co-applicants on a lead (and so
// on its booking), for a developer's channel partner firms, and for a channel
// partner's own firm. Plus Settings → Identity checks, where the owner
// connects the company's own Surepass / Signzy / Karza account.
//
// Who may do what:
//   see results   kyc:check, or the right to see the record (leads:view,
//                 channel_partners:view; cp_org:view for a partner's firm)
//   run checks    kyc:check (developer) / cp_kyc:check (channel partner)
//   provider      kyc:manage_provider
// The lead's own access rules (project access, a sales executive sees only
// their own leads) apply to every lead route. Numbers are always shown
// masked; Aadhaar only ever as its last 4 digits.

import asyncHandler from 'express-async-handler';
import mongoose from 'mongoose';
import Lead from '../models/leadModel.js';
import ChannelPartner from '../models/channelPartnerModel.js';
import Organization from '../models/organizationModel.js';
import User from '../models/userModel.js';
import KycRecord from '../models/kycRecordModel.js';
import KycCheckLog, { indiaMonth } from '../models/kycCheckLogModel.js';
import KycProviderConnection from '../models/kycProviderConnectionModel.js';
import { PERMISSIONS, CP_PERMISSIONS } from '../config/permissions.js';
import { verifyProjectAccess } from '../utils/projectAccessHelper.js';
import { canSeeFullPayoutDetails } from '../utils/channelPartnerView.js';
import { encrypt } from '../utils/encryption.js';
import { logAuditEvent } from '../utils/auditLogger.js';
import { KycError } from '../services/kyc/kycError.js';
import { leadSubject, channelPartnerSubject, cpOrgSubject, personOf } from '../services/kyc/kycSubjects.js';
import {
  runPanCheck, runGstinCheck, runAadhaarCheck, runLinkCheck, buildSubjectView, logCheck,
} from '../services/kyc/kycService.js';
import { getKycProvider, listKycProviders } from '../services/kyc/providers/index.js';
import { STATUS_TEXT } from '../services/kyc/kycPresent.js';

// For tests: a stand-in for the provider's web address.
let httpForTests = null;
export const setKycHttpForTesting = (http) => { httpForTests = http; };

const perms = (req) => req.userPermissions || [];
const can = (req, perm) => Boolean(req.isOwner) || perms(req).includes(perm);

/** Turn a KycError into the response status + a plain message. */
const fail = (res, err) => {
  if (err instanceof KycError) {
    res.status(err.status || 400);
    throw new Error(err.message);
  }
  throw err;
};

const notFound = (res, what) => {
  res.status(404);
  throw new Error(`We could not find this ${what}.`);
};

const userNames = async (ids) => {
  const users = await User.find({ _id: { $in: ids } }).select('firstName lastName').lean();
  return Object.fromEntries(users.map((u) => [String(u._id), [u.firstName, u.lastName].filter(Boolean).join(' ')]));
};

// ─── Loading what is being checked, with the record's own access rules ────────

const LEAD_FIELDS = 'firstName lastName profile kyc coApplicants project assignedTo organization';

const loadLead = async (req, res) => {
  const { leadId } = req.params;
  if (!mongoose.isValidObjectId(leadId)) notFound(res, 'lead');
  const lead = await Lead.findOne({ _id: leadId, organization: req.user.organization }).select(LEAD_FIELDS);
  if (!lead) notFound(res, 'lead');
  verifyProjectAccess(req, res, lead.project);
  if (req.user.role === 'Sales Executive' && lead.assignedTo && String(lead.assignedTo) !== String(req.user._id)) {
    res.status(403);
    throw new Error('You can only open leads that are assigned to you.');
  }
  return lead;
};

const loadChannelPartner = async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) notFound(res, 'channel partner');
  const cp = await ChannelPartner.findOne({ _id: id, organization: req.user.organization });
  if (!cp) notFound(res, 'channel partner');
  return cp;
};

const loadCpOrg = async (req, res) => {
  const org = await Organization.findById(req.user.organization).select('name category type');
  if (!org || org.type !== 'channel_partner') notFound(res, 'firm');
  const record = await KycRecord.findOne({ organization: org._id, subjectType: 'cp_org', subjectId: org._id, person: 'firm' });
  return { org, record };
};

/** Names for "the same PAN is also on …", without naming leads the reader may not open. */
const lookupsFor = (req) => ({
  async nameOf(rec) {
    if (rec.subjectType === 'lead') {
      const lead = await Lead.findOne({ _id: rec.subjectId, organization: req.user.organization })
        .select('firstName lastName coApplicants.name project')
        .lean();
      if (!lead) return null;
      const buyer = [lead.firstName, lead.lastName].filter(Boolean).join(' ');
      const visible = req.hasFullProjectAccess || (req.accessibleProjectIds || []).includes(String(lead.project));
      if (rec.person === 'buyer') return visible ? `${buyer} (buyer)` : 'a buyer in a project you cannot open';
      const i = Number(String(rec.person).split(':')[1]);
      const co = lead.coApplicants?.[i];
      if (!co) return null;
      return visible ? `${co.name || 'a co-applicant'} (co-applicant of ${buyer})` : 'a co-applicant in a project you cannot open';
    }
    if (rec.subjectType === 'channel_partner') {
      const cp = await ChannelPartner.findOne({ _id: rec.subjectId, organization: req.user.organization }).select('firmName').lean();
      return cp ? `${cp.firmName} (channel partner)` : null;
    }
    return null;
  },
});

const viewOf = (req, subject, { canCheck, maskGstin = true }) =>
  buildSubjectView(subject, { canCheck, userNames, lookups: lookupsFor(req), maskGstin });

const checked = (person, kind) => ({ person, kind });

// ─── Buyers and co-applicants (lead / booking) ────────────────────────────────

const devCanCheck = (req) => can(req, PERMISSIONS.KYC.CHECK);

/** @route GET /api/kyc/leads/:leadId */
export const getLeadChecks = asyncHandler(async (req, res) => {
  const lead = await loadLead(req, res);
  res.json({ success: true, data: await viewOf(req, leadSubject(lead), { canCheck: devCanCheck(req) }) });
});

const leadCheck = (runner) =>
  asyncHandler(async (req, res) => {
    const lead = await loadLead(req, res);
    const subject = leadSubject(lead);
    const person = String(req.body?.person ?? 'buyer');
    if (!personOf(subject, person)) {
      res.status(400);
      throw new Error('Choose the buyer or one of the co-applicants.');
    }
    try {
      await runner({ req, subject, person, lead });
    } catch (err) {
      fail(res, err);
    }
    const fresh = await Lead.findOne({ _id: lead._id, organization: req.user.organization }).select(LEAD_FIELDS);
    res.json({ success: true, data: { ...(await viewOf(req, leadSubject(fresh || lead), { canCheck: true })), checked: checked(person, runner.kind) } });
  });

const panRunner = Object.assign(
  ({ req, subject, person }) => runPanCheck({ subject, person, user: req.user, value: req.body?.pan, http: httpForTests }),
  { kind: 'pan' }
);
const gstinRunner = Object.assign(
  ({ req, subject, person }) => runGstinCheck({ subject, person, user: req.user, value: req.body?.gstin, http: httpForTests }),
  { kind: 'gstin' }
);
const linkRunner = Object.assign(
  ({ req, subject, person }) => runLinkCheck({ subject, person, user: req.user, http: httpForTests }),
  { kind: 'panAadhaarLink' }
);

/** Save the verified last 4 digits on the lead when none are saved yet. */
const saveLast4OnLead = (lead) => async (p, last4) => {
  const filter = { _id: lead._id, organization: lead.organization, [p.aadhaarLast4Path]: { $in: [null, ''] } };
  if (p.person.startsWith('co:')) filter[`coApplicants.${p.person.slice(3)}.name`] = p.name;
  await Lead.updateOne(filter, { $set: { [p.aadhaarLast4Path]: last4 } });
};

const qrRunner = Object.assign(
  async ({ req, subject, person, lead }) => {
    const qrText = typeof req.body?.qrText === 'string' ? req.body.qrText : '';
    // The scanned text is not kept anywhere: drop it from the request at once.
    if (req.body) delete req.body.qrText;
    return runAadhaarCheck({ subject, person, user: req.user, method: 'secure_qr', qrText, onLast4: saveLast4OnLead(lead) });
  },
  { kind: 'aadhaar' }
);

const offlineRunner = Object.assign(
  async ({ req, subject, person, lead }) => {
    const file = req.file;
    if (!file?.buffer?.length) {
      throw new KycError('Choose the Aadhaar offline file (a ZIP file) to upload.', { status: 400 });
    }
    try {
      return await runAadhaarCheck({
        subject, person, user: req.user, method: 'offline_xml',
        zipBuffer: file.buffer, shareCode: req.body?.shareCode, onLast4: saveLast4OnLead(lead),
      });
    } finally {
      // The upload lived only in memory; wipe it now.
      file.buffer.fill(0);
      req.file = undefined;
      if (req.body) delete req.body.shareCode;
    }
  },
  { kind: 'aadhaar' }
);

/** @route POST /api/kyc/leads/:leadId/pan   { person } */
export const checkLeadPan = leadCheck(panRunner);
/** @route POST /api/kyc/leads/:leadId/gstin { person, gstin? } */
export const checkLeadGstin = leadCheck(gstinRunner);
/** @route POST /api/kyc/leads/:leadId/pan-aadhaar-link { person } */
export const checkLeadPanAadhaarLink = leadCheck(linkRunner);
/** @route POST /api/kyc/leads/:leadId/aadhaar/qr { person, qrText } */
export const checkLeadAadhaarQr = leadCheck(qrRunner);
/** @route POST /api/kyc/leads/:leadId/aadhaar/offline  multipart: file, shareCode, person */
export const checkLeadAadhaarOffline = leadCheck(offlineRunner);

// ─── Developer's channel partner firms ────────────────────────────────────────

/** @route GET /api/kyc/channel-partners/:id */
export const getChannelPartnerChecks = asyncHandler(async (req, res) => {
  const cp = await loadChannelPartner(req, res);
  res.json({
    success: true,
    data: await viewOf(req, channelPartnerSubject(cp), { canCheck: devCanCheck(req), maskGstin: !canSeeFullPayoutDetails(req) }),
  });
});

const cpFirmCheck = (runner) =>
  asyncHandler(async (req, res) => {
    const cp = await loadChannelPartner(req, res);
    const subject = channelPartnerSubject(cp);
    try {
      // The firm's PAN and GST number are the ones saved on the firm; changing
      // them follows the firm's own rules (only people who pay commission).
      await runner({ req: { body: {}, user: req.user }, subject, person: 'firm' });
    } catch (err) {
      fail(res, err);
    }
    res.json({
      success: true,
      data: { ...(await viewOf(req, subject, { canCheck: true, maskGstin: !canSeeFullPayoutDetails(req) })), checked: checked('firm', runner.kind) },
    });
  });

/** @route POST /api/kyc/channel-partners/:id/pan */
export const checkChannelPartnerPan = cpFirmCheck(panRunner);
/** @route POST /api/kyc/channel-partners/:id/gstin */
export const checkChannelPartnerGstin = cpFirmCheck(gstinRunner);

// ─── A channel partner's own firm ─────────────────────────────────────────────

const cpCanCheck = (req) => can(req, CP_PERMISSIONS.KYC.CHECK);

/** @route GET /api/kyc/my-firm */
export const getMyFirmChecks = asyncHandler(async (req, res) => {
  const { org, record } = await loadCpOrg(req, res);
  res.json({ success: true, data: await viewOf(req, cpOrgSubject(org, record), { canCheck: cpCanCheck(req), maskGstin: false }) });
});

const myFirmCheck = (runner) =>
  asyncHandler(async (req, res) => {
    const { org, record } = await loadCpOrg(req, res);
    const subject = cpOrgSubject(org, record);
    try {
      await runner({ req, subject, person: 'firm' });
    } catch (err) {
      fail(res, err);
    }
    const again = await loadCpOrg(req, res);
    res.json({
      success: true,
      data: { ...(await viewOf(req, cpOrgSubject(again.org, again.record), { canCheck: true, maskGstin: false })), checked: checked('firm', runner.kind) },
    });
  });

/** @route POST /api/kyc/my-firm/pan   { pan } */
export const checkMyFirmPan = myFirmCheck(panRunner);
/** @route POST /api/kyc/my-firm/gstin { gstin } */
export const checkMyFirmGstin = myFirmCheck(gstinRunner);

// ─── Settings → Identity checks (the company's own provider account) ─────────

const presentConnection = (c) => {
  if (!c) return null;
  const provider = getKycProvider(c.provider);
  return {
    provider: c.provider,
    providerName: provider?.name || c.provider,
    tried: Boolean(provider?.verified),
    supports: provider ? { ...provider.supports } : {},
    environment: c.environment,
    status: c.status,
    keyHint: c.credentialHint ? `••••${c.credentialHint}` : '',
    lastTestedAt: c.lastTestedAt || null,
    lastTestOk: c.lastTestOk ?? null,
    lastTestMessage: c.lastTestMessage || '',
    connectedAt: c.connectedAt || c.createdAt || null,
  };
};

const lastMonths = (n, now = new Date()) => {
  const out = [];
  const [y, m] = indiaMonth(now).split('-').map(Number);
  for (let i = 0; i < n; i += 1) {
    const d = new Date(Date.UTC(y, m - 1 - i, 15));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return out;
};

const KIND_TEXT = { pan: 'PAN', gstin: 'GST number', aadhaar: 'Aadhaar', pan_aadhaar_link: 'PAN–Aadhaar link', test: 'Connection test' };

const usageFor = async (organization) => {
  const months = lastMonths(6);
  const rows = await KycCheckLog.aggregate([
    { $match: { organization: new mongoose.Types.ObjectId(String(organization)), billable: true, month: { $in: months } } },
    { $group: { _id: { month: '$month', kind: '$kind' }, count: { $sum: 1 } } },
  ]);
  return months.map((month) => {
    const mine = rows.filter((r) => r._id.month === month);
    const byKind = Object.fromEntries(mine.map((r) => [r._id.kind, r.count]));
    return { month, total: mine.reduce((s, r) => s + r.count, 0), byKind };
  });
};

const audit = (req, action, message) =>
  logAuditEvent({ action, severity: 'info', message, actor: { userId: req.user._id, email: req.user.email }, organization: req.user.organization, req });

/** @route GET /api/kyc/provider */
export const getProviderSettings = asyncHandler(async (req, res) => {
  const connection = await KycProviderConnection.findOne({ organization: req.user.organization }).lean();
  const usage = await usageFor(req.user.organization);
  res.json({
    success: true,
    data: {
      connection: presentConnection(connection),
      providers: listKycProviders(),
      usage: { thisMonth: usage[0], months: usage },
    },
  });
});

const testWith = async (provider, ctx) => {
  try {
    const { message } = await provider.testConnection(ctx);
    return { ok: true, message, auth: false };
  } catch (err) {
    if (!(err instanceof KycError)) throw err;
    return { ok: false, message: err.message, auth: Boolean(err.auth) };
  }
};

/**
 * Connect (or change) the company's provider account. The key is tested first;
 * a key the provider refuses is not saved.
 * @route PUT /api/kyc/provider   { provider, environment, key }
 */
export const saveProviderSettings = asyncHandler(async (req, res) => {
  const providerId = String(req.body?.provider || '');
  const provider = getKycProvider(providerId);
  if (!provider) {
    res.status(400);
    throw new Error('Choose Surepass, Signzy or Karza.');
  }
  const environment = req.body?.environment === 'test' ? 'test' : 'live';
  const typedKey = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  if (typedKey.length > 1000 || /\s/.test(typedKey)) {
    res.status(400);
    throw new Error(`That does not look like a key from ${provider.name}. Please copy it again.`);
  }

  const existing = await KycProviderConnection.findOne({ organization: req.user.organization }).select('+credentials');
  let key = typedKey;
  if (!key && existing && existing.provider === providerId && existing.credentials?.key) {
    const { decrypt } = await import('../utils/encryption.js');
    key = decrypt(existing.credentials.key);
  }
  if (!key) {
    res.status(400);
    throw new Error(`Paste your key from ${provider.name}.`);
  }

  const test = await testWith(provider, { credentials: { key }, environment, providerName: provider.name, http: httpForTests });
  await logCheck({
    organization: req.user.organization, kind: 'test', method: 'provider', provider: providerId, billable: false,
    outcome: test.ok ? 'ok' : 'error', message: test.ok ? '' : test.message, by: req.user._id,
  });
  if (!test.ok && test.auth) {
    res.status(400);
    throw new Error(test.message);
  }

  const now = new Date();
  const doc = existing || new KycProviderConnection({ organization: req.user.organization });
  doc.provider = providerId;
  doc.environment = environment;
  doc.credentials = { key: encrypt(key) };
  doc.credentialHint = key.slice(-4);
  doc.status = test.ok ? 'connected' : 'error';
  doc.lastTestedAt = now;
  doc.lastTestOk = test.ok;
  doc.lastTestMessage = test.ok ? test.message : `Saved, but the test did not work: ${test.message}`;
  doc.connectedBy = req.user._id;
  if (!existing) doc.connectedAt = now;
  await doc.save();
  audit(req, 'KYC_PROVIDER_CONNECTED', `Identity checks connected to ${provider.name} (${environment})`);

  const fresh = await KycProviderConnection.findById(doc._id).lean();
  res.json({ success: true, data: { connection: presentConnection(fresh) } });
});

/** @route POST /api/kyc/provider/test */
export const testProviderSettings = asyncHandler(async (req, res) => {
  const existing = await KycProviderConnection.findOne({ organization: req.user.organization }).select('+credentials');
  if (!existing) {
    res.status(400);
    throw new Error('No checking service is connected yet.');
  }
  const provider = getKycProvider(existing.provider);
  const { decrypt } = await import('../utils/encryption.js');
  const test = await testWith(provider, {
    credentials: { key: decrypt(existing.credentials?.key || '') },
    environment: existing.environment,
    providerName: provider.name,
    http: httpForTests,
  });
  existing.status = test.ok ? 'connected' : 'error';
  existing.lastTestedAt = new Date();
  existing.lastTestOk = test.ok;
  existing.lastTestMessage = test.message;
  await existing.save();
  await logCheck({
    organization: req.user.organization, kind: 'test', method: 'provider', provider: existing.provider, billable: false,
    outcome: test.ok ? 'ok' : 'error', message: test.ok ? '' : test.message, by: req.user._id,
  });
  const fresh = await KycProviderConnection.findById(existing._id).lean();
  res.json({ success: true, data: { connection: presentConnection(fresh), ok: test.ok, message: test.message } });
});

/** @route DELETE /api/kyc/provider */
export const disconnectProvider = asyncHandler(async (req, res) => {
  const existing = await KycProviderConnection.findOneAndDelete({ organization: req.user.organization });
  if (existing) audit(req, 'KYC_PROVIDER_DISCONNECTED', `Identity checks disconnected from ${existing.provider}`);
  res.json({ success: true, data: { connection: null } });
});

/**
 * Every check made in the organisation: who, when, what (masked), result.
 * @route GET /api/kyc/provider/log?month=YYYY-MM&paidOnly=true&page=1
 */
export const listCheckLog = asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const filter = { organization: req.user.organization };
  if (/^\d{4}-\d{2}$/.test(String(req.query.month || ''))) filter.month = String(req.query.month);
  if (String(req.query.paidOnly) === 'true') filter.billable = true;

  const [rows, total] = await Promise.all([
    KycCheckLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    KycCheckLog.countDocuments(filter),
  ]);
  const names = await userNames([...new Set(rows.map((r) => String(r.by)))]);
  const providerNames = Object.fromEntries(listKycProviders().map((p) => [p.id, p.name]));
  res.json({
    success: true,
    data: {
      items: rows.map((r) => ({
        id: String(r._id),
        at: r.createdAt,
        by: names[String(r.by)] || 'Someone',
        what: KIND_TEXT[r.kind] || r.kind,
        number: r.valueHint || '',
        how: r.method === 'provider' ? providerNames[r.provider] || r.provider : r.method === 'free' ? 'Free check' : r.method === 'secure_qr' ? 'Aadhaar QR code' : 'Aadhaar offline file',
        result: r.outcome === 'ok' ? 'Worked' : r.outcome === 'error' ? (r.message || 'Did not work') : STATUS_TEXT[r.outcome]?.label || r.outcome,
        paid: Boolean(r.billable),
      })),
      page,
      total,
      pages: Math.max(1, Math.ceil(total / limit)),
    },
  });
});
