// File: services/accounting/accountingInboundService.js
// Bringing records from the accounting system INTO PropVantage.
//
// The rules, in order of importance:
//   1. Nothing found there changes PropVantage's existing records. A payment
//      found there can only ever become a NEW receipt.
//   2. Everything found is stored first, as found (AccountingInboundRecord),
//      and only then considered. A crash at any point loses nothing and
//      repeats nothing.
//   3. A payment is added by itself only when the organization asked for that
//      AND the buyer and the payment plan are certain AND nothing about it is
//      unusual. Everything else waits for a person.
//   4. The same payment can never be added twice: the receipt number is derived
//      from the accounting system's own id and is unique in the database.
//   5. What PropVantage itself sent is never brought back, and what was brought
//      in is never sent out.
//   6. If a payment already added is later edited, voided or deleted there,
//      PropVantage's receipt is NOT altered. A person is told exactly what changed.

import mongoose from 'mongoose';
import AccountingConnection from '../../models/accountingConnectionModel.js';
import AccountingInboundRecord from '../../models/accountingInboundRecordModel.js';
import AccountingCustomerLink from '../../models/accountingCustomerLinkModel.js';
import AccountingSyncRecord from '../../models/accountingSyncRecordModel.js';
import Lead from '../../models/leadModel.js';
import PaymentPlan from '../../models/paymentPlanModel.js';
import Installment from '../../models/installmentModel.js';
import PaymentTransaction from '../../models/paymentTransactionModel.js';
import { processPayment } from '../paymentService.js';
import { AccountingError, asAccountingError } from './accountingError.js';

// Each look starts this far before the previous one. The accounting system's
// "last changed" times are in its own time zone, which we cannot know for
// certain; looking back more than a day makes that irrelevant. Re-seeing a
// record is harmless because every step below is repeatable.
const OVERLAP_MS = 26 * 60 * 60 * 1000;
const DUPLICATE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const CLAIM_MS = 2 * 60 * 1000;
const TOLERANCE = 1; // rupees

const OPEN_INSTALLMENT_STATUSES = ['pending', 'due', 'overdue', 'partially_paid'];
const LIVE_PAYMENT_STATUSES = ['pending', 'processing', 'completed', 'cleared'];
const ACTIONABLE_STATES = ['needs_matching', 'needs_review', 'failed'];

const rupees = (n) => `₹${(Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-IN')}`;
const indiaDay = (date) => (date ? new Date(date).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '');
const prettyDay = (date) => (date ? new Date(date).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }) : 'an unknown date');
const leadName = (lead) => `${lead?.firstName || ''} ${lead?.lastName || ''}`.trim() || 'this buyer';

/** The receipt number a payment from the accounting system gets. Unique, so it cannot be added twice. */
export const receiptNumberFor = (connection, remoteId) => `NS-${connection.accountId}-${remoteId}`;

// ─── Who is this, and which plan? ───────────────────────────────────────────

/** Work out which PropVantage buyer an accounting-system customer is. Returns a lead id or null. */
const resolveLead = async (ctx, remoteCustomerId, cache) => {
  if (!remoteCustomerId) return { leadId: null, name: '' };
  if (cache.has(remoteCustomerId)) return cache.get(remoteCustomerId);

  const { connection } = ctx;
  let result = { leadId: null, name: '' };

  // 1. A buyer PropVantage itself created there.
  const sent = await AccountingSyncRecord.findOne({
    connection: connection._id, flow: 'customers', status: 'synced', remoteId: remoteCustomerId,
  }).select('entityId');
  if (sent) result = { leadId: sent.entityId, name: '' };

  // 2. A match a person made earlier.
  if (!result.leadId) {
    const link = await AccountingCustomerLink.findOne({ connection: connection._id, remoteCustomerId }).select('lead');
    if (link) result = { leadId: link.lead, name: '' };
  }

  // 3. Ask the accounting system: it remembers our id even if our own log was lost.
  if (!result.leadId) {
    const customer = await ctx.provider.getCustomer(ctx, remoteCustomerId);
    result.name = customer?.name || '';
    if (customer?.ownLeadId && mongoose.isValidObjectId(customer.ownLeadId)) {
      const lead = await Lead.findOne({ _id: customer.ownLeadId, organization: connection.organization }).select('_id');
      if (lead) result.leadId = lead._id;
    }
  }

  cache.set(remoteCustomerId, result);
  return result;
};

