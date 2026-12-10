// File: controllers/accountingController.js
// Accounting connector API: connect an accounting system, match the books,
// choose what to sync, run a sync, and read the sync log.
//
// Secrets go in once and never come back out: responses carry only a hint
// (last 4 characters of the token id).

import crypto from 'crypto';
import asyncHandler from 'express-async-handler';
import AccountingConnection, { SYNC_FLOWS } from '../models/accountingConnectionModel.js';
import AccountingSyncRecord from '../models/accountingSyncRecordModel.js';
import DemoNetsuiteRecord from '../models/demoNetsuiteRecordModel.js';
import Project from '../models/projectModel.js';
import { encrypt } from '../utils/encryption.js';
import { logAuditEvent } from '../utils/auditLogger.js';
import { getProvider, listProviders } from '../services/accounting/providers/index.js';
import { AccountingError, asAccountingError } from '../services/accounting/accountingError.js';
import {
  buildContext,
  loadContext,
  runSync,
  retryRecord,
  getOverview,
} from '../services/accounting/accountingSyncService.js';
import AccountingInboundRecord from '../models/accountingInboundRecordModel.js';
import AccountingCustomerLink from '../models/accountingCustomerLinkModel.js';
import Lead from '../models/leadModel.js';
import Sale from '../models/salesModel.js';
import PaymentPlan from '../models/paymentPlanModel.js';
import PaymentTransaction from '../models/paymentTransactionModel.js';
import '../models/unitModel.js';
import {
  postInboundPayment,
  ignoreInbound,
  restoreInbound,
  acknowledgeChanged,
} from '../services/accounting/accountingInboundService.js';
import { acknowledgeDrift } from '../services/accounting/accountingReconcileService.js';
import { recordPaymentThere, createCustomerThere, changePaymentThere } from '../services/accounting/demoNetsuite/simulate.js';

const orgOf = (req) => req.user.organization;

const audit = (req, action, message, severity = 'info') =>
  logAuditEvent({
    action,
    severity,
    message,
    actor: { userId: req.user._id, email: req.user.email },
    organization: orgOf(req),
    req,
  });

/** What the browser is allowed to see of a connection. */
const present = (connection) => {
  if (!connection) return null;
  const c = connection.toObject ? connection.toObject() : connection;
  return {
    id: c._id,
    provider: c.provider,
    providerName: getProvider(c.provider).name,
    mode: c.mode,
    status: c.status,
    accountId: c.accountId,
    credentialHint: c.credentialHint,
    hasCertificate: Boolean(c.publicCertificate) && c.mode === 'live',
    certificateExpiresAt: c.certificateExpiresAt,
    mapping: c.mapping || {},
    mappingCompletedAt: c.mappingCompletedAt,
    flows: Object.fromEntries(SYNC_FLOWS.map((f) => [f, { enabled: Boolean(c.flows?.[f]?.enabled) }])),
    inbound: {
      supported: Boolean(getProvider(c.provider).supportsInbound),
      payments: { enabled: Boolean(c.inbound?.payments?.enabled) },
      autoPost: Boolean(c.inbound?.autoPost),
    },
    syncFrom: c.syncFrom,
    autoSync: c.autoSync,
    lastTestedAt: c.lastTestedAt,
    lastTestOk: c.lastTestOk,
    lastTestMessage: c.lastTestMessage,
    syncing: Boolean(c.syncLockUntil && new Date(c.syncLockUntil) > new Date()),
    lastSync: c.lastSync || null,
    createdAt: c.createdAt,
  };
};

const fail = (res, err, status = 400) => {
  const e = asAccountingError(err);
  res.status(status);
  throw new Error(e.message);
};

const projectsOf = (req) =>
  Project.find({ organization: orgOf(req) }).select('name').sort({ name: 1 }).lean()
    .then((rows) => rows.map((p) => ({ id: String(p._id), name: p.name })));

const encryptAll = (credentials) =>
  Object.fromEntries(Object.entries(credentials).map(([k, v]) => [k, encrypt(String(v))]));

