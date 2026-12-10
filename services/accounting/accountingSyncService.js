// File: services/accounting/accountingSyncService.js
// The sync engine. Provider-agnostic: it decides WHAT needs sending and keeps
// the log; the provider knows HOW to send it.
//
// Rules it guarantees:
//   - Nothing is sent twice. Every record has one AccountingSyncRecord row and
//     a stable external id, and providers create-or-update by that id.
//   - Records dated before the connection's `syncFrom` are never sent.
//   - A buyer is always created before their invoice or receipt.
//   - If the connection itself is broken (bad keys, no access) the run stops
//     at once instead of failing every record one by one.
//   - Two runs never overlap for the same organization.

import cron from 'node-cron';
import AccountingConnection, { SYNC_FLOWS } from '../../models/accountingConnectionModel.js';
import AccountingSyncRecord from '../../models/accountingSyncRecordModel.js';
import Sale from '../../models/salesModel.js';
import Lead from '../../models/leadModel.js';
import Invoice from '../../models/invoiceModel.js';
import PaymentTransaction from '../../models/paymentTransactionModel.js';
import '../../models/projectModel.js';
import '../../models/unitModel.js';
import { decrypt } from '../../utils/encryption.js';
import { getProvider } from './providers/index.js';
import { AccountingError, asAccountingError } from './accountingError.js';
import { pullPayments, inboundSummary } from './accountingInboundService.js';
import { reconcile, fingerprintOf } from './accountingReconcileService.js';
import User from '../../models/userModel.js';
import { sendEmail } from '../../utils/emailService.js';

export const MAX_AUTO_ATTEMPTS = 5;
export const DEFAULT_RUN_LIMIT = 200; // per flow, per run
const LOCK_MS = 15 * 60 * 1000;

const SOLD_STATUSES = ['Booked', 'Agreement Signed', 'Registered', 'Completed'];
const SENDABLE_INVOICE_STATUSES = ['generated', 'sent', 'paid', 'overdue', 'partially_paid'];
const RECEIVED_PAYMENT_STATUSES = ['completed', 'cleared'];

const EXTERNAL_ID_PREFIX = { customers: 'PV-CUST', invoices: 'PV-INV', payments: 'PV-PAY' };
export const externalIdFor = (flow, entityId) => `${EXTERNAL_ID_PREFIX[flow]}-${entityId}`;

const leadName = (lead) => `${lead?.firstName || ''} ${lead?.lastName || ''}`.trim() || 'Unnamed buyer';

const describe = {
  customers: (lead) => ({ label: leadName(lead), amount: null, recordDate: null }),
  invoices: (invoice) => ({
    label: invoice.invoiceNumber || `Invoice ${invoice._id}`,
    amount: invoice.financialSummary?.totalAmount ?? null,
    recordDate: invoice.invoiceDate || null,
  }),
  payments: (txn) => ({
    label: txn.receiptNumber || txn.transactionNumber || `Payment ${txn._id}`,
    amount: txn.amount ?? null,
    recordDate: txn.paymentDate || null,
  }),
};

// ─── Context ────────────────────────────────────────────────────────────────

const decryptCredentials = (credentials = {}) => {
  const out = {};
  const source = typeof credentials.toObject === 'function' ? credentials.toObject() : credentials;
  Object.entries(source).forEach(([key, value]) => { out[key] = decrypt(value); });
  return out;
};

/** Load a connection with its secrets decrypted, ready to hand to a provider. */
export const buildContext = (connection) => ({
  connection,
  provider: getProvider(connection.provider),
  credentials: decryptCredentials(connection.credentials),
  mapping: connection.mapping || {},
});

export const loadContext = async (organizationId) => {
  const connection = await AccountingConnection.findOne({ organization: organizationId }).select('+credentials');
  return connection ? buildContext(connection) : null;
};

// ─── What needs sending ─────────────────────────────────────────────────────

