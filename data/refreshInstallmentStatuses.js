// File: data/refreshInstallmentStatuses.js
// One-time, when the daily instalment status refresh goes live: unpaid
// instalments whose due date (or grace period) has already passed still carry
// an old "pending" / "due" status, because nothing moved them as the days
// passed. This moves them to "due" / "overdue" now, with the same rule the
// app uses (services/payments/installmentStatus.js). From then on the nightly
// job (jobs/installmentStatusJob.js) keeps them right.
//
// DRY RUN BY DEFAULT — it only counts the instalments that would change. To write:
//   node data/refreshInstallmentStatuses.js --apply
// Safe to run again: an instalment already at the right status is not touched.
// Only unpaid, open instalments change (paid, part-paid, waived and cancelled
// ones are left alone). Uses MONGO_URI from the environment (.env).
// Prints counts only — no names, phone numbers or amounts.
import { pathToFileURL } from 'url';
import mongoose from 'mongoose';
import { refreshInstallmentStatuses } from '../services/payments/installmentStatus.js';

export { refreshInstallmentStatuses };

export function summaryLines({ apply, overdue, due, total }) {
  const verb = apply ? 'moved' : 'would move';
  const n = (k) => `${k} instalment${k === 1 ? '' : 's'}`;
  return [
    apply ? 'DONE — the statuses below were changed.' : 'DRY RUN — nothing was written. Run again with --apply to write.',
    '',
    `To "overdue": ${n(overdue)} ${verb}`,
    `To "due":     ${n(due)} ${verb}`,
    '',
    total === 0 ? 'Nothing to do: every instalment already has the right status.' : `In all: ${n(total)} ${verb}.`,
  ];
}

export async function runFromCommandLine() {
  const apply = process.argv.includes('--apply');
  await import('dotenv/config');
  const { default: connectDB } = await import('../config/db.js');
  const { default: Installment } = await import('../models/installmentModel.js');
  try {
    await connectDB();
    const result = await refreshInstallmentStatuses({ Installment, apply });
    summaryLines(result).forEach((line) => console.log(line));
  } finally {
    await mongoose.disconnect();
  }
}

const startedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (startedDirectly) {
  runFromCommandLine().catch(async (err) => {
    console.error('Refresh failed:', err.message);
    try { await mongoose.disconnect(); } catch { /* ignore */ }
    process.exit(1);
  });
}