const activePlansOf = (organization, leadId) =>
  PaymentPlan.find({ organization, customer: leadId, status: 'active' }).select('_id sale project');

const outstandingOn = async (paymentPlanId) => {
  const rows = await Installment.find({ paymentPlan: paymentPlanId, status: { $in: OPEN_INSTALLMENT_STATUSES } }).select('pendingAmount');
  return rows.reduce((sum, r) => sum + (Number(r.pendingAmount) || 0), 0);
};

/** A receipt already in PropVantage that looks like the same money. */
const findLookalike = (organization, leadId, amount, date, ownReceiptNumber) => {
  if (!date) return null;
  return PaymentTransaction.findOne({
    organization,
    customer: leadId,
    status: { $in: LIVE_PAYMENT_STATUSES },
    transactionNumber: { $ne: ownReceiptNumber },
    amount: { $gte: amount - TOLERANCE, $lte: amount + TOLERANCE },
    paymentDate: { $gte: new Date(date.getTime() - DUPLICATE_WINDOW_MS), $lte: new Date(date.getTime() + DUPLICATE_WINDOW_MS) },
  }).select('_id transactionNumber paymentDate amount');
};

/**
 * Decide what a payment needs before it can be added, given a buyer and plan.
 * @returns {Promise<{ needs: string|null, reason: string, possibleDuplicateOf?: any }>}
 */
const unusualAbout = async (ctx, row, leadId, paymentPlanId) => {
  const { connection } = ctx;
  const lookalike = await findLookalike(
    connection.organization, leadId, row.amount, row.recordDate, receiptNumberFor(connection, row.remoteId)
  );
  if (lookalike) {
    return {
      needs: 'confirm_duplicate',
      possibleDuplicateOf: lookalike._id,
      reason: `PropVantage already has a receipt of ${rupees(lookalike.amount)} for this buyer dated ${prettyDay(lookalike.paymentDate)} (${lookalike.transactionNumber}). If this is the same money, choose Ignore. If it is a second payment, add it.`,
    };
  }
  const outstanding = await outstandingOn(paymentPlanId);
  if (row.amount > outstanding + TOLERANCE) {
    return {
      needs: 'confirm_overpayment',
      reason: `This payment of ${rupees(row.amount)} is more than the ${rupees(outstanding)} still to be paid on the payment plan. Check it before adding.`,
    };
  }
  return { needs: null, reason: '' };
};

// ─── Classifying ────────────────────────────────────────────────────────────

/**
 * Decide the state of a payment that has not been added yet.
 * Mutates and saves `row`. Returns true if it is safe to add without a person.
 */
const classify = async (ctx, row, cache) => {
  const { connection, provider } = ctx;
  const set = (state, needs, reason, extra = {}) => {
    Object.assign(row, { state, needs, reason, possibleDuplicateOf: null, ...extra });
  };

  if (row.voided) {
    set('ignored', null, `Voided in ${provider.name}.`);
    await row.save();
    return false;
  }
  if (!(row.amount > 0)) {
    set('ignored', null, 'This payment has no amount.');
    await row.save();
    return false;
  }

  const { leadId, name } = await resolveLead(ctx, row.remoteCustomerId, cache);
  if (name && !row.remoteCustomerName) row.remoteCustomerName = name;
  if (!leadId) {
    set('needs_matching', 'buyer',
      `We do not know which PropVantage buyer "${row.remoteCustomerName || `customer ${row.remoteCustomerId}`}" is. Choose the buyer and this will be remembered.`,
      { lead: null, paymentPlan: null });
    await row.save();
    return false;
  }

  const lead = await Lead.findOne({ _id: leadId, organization: connection.organization }).select('firstName lastName');
  const plans = await activePlansOf(connection.organization, leadId);
  if (plans.length === 0) {
    set('needs_matching', 'plan',
      `${leadName(lead)} has no active payment plan in PropVantage. Create the payment plan, then add this payment.`,
      { lead: leadId, paymentPlan: null });
    await row.save();
    return false;
  }
  if (plans.length > 1) {
    set('needs_matching', 'plan',
      `${leadName(lead)} has ${plans.length} payment plans. Choose which one this payment belongs to.`,
      { lead: leadId, paymentPlan: null });
    await row.save();
    return false;
  }

  const paymentPlanId = plans[0]._id;
  const unusual = await unusualAbout(ctx, row, leadId, paymentPlanId);
  if (unusual.needs) {
    set('needs_review', unusual.needs, unusual.reason, {
      lead: leadId, paymentPlan: paymentPlanId, possibleDuplicateOf: unusual.possibleDuplicateOf || null,
    });
    await row.save();
    return false;
  }

  set('needs_review', 'approve', `Ready to add to ${leadName(lead)}'s payment plan.`, { lead: leadId, paymentPlan: paymentPlanId });
  await row.save();
  return true;
};