// ─── Providers ──────────────────────────────────────────────────────────────

/** @route GET /api/accounting/providers */
export const getProviders = asyncHandler(async (req, res) => {
  res.json({ success: true, data: listProviders() });
});

// ─── Connection ─────────────────────────────────────────────────────────────

/** @route GET /api/accounting/connection */
export const getConnection = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) });
  res.json({ success: true, data: present(connection) });
});

const assertNoConnection = async (req, res) => {
  const existing = await AccountingConnection.findOne({ organization: orgOf(req) }).select('_id');
  if (existing) {
    res.status(409);
    throw new Error('An accounting system is already connected. Disconnect it first.');
  }
};

const providerFrom = (id, res) => {
  try { return getProvider(id); } catch { res.status(400); throw new Error('Unknown accounting system.'); }
};

/**
 * Step 1 of connecting a real account. PropVantage makes its own key pair and
 * hands back the public certificate for the customer's administrator to
 * upload. The private key is stored encrypted and never leaves the server.
 * @route POST /api/accounting/connection/start   { provider, accountId }
 */
export const startConnection = asyncHandler(async (req, res) => {
  await assertNoConnection(req, res);
  const provider = providerFrom(req.body?.provider, res);

  let accountId;
  try { accountId = provider.normaliseAccountId(req.body?.accountId); } catch (err) { return fail(res, err); }

  const { privateKeyPem, certificatePem, expiresAt } = await provider.generateKeyMaterial();
  const connection = await AccountingConnection.create({
    organization: orgOf(req),
    provider: provider.id,
    mode: 'live',
    status: 'pending',
    accountId,
    credentials: encryptAll({ privateKey: privateKeyPem }),
    publicCertificate: certificatePem,
    certificateExpiresAt: expiresAt,
    connectedBy: req.user._id,
  });

  audit(req, 'ACCOUNTING_CONNECTION_STARTED', `Started connecting ${provider.name} account ${accountId}`);
  res.status(201).json({ success: true, data: present(connection) });
});

/**
 * The public certificate, as a file to upload to the accounting system.
 * @route GET /api/accounting/connection/certificate
 */
export const downloadCertificate = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) }).select('publicCertificate mode');
  if (!connection?.publicCertificate || connection.mode !== 'live') {
    res.status(404);
    throw new Error('There is no certificate to download.');
  }
  res.setHeader('Content-Type', 'application/x-pem-file');
  res.setHeader('Content-Disposition', 'attachment; filename="propvantage-netsuite-certificate.pem"');
  res.send(connection.publicCertificate);
});

/**
 * Step 2: the administrator pastes the ids the accounting system gave them.
 * They are tested first; nothing is saved unless the login works.
 * @route POST /api/accounting/connection/verify   { credentials: { clientId, certificateId } }
 */
export const verifyConnection = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) }).select('+credentials');
  if (!connection) { res.status(404); throw new Error('Start the connection first.'); }
  if (connection.mode !== 'live') { res.status(400); throw new Error('The practice connection does not need keys.'); }

  const provider = getProvider(connection.provider);
  const entered = {};
  for (const field of provider.credentialFields) {
    const value = typeof req.body?.credentials?.[field.key] === 'string' ? req.body.credentials[field.key].trim() : '';
    if (!value) { res.status(400); throw new Error(`${field.label} is required.`); }
    if (value.length > 512 || /\s/.test(value)) { res.status(400); throw new Error(`${field.label} does not look right. Paste it exactly as shown, with no spaces.`); }
    entered[field.key] = value;
  }

  const ctx = buildContext(connection);
  ctx.credentials = { ...ctx.credentials, ...entered };

  let message;
  try {
    ({ message } = await provider.testConnection(ctx));
  } catch (err) {
    audit(req, 'ACCOUNTING_CONNECT_FAILED', `Connection test failed: ${asAccountingError(err).message}`, 'warn');
    return fail(res, err);
  }

  const encrypted = encryptAll(entered);
  const set = {
    lastTestedAt: new Date(),
    lastTestOk: true,
    lastTestMessage: message,
    credentialHint: entered.clientId ? entered.clientId.slice(-4) : '',
  };
  Object.entries(encrypted).forEach(([key, value]) => { set[`credentials.${key}`] = value; });
  if (connection.status === 'pending') set.status = 'setup';
  if (connection.status === 'error') set.status = connection.mappingCompletedAt ? 'paused' : 'setup';

  const updated = await AccountingConnection.findOneAndUpdate({ _id: connection._id }, { $set: set }, { new: true });
  audit(req, 'ACCOUNTING_CONNECTED', `Connected ${provider.name} account ${connection.accountId}`);
  res.json({ success: true, data: present(updated), message });
});