/** Ids already dealt with: sent, or failed in a way only a person can fix, or out of automatic tries. */
const settledIds = (connectionId, flow, { includeWaitingOnPerson = true } = {}) => {
  const or = [{ status: 'synced' }];
  if (includeWaitingOnPerson) {
    or.push({ status: 'failed', retryable: false });
    or.push({ status: 'failed', attempts: { $gte: MAX_AUTO_ATTEMPTS } });
  }
  return AccountingSyncRecord.find({ connection: connectionId, flow, $or: or }).distinct('entityId');
};

const buyerIdsQuery = (connection) =>
  Sale.find({
    organization: connection.organization,
    status: { $in: SOLD_STATUSES },
    bookingDate: { $gte: connection.syncFrom },
  }).distinct('lead');

const candidateFilters = {
  customers: async (connection, exclude) => {
    const excluded = new Set(exclude.map(String));
    const buyerIds = (await buyerIdsQuery(connection)).filter((id) => id && !excluded.has(String(id)));
    return { organization: connection.organization, _id: { $in: buyerIds } };
  },
  invoices: async (connection, exclude) => ({
    organization: connection.organization,
    status: { $in: SENDABLE_INVOICE_STATUSES },
    invoiceDate: { $gte: connection.syncFrom },
    _id: { $nin: exclude },
  }),
  payments: async (connection, exclude) => ({
    organization: connection.organization,
    status: { $in: RECEIVED_PAYMENT_STATUSES },
    paymentDate: { $gte: connection.syncFrom },
    // Receipts that were brought IN from the accounting system are never sent back out.
    'externalSource.id': { $exists: false },
    transactionNumber: { $not: /^NS-/ },
    _id: { $nin: exclude },
  }),
};

const loaders = {
  customers: (filter, limit) => Lead.find(filter).sort({ _id: 1 }).limit(limit),
  invoices: (filter, limit) =>
    Invoice.find(filter).sort({ invoiceDate: 1, _id: 1 }).limit(limit)
      .populate('customer').populate('project', 'name').populate('unit', 'unitNumber'),
  payments: (filter, limit) =>
    PaymentTransaction.find(filter).sort({ paymentDate: 1, _id: 1 }).limit(limit)
      .populate('customer').populate('project', 'name'),
};

const models = { customers: Lead, invoices: Invoice, payments: PaymentTransaction };

// ─── Sending one record ─────────────────────────────────────────────────────