// ─── Adding a payment to PropVantage ────────────────────────────────────────

const claim = (rowId, organization) =>
  AccountingInboundRecord.findOneAndUpdate(
    {
      _id: rowId,
      organization,
      state: { $in: ACTIONABLE_STATES },
      $or: [{ claimUntil: null }, { claimUntil: { $lt: new Date() } }],
    },
    { $set: { claimUntil: new Date(Date.now() + CLAIM_MS) }, $inc: { attempts: 1 } },
    { new: true }
  );

/**
 * Add one payment to PropVantage as a receipt.
 *
 * @param {object} ctx
 * @param {string} rowId
 * @param {object} opts
 * @param {string}  opts.userId          who is adding it (the connecting user when automatic)
 * @param {string}  [opts.leadId]        a buyer chosen by a person
 * @param {string}  [opts.paymentPlanId] a plan chosen by a person
 * @param {boolean} [opts.confirm]       the person has seen the warning and wants it added anyway
 * @param {boolean} [opts.automatic]
 * @returns {Promise<object>} the inbound record after the attempt
 */
export const postInboundPayment = async (ctx, rowId, { userId, leadId, paymentPlanId, confirm = false, automatic = false } = {}) => {
  const { connection, provider } = ctx;
  const organization = connection.organization;

  if (!userId) throw new AccountingError('No user is available to record this payment under. Add it by hand.');

  const row = await claim(rowId, organization);
  if (!row) {
    const current = await AccountingInboundRecord.findOne({ _id: rowId, organization });
    if (!current) throw new AccountingError('That payment was not found.');
    if (current.state === 'posted') return current; // someone else just added it: same result
    throw new AccountingError('This payment cannot be added right now. It may be in the middle of being added, or was ignored.');
  }

  const release = (set) =>
    AccountingInboundRecord.findOneAndUpdate({ _id: row._id }, { $set: { claimUntil: null, ...set } }, { new: true });

  try {
    // ── Who and which plan ──
    const chosenLead = leadId || row.lead;
    if (!chosenLead || !mongoose.isValidObjectId(chosenLead)) {
      return await release({ state: 'needs_matching', needs: 'buyer', reason: row.reason || 'Choose the buyer this payment is from.' });
    }
    const lead = await Lead.findOne({ _id: chosenLead, organization }).select('firstName lastName');
    if (!lead) throw new AccountingError('That buyer was not found.');

    let plan;
    const chosenPlan = paymentPlanId || (String(chosenLead) === String(row.lead || '') ? row.paymentPlan : null);
    if (chosenPlan) {
      if (!mongoose.isValidObjectId(chosenPlan)) throw new AccountingError('That payment plan was not found.');
      plan = await PaymentPlan.findOne({ _id: chosenPlan, organization, customer: lead._id, status: 'active' });
      if (!plan) throw new AccountingError('That payment plan does not belong to this buyer, or is no longer active.');
    } else {
      const plans = await activePlansOf(organization, lead._id);
      if (plans.length !== 1) {
        return await release({
          state: 'needs_matching', needs: 'plan', lead: lead._id, paymentPlan: null,
          reason: plans.length
            ? `${leadName(lead)} has ${plans.length} payment plans. Choose which one this payment belongs to.`
            : `${leadName(lead)} has no active payment plan in PropVantage. Create the payment plan, then add this payment.`,
        });
      }
      plan = await PaymentPlan.findById(plans[0]._id);
    }

    const receiptNumber = receiptNumberFor(connection, row.remoteId);

    // ── Already added? (a crash after the receipt was written, before this record was updated) ──
    let transaction = await PaymentTransaction.findOne({ transactionNumber: receiptNumber, organization });

    if (!transaction) {
      // ── Anything unusual needs a person's yes ──
      const unusual = await unusualAbout(ctx, row, lead._id, plan._id);
      if (unusual.needs && !(confirm && !automatic)) {
        return await release({
          state: 'needs_review', needs: unusual.needs, reason: unusual.reason,
          lead: lead._id, paymentPlan: plan._id, possibleDuplicateOf: unusual.possibleDuplicateOf || null,
        });
      }

      const result = await processPayment(
        {
          organization,
          project: plan.project,
          paymentPlan: plan._id,
          customer: lead._id,
          amount: row.amount,
          transactionNumber: receiptNumber,
          paymentDate: row.recordDate || new Date(),
          paymentMethod: 'bank_transfer',
          paymentMethodDetails: { referenceNumber: row.remoteNumber || row.remoteId },
          notes: `Brought in from ${provider.name} payment ${row.remoteNumber || row.remoteId}${row.memo ? ` — ${row.memo}` : ''}`.slice(0, 500),
          status: 'completed',
        },
        undefined, // PropVantage's usual rule: oldest unpaid instalment first
        userId
      );
      transaction = result.transaction;
    }

    await PaymentTransaction.updateOne(
      { _id: transaction._id },
      { $set: { externalSource: { system: connection.provider, account: connection.accountId, id: row.remoteId } } }
    );

    // Remember a buyer a person chose, for every later payment from the same customer.
    if (leadId && row.remoteCustomerId) {
      await AccountingCustomerLink.updateOne(
        { connection: connection._id, remoteCustomerId: row.remoteCustomerId },
        { $setOnInsert: { organization, lead: lead._id, linkedBy: userId } },
        { upsert: true }
      );
    }

    return await release({
      state: 'posted',
      needs: null,
      reason: automatic ? 'Added automatically.' : 'Added.',
      lead: lead._id,
      paymentPlan: plan._id,
      possibleDuplicateOf: null,
      transaction: transaction._id,
      postedAmount: row.amount,
      postedDate: row.recordDate,
      postedBy: userId,
      postedAt: new Date(),
      postedAutomatically: automatic,
    });
  } catch (raw) {
    const err = raw instanceof AccountingError ? raw : null;
    // Two attempts at once: the database refused the second receipt. The first one won.
    if (!err && /E11000|duplicate key/i.test(raw?.message || '')) {
      const transaction = await PaymentTransaction.findOne({
        transactionNumber: receiptNumberFor(connection, row.remoteId), organization,
      });
      if (transaction) {
        return release({ state: 'posted', needs: null, reason: 'Added.', transaction: transaction._id, postedAmount: row.amount, postedDate: row.recordDate, postedAt: new Date() });
      }
    }
    const message = err ? err.message : `PropVantage could not add this payment: ${String(raw?.message || raw).replace(/^Failed to process payment:\s*/i, '')}`;
    return release({ state: err ? row.state : 'failed', reason: message, ...(err ? {} : { needs: 'approve' }) })
      .then((updated) => { if (err) throw err; return updated; });
  }
};

