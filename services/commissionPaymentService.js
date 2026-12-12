// File: services/commissionPaymentService.js
// Description: The one place commission payments are applied to the developer's
//   commission record and copied to the channel partner's ledger.
//
//   Two ways money is recorded, both ending here:
//     • on a commission invoice  (services/commissionInvoiceService.js recordPayment)
//     • directly on a commission record, for a commission with no invoice
//       (PUT /api/channel-partners/commission-records/:id/payouts/:index/pay)
//   The direct way is refused while the channel partner has SENT an invoice for
//   the same commission (sent or approved). A draft does not block it: a draft
//   is made automatically and the channel partner may never send it, and that
//   must not lock the developer out of paying.
//   An invoice payment is refused when it would pay more commission than is
//   still unpaid on the record. That guard is what stops a double payment when
//   a commission was paid directly and its draft invoice is sent afterwards —
//   so the same commission cannot be paid twice either way.

import CommissionRecord from '../models/commissionRecordModel.js';
import CommissionInvoice from '../models/commissionInvoiceModel.js';
import ChannelPartner from '../models/channelPartnerModel.js';
import Prospect from '../models/prospectModel.js';
import Sale from '../models/salesModel.js';
import Lead from '../models/leadModel.js';
import {
  httpError,
  rupees,
  normalisePayment,
  payoutPaidAmount,
  roundMoney,
  recordPaymentFigures,
  planInvoiceSettlement,
  applyPaymentToRecord,
  cpLedgerStatus,
} from '../utils/commissionMoney.js';

// Invoices that stop a direct payment: the ones the channel partner has sent.
// 'draft' is left out on purpose (see the note at the top of this file).
export const INVOICE_STATUSES_BLOCKING_DIRECT_PAYMENT = Object.freeze(['submitted', 'approved']);
const SAVE_ATTEMPTS = 3;

const isVersionClash = (err) => err?.name === 'VersionError';

/** The commission record an invoice is for: its link, else (booking, this CP's record with the developer). */
export async function findRecordForInvoice(inv) {
  let record = null;
  if (inv.commissionRecord) {
    record = await CommissionRecord.findById(inv.commissionRecord?._id || inv.commissionRecord);
  }
  if (!record) {
    const shadow = await ChannelPartner.findOne({
      organization: inv.developerOrg,
      channelPartnerOrg: inv.cpOrg,
    }).select('_id').lean();
    if (shadow) {
      record = await CommissionRecord.findOne({ sale: inv.sale, channelPartner: shadow._id });
    }
  }
  return record;
}

/**
 * Before an invoice payment is saved: would it pay more commission than is
 * still unpaid on the record (because part was already paid directly)?
 * Throws a plain message when it would.
 */
export function assertInvoicePaymentFitsRecord(record, inv, cumulativePaidAfter) {
  if (!record) return;
  if (record.status === 'cancelled') {
    throw httpError(409, 'The booking for this invoice was cancelled, so its commission cannot be paid.');
  }
  const plan = planInvoiceSettlement(record, inv, cumulativePaidAfter);
  if (plan.exceedsBy > 1) {
    throw httpError(
      409,
      `Part of this commission was already paid outside this invoice. Only ${rupees(plan.recordOutstanding)} of commission is still unpaid, ` +
      'so this payment is too large. Pay a smaller amount or ask for a corrected invoice.'
    );
  }
}

/**
 * Copy a settled amount to the channel partner's own ledger on the prospect.
 * Skipped when the same reference is already there. Best effort.
 */
async function mirrorToCpLedger({ prospectId, amount, payment, invoice = null, record, userId }) {
  if (!prospectId || !(amount > 0)) return false;
  try {
    const prospect = await Prospect.findById(prospectId);
    if (!prospect) return false;
    prospect.commission = prospect.commission || {};
    prospect.commission.payments = prospect.commission.payments || [];
    // Same bank reference already on the CP's ledger (copied earlier, or typed
    // in by the CP): do not count the money twice.
    const already = prospect.commission.payments.some(
      (p) => String(p.referenceNumber || '').trim() === payment.reference
    );
    if (already) return false;
    prospect.commission.payments.push({
      amount,
      receivedAt: payment.paidAt,
      method: payment.method,
      referenceNumber: payment.reference,
      notes: invoice
        ? `Auto-recorded from CommissionInvoice ${invoice.invoiceNumber}`
        : 'Auto-recorded from a payment the developer entered',
      commissionInvoice: invoice?._id || null,
      recordedBy: userId,
      recordedAt: new Date(),
    });
    prospect.commission.status = cpLedgerStatus({
      currentStatus: prospect.commission.status,
      expectedAmount: prospect.commission.expectedAmount,
      payments: prospect.commission.payments,
      recordFullyPaid: record?.status === 'paid',
    });
    await prospect.save();
    return true;
  } catch (err) {
    console.warn('[commissionPayment] CP ledger copy failed (non-fatal):', err.message);
    return false;
  }
}

/**
 * After an invoice payment is saved: settle exactly what that invoice covers on
 * the commission record, then copy the same amount to the CP's ledger.
 * Works from the invoice's total paid so far, so running it again changes
 * nothing and a missed run is caught up by the next payment.
 *
 * @param {object} inv      the invoice AFTER the payment was saved
 * @param {object} payment  { amount, paidAt, method, reference }
 * @param {object} user
 * @returns {Promise<{ recordId: *, settled: number, lines: object[] }|null>}
 */
