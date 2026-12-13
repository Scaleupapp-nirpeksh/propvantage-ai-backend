// File: jobs/leadCaptureJobs.js
// Every 15 minutes: tell Meta which Facebook / Instagram leads reached a stage,
// for companies that switched it on (services/leadcapture/adReporting/metaConversions.js).
// With no company switched on this is one small query and nothing is sent.

import cron from 'node-cron';
import { runMetaSender } from '../services/leadcapture/adReporting/metaConversions.js';

export function registerLeadCaptureJobs() {
  const schedule = process.env.LEAD_CAPTURE_META_CRON || '*/15 * * * *';
  cron.schedule(schedule, () => {
    runMetaSender()
      .then((t) => { if (t && (t.sent || t.failed)) console.log(`[leadcapture] Meta: ${t.sent} sent, ${t.failed} to retry`); })
      .catch((err) => console.error('[leadcapture] Meta sender failed:', err.message));
  }, { timezone: 'Asia/Kolkata' });
  console.log(`[leadcapture] Meta conversion sender registered ('${schedule}')`);
}

export default { registerLeadCaptureJobs };
