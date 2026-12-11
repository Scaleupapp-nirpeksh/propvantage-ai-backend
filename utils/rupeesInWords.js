// File: utils/rupeesInWords.js
// Description: Amount in words for Indian currency (crore / lakh / thousand),
// as printed on an invoice. Pure — no DB access.

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
const TEENS = ['Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

// 0–999 → words ('' for 0)
const belowThousand = (n) => {
  const parts = [];
  if (n >= 100) {
    parts.push(`${ONES[Math.floor(n / 100)]} Hundred`);
    n %= 100;
  }
  if (n >= 20) {
    parts.push(TENS[Math.floor(n / 10)]);
    n %= 10;
  } else if (n >= 10) {
    parts.push(TEENS[n - 10]);
    n = 0;
  }
  if (n > 0) parts.push(ONES[n]);
  return parts.join(' ');
};

// Whole number → words in Indian grouping ('' for 0). Crores above 999 are
// spelled the same way again ("One Lakh Crore").
const wholeNumber = (n) => {
  const parts = [];
  const crores = Math.floor(n / 10000000);
  const lakhs = Math.floor((n % 10000000) / 100000);
  const thousands = Math.floor((n % 100000) / 1000);
  const rest = n % 1000;
  if (crores > 0) parts.push(`${wholeNumber(crores)} Crore`);
  if (lakhs > 0) parts.push(`${belowThousand(lakhs)} Lakh`);
  if (thousands > 0) parts.push(`${belowThousand(thousands)} Thousand`);
  if (rest > 0) parts.push(belowThousand(rest));
  return parts.join(' ');
};

/**
 * 9450000 → "Ninety Four Lakh Fifty Thousand Rupees Only"
 * 1250.5  → "One Thousand Two Hundred Fifty Rupees and Fifty Paise Only"
 * The amount is rounded to the nearest paisa first. Anything that is not a
 * number is treated as zero.
 *
 * @param {number} amount
 * @returns {string}
 */
export const rupeesInWords = (amount) => {
  const value = Number.isFinite(Number(amount)) ? Number(amount) : 0;
  const totalPaise = Math.round(Math.abs(value) * 100);
  const rupees = Math.floor(totalPaise / 100);
  const paise = totalPaise % 100;

  let words = `${rupees > 0 ? wholeNumber(rupees) : 'Zero'} Rupees`;
  if (paise > 0) words += ` and ${belowThousand(paise)} Paise`;
  if (value < 0 && totalPaise > 0) words = `Minus ${words}`;
  return `${words} Only`;
};

export default rupeesInWords;
