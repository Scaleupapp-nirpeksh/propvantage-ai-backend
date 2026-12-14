// File: utils/inr.js
// Description: An amount in rupees for people to read: ₹ with Indian grouping,
// whole rupees when there are no paise, otherwise exactly two decimals.
//   inr(253108.7) → "₹2,53,108.70"     inr(8652825) → "₹86,52,825"
// Pure.

export const inr = (value) => {
  const n = Math.round((Number(value) || 0) * 100) / 100;
  const whole = Number.isInteger(n);
  return `₹${n.toLocaleString('en-IN', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  })}`;
};

export default inr;