// ─── A person's other choices ───────────────────────────────────────────────

export const ignoreInbound = async (organization, rowId, userId) => {
  const row = await AccountingInboundRecord.findOneAndUpdate(
    { _id: rowId, organization, state: { $in: ACTIONABLE_STATES } },
    { $set: { state: 'ignored', needs: null, reason: 'Ignored by a person.', handledBy: userId, handledAt: new Date(), claimUntil: null } },
    { new: true }
  );
  if (!row) throw new AccountingError('That payment cannot be ignored (it may already have been added).');
  return row;
};

/** Undo "ignore": look at the payment afresh. */
export const restoreInbound = async (ctx, rowId) => {
  const row = await AccountingInboundRecord.findOne({ _id: rowId, organization: ctx.connection.organization, state: 'ignored', voided: false });
  if (!row) throw new AccountingError('That payment cannot be restored.');
  await classify(ctx, row, new Map());
  return row;
};

/**
 * "I have dealt with it": a payment that changed in the accounting system
 * after it was added, and that a person has now corrected in PropVantage.
 */
export const acknowledgeChanged = async (organization, rowId, userId) => {
  const row = await AccountingInboundRecord.findOne({ _id: rowId, organization, state: 'changed' });
  if (!row) throw new AccountingError('That payment has nothing waiting to be handled.');
  row.state = 'posted';
  row.needs = null;
  row.reason = 'Changed in the accounting system after it was added; handled by a person.';
  // From now on, compare against what the accounting system says today.
  row.postedAmount = row.amount;
  row.postedDate = row.recordDate;
  row.handledBy = userId;
  row.handledAt = new Date();
  await row.save();
  return row;
};

