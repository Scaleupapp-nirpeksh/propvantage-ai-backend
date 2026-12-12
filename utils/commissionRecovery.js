// File: utils/commissionRecovery.js
// Description: Pure rules for commission "to recover" entries — commission that
//   was already paid to a channel partner on a booking that was later cancelled,
//   or that the channel partner was later removed from.
//   No set-off against future payments: the entry is visible to both sides and
//   the developer marks it recovered (amount, date, reference) or written off.

import { httpError, roundMoney, rupees, normalisePayment, recordPaymentFigures, MONEY_EPSILON } from './commissionMoney.js';

export const RECOVERY_STATUSES = ['to_recover', 'recovered', 'written_off'];
// Why the paid commission is to be recovered.
export const RECOVERY_CAUSES = ['booking_cancelled', 'attribution_removed'];
const causeOf = (entry) => (entry?.cause === 'attribution_removed' ? 'attribution_removed' : 'booking_cancelled');

/** Amount, recovered and outstanding for one entry. */
export function recoveryFigures(entry) {
  const amount = roundMoney(entry?.amount);
  const recovered = roundMoney((entry?.recoveries || []).reduce((s, r) => s + (Number(r.amount) || 0), 0));
  const open = entry?.status === 'to_recover';
  return { amount, recovered, outstanding: open ? Math.max(0, roundMoney(amount - recovered)) : 0 };
}

/**
 * The entry to create when a booking with paid commission is cancelled
 * (cause 'booking_cancelled'), or when a channel partner is removed from a
 * booking after being paid (cause 'attribution_removed').
 * Returns null when nothing was paid.
 */
export function buildRecoveryEntry({
  record, sale, cpOrgId = null, prospectId = null, reason = '', actorId = null, now = new Date(),
  cause = 'booking_cancelled',
}) {
  const { paid } = recordPaymentFigures(record);
  if (!(paid > 0)) return null;
  const why = String(reason || '').trim();
  const removed = cause === 'attribution_removed';
  const because = removed
    ? (why ? `Channel partner removed from the booking: ${why}` : 'Channel partner removed from the booking after commission was paid')
    : (why ? `Booking cancelled: ${why}` : 'Booking cancelled after commission was paid');
  return {
    organization: record.organization || sale?.organization,
    channelPartner: record.channelPartner?._id || record.channelPartner,
    cpOrg: cpOrgId || null,
    sale: sale?._id || record.sale,
    commissionRecord: record._id,
    prospect: prospectId || null,
    amount: paid,
    amountRecovered: 0,
    currency: 'INR',
    cause: removed ? 'attribution_removed' : 'booking_cancelled',
    reason: because,
    // The booking itself is not cancelled when a channel partner is only removed from it.
    bookingCancelledAt: removed ? null : sale?.cancelledAt || now,
    status: 'to_recover',
    recoveries: [],
    createdBy: actorId,
    history: [{ at: now, by: actorId, action: 'created', note: `${rupees(paid)} of paid commission to recover.` }],
  };
}

/**
 * Record money recovered against an entry (mutates it). Part recovery is
 * allowed; the entry turns 'recovered' when nothing is outstanding.
 */
export function applyRecovery(entry, input, { userId = null, now = new Date() } = {}) {
  if (entry.status !== 'to_recover') {
    throw httpError(409, entry.status === 'recovered'
      ? 'This amount has already been recovered in full.'
      : 'This amount was written off and cannot be marked recovered.');
  }
  const { outstanding } = recoveryFigures(entry);
  const payment = normalisePayment(
    { ...input, paidAt: input?.recoveredOn ?? input?.paidAt ?? input?.date },
    { outstanding, defaultMethod: null, defaultAmountToOutstanding: false, now }
  );
  if (!entry.recoveries) entry.recoveries = [];
  entry.recoveries.push({
    amount: payment.amount,
    recoveredOn: payment.paidAt,
    method: payment.method,
    reference: payment.reference,
    note: payment.note,
    recordedBy: userId,
    recordedAt: now,
  });
  entry.amountRecovered = roundMoney((Number(entry.amountRecovered) || 0) + payment.amount);
  if (roundMoney(entry.amount) - entry.amountRecovered <= MONEY_EPSILON) {
    entry.status = 'recovered';
    entry.closedAt = now;
  }
  entry.history.push({
    at: now,
    by: userId,
    action: 'recovered',
    note: `${rupees(payment.amount)} recovered (ref ${payment.reference}).`,
  });
  return payment;
}

/** Write off what is still outstanding on an entry (mutates it). A reason is required. */
export function applyWriteOff(entry, input, { userId = null, now = new Date() } = {}) {
  if (entry.status !== 'to_recover') {
    throw httpError(409, entry.status === 'recovered'
      ? 'This amount has already been recovered in full.'
      : 'This amount has already been written off.');
  }
  const reason = String(input?.reason || '').trim();
  if (reason.length < 3) throw httpError(400, 'Give a reason for writing this amount off.');
  const { outstanding } = recoveryFigures(entry);
  entry.status = 'written_off';
  entry.writeOff = { reason, amount: outstanding, by: userId, at: now };
  entry.closedAt = now;
  entry.history.push({ at: now, by: userId, action: 'written_off', note: `${rupees(outstanding)} written off: ${reason}` });
  return entry;
}

/** One entry as both sides see it. */
export function presentRecovery(entry) {
  const plain = entry && typeof entry.toObject === 'function' ? entry.toObject() : { ...entry };
  const { amount, recovered, outstanding } = recoveryFigures(plain);
  return { ...plain, amount, amountRecovered: recovered, outstandingAmount: outstanding };
}

/** Notification text for the developer and the channel partner. */
export function buildRecoveryNotification({ entry, forCp, event = 'created', actorId = null }) {
  const amount = rupees(entry.amount);
  const removed = causeOf(entry) === 'attribution_removed';
  // Which booking: one that was cancelled, or one the channel partner was removed from.
  const onBooking = removed
    ? (forCp ? 'on a booking you were removed from' : 'on a booking the channel partner was removed from')
    : 'on a cancelled booking';
  let created;
  if (removed) {
    created = forCp
      ? `You were removed from a booking after ${amount} of commission was paid to you. The developer has marked this amount to recover.`
      : `A channel partner was removed from a booking after ${amount} of commission was paid to them. It is now listed under commission to recover.`;
  } else {
    created = forCp
      ? `A booking was cancelled after ${amount} of commission was paid to you. The developer has marked this amount to recover.`
      : `A booking was cancelled after ${amount} of commission was paid to the channel partner. It is now listed under commission to recover.`;
  }
  const text = {
    created,
    recovered: forCp
      ? `The developer recorded a recovery against the ${amount} of commission ${onBooking}.`
      : `A recovery was recorded against the ${amount} of commission ${onBooking}.`,
    written_off: forCp
      ? `The developer has written off the ${amount} of commission to recover ${onBooking}. Nothing more is due from you.`
      : `The ${amount} of commission to recover ${onBooking} was written off.`,
  }[event];
  return {
    organization: forCp ? entry.cpOrg : entry.organization,
    type: event === 'created' ? 'commission_recovery_created' : 'commission_recovery_updated',
    title: event === 'created' ? 'Commission to recover' : event === 'recovered' ? 'Commission recovery recorded' : 'Commission recovery written off',
    message: text,
    // Each side lands on its own "to recover" list.
    actionUrl: forCp ? '/partner/commission#to-return' : '/channel-partners/commission-records?tab=recover',
    relatedEntity: { entityType: 'Sale', entityId: entry.sale?._id || entry.sale },
    priority: 'high',
    actor: actorId || undefined,
  };
}
