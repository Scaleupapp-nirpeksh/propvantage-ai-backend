// File: utils/leadScoreFreshness.js
// Description: Does a lead's score need working out again? Pure.
// Yes when it was never worked out, is more than 7 days old, or the lead has
// been in touch since it was worked out. (Lead#needsScoreRecalculation, which
// GET /api/leads/:id/score reports, uses this.)

const DAY_MS = 24 * 60 * 60 * 1000;
export const SCORE_MAX_AGE_DAYS = 7;

export const leadNeedsScoreRecalculation = (lead, now = new Date()) => {
  const last = lead?.lastScoreUpdate ? new Date(lead.lastScoreUpdate) : null;
  if (!last || Number.isNaN(last.getTime())) return true;
  if (Math.floor((now.getTime() - last.getTime()) / DAY_MS) > SCORE_MAX_AGE_DAYS) return true;
  const touched = lead?.engagementMetrics?.lastInteractionDate ? new Date(lead.engagementMetrics.lastInteractionDate) : null;
  return !!touched && !Number.isNaN(touched.getTime()) && touched > last;
};

export default leadNeedsScoreRecalculation;
