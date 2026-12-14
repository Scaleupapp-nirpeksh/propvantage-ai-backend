// File: services/payments/duplicatePayment.js
// Description: A conservative guard against recording the same buyer payment
// twice (a double tap, a retry after a slow network, two people at once).
//
// A new payment is taken for a repeat of one recorded in the last 10 minutes
// on the same payment plan (one booking has one plan) when:
//   - both have a reference number: same amount, same method, same reference;
//   - the new one has no reference: same amount, paid on the same day.
// Payments that brought in no money (bounced, failed, cancelled, refunded)
// never count. The caller can still record it on purpose with
// `allowDuplicate: true`.

import { NOT_PAID_PAYMENT_STATUSES } from './paidStatuses.js';

export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

const REFERENCE_FIELDS = [
  'referenceNumber', 'transactionId', 'chequeNumber', 'ddNumber',
  'gatewayTransactionId', 'loanReferenceNumber',
];

/** The reference a payment carries (UTR, cheque number, …), normalised; '' when none. Pure. */
export const paymentReferenceOf = (details) => {
  if (!details || typeof details !== 'object') return '';
  for (const key of REFERENCE_FIELDS) {
    const v = details[key];
    if (v !== undefined && v !== null && String(v).trim()) {
      return String(v).trim().replace(/\s+/g, '').toUpperCase();
    }
  }
  return '';
};

const paise = (n) => Math.round((Number(n) || 0) * 100);
const indiaDay = (d) => {
  const t = d ? new Date(d) : null;
  return t && !Number.isNaN(t.getTime()) ? t.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '';
};

/**
 * Is `existing` (a payment already recorded) the same as the `incoming` one? Pure.
 * @param {object} incoming  { amount, paymentMethod, paymentDate, paymentMethodDetails }
 * @param {object} existing  a PaymentTransaction (or plain object)
 */
export const isSamePayment = (incoming, existing) => {
  if (!existing || NOT_PAID_PAYMENT_STATUSES.includes(existing.status)) return false;
  if (paise(incoming.amount) !== paise(existing.amount)) return false;
  const ref = paymentReferenceOf(incoming.paymentMethodDetails);
  if (ref) {
    return incoming.paymentMethod === existing.paymentMethod
      && ref === paymentReferenceOf(existing.paymentMethodDetails);
  }
  const day = indiaDay(incoming.paymentDate);
  return !!day && day === indiaDay(existing.paymentDate);
};

/** `allowDuplicate` as sent by a client: true or "true". */
export const wantsDuplicate = (body) => body?.allowDuplicate === true || body?.allowDuplicate === 'true';

/**
 * The payment recorded in the last 10 minutes that this one repeats, or null.
 * @param {Model} PaymentTransaction
 * @param {object} incoming  { organization, paymentPlan, amount, paymentMethod, paymentDate, paymentMethodDetails }
 */
export async function findRecentDuplicatePayment(PaymentTransaction, incoming, now = new Date()) {
  const recent = await PaymentTransaction.find({
    organization: incoming.organization,
    paymentPlan: incoming.paymentPlan,
    createdAt: { $gte: new Date(now.getTime() - DUPLICATE_WINDOW_MS) },
  })
    .select('amount paymentMethod paymentDate paymentMethodDetails status transactionNumber createdAt')
    .sort({ createdAt: -1 })
    .limit(50);
  return recent.find((p) => isSamePayment(incoming, p)) || null;
}

/** The words for a 409 answer. Pure. */
export const duplicatePaymentMessage = (existing) => {
  const amount = `₹${(Number(existing?.amount) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  const receipt = existing?.transactionNumber ? ` (receipt ${existing.transactionNumber})` : '';
  return `A payment of ${amount} for this booking was recorded a few minutes ago${receipt}. `
    + 'If this is a second payment, record it again and confirm that it is not a repeat.';
};
