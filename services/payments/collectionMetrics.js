// File: services/payments/collectionMetrics.js
// Description: Pure (DB-free) collection-efficiency maths, shared by the
// collection-performance report. Everything here is deterministic arithmetic
// over instalment rows so it can be unit-tested without a database.
//
// Definitions (an "instalment in scope" is one whose due date falls inside the
// reporting window and that is not waived or cancelled):
//   collection_rate      amount collected ÷ amount due, as a percentage
//   overdue_ratio        instalments paid late or still unpaid ÷ instalments due,
//                        as a percentage (count-based)
//   avg_collection_time  for fully paid instalments, average days between the
//                        due date and the last payment (early payments count as 0)
// A metric is null when there is nothing to measure — never a made-up number.

const DAY_MS = 24 * 60 * 60 * 1000;

const round1 = (n) => Math.round(n * 10) / 10;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

export const outstandingOf = (inst) =>
  Math.max(0, num(inst.currentAmount) - num(inst.paidAmount));

const isFullyPaid = (inst) =>
  inst.status === 'paid' || (num(inst.currentAmount) > 0 && outstandingOf(inst) === 0);

/**
 * @param {Array<Object>} installments  rows with currentAmount, paidAmount,
 *        currentDueDate, lastPaymentDate, status
 * @returns {Object} metrics + the raw totals behind them
 */
export const computeCollectionMetrics = (installments = []) => {
  let dueAmount = 0;
  let collectedAmount = 0;
  let outstandingAmount = 0;
  let lateOrUnpaidCount = 0;
  let paidCount = 0;
  let delayDaysTotal = 0;

  for (const inst of installments) {
    const due = num(inst.currentAmount);
    const paid = Math.min(num(inst.paidAmount), due);
    dueAmount += due;
    collectedAmount += paid;
    outstandingAmount += outstandingOf(inst);

    const dueDate = inst.currentDueDate ? new Date(inst.currentDueDate).getTime() : null;
    if (isFullyPaid(inst)) {
      const paidAt = inst.lastPaymentDate ? new Date(inst.lastPaymentDate).getTime() : null;
      if (dueDate !== null && paidAt !== null) {
        const delayDays = Math.max(0, (paidAt - dueDate) / DAY_MS);
        paidCount += 1;
        delayDaysTotal += delayDays;
        // Paid more than a day after the due date counts as late.
        if (delayDays > 1) lateOrUnpaidCount += 1;
      }
    } else {
      lateOrUnpaidCount += 1;
    }
  }

  const count = installments.length;
  return {
    collection_rate: dueAmount > 0 ? round1((collectedAmount / dueAmount) * 100) : null,
    overdue_ratio: count > 0 ? round1((lateOrUnpaidCount / count) * 100) : null,
    avg_collection_time: paidCount > 0 ? round1(delayDaysTotal / paidCount) : null,
    installmentsDue: count,
    installmentsLateOrUnpaid: lateOrUnpaidCount,
    dueAmount,
    collectedAmount,
    outstandingAmount,
  };
};

/**
 * Group rows by a key and compute metrics per group.
 * @param {Array<Object>} installments
 * @param {(inst: Object) => string|null} keyOf
 * @returns {Map<string, Object>}
 */
export const computeCollectionMetricsBy = (installments = [], keyOf) => {
  const groups = new Map();
  for (const inst of installments) {
    const key = keyOf(inst);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(inst);
  }
  const out = new Map();
  for (const [key, rows] of groups) out.set(key, computeCollectionMetrics(rows));
  return out;
};

const inr = (n) =>
  `₹${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(num(n)))}`;

/**
 * Plain rule-based observations. No model is involved; every statement is a
 * direct reading of the numbers passed in.
 */
export const buildCollectionInsights = ({ metrics, previousMetrics, projects = [], periodDays }) => {
  const insights = [];
  if (!metrics || !metrics.installmentsDue) return insights;

  if (metrics.outstandingAmount > 0) {
    insights.push({
      type: metrics.collection_rate !== null && metrics.collection_rate < 70 ? 'error' : 'warning',
      title: `${inr(metrics.outstandingAmount)} still outstanding`,
      description: `${metrics.installmentsLateOrUnpaid} of ${metrics.installmentsDue} instalments that fell due in the last ${periodDays} days were paid late or are still unpaid.`,
      action: 'Review the overdue list and follow up with the largest balances first.',
      link: '/payments/overdue',
    });
  } else {
    insights.push({
      type: 'success',
      title: 'Everything due in this period has been collected',
      description: `All ${metrics.installmentsDue} instalments that fell due in the last ${periodDays} days are fully paid.`,
      action: 'No action needed.',
    });
  }

  if (
    previousMetrics &&
    previousMetrics.collection_rate !== null &&
    metrics.collection_rate !== null &&
    Math.abs(metrics.collection_rate - previousMetrics.collection_rate) >= 5
  ) {
    const up = metrics.collection_rate > previousMetrics.collection_rate;
    insights.push({
      type: up ? 'success' : 'warning',
      title: `Collection rate ${up ? 'up' : 'down'} from ${previousMetrics.collection_rate}% to ${metrics.collection_rate}%`,
      description: `Compared with the previous ${periodDays} days.`,
      action: up ? 'Keep the current follow-up cadence.' : 'Check which projects or team members slipped.',
    });
  }

  const worst = [...projects]
    .filter((p) => p.overdueAmount > 0)
    .sort((a, b) => b.overdueAmount - a.overdueAmount)[0];
  if (worst) {
    insights.push({
      type: 'info',
      title: `${worst.name} has the largest overdue balance`,
      description: `${inr(worst.overdueAmount)} is past its due date on this project.`,
      action: 'Prioritise this project in the next collection review.',
      link: '/payments/overdue',
    });
  }

  return insights;
};

export default {
  computeCollectionMetrics,
  computeCollectionMetricsBy,
  buildCollectionInsights,
  outstandingOf,
};
