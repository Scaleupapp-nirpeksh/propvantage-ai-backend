// File: services/leadcapture/adReporting/stages.js
// When a lead reached a stage the ads care about. Pure.
//
// A lead that jumped straight from New to Booked was also, at that moment,
// qualified and visited, so a stage counts as reached when the lead reached it
// or any later stage, at the first such time.

const LADDER = { Qualified: 1, 'Site Visit Completed': 2, Negotiating: 3, Booked: 4 };

/** The first time `lead` reached `stageStatus` (or a later stage), or null. */
export function stageReachedAt(lead, stageStatus) {
  const rank = LADDER[stageStatus];
  if (!rank || !lead) return null;
  let first = null;
  for (const h of lead.statusHistory || []) {
    if ((LADDER[h?.status] || 0) >= rank && h.changedAt) {
      const at = new Date(h.changedAt);
      if (!Number.isNaN(at.getTime()) && (!first || at < first)) first = at;
    }
  }
  if (!first && (LADDER[lead.status] || 0) >= rank) {
    const at = new Date(lead.statusChangedAt || lead.updatedAt || 0);
    if (at.getTime() > 0) first = at;
  }
  return first;
}

/** "2026-12-13 15:04:05" in India time. */
export function formatIndiaTime(date) {
  const d = new Date(new Date(date).getTime() + 330 * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}