const saveOutcome = (ctx, flow, entity, outcome) => {
  const now = new Date();
  return AccountingSyncRecord.findOneAndUpdate(
    { connection: ctx.connection._id, flow, entityId: entity._id },
    {
      $set: {
        organization: ctx.connection.organization,
        provider: ctx.connection.provider,
        externalId: externalIdFor(flow, entity._id),
        ...describe[flow](entity),
        lastAttemptAt: now,
        ...outcome,
      },
      $inc: { attempts: 1 },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
};

/**
 * Send one record. Never throws for a record-level problem (it is written to
 * the log instead); throws only when the whole connection is unusable.
 */
const sendOne = async (ctx, flow, entity, state) => {
  const { provider } = ctx;
  try {
    let result;
    if (flow === 'customers') {
      result = await provider.pushCustomer(ctx, { lead: entity, externalId: externalIdFor(flow, entity._id) });
    } else {
      const lead = entity.customer;
      if (!lead || !lead._id) {
        throw new AccountingError(
          'This record has no buyer attached in PropVantage. Open it, attach the buyer, then press Retry.'
        );
      }
      const customerRemoteId = await ensureCustomer(ctx, lead, state);
      const args = { customerRemoteId, externalId: externalIdFor(flow, entity._id) };
      result = flow === 'invoices'
        ? await provider.pushInvoice(ctx, { invoice: entity, ...args })
        : await provider.pushPayment(ctx, { transaction: entity, ...args });
    }
    state.sent += 1;
    return await saveOutcome(ctx, flow, entity, {
      status: 'synced',
      remoteId: String(result.remoteId),
      fingerprint: fingerprintOf(flow, entity),
      drift: null,
      warning: result.warning || null,
      error: null,
      errorDetail: null,
      retryable: false,
      syncedAt: new Date(),
    });
  } catch (raw) {
    const err = asAccountingError(raw);
    state.failed += 1;
    const record = await saveOutcome(ctx, flow, entity, {
      status: 'failed',
      error: err.message,
      errorDetail: err.detail,
      // A broken connection is not this record's fault: try it again once fixed.
      retryable: err.retryable || err.connection || err.abortRun,
    });
    if (err.connection || err.abortRun) throw err;
    return record;
  }
};

/** The buyer must exist in the accounting system before anything is posted against them. */
const ensureCustomer = async (ctx, lead, state) => {
  const key = String(lead._id);
  if (state.customers.has(key)) return state.customers.get(key);

  const existing = await AccountingSyncRecord.findOne({
    connection: ctx.connection._id, flow: 'customers', entityId: lead._id, status: 'synced',
  }).select('remoteId');
  if (existing?.remoteId) {
    state.customers.set(key, existing.remoteId);
    return existing.remoteId;
  }

  const record = await sendOne(ctx, 'customers', lead, state);
  if (record.status !== 'synced') {
    throw new AccountingError(
      `The buyer "${leadName(lead)}" could not be created in ${ctx.provider.name} first: ${record.error}`,
      { detail: record.errorDetail, retryable: record.retryable }
    );
  }
  state.customers.set(key, record.remoteId);
  return record.remoteId;
};

// ─── Locking ────────────────────────────────────────────────────────────────

const acquireLock = (connectionId) => {
  const now = new Date();
  return AccountingConnection.findOneAndUpdate(
    { _id: connectionId, $or: [{ syncLockUntil: null }, { syncLockUntil: { $lt: now } }] },
    { $set: { syncLockUntil: new Date(now.getTime() + LOCK_MS) } },
    { new: true }
  ).select('+credentials');
};

const finishRun = (connectionId, lastSync, extra = {}) =>
  AccountingConnection.updateOne(
    { _id: connectionId },
    { $set: { syncLockUntil: null, lastSync, ...extra } }
  );

const markConnectionBroken = (message) => ({
  status: 'error',
  lastTestOk: false,
  lastTestMessage: message,
  lastTestedAt: new Date(),
});

// ─── Public API ─────────────────────────────────────────────────────────────

const touchLock = (connectionId) =>
  AccountingConnection.updateOne({ _id: connectionId }, { $set: { syncLockUntil: new Date(Date.now() + LOCK_MS) } });

/** Tell the person who connected it, once, that the connection has stopped working. */
const notifyBroken = async (connection, provider, message) => {
  if (connection.health?.brokenNoticeSentAt) return;
  try {
    const user = connection.connectedBy ? await User.findById(connection.connectedBy).select('email firstName') : null;
    if (!user?.email) return;
    await AccountingConnection.updateOne({ _id: connection._id }, { $set: { 'health.brokenNoticeSentAt': new Date() } });
    const base = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
    await sendEmail({
      to: user.email,
      subject: `PropVantage AI: the ${provider.name} connection has stopped working`,
      text: `Hello ${user.firstName || ''},\n\nPropVantage could not reach ${provider.name}, so nothing is being sent or received.\n\nReason: ${message}\n\nOpen Settings > Accounting and press "Test connection"${base ? `: ${base}/settings/accounting` : ''}.\nNothing has been lost; everything waiting will be sent once the connection works again.\n`,
      html: `<p>Hello ${user.firstName || ''},</p><p>PropVantage could not reach ${provider.name}, so nothing is being sent or received.</p><p><strong>Reason:</strong> ${String(message).replace(/[<>&]/g, '')}</p><p>Open <strong>Settings &gt; Accounting</strong> and press "Test connection".</p><p>Nothing has been lost; everything waiting will be sent once the connection works again.</p>`,
    });
  } catch (err) {
    console.error('[accounting] could not send the broken-connection notice:', err.message);
  }
};

/**
 * One full round for an organization, in three independent parts:
 *   1. send what is waiting           (PropVantage -> accounting system)
 *   2. look for payments recorded there (accounting system -> PropVantage)
 *   3. check the two have not drifted apart
 * A problem in one part does not stop the others, unless the connection
 * itself is unusable, in which case the round stops at once.
 *
 * @returns {Promise<{ started: boolean, sent?: number, failed?: number, message: string }>}
 */
export const runSync = async (organizationId, { trigger = 'manual', limit = DEFAULT_RUN_LIMIT } = {}) => {
  const found = await AccountingConnection.findOne({ organization: organizationId }).select('_id status');
  if (!found) return { started: false, message: 'No accounting system is connected.' };
  if (found.status !== 'active') {
    return { started: false, message: 'Syncing is not switched on for this connection.' };
  }

  const connection = await acquireLock(found._id);
  if (!connection) return { started: false, message: 'A sync is already running.' };

  const ctx = buildContext(connection);
  const state = { sent: 0, failed: 0, customers: new Map() };
  const inbound = { found: 0, added: 0, waiting: 0, changed: 0 };
  const startedAt = new Date();
  const problems = [];
  let broken = null;   // the connection itself is unusable
  let stopped = false; // stop the round, but the connection is probably fine
  let handled = 0;
  const heartbeat = async () => { handled += 1; if (handled % 20 === 0) await touchLock(connection._id); };

  const part = async (name, work) => {
    if (broken || stopped) return;
    try {
      await work();
    } catch (raw) {
      const err = asAccountingError(raw);
      problems.push(`${name}: ${err.message}`);
      if (err.connection) broken = err;
      else if (err.abortRun) stopped = true;
    }
  };

  await part('Sending', async () => {
    for (const flow of SYNC_FLOWS) {
      if (!connection.flows?.[flow]?.enabled) continue;
      const exclude = await settledIds(connection._id, flow);
      const filter = await candidateFilters[flow](connection, exclude);
      const entities = await loaders[flow](filter, limit);
      for (const entity of entities) {
        await heartbeat();
        await sendOne(ctx, flow, entity, state);
      }
    }
  });

  await part('Receiving', () => pullPayments(ctx, inbound, { heartbeat }));

  let checks = { drifted: 0, differences: 0 };
  await part('Checking', async () => { checks = await reconcile(ctx, { heartbeat }); });

  // ── Summary in plain words ──
  const bits = [];
  if (state.sent || state.failed) bits.push(`${state.sent} sent, ${state.failed} ${state.failed === 1 ? 'needs' : 'need'} attention`);
  if (inbound.found || inbound.added) {
    bits.push(`${inbound.found} new payment${inbound.found === 1 ? '' : 's'} found in ${ctx.provider.name}${inbound.added ? `, ${inbound.added} added` : ''}`);
  }
  if (inbound.changed) bits.push(`${inbound.changed} added payment${inbound.changed === 1 ? '' : 's'} changed in ${ctx.provider.name}`);
  if (checks.drifted) bits.push(`${checks.drifted} sent record${checks.drifted === 1 ? '' : 's'} changed in PropVantage afterwards`);
  let message = bits.length ? `${bits.join('; ')}.` : 'Everything is already up to date.';
  if (problems.length) message = `${broken || stopped ? 'Stopped' : 'Finished with a problem'}: ${problems.join(' ')}${bits.length ? ` Before that: ${bits.join('; ')}.` : ''}`;

  const clean = !problems.length;
  const extra = {
    'health.consecutiveFailures': clean ? 0 : (connection.health?.consecutiveFailures || 0) + 1,
    ...(clean ? { 'health.lastSuccessAt': new Date(), 'health.brokenNoticeSentAt': null } : {}),
    ...(broken ? markConnectionBroken(broken.message) : {}),
  };

  await finishRun(connection._id, {
    startedAt, finishedAt: new Date(), trigger, sent: state.sent, failed: state.failed, skipped: 0, message,
  }, extra);

  if (broken && trigger === 'schedule') await notifyBroken(connection, ctx.provider, broken.message);

  return { started: true, sent: state.sent, failed: state.failed, inbound, checks, message };
};

/** Try one failed record again, now. */
export const retryRecord = async (organizationId, recordId) => {
  const record = await AccountingSyncRecord.findOne({ _id: recordId, organization: organizationId });
  if (!record) throw new AccountingError('That sync record was not found.');
  if (record.status === 'synced') return record;

  const connection = await AccountingConnection.findOne({
    _id: record.connection, organization: organizationId,
  }).select('+credentials');
  if (!connection) throw new AccountingError('The accounting connection for this record no longer exists.');
  if (['pending', 'setup'].includes(connection.status)) {
    throw new AccountingError('Finish setting up the connection before retrying.');
  }

  const entity = await loaders[record.flow]({ _id: record.entityId, organization: organizationId }, 1).then((r) => r[0]);
  if (!entity) throw new AccountingError('The original record no longer exists in PropVantage.');

  const ctx = buildContext(connection);
  const state = { sent: 0, failed: 0, customers: new Map() };
  try {
    return await sendOne(ctx, record.flow, entity, state);
  } catch (raw) {
    const err = asAccountingError(raw);
    if (err.connection) {
      await AccountingConnection.updateOne({ _id: connection._id }, { $set: markConnectionBroken(err.message) });
    }
    return AccountingSyncRecord.findById(record._id);
  }
};

/** Counts for the dashboard: per flow, how many are sent, failed, and still waiting. */
export const getSummary = async (connection) => {
  const grouped = await AccountingSyncRecord.aggregate([
    { $match: { connection: connection._id } },
    { $group: { _id: { flow: '$flow', status: '$status' }, count: { $sum: 1 } } },
  ]);
  const count = (flow, status) => grouped.find((g) => g._id.flow === flow && g._id.status === status)?.count || 0;

  const summary = {};
  for (const flow of SYNC_FLOWS) {
    const attempted = await AccountingSyncRecord.find({ connection: connection._id, flow }).distinct('entityId');
    const filter = await candidateFilters[flow](connection, attempted);
    const waiting = await models[flow].countDocuments(filter);
    summary[flow] = {
      enabled: Boolean(connection.flows?.[flow]?.enabled),
      synced: count(flow, 'synced'),
      failed: count(flow, 'failed'),
      waiting,
    };
  }
  return summary;
};

/** Everything the screen needs about the state of the two-way link. */
export const getOverview = async (connection) => {
  const [flows, inbound, drifted, balanceDifferences] = await Promise.all([
    getSummary(connection),
    inboundSummary(connection),
    AccountingSyncRecord.countDocuments({ connection: connection._id, drift: { $ne: null } }),
    AccountingSyncRecord.countDocuments({
      connection: connection._id, flow: 'customers', remoteBalance: { $ne: null },
      $expr: { $gt: [{ $abs: { $subtract: ['$remoteBalance', '$expectedBalance'] } }, 1] },
    }),
  ]);
  // Automatic sync is on, yet it keeps failing or has stopped running: say so.
  const lastGood = connection.health?.lastSuccessAt;
  const failures = connection.health?.consecutiveFailures || 0;
  const lastRan = connection.lastSync?.finishedAt;
  const automatic = connection.status === 'active' && connection.autoSync;
  const stale = automatic && (
    failures >= 3 ||
    (lastRan && Date.now() - new Date(lastRan).getTime() > 3 * 60 * 60 * 1000)
  );
  return {
    flows,
    inbound,
    drifted,
    balanceDifferences,
    health: {
      lastSuccessAt: lastGood || null,
      consecutiveFailures: failures,
      stale,
    },
  };
};

// ─── Scheduler ──────────────────────────────────────────────────────────────

let schedulerStarted = false;

/** Every 30 minutes, sync each organization that has switched automatic sync on. */
export const startAccountingScheduler = () => {
  if (schedulerStarted) return;
  schedulerStarted = true;
  cron.schedule('*/30 * * * *', async () => {
    try {
      const due = await AccountingConnection.find({ status: 'active', autoSync: true }).select('organization');
      for (const { organization } of due) {
        try {
          await runSync(organization, { trigger: 'schedule' });
        } catch (err) {
          console.error('[accounting] scheduled sync failed for', String(organization), err.message);
        }
      }
    } catch (err) {
      console.error('[accounting] scheduler error:', err.message);
    }
  });
  console.log('[accounting] Scheduler started (automatic sync every 30 minutes for connections that opted in)');
};
