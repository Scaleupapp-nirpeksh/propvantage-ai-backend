// File: utils/accessibleProjectSet.js
// Description: Reads req.accessibleProjectIds (set in middleware/authMiddleware.js)
// for filtering a list in memory. Pure.

/**
 * null / undefined  → the user can see every project (organisation owner):
 *                     returns null, meaning "do not filter".
 * an array          → the user can see only those projects. An EMPTY array
 *                     means no projects at all, so the Set is empty and every
 *                     row is filtered out — it is never "no filter".
 *
 * @param {string[]|null|undefined} accessibleProjectIds
 * @returns {Set<string>|null}
 */
export const accessibleProjectSet = (accessibleProjectIds) => {
  if (accessibleProjectIds == null) return null;
  return new Set(Array.from(accessibleProjectIds, (id) => String(id)));
};

export default accessibleProjectSet;