/**
 * Connect the built-in practice system so the whole flow can be tried without
 * a real account. It goes through the same signed login a real account gets;
 * nothing leaves PropVantage.
 * @route POST /api/accounting/connection/demo   { provider }
 */
export const connectDemo = asyncHandler(async (req, res) => {
  await assertNoConnection(req, res);
  const provider = providerFrom(req.body?.provider || 'netsuite', res);
  if (!provider.supportsDemo) {
    res.status(400);
    throw new Error(`${provider.name} has no practice mode.`);
  }

  const { privateKeyPem, certificatePem, expiresAt } = await provider.generateKeyMaterial();
  const credentials = {
    clientId: crypto.randomBytes(32).toString('hex'),
    certificateId: crypto.randomBytes(16).toString('base64url'),
    privateKey: privateKeyPem,
  };
  const accountId = `DEMO${String(orgOf(req)).slice(-8).toUpperCase()}`;

  const connection = await AccountingConnection.create({
    organization: orgOf(req),
    provider: provider.id,
    mode: 'demo',
    status: 'setup',
    // Practice mode: include the last 90 days so there is something to see.
    syncFrom: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000),
    // Practice mode shows the return journey too. For a real account it is off until chosen.
    inbound: { payments: { enabled: true } },
    accountId,
    credentials: encryptAll(credentials),
    credentialHint: 'demo',
    publicCertificate: certificatePem,
    certificateExpiresAt: expiresAt,
    connectedBy: req.user._id,
  });

  try {
    const withSecrets = await AccountingConnection.findById(connection._id).select('+credentials');
    const { message } = await provider.testConnection(buildContext(withSecrets));
    connection.lastTestedAt = new Date();
    connection.lastTestOk = true;
    connection.lastTestMessage = message;
    await connection.save();
  } catch (err) {
    await AccountingConnection.deleteOne({ _id: connection._id });
    return fail(res, err, 502);
  }

  audit(req, 'ACCOUNTING_CONNECTED', `Connected practice ${provider.name}`);
  res.status(201).json({ success: true, data: present(connection), message: connection.lastTestMessage });
});

/** @route POST /api/accounting/connection/test */
export const testConnection = asyncHandler(async (req, res) => {
  const ctx = await loadContext(orgOf(req));
  if (!ctx) { res.status(404); throw new Error('No accounting system is connected.'); }
  if (ctx.connection.status === 'pending') { res.status(400); throw new Error('Finish connecting first.'); }

  let ok = true;
  let message;
  try {
    ({ message } = await ctx.provider.testConnection(ctx));
  } catch (err) {
    ok = false;
    message = asAccountingError(err).message;
  }

  const update = { lastTestedAt: new Date(), lastTestOk: ok, lastTestMessage: message };
  if (!ok) update.status = 'error';
  // A connection that was only broken by a failed test comes back once the test passes.
  if (ok && ctx.connection.status === 'error') {
    update.status = ctx.connection.mappingCompletedAt ? 'paused' : 'setup';
  }
  const connection = await AccountingConnection.findOneAndUpdate(
    { _id: ctx.connection._id }, { $set: update }, { new: true }
  );
  res.json({ success: true, data: { ok, message, connection: present(connection) } });
});

