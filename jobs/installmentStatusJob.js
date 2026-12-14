// File: jobs/installmentStatusJob.js
// Every night (00:15 India time): unpaid instalments whose due date or grace
// period has passed move to "due" / "overdue" (services/payments/installmentStatus.js).
// Before this job nothing moved them, so a demand due yesterday still read
// "due" until a payment touched it, and overdue totals missed it.
// Only the status of unpaid, open instalments changes; nothing is sent.

import cron from 'node-cron';
import Installment from '../models/installmentModel.js';
import { refreshInstallmentStatuses } from '../services/payments/installmentStatus.js';

export const INSTALLMENT_STATUS_CRON = '15 0 * * *';

export async function runInstallmentStatusRefresh(now = new Date()) {
  const result = await refreshInstallmentStatuses({ Installment, apply: true, now });
  if (result.total) console.log(`[instalments] ${result.overdue} now overdue, ${result.due} now due`);
  return result;
}

export function registerInstallmentStatusJob() {
  const schedule = process.env.INSTALLMENT_STATUS_CRON || INSTALLMENT_STATUS_CRON;
  cron.schedule(schedule, () => {
    runInstallmentStatusRefresh().catch((err) => console.error('[instalments] status refresh failed:', err.message));
  }, { timezone: 'Asia/Kolkata' });
  console.log(`[instalments] daily status refresh registered ('${schedule}')`);
}

export default { registerInstallmentStatusJob, runInstallmentStatusRefresh };
