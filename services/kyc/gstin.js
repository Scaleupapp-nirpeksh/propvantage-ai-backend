// File: services/kyc/gstin.js
// Free GST number (GSTIN) check: shape, state code, the PAN inside it, the
// registration number and the check character at the end. Pure — no outside
// service, so it cannot say whether the registration is active.
//
// A GSTIN is 15 characters:
//   1-2   state code (see GST_STATE_CODES)
//   3-12  the holder's PAN
//   13    registration number for this PAN in this state (1-9, then A-Z)
//   14    'Z' for ordinary registrations
//   15    check character worked out from the first 14 (gstinCheckChar)

import { checkPan, normalisePan, PAN_HOLDER_TYPES } from './pan.js';

export const GSTIN_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

// GST state and union territory codes.
export const GST_STATE_CODES = Object.freeze({
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '25': 'Daman and Diu (old code)',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '28': 'Andhra Pradesh (old code)',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other territory',
  '99': 'Centre jurisdiction',
});

export const normaliseGstin = (value) => String(value ?? '').toUpperCase().replace(/[\s.-]/g, '');

/** "27ABCDE1234F1Z5" → "27XXXXXXXXXX1Z5" (same rule the server already uses for partner GSTINs). */
export const maskGstinValue = (value) => {
  const s = normaliseGstin(value);
  if (!s) return '';
  if (s.length <= 5) return 'X'.repeat(s.length);
  return s.slice(0, 2) + 'X'.repeat(s.length - 5) + s.slice(-3);
};

/**
 * The check character for the first 14 characters of a GSTIN.
 * Each character is read as a number 0-35 (0-9 then A-Z). Going left to
 * right, odd positions are multiplied by 1 and even positions by 2; each
 * product is split into (product div 36) + (product mod 36) and summed. The
 * check value is (36 - sum mod 36) mod 36, written back as a character.
 * @param {string} first14
 * @returns {string|null} null when a character is outside 0-9 / A-Z
 */
export const gstinCheckChar = (first14) => {
  const s = String(first14 ?? '').toUpperCase();
  if (s.length !== 14) return null;
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const v = GSTIN_CHARSET.indexOf(s[i]);
    if (v < 0) return null;
    const product = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARSET[(36 - (sum % 36)) % 36];
};

const GSTIN_SHAPE = /^[0-9]{2}[A-Z0-9]{10}[1-9A-Z][A-Z0-9][A-Z0-9]$/;

/**
 * Check a GSTIN without any outside service.
 *
 * @param {string} value
 * @param {object} [opts]
 * @param {string} [opts.panOnFile]  the PAN we hold for the same buyer/firm
 * @param {string} [opts.panOnFileLabel] e.g. "the buyer's PAN"
 * @returns {{ valid, gstin, problems: string[], warnings: string[], stateCode, stateName,
 *            pan, holderType, holderTypeLabel, registrationNumber, panMatchesFile: boolean|null }}
 */
export const checkGstin = (value, { panOnFile = '', panOnFileLabel = 'the PAN on file' } = {}) => {
  const gstin = normaliseGstin(value);
  const problems = [];
  const warnings = [];
  const out = {
    valid: false, gstin, problems, warnings,
    stateCode: null, stateName: null, pan: null, holderType: null, holderTypeLabel: null,
    registrationNumber: null, panMatchesFile: null,
  };

  if (!gstin) {
    problems.push('No GST number was given.');
    return out;
  }
  if (gstin.length !== 15) {
    problems.push(`A GST number has 15 characters; this one has ${gstin.length}.`);
    return out;
  }
  if (!GSTIN_SHAPE.test(gstin)) {
    problems.push('A GST number is a 2-digit state code, the 10-character PAN, then 3 more characters (like 27ABCDE1234F1Z5). This one is not in that shape.');
    return out;
  }

  out.stateCode = gstin.slice(0, 2);
  out.stateName = GST_STATE_CODES[out.stateCode] || null;
  if (!out.stateName) problems.push(`The first two digits (${out.stateCode}) are not a GST state code.`);

  const panPart = gstin.slice(2, 12);
  const panCheck = checkPan(panPart);
  if (!panCheck.valid) {
    problems.push('Characters 3 to 12 of a GST number are the holder\'s PAN, and they are not a valid PAN here.');
  } else {
    out.pan = panPart;
    out.holderType = panCheck.holderType;
    out.holderTypeLabel = PAN_HOLDER_TYPES[panCheck.holderType] || null;
  }

  out.registrationNumber = gstin[12];

  const expected = gstinCheckChar(gstin.slice(0, 14));
  if (expected !== gstin[14]) {
    problems.push('The last character of a GST number is worked out from the others, and it does not add up here. One of the characters is probably mistyped.');
  }

  if (gstin[13] !== 'Z') {
    warnings.push('The 14th character of an ordinary GST number is Z. This one is different, which is used only for special registrations.');
  }

  const filePan = normalisePan(panOnFile);
  if (filePan && out.pan) {
    out.panMatchesFile = filePan === out.pan;
    if (!out.panMatchesFile) {
      warnings.push(`The PAN inside this GST number is not the same as ${panOnFileLabel}.`);
    }
  }

  out.valid = problems.length === 0;
  return out;
};