/** @route DELETE /api/accounting/connection */
export const disconnect = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) });
  if (!connection) { res.status(404); throw new Error('No accounting system is connected.'); }
  if (connection.syncLockUntil && connection.syncLockUntil > new Date()) {
    res.status(409);
    throw new Error('A sync is running. Wait for it to finish, then disconnect.');
  }

  await AccountingSyncRecord.deleteMany({ connection: connection._id });
  // Receipts already added to PropVantage stay; only the waiting list and the matches go.
  await AccountingInboundRecord.deleteMany({ connection: connection._id });
  await AccountingCustomerLink.deleteMany({ connection: connection._id });
  if (connection.mode === 'demo') await DemoNetsuiteRecord.deleteMany({ account: connection.accountId });
  await AccountingConnection.deleteOne({ _id: connection._id });

  audit(req, 'ACCOUNTING_DISCONNECTED', `Disconnected ${getProvider(connection.provider).name} (${connection.mode})`, 'warn');
  res.json({ success: true, message: 'Disconnected. Nothing was deleted in your accounting system.' });
});

// ─── Matching the books ─────────────────────────────────────────────────────

/**
 * Everything the wizard needs: the customer's own lists, the questions to
 * ask, and suggested answers.
 * @route GET /api/accounting/reference-data
 */
export const getReferenceData = asyncHandler(async (req, res) => {
  const ctx = await loadContext(orgOf(req));
  if (!ctx || ctx.connection.status === 'pending') { res.status(404); throw new Error('No accounting system is connected.'); }

  const projects = await projectsOf(req);
  let referenceData;
  try {
    referenceData = await ctx.provider.fetchReferenceData(ctx);
  } catch (err) {
    return fail(res, err, 502);
  }

  res.json({
    success: true,
    data: {
      referenceData,
      projects,
      schema: ctx.provider.mappingSchema({ projects, referenceData }),
      suggested: ctx.provider.suggestMapping(referenceData, { projects }),
      current: ctx.mapping,
    },
  });
});

/** @route PUT /api/accounting/mapping   { mapping } */
export const saveMapping = asyncHandler(async (req, res) => {
  const ctx = await loadContext(orgOf(req));
  if (!ctx || ctx.connection.status === 'pending') { res.status(404); throw new Error('No accounting system is connected.'); }

  const projects = await projectsOf(req);
  let referenceData;
  try {
    referenceData = await ctx.provider.fetchReferenceData(ctx);
  } catch (err) {
    return fail(res, err, 502);
  }

  const mapping = ctx.provider.cleanMapping(req.body?.mapping, referenceData, { projects });
  const allFlows = Object.fromEntries(SYNC_FLOWS.map((f) => [f, { enabled: true }]));
  const problems = ctx.provider.validateMapping(mapping, referenceData, { flows: allFlows, projects });
  if (problems.length) {
    return res.status(400).json({ success: false, message: problems[0], problems });
  }

  const connection = await AccountingConnection.findOneAndUpdate(
    { _id: ctx.connection._id },
    {
      $set: {
        mapping,
        mappingCompletedAt: new Date(),
        ...(ctx.connection.status === 'setup' ? { status: 'paused' } : {}),
      },
    },
    { new: true }
  );
  audit(req, 'ACCOUNTING_MAPPING_SAVED', 'Accounting field matching saved');
  res.json({ success: true, data: present(connection) });
});

// ─── What to sync ───────────────────────────────────────────────────────────