// ─── Looking for new and changed payments ───────────────────────────────────

const describeChange = (row, detail, providerName) => {
  if (!detail) return `it was deleted in ${providerName}`;
  const changes = [];
  if (detail.voided) changes.push(`it was voided in ${providerName}`);
  if (Math.abs(detail.amount - (row.postedAmount ?? row.amount)) > TOLERANCE) {
    changes.push(`its amount changed from ${rupees(row.postedAmount ?? row.amount)} to ${rupees(detail.amount)}`);
  }
  if (detail.date && indiaDay(detail.date) !== indiaDay(row.postedDate || row.recordDate)) {
    changes.push(`its date changed from ${prettyDay(row.postedDate || row.recordDate)} to ${prettyDay(detail.date)}`);
  }
  if (detail.customerId && row.remoteCustomerId && detail.customerId !== row.remoteCustomerId) {
    changes.push('it was moved to a different customer');
  }
  return changes.join(', and ');
};

const applyRemote = (row, detail, modified) => {
  row.remoteConfirmed = Boolean(modified) && row.remoteModified === modified;
  row.remoteModified = modified || row.remoteModified;
  if (!detail) return;
  row.remoteNumber = detail.number;
  row.remoteCustomerId = detail.customerId;
  if (detail.customerName) row.remoteCustomerName = detail.customerName;
  row.amount = detail.amount;
  row.recordDate = detail.date;
  row.memo = detail.memo;
  row.voided = detail.voided;
};

/**
 * Look for customer payments created or changed in the accounting system.
 * @param {object} ctx
 * @param {object} counters  { found, added, waiting, changed } — mutated
 * @param {object} [opts]
 * @param {Function} [opts.heartbeat]  called regularly so a long look keeps its lock
 */
