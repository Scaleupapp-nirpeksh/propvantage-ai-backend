// File: services/accounting/accountingReconcileService.js
// Two safety nets that run after every sync. Neither changes any record in
// either system; both only tell a person that the two have drifted apart.
//
//   1. Changed after sending: an invoice or receipt was sent, and was then
//      cancelled, bounced or had its amount changed in PropVantage.
//   2. Balances: what each buyer owes according to the accounting system,
//      against what PropVantage expects from everything it sent and received.

import AccountingConnection from '../../models/accountingConnectionModel.js';
import AccountingSyncRecord from '../../models/accountingSyncRecordModel.js';
import AccountingInboundRecord from '../../models/accountingInboundRecordModel.js';
import Invoice from '../../models/invoiceModel.js';
import PaymentTransaction from '../../models/paymentTransactionModel.js';

const BALANCE_CHECKS_PER_RUN = 40;
const TOLERANCE = 1;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const rupees = (n) => `₹${round2(n).toLocaleString('en-IN')}`;

const DEAD_PAYMENT = ['bounced', 'cancelled', 'refunded'];

/** What a record looked like, reduced to what matters to the books. */
export const fingerprintOf = (flow, entity) => {
  if (flow === 'invoices') {
    return `${round2(entity.financialSummary?.totalAmount)}|${entity.status === 'cancelled' ? 'cancelled' : 'live'}`;
  }
  if (flow === 'payments') {
    return `${round2(entity.amount)}|${DEAD_PAYMENT.includes(entity.status) ? entity.status : 'live'}`;
  }
  return null;
};

const describeDrift = (flow, before, after, providerName) => {
  const [oldAmount, oldState] = before.split('|');
  const [newAmount, newState] = after.split('|');
  const what = flow === 'invoices' ? 'invoice' : 'receipt';
  if (newState !== 'live' && oldState === 'live') {
    const verb = newState === 'bounced' ? 'bounced' : newState === 'refunded' ? 'was refunded' : 'was cancelled';
    return `This ${what} ${verb} in PropVantage after it was sent. ${providerName} still shows it. Reverse it there, then mark this as handled.`;
  }
  if (oldAmount !== newAmount) {
    return `The amount was changed in PropVantage from ${rupees(oldAmount)} to ${rupees(newAmount)} after it was sent. ${providerName} still shows ${rupees(oldAmount)}. Correct it there, then mark this as handled.`;
  }
  return `This ${what} was changed in PropVantage after it was sent. Check it in ${providerName}, then mark this as handled.`;
};

const SOURCES = {
  invoices: { model: Invoice, select: 'financialSummary.totalAmount status' },
  payments: { model: PaymentTransaction, select: 'amount status' },
};

/** Flag sent records that were changed in PropVantage afterwards. Returns how many were newly flagged. */
export const detectDrift = async (ctx) => {
  const { connection, provider } = ctx;
  // Look at everything changed since the last check (with an hour to spare).
  const since = new Date((connection.lastReconciledAt || connection.createdAt || new Date(0)).getTime() - 60 * 60 * 1000);
  let flagged = 0;

  for (const [flow, { model, select }] of Object.entries(SOURCES)) {
    const changed = await model.find({ organization: connection.organization, updatedAt: { $gte: since } })
      .select(select).limit(5000).lean();
    if (!changed.length) continue;
    const byId = new Map(changed.map((e) => [String(e._id), e]));
    const records = await AccountingSyncRecord.find({
      connection: connection._id, flow, status: 'synced', entityId: { $in: changed.map((e) => e._id) },
    });
    for (const record of records) {
      const now = fingerprintOf(flow, byId.get(String(record.entityId)));
      if (!record.fingerprint) { record.fingerprint = now; await record.save(); continue; }
      if (record.fingerprint === now) {
        // Changed and then changed back before anyone acted: nothing left to flag.
        if (record.drift) { record.drift = null; await record.save(); }
        continue;
      }
      const message = describeDrift(flow, record.fingerprint, now, provider.name);
      if (record.drift !== message) {
        if (!record.drift) flagged += 1;
        record.drift = message;
        record.driftAcknowledgedAt = null;
        await record.save();
      }
    }
  }
  return flagged;
};

/** A person has corrected the books: accept the record as it is now. */
export const acknowledgeDrift = async (organization, recordId) => {
  const record = await AccountingSyncRecord.findOne({ _id: recordId, organization, drift: { $ne: null } });
  if (!record) return null;
  const { model, select } = SOURCES[record.flow] || {};
  const entity = model ? await model.findOne({ _id: record.entityId, organization }).select(select).lean() : null;
  if (entity) record.fingerprint = fingerprintOf(record.flow, entity);
  record.drift = null;
  record.driftAcknowledgedAt = new Date();
  await record.save();
  return record;
};

/**
 * Compare what a few buyers owe according to the accounting system with what
 * PropVantage expects. Each run checks the buyers checked longest ago.
 */
export const checkBalances = async (ctx, { limit = BALANCE_CHECKS_PER_RUN, heartbeat = async () => {} } = {}) => {
  const { connection, provider } = ctx;
  if (!provider.getCustomer) return 0;

  const buyers = await AccountingSyncRecord.find({ connection: connection._id, flow: 'customers', status: 'synced' })
    .sort({ balanceCheckedAt: 1, _id: 1 }).limit(limit);
  let differences = 0;

  for (const buyer of buyers) {
    await heartbeat();
    const customer = await provider.getCustomer(ctx, buyer.remoteId);
    if (!customer || customer.balance === null) {
      buyer.balanceCheckedAt = new Date();
      await buyer.save();
      continue;
    }

    const [invoiceIds, paymentIds] = await Promise.all([
      Invoice.find({ organization: connection.organization, customer: buyer.entityId }).distinct('_id'),
      PaymentTransaction.find({ organization: connection.organization, customer: buyer.entityId }).distinct('_id'),
    ]);
    const sumOf = async (flow, ids) => {
      const rows = await AccountingSyncRecord.find({ connection: connection._id, flow, status: 'synced', entityId: { $in: ids } }).select('amount');
      return rows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    };
    // Every payment the accounting system holds for this customer that we know of,
    // whether or not it has been added to PropVantage yet.
    const received = await AccountingInboundRecord.find({
      connection: connection._id, kind: 'payment', remoteCustomerId: buyer.remoteId, voided: false,
    }).select('amount');

    const expected = round2(
      (await sumOf('invoices', invoiceIds)) - (await sumOf('payments', paymentIds)) -
      received.reduce((sum, r) => sum + (Number(r.amount) || 0), 0)
    );

    buyer.remoteBalance = customer.balance;
    buyer.expectedBalance = expected;
    buyer.balanceCheckedAt = new Date();
    await buyer.save();
    if (Math.abs(customer.balance - expected) > TOLERANCE) differences += 1;
  }
  return differences;
};

/** Run both safety nets. Never throws for a record-level problem. */
export const reconcile = async (ctx, options = {}) => {
  const started = new Date();
  const drifted = await detectDrift(ctx);
  const differences = await checkBalances(ctx, options);
  await AccountingConnection.updateOne({ _id: ctx.connection._id }, { $set: { lastReconciledAt: started } });
  return { drifted, differences };
};