/** @route PUT /api/accounting/settings   { flows, autoSync, syncFrom, active } */
export const saveSettings = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) });
  if (!connection) { res.status(404); throw new Error('No accounting system is connected.'); }

  const { flows, autoSync, syncFrom, active, inbound } = req.body || {};
  const set = {};

  if (inbound && typeof inbound === 'object') {
    if (typeof inbound.payments?.enabled === 'boolean') set['inbound.payments.enabled'] = inbound.payments.enabled;
    if (typeof inbound.autoPost === 'boolean') set['inbound.autoPost'] = inbound.autoPost;
  }

  if (flows && typeof flows === 'object') {
    SYNC_FLOWS.forEach((flow) => {
      if (typeof flows[flow]?.enabled === 'boolean') set[`flows.${flow}.enabled`] = flows[flow].enabled;
    });
  }
  if (typeof autoSync === 'boolean') set.autoSync = autoSync;
  if (syncFrom !== undefined) {
    const date = new Date(syncFrom);
    if (Number.isNaN(date.getTime())) { res.status(400); throw new Error('The start date is not a valid date.'); }
    if (date > new Date()) { res.status(400); throw new Error('The start date cannot be in the future.'); }
    set.syncFrom = date;
  }
  if (typeof active === 'boolean') {
    if (active) {
      if (!connection.mappingCompletedAt) {
        res.status(400);
        throw new Error('Match your books first, then switch syncing on.');
      }
      if (connection.status === 'error') {
        res.status(400);
        throw new Error('The connection is not working. Press "Test connection" and fix the problem first.');
      }
      const willBeEnabled = SYNC_FLOWS.some((flow) =>
        set[`flows.${flow}.enabled`] ?? connection.flows?.[flow]?.enabled
      ) || (set['inbound.payments.enabled'] ?? connection.inbound?.payments?.enabled);
      if (!willBeEnabled) { res.status(400); throw new Error('Choose at least one thing to sync.'); }
      set.status = 'active';
    } else if (connection.status === 'active') {
      set.status = 'paused';
    }
  }

  const updated = await AccountingConnection.findOneAndUpdate({ _id: connection._id }, { $set: set }, { new: true });
  audit(req, 'ACCOUNTING_SETTINGS_SAVED', `Accounting sync settings changed (${Object.keys(set).join(', ') || 'no change'})`);
  res.json({ success: true, data: present(updated) });
});

// ─── Syncing and the log ────────────────────────────────────────────────────

/** @route GET /api/accounting/summary */
export const getSyncSummary = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) });
  if (!connection) return res.json({ success: true, data: null });
  res.json({ success: true, data: { connection: present(connection), ...(await getOverview(connection)) } });
});

/**
 * Start a sync in the background and answer at once; the screen polls the
 * summary. A full run can take longer than a web request is allowed to.
 * @route POST /api/accounting/sync
 */
export const syncNow = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) });
  if (!connection) { res.status(404); throw new Error('No accounting system is connected.'); }
  if (connection.status !== 'active') {
    res.status(400);
    throw new Error('Syncing is switched off. Switch it on first.');
  }
  if (connection.syncLockUntil && connection.syncLockUntil > new Date()) {
    return res.status(202).json({ success: true, message: 'A sync is already running.' });
  }

  runSync(orgOf(req), { trigger: 'manual' }).catch((err) =>
    console.error('[accounting] manual sync failed:', err.message)
  );
  audit(req, 'ACCOUNTING_SYNC_STARTED', 'Manual accounting sync started');
  res.status(202).json({ success: true, message: 'Sync started.' });
});

