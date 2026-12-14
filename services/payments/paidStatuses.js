// File: services/payments/paidStatuses.js
// Description: Which buyer payments count as money received. Pure.

/** Payment statuses that brought in no money (never counted as paid). */
export const NOT_PAID_PAYMENT_STATUSES = ['bounced', 'failed', 'cancelled', 'refunded'];

/** True when a payment counts towards "Paid so far". */
export const countsAsPaid = (transaction) => !NOT_PAID_PAYMENT_STATUSES.includes(transaction?.status);
