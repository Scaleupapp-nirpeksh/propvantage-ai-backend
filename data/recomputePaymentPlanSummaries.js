// File: data/recomputePaymentPlanSummaries.js
// One-time: a payment plan keeps a stored summary (paid, outstanding, overdue,
// next amount due) that is only worked out again when a payment is recorded
// on it. Plans that never had one — or whose summary was worked out with the
// old overdue / next-due rule, which read a date field instalments do not
// have — can show "Outstanding ₹0" next to large overdue amounts. This works
// each plan's summary out again from its instalments and payments
// (PaymentPlan#calculateFinancialSummary) and saves the ones that differ.
//
// DRY RUN BY DEFAULT — it only counts the plans whose summary would change. To write:
//   node data/recomputePaymentPlanSummaries.js --apply
// Safe to run again: a plan whose summary is already right is not written.
// Only the stored summary changes; instalments and payments are not touched.
// Uses MONGO_URI from the environment (.env). Prints counts only — no names,
// phone numbers or amounts.
import { pathToFileURL } from 'url';
import mongoose from 'mongoose';

const SUMMARY_FIELDS = [
  'totalPaid', 'totalOutstanding', 'totalOverdue', 'totalLateFees',
  'nextDueAmount', 'nextDueDate', 'lastPaymentDate', 'lastPaymentAmount',
];

const comparable = (v) => {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'number') return Math.round(v * 100) / 100;
  return String(v);
};

/** True when two summaries differ in any field that matters. Pure. */
export const summaryChanged = (before = {}, after = {}) =>
  SUMMARY_FIELDS.some((k) => comparable(before?.[k]) !== comparable(after?.[k]));

/**
 * @returns {Promise<{ apply: boolean, plans: number, changed: number }>}
 */
export async function recomputePaymentPlanSummaries({ PaymentPlan, apply = false, filter = {} } = {}) {
  let plans = 0;
  let changed = 0;
  const cursor = PaymentPlan.find(filter).cursor();
  for await (const plan of cursor) {
    plans += 1;
    const before = plan.financialSummary?.toObject ? plan.financialSummary.toObject() : { ...(plan.financialSummary || {}) };
    const after = await plan.calculateFinancialSummary();
    if (!summaryChanged(before, after)) continue;
    changed += 1;
    if (apply) {
      await PaymentPlan.updateOne({ _id: plan._id }, { $set: { financialSummary: after } });
    }
  }
  return { apply, plans, changed };
}

export function summaryLines({ apply, plans, changed }) {
  const n = (k) => `${k} payment plan${k === 1 ? '' : 's'}`;
  return [
    apply ? 'DONE — the summaries below were worked out again and saved.' : 'DRY RUN — nothing was written. Run again with --apply to write.',
    '',
    `Looked at: ${n(plans)}`,
    `Summary ${apply ? 'updated' : 'would be updated'}: ${n(changed)}`,
    '',
    changed === 0 ? 'Nothing to do: every summary is already right.' : '',
  ].filter((line, i, all) => !(line === '' && i === all.length - 1));
}

export async function runFromCommandLine() {
  const apply = process.argv.includes('--apply');
  await import('dotenv/config');
  const { default: connectDB } = await import('../config/db.js');
  const { default: PaymentPlan } = await import('../models/paymentPlanModel.js');
  await import('../models/installmentModel.js');
  await import('../models/paymentTransactionModel.js');
  try {
    await connectDB();
    const result = await recomputePaymentPlanSummaries({ PaymentPlan, apply });
    summaryLines(result).forEach((line) => console.log(line));
  } finally {
    await mongoose.disconnect();
  }
}

const startedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (startedDirectly) {
  runFromCommandLine().catch(async (err) => {
    console.error('Recompute failed:', err.message);
    try { await mongoose.disconnect(); } catch { /* ignore */ }
    process.exit(1);
  });
}
