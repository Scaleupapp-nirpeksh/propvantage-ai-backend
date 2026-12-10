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
  getSummary,
} from '../services/accounting/accountingSyncService.js';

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

  const { flows, autoSync, syncFrom, active } = req.body || {};
  const set = {};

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
      );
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
  res.json({ success: true, data: { connection: present(connection), flows: await getSummary(connection) } });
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
  if (req.query.status === 'warning') { filter.status = 'synced'; filter.warning = { $ne: null }; }
  if (SYNC_FLOWS.includes(req.query.flow)) filter.flow = req.query.flow;

  const [rows, total] = await Promise.all([
    AccountingSyncRecord.find(filter).sort({ lastAttemptAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    AccountingSyncRecord.countDocuments(filter),
  ]);
  res.json({
    success: true,
    data: rows.map((r) => ({
      id: r._id, flow: r.flow, entityId: r.entityId, label: r.label, amount: r.amount, recordDate: r.recordDate,
      status: r.status, remoteId: r.remoteId, error: r.error, errorDetail: r.errorDetail, warning: r.warning,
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