export const pullPayments = async (ctx, counters, { heartbeat = async () => {} } = {}) => {
  const { connection, provider } = ctx;
  if (!provider.supportsInbound || !connection.inbound?.payments?.enabled) return;

  const lookStarted = new Date();
  const from = connection.inbound?.cursor || connection.syncFrom;
  const since = new Date(new Date(from).getTime() - OVERLAP_MS);
  const cache = new Map();

  try {
    const changed = await provider.listChangedPayments(ctx, since);
    const known = await AccountingInboundRecord.find({
      connection: connection._id, kind: 'payment', remoteId: { $in: changed.map((c) => c.remoteId) },
    });
    const byRemoteId = new Map(known.map((r) => [r.remoteId, r]));

    let seen = 0;
    for (const { remoteId, modified } of changed) {
      seen += 1;
      if (seen % 20 === 0) await heartbeat();

      let row = byRemoteId.get(remoteId);
      // Seen before, read again since, and not touched: nothing to do. A "last
      // changed" value without a time of day is too coarse to trust, so such
      // records are always re-read.
      const unchanged = row && modified.length >= 16 && row.remoteModified === modified;
      if (unchanged && row.remoteConfirmed) continue;

      const detail = await provider.getPayment(ctx, remoteId);
      if (detail?.isOwn) continue;                     // PropVantage sent this one
      if (!row && !detail) continue;                   // gone before we ever saw it
      if (!row && detail.date && detail.date < connection.syncFrom) continue; // before the start date

      if (!row) {
        counters.found += 1;
        row = new AccountingInboundRecord({
          organization: connection.organization, connection: connection._id, provider: connection.provider,
          kind: 'payment', remoteId, amount: detail.amount, state: 'needs_review',
        });
      }

      if (['posted', 'changed'].includes(row.state)) {
        const change = describeChange(row, detail, provider.name);
        applyRemote(row, detail, modified);
        if (change) {
          row.state = 'changed';
          row.needs = null;
          row.reason = `After this payment was added to PropVantage, ${change}. PropVantage's receipt has NOT been altered. Correct it in PropVantage, then mark this as handled.`;
          counters.changed += 1;
        }
        await row.save();
        continue;
      }

      applyRemote(row, detail, modified);
      if (!detail) row.voided = true; // deleted there before it was ever added here
      if (row.state === 'ignored' && !row.voided) { await row.save(); continue; } // a person's decision stands

      const safeToAdd = await classify(ctx, row, cache);
      if (safeToAdd && connection.inbound.autoPost && connection.connectedBy) {
        const after = await postInboundPayment(ctx, row._id, { userId: connection.connectedBy, automatic: true });
        if (after.state === 'posted') { counters.added += 1; continue; }
      }
      if (row.state !== 'ignored') counters.waiting += 1;
    }

    // Payments deleted outright do not appear in the list above.
    const deleted = await provider.listDeletedPayments(ctx, since);
    if (deleted.length) {
      const rows = await AccountingInboundRecord.find({ connection: connection._id, kind: 'payment', remoteId: { $in: deleted } });
      for (const row of rows) {
        if (row.state === 'posted') {
          row.state = 'changed';
          row.needs = null;
          row.reason = `After this payment was added to PropVantage, ${describeChange(row, null, provider.name)}. PropVantage's receipt has NOT been altered. Correct it in PropVantage, then mark this as handled.`;
          counters.changed += 1;
        } else if (ACTIONABLE_STATES.includes(row.state)) {
          row.state = 'ignored';
          row.needs = null;
          row.reason = `Deleted in ${provider.name}.`;
        }
        row.voided = true;
        await row.save();
      }
    }

    // Only now, with everything stored, does the starting point move forward.
    await AccountingConnection.updateOne(
      { _id: connection._id },
      { $set: { 'inbound.cursor': lookStarted, 'inbound.lastPullAt': new Date(), 'inbound.lastPullOk': true, 'inbound.lastPullMessage': `Checked ${changed.length} payment${changed.length === 1 ? '' : 's'}.` } }
    );
  } catch (raw) {
    const err = asAccountingError(raw);
    await AccountingConnection.updateOne(
      { _id: connection._id },
      { $set: { 'inbound.lastPullAt': new Date(), 'inbound.lastPullOk': false, 'inbound.lastPullMessage': err.message } }
    );
    throw err;
  }
};

/** Counts for the screen. */
export const inboundSummary = async (connection) => {
  const grouped = await AccountingInboundRecord.aggregate([
    { $match: { connection: connection._id } },
    { $group: { _id: '$state', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
  ]);
  const of = (state) => grouped.find((g) => g._id === state) || { count: 0, amount: 0 };
  return {
    enabled: Boolean(connection.inbound?.payments?.enabled),
    autoPost: Boolean(connection.inbound?.autoPost),
    waiting: of('needs_matching').count + of('needs_review').count + of('failed').count,
    waitingAmount: of('needs_matching').amount + of('needs_review').amount + of('failed').amount,
    changed: of('changed').count,
    added: of('posted').count,
    ignored: of('ignored').count,
    lastPullAt: connection.inbound?.lastPullAt || null,
    lastPullOk: connection.inbound?.lastPullOk ?? null,
    lastPullMessage: connection.inbound?.lastPullMessage || null,
  };
};