/** @route GET /api/accounting/records?status=&flow=&page=&limit= */
export const listRecords = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) }).select('_id');
  if (!connection) return res.json({ success: true, data: [], pagination: { page: 1, limit: 25, total: 0, totalPages: 0 } });

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
  const filter = { organization: orgOf(req), connection: connection._id };
  if (['synced', 'failed'].includes(req.query.status)) filter.status = req.query.status;
  if (req.query.status === 'warning') {
    filter.status = 'synced';
    filter.$or = [{ warning: { $ne: null } }, { drift: { $ne: null } }];
  }
  if (SYNC_FLOWS.includes(req.query.flow)) filter.flow = req.query.flow;

  const [rows, total] = await Promise.all([
    AccountingSyncRecord.find(filter).sort({ lastAttemptAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    AccountingSyncRecord.countDocuments(filter),
  ]);
  res.json({
    success: true,
    data: rows.map((r) => ({
      id: r._id, flow: r.flow, entityId: r.entityId, label: r.label, amount: r.amount, recordDate: r.recordDate,
      status: r.status, remoteId: r.remoteId, error: r.error, errorDetail: r.errorDetail, warning: r.warning, drift: r.drift,
      retryable: r.retryable, attempts: r.attempts, lastAttemptAt: r.lastAttemptAt, syncedAt: r.syncedAt,
    })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
});

/** @route POST /api/accounting/records/:id/retry */
export const retrySyncRecord = asyncHandler(async (req, res) => {
  let record;
  try {
    record = await retryRecord(orgOf(req), req.params.id);
  } catch (err) {
    return fail(res, err, err instanceof AccountingError ? 400 : 500);
  }
  res.json({
    success: true,
    data: { id: record._id, status: record.status, error: record.error, warning: record.warning, remoteId: record.remoteId },
    message: record.status === 'synced' ? 'Sent successfully.' : record.error,
  });
});

// ─── Practice system inbox ──────────────────────────────────────────────────

/**
 * What the practice system has received, so a person can see their data arrive.
 * @route GET /api/accounting/demo/records?type=
 */
export const listDemoRecords = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) }).select('mode accountId');
  if (!connection || connection.mode !== 'demo') return res.json({ success: true, data: [] });

  const filter = { account: connection.accountId };
  if (['customer', 'invoice', 'customerpayment'].includes(req.query.type)) filter.recordType = req.query.type;
  const rows = await DemoNetsuiteRecord.find(filter).sort({ createdAt: -1 }).limit(200).lean();
  res.json({
    success: true,
    data: rows.map((r) => ({
      type: r.recordType, internalId: r.internalId, externalId: r.externalId, body: r.body, receivedAt: r.updatedAt,
    })),
  });
});

/**
 * "I have corrected the books": clear a "changed after sending" flag.
 * @route POST /api/accounting/records/:id/handled
 */
export const markRecordHandled = asyncHandler(async (req, res) => {
  const record = await acknowledgeDrift(orgOf(req), req.params.id);
  if (!record) { res.status(404); throw new Error('That record has nothing waiting to be handled.'); }
  res.json({ success: true, message: 'Marked as handled.' });
});

// ─── Received from the accounting system ────────────────────────────────────

const WAITING_STATES = ['needs_matching', 'needs_review', 'failed'];

/** Labels a person can recognise a payment plan by. */
const planLabels = async (organization, plans) => {
  const sales = await Sale.find({ organization, _id: { $in: plans.map((p) => p.sale) } })
    .select('unit').populate('unit', 'unitNumber').lean();
  const unitOf = new Map(sales.map((s) => [String(s._id), s.unit?.unitNumber]));
  return plans.map((p) => ({
    id: String(p._id),
    label: [p.project?.name, unitOf.get(String(p.sale)) ? `Unit ${unitOf.get(String(p.sale))}` : null].filter(Boolean).join(' · ') || 'Payment plan',
  }));
};

const plansFor = async (organization, leadIds) => {
  const plans = await PaymentPlan.find({ organization, customer: { $in: leadIds }, status: 'active' })
    .select('customer sale project').populate('project', 'name').lean();
  const labels = await planLabels(organization, plans);
  const byLead = new Map();
  plans.forEach((p, i) => {
    const key = String(p.customer);
    byLead.set(key, [...(byLead.get(key) || []), labels[i]]);
  });
  return byLead;
};

