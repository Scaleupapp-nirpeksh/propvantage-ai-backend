// File: services/payments/installmentStatus.js
// Description: Keeping an instalment's status in step with the calendar.
//
// An instalment's status is worked out by Installment#updateStatus, but only
// when something touches it (a payment, an edit). Nothing moved an unpaid
// instalment from "pending" to "due" to "overdue" as the days passed, so a
// demand due yesterday still read "due" (and every overdue count, which reads
// the stored status, missed it). Two pieces fix that:
//   - installmentStatusAt(): the status as of now, for screens that read
//     instalments (computed on read, nothing written);
//   - refreshInstallmentStatuses(): moves stored statuses forward with the same
//     rule. Run daily by jobs/installmentStatusJob.js and, once, by
//     data/refreshInstallmentStatuses.js (dry run unless --apply).
//
// The rule is Installment#updateStatus's, unchanged:
//   paid in full → paid; part paid → partially_paid;
//   unpaid and past the grace period end (or the due date when there is no
//   grace period) → overdue; unpaid and on/after the due date → due;
//   otherwise pending. Waived and cancelled instalments are never touched.

/** Statuses that can still change with the date or a payment. */
export const OPEN_INSTALLMENT_STATUSES = ['pending', 'due', 'overdue', 'partially_paid'];

const time = (d) => (d ? new Date(d).getTime() : NaN);

/**
 * The status an instalment should have at `now` (same rule as updateStatus). Pure.
 * Instalments that are paid, waived or cancelled keep their stored status.
 * @param {object} inst  { status, paidAmount, currentAmount, currentDueDate, gracePeriodEndDate }
 * @param {Date} now
 * @returns {string}
 */
export const installmentStatusAt = (inst = {}, now = new Date()) => {
  if (!OPEN_INSTALLMENT_STATUSES.includes(inst.status)) return inst.status;
  const paid = Number(inst.paidAmount) || 0;
  const amount = Number(inst.currentAmount) || 0;
  if (paid >= amount) return 'paid';
  if (paid > 0) return 'partially_paid';
  const due = time(inst.currentDueDate);
  if (Number.isNaN(due)) return inst.status;
  const graceEnd = Number.isNaN(time(inst.gracePeriodEndDate)) ? due : time(inst.gracePeriodEndDate);
  const t = now.getTime();
  if (t > graceEnd) return 'overdue';
  if (t >= due) return 'due';
  return 'pending';
};

/**
 * Give each instalment document (or plain object) its status as of `now`,
 * in memory only. Returns the same list.
 */
export const applyCurrentStatus = (installments = [], now = new Date()) => {
  for (const inst of installments) {
    if (!inst) continue;
    const next = installmentStatusAt(inst, now);
    if (next && next !== inst.status) inst.status = next;
  }
  return installments;
};

/**
 * The two moves an unpaid instalment can make as days pass, as database
 * filters. Only instalments with nothing paid and an amount above zero.
 * @param {Date} now
 */
export const installmentStatusRefreshSteps = (now = new Date()) => {
  const unpaid = { paidAmount: { $not: { $gt: 0 } }, currentAmount: { $gt: 0 } };
  return [
    {
      to: 'overdue',
      filter: {
        ...unpaid,
        status: { $in: ['pending', 'due'] },
        $or: [
          { gracePeriodEndDate: { $lt: now } },
          { gracePeriodEndDate: null, currentDueDate: { $lt: now } },
        ],
      },
    },
    {
      to: 'due',
      filter: {
        ...unpaid,
        status: 'pending',
        currentDueDate: { $lte: now },
        gracePeriodEndDate: { $gte: now },
      },
    },
  ];
};

/**
 * Move stored statuses forward. Dry run unless `apply`. Safe to run again:
 * an instalment already at the right status is not matched.
 * @returns {Promise<{ apply: boolean, overdue: number, due: number, total: number }>}
 */
export async function refreshInstallmentStatuses({ Installment, apply = false, now = new Date(), organization = null } = {}) {
  const counts = { overdue: 0, due: 0 };
  for (const step of installmentStatusRefreshSteps(now)) {
    const filter = organization ? { ...step.filter, organization } : step.filter;
    if (apply) {
      const res = await Installment.updateMany(filter, { $set: { status: step.to } });
      counts[step.to] += res?.modifiedCount ?? 0;
    } else {
      counts[step.to] += await Installment.countDocuments(filter);
    }
  }
  return { apply, ...counts, total: counts.overdue + counts.due };
}
