// File: utils/phoneMatch.js
// Description: Pure helpers for spotting the same phone number written in
// different ways ("+91 98765 43210", "098765-43210", "9876543210").
// Numbers are compared on their last 10 digits.

const KEY_LENGTH = 10;

/**
 * The comparable form of a phone number: its digits only, cut to the last 10.
 * Returns '' when there are no digits.
 */
export const phoneKey = (phone) => {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length > KEY_LENGTH ? digits.slice(-KEY_LENGTH) : digits;
};

/** True when both values hold digits and their comparable forms are equal. */
export const samePhone = (a, b) => {
  const ka = phoneKey(a);
  return ka !== '' && ka === phoneKey(b);
};

/**
 * A regular expression (as a string, for MongoDB $regex) that finds stored
 * phone values whose comparable form equals this number's, whatever spaces,
 * dashes, brackets or country prefix they were typed with.
 * Returns null when the number has no digits.
 */
export const phoneMatchPattern = (phone) => {
  const key = phoneKey(phone);
  if (!key) return null;
  const body = key.split('').join('\\D*');
  // A full 10-digit key may be preceded by anything (+91, 0, ...). A shorter
  // number must be the whole value, so "12345" does not match "9812345".
  return key.length === KEY_LENGTH ? `${body}\\D*$` : `^\\D*${body}\\D*$`;
};