/** @route GET /api/accounting/inbound?state=waiting|changed|added|ignored&page= */
export const listInbound = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) }).select('_id');
  const empty = { success: true, data: [], pagination: { page: 1, limit: 10, total: 0, totalPages: 0 } };
  if (!connection) return res.json(empty);

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
  const states = { waiting: WAITING_STATES, changed: ['changed'], added: ['posted'], ignored: ['ignored'] }[req.query.state] || WAITING_STATES;
  const filter = { organization: orgOf(req), connection: connection._id, state: { $in: states } };

  const [rows, total] = await Promise.all([
    AccountingInboundRecord.find(filter).sort({ recordDate: -1, _id: -1 }).skip((page - 1) * limit).limit(limit)
      .populate('lead', 'firstName lastName')
      .populate('transaction', 'transactionNumber')
      .populate('possibleDuplicateOf', 'transactionNumber amount paymentDate')
      .lean(),
    AccountingInboundRecord.countDocuments(filter),
  ]);
  const plans = await plansFor(orgOf(req), rows.filter((r) => r.lead).map((r) => r.lead._id));

  res.json({
    success: true,
    data: rows.map((r) => ({
      id: r._id,
      remoteId: r.remoteId,
      number: r.remoteNumber,
      customerName: r.remoteCustomerName,
      amount: r.amount,
      date: r.recordDate,
      memo: r.memo,
      state: r.state,
      needs: r.needs,
      reason: r.reason,
      buyer: r.lead ? { id: r.lead._id, name: `${r.lead.firstName || ''} ${r.lead.lastName || ''}`.trim() } : null,
      paymentPlanId: r.paymentPlan,
      plans: r.lead ? plans.get(String(r.lead._id)) || [] : [],
      receiptNumber: r.transaction?.transactionNumber || null,
      possibleDuplicate: r.possibleDuplicateOf
        ? { number: r.possibleDuplicateOf.transactionNumber, amount: r.possibleDuplicateOf.amount, date: r.possibleDuplicateOf.paymentDate }
        : null,
      postedAt: r.postedAt,
      postedAutomatically: r.postedAutomatically,
    })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
});

/**
 * Buyers with an active payment plan, for matching a payment by hand.
 * @route GET /api/accounting/buyers?search=
 */
export const searchBuyers = asyncHandler(async (req, res) => {
  const search = String(req.query.search || '').trim().slice(0, 60);
  if (search.length < 2) return res.json({ success: true, data: [] });
  const pattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').split(/\s+/).join('.*'), 'i');

  const withPlans = await PaymentPlan.find({ organization: orgOf(req), status: 'active' }).distinct('customer');
  const leads = await Lead.find({
    organization: orgOf(req), _id: { $in: withPlans },
    $or: [{ firstName: pattern }, { lastName: pattern }],
  }).select('firstName lastName').limit(20).lean();
  const plans = await plansFor(orgOf(req), leads.map((l) => l._id));

  res.json({
    success: true,
    data: leads.map((l) => ({
      id: l._id,
      name: `${l.firstName || ''} ${l.lastName || ''}`.trim(),
      plans: plans.get(String(l._id)) || [],
    })),
  });
});

const inboundAction = (work, okMessage) => asyncHandler(async (req, res) => {
  const ctx = await loadContext(orgOf(req));
  if (!ctx) { res.status(404); throw new Error('No accounting system is connected.'); }
  let row;
  try {
    row = await work(ctx, req);
  } catch (err) {
    return fail(res, err, err instanceof AccountingError ? 400 : 500);
  }
  res.json({
    success: true,
    data: { id: row._id, state: row.state, needs: row.needs, reason: row.reason },
    message: typeof okMessage === 'function' ? okMessage(row) : okMessage,
  });
});

/**
 * Add a payment found in the accounting system to PropVantage as a receipt.
 * @route POST /api/accounting/inbound/:id/add   { leadId?, paymentPlanId?, confirm? }
 */
export const addInbound = inboundAction(
  (ctx, req) => postInboundPayment(ctx, req.params.id, {
    userId: req.user._id,
    leadId: req.body?.leadId || undefined,
    paymentPlanId: req.body?.paymentPlanId || undefined,
    confirm: req.body?.confirm === true,
  }),
  (row) => (row.state === 'posted' ? 'Added to PropVantage.' : row.reason)
);

/** @route POST /api/accounting/inbound/:id/ignore */
export const ignoreInboundRecord = inboundAction(
  (ctx, req) => ignoreInbound(orgOf(req), req.params.id, req.user._id), 'Ignored. You can restore it later.'
);

/** @route POST /api/accounting/inbound/:id/restore */
export const restoreInboundRecord = inboundAction((ctx, req) => restoreInbound(ctx, req.params.id), 'Restored.');

/** @route POST /api/accounting/inbound/:id/handled */
export const markInboundHandled = inboundAction(
  (ctx, req) => acknowledgeChanged(orgOf(req), req.params.id, req.user._id), 'Marked as handled.'
);

// ─── Balances ───────────────────────────────────────────────────────────────

/**
 * Buyers whose balance in the accounting system is not what PropVantage expects.
 * @route GET /api/accounting/balances
 */
export const listBalanceDifferences = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) }).select('_id');
  if (!connection) return res.json({ success: true, data: [], checked: 0 });
  const base = { connection: connection._id, flow: 'customers', remoteBalance: { $ne: null } };
  const [rows, checked] = await Promise.all([
    AccountingSyncRecord.find({
      ...base, $expr: { $gt: [{ $abs: { $subtract: ['$remoteBalance', '$expectedBalance'] } }, 1] },
    }).sort({ balanceCheckedAt: -1 }).limit(100).lean(),
    AccountingSyncRecord.countDocuments(base),
  ]);
  res.json({
    success: true,
    checked,
    data: rows.map((r) => ({
      id: r._id, buyer: r.label, remoteId: r.remoteId,
      inAccounting: r.remoteBalance, expected: r.expectedBalance,
      difference: Math.round((r.remoteBalance - r.expectedBalance) * 100) / 100,
      checkedAt: r.balanceCheckedAt,
    })),
  });
});