export async function settleInvoicePaymentOnRecord(inv, payment, user) {
  try {
    for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
      const record = await findRecordForInvoice(inv);
      if (!record) {
        console.warn(`[commissionPayment] no commission record found for invoice ${inv._id}`);
        return null;
      }
      if (record.status === 'cancelled') return { recordId: record._id, settled: 0, lines: [] };

      const plan = planInvoiceSettlement(record, inv, inv.amountPaid);
      const amount = Math.min(plan.amount, plan.recordOutstanding);
      const closeZeroParts = plan.invoiceFullyPaid && plan.coversWholeCommission;
      const result = applyPaymentToRecord(record, {
        amount,
        paidAt: payment.paidAt,
        method: payment.method,
        reference: payment.reference,
        invoiceId: inv._id,
        invoiceNumber: inv.invoiceNumber,
        userId: user._id,
        closeZeroParts,
      });
      if (result.lines.length === 0) return { recordId: record._id, settled: 0, lines: [] };

      try {
        record.increment(); // refuse to save over a change made in between
        await record.save();
      } catch (saveErr) {
        if (isVersionClash(saveErr) && attempt < SAVE_ATTEMPTS) continue;
        throw saveErr;
      }

      await mirrorToCpLedger({
        prospectId: inv.prospect?._id || inv.prospect,
        amount: result.allocated,
        payment,
        invoice: inv,
        record,
        userId: user._id,
      });
      return { recordId: record._id, settled: result.allocated, lines: result.lines };
    }
    return null;
  } catch (err) {
    // The invoice payment itself is saved; the next payment (or the
    // consistency check) brings the record back in step.
    console.warn('[commissionPayment] settling the commission record failed (non-fatal):', err.message);
    return null;
  }
}

/** Invoices the channel partner has sent (sent / approved) for one commission record. */
async function findSentInvoicesForRecord(record) {
  const or = [{ commissionRecord: record._id }];
  const shadow = await ChannelPartner.findById(record.channelPartner).select('channelPartnerOrg').lean();
  if (shadow?.channelPartnerOrg) or.push({ sale: record.sale, cpOrg: shadow.channelPartnerOrg });
  return CommissionInvoice.find({ $or: or, status: { $in: [...INVOICE_STATUSES_BLOCKING_DIRECT_PAYMENT] } })
    .select('_id status invoiceNumber')
    .lean();
}

/** The CP's own client record behind a commission record, when the booking came from one. */
async function findCpProspectForRecord(record) {
  const shadow = await ChannelPartner.findById(record.channelPartner).select('channelPartnerOrg').lean();
  if (!shadow?.channelPartnerOrg) return null;
  const sale = await Sale.findById(record.sale).select('lead').lean();
  if (!sale?.lead) return null;
  const lead = await Lead.findById(sale.lead).select('sourceProspect').lean();
  if (!lead?.sourceProspect) return null;
  const prospect = await Prospect.findOne({
    _id: lead.sourceProspect,
    organization: shadow.channelPartnerOrg,
  }).select('_id').lean();
  return prospect?._id || null;
}

/**
 * Developer pays one part of a commission directly (no invoice).
 * Needs mode and reference; amount defaults to all that is outstanding on the
 * part and date to today. Part payment allowed; more than outstanding refused.
 *
 * @returns {Promise<{ record: object, alreadyPaid?: boolean, payment?: object }>}
 */
export async function payCommissionPayout(recordId, payoutIndex, body, user) {
  const record = await CommissionRecord.findOne({ _id: recordId, organization: user.organization });
  if (!record) throw httpError(404, 'Commission not found.');
  if (record.status === 'cancelled') {
    throw httpError(409, 'This commission was cancelled with its booking and cannot be paid.');
  }
  const idx = Number(payoutIndex);
  const payout = Number.isInteger(idx) ? record.payouts[idx] : null;
  if (!payout) throw httpError(404, 'This part of the commission was not found.');
  // Already paid in full (for example through an invoice): nothing is recorded again.
  if (payout.status === 'paid') return { record, alreadyPaid: true };

  // A sent or approved invoice blocks; a draft does not.
  const sentInvoices = await findSentInvoicesForRecord(record);
  if (sentInvoices.length > 0) {
    throw httpError(
      409,
      'The channel partner has sent an invoice for this commission. Record the payment on that invoice so it is not paid twice.'
    );
  }

  const outstanding = roundMoney((Number(payout.amount) || 0) - payoutPaidAmount(payout));
  if (!(outstanding > 0)) {
    throw httpError(409, 'This commission is ₹0, so there is nothing to pay. Check the commission rule for this booking.');
  }
  const payment = normalisePayment(body, { outstanding, defaultMethod: null });
  if ((record.payments || []).some((p) => !p.invoice && String(p.reference || '').trim() === payment.reference)) {
    throw httpError(409, 'A payment with this reference is already recorded on this commission.');
  }

  const result = applyPaymentToRecord(record, {
    amount: payment.amount,
    paidAt: payment.paidAt,
    method: payment.method,
    reference: payment.reference,
    payoutIndex: idx,
    userId: user._id,
  });
  try {
    record.increment();
    await record.save();
  } catch (err) {
    if (isVersionClash(err)) {
      throw httpError(409, 'This commission was changed by someone else just now. Open it again and retry.');
    }
    throw err;
  }

  try {
    const prospectId = await findCpProspectForRecord(record);
    await mirrorToCpLedger({ prospectId, amount: result.allocated, payment, record, userId: user._id });
  } catch (err) {
    console.warn('[commissionPayment] CP ledger copy failed (non-fatal):', err.message);
  }

  return { record, payment: { ...payment, ...recordPaymentFigures(record) } };
}

export default { findRecordForInvoice, assertInvoicePaymentFitsRecord, settleInvoicePaymentOnRecord, payCommissionPayout };
