// File: utils/numberOr.js
// Description: A number from input, or a fallback when none was given. Pure.
// Unlike `value || fallback`, a real 0 (for example a grace period of 0 days
// or a late fee of 0%) is kept.

export const numberOr = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

export default numberOr;
