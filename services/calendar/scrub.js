// File: services/calendar/scrub.js
// Description: A calendar link can be forwarded or shared by mistake, so text
// that goes into a calendar keeps names but drops personal details that may
// have been typed into free-text notes: phone numbers, email addresses, PAN
// and Aadhaar numbers. Pure.

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PAN = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi;
// A run of digits with the usual separators. Checked afterwards: 10+ digits
// (Indian mobile, landline with code, Aadhaar) is hidden; a date is kept.
const NUMBER_RUN_SOURCE = '\\+?\\(?\\d[\\d\\s().-]{7,}\\d';
const DATE_PREFIX = /^\s*\(?(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{4})/;

const hideNumbers = (text) =>
  text.replace(new RegExp(NUMBER_RUN_SOURCE, 'g'), (run) => {
    // A date at the front is kept; whatever follows it is checked on its own.
    const date = run.match(DATE_PREFIX);
    if (date) return date[0] + hideNumbers(run.slice(date[0].length));
    return run.replace(/\D/g, '').length >= 10 ? '[number hidden]' : run;
  });

/**
 * @param {string} text
 * @returns {string}
 */
export const scrubPersonalDetails = (text) => {
  if (text == null) return '';
  return hideNumbers(
    String(text)
      .replace(EMAIL, '[email hidden]')
      .replace(PAN, '[PAN hidden]')
  );
};

/** Scrub, squeeze spaces, and cut to a sensible length for a calendar. */
export const cleanForCalendar = (text, max = 500) => {
  const s = scrubPersonalDetails(text).replace(/[ \t]+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};

export default scrubPersonalDetails;