// ─── Practice system: pretend the accounts team did something ───────────────

/** @route POST /api/accounting/demo/simulate   { action } */
export const simulateDemo = asyncHandler(async (req, res) => {
  const connection = await AccountingConnection.findOne({ organization: orgOf(req) });
  if (!connection || connection.mode !== 'demo') { res.status(400); throw new Error('This is only available in the practice system.'); }
  const account = connection.accountId;
  const { action } = req.body || {};

  const anyBuyer = () => AccountingSyncRecord.findOne({ connection: connection._id, flow: 'customers', status: 'synced' }).sort({ _id: 1 });
  let message;

  if (action === 'payment_known') {
    const buyer = await anyBuyer();
    if (!buyer) { res.status(400); throw new Error('Send at least one buyer to the practice system first.'); }
    await recordPaymentThere(account, { customerId: buyer.remoteId, amount: 150000 });
    message = `The accounts team recorded ₹1,50,000 from ${buyer.label} in the practice system.`;
  } else if (action === 'payment_duplicate') {
    const existing = await PaymentTransaction.findOne({
      organization: orgOf(req), status: { $in: ['completed', 'cleared'] }, 'externalSource.id': { $exists: false },
    }).sort({ paymentDate: -1 });
    const buyer = existing && await AccountingSyncRecord.findOne({ connection: connection._id, flow: 'customers', status: 'synced', entityId: existing.customer });
    if (!buyer) { res.status(400); throw new Error('Send buyers and receipts to the practice system first.'); }
    await recordPaymentThere(account, {
      customerId: buyer.remoteId, amount: existing.amount,
      date: new Date(existing.paymentDate).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
      memo: 'Typed in by the accounts team as well',
    });
    message = `The accounts team typed in a payment from ${buyer.label} that PropVantage already has.`;
  } else if (action === 'payment_unknown') {
    const customer = await createCustomerThere(account, { firstName: 'Walk-in', lastName: `Customer ${Date.now() % 1000}` });
    await recordPaymentThere(account, { customerId: customer.internalId, amount: 75000 });
    message = 'The accounts team recorded ₹75,000 from a customer PropVantage does not know.';
  } else if (['void', 'edit', 'delete'].includes(action)) {
    const changed = await changePaymentThere(account, {
      void: action === 'void', delete: action === 'delete', amount: action === 'edit' ? 99000 : undefined,
    });
    if (!changed) { res.status(400); throw new Error('There is no payment recorded on the accounting side to change yet.'); }
    message = { void: 'The latest payment was voided', edit: 'The latest payment was changed to ₹99,000', delete: 'The latest payment was deleted' }[action] + ' in the practice system.';
  } else {
    res.status(400);
    throw new Error('Unknown action.');
  }
  res.json({ success: true, message: `${message} Press "Sync now" to see how PropVantage reacts.` });
});
