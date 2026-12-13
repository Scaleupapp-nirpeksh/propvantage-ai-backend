// File: services/kyc/kycPresent.js
// Turns a stored check into what the website and the app show: a short chip
// label, a tone for its colour, one plain sentence and a few details. Pure.
// Both apps render these words as given, so they always say the same thing.

import { PAN_HOLDER_TYPES } from './pan.js';
import { GST_STATE_CODES } from './gstin.js';

export const STATUS_TEXT = Object.freeze({
  verified: { label: 'Checked ✓ name matches', tone: 'success' },
  name_close: { label: 'Name is close', tone: 'warning' },
  name_differs: { label: 'Name differs', tone: 'warning' },
  details_differ: { label: 'Details differ', tone: 'warning' },
  looks_right: { label: 'Looks right', tone: 'info' },
  not_valid: { label: 'Not valid', tone: 'error' },
  could_not_check: { label: "Couldn't check", tone: 'default' },
});

const METHOD_TEXT = {
  free: 'Free check',
  secure_qr: 'Aadhaar QR code',
  offline_xml: 'Aadhaar offline file',
};

const DOB_TEXT = {
  match: 'Matches',
  year_matches: 'Year of birth matches (Aadhaar shows only the year)',
  differs: 'Does not match',
  not_on_file: 'Not on file here, so not compared',
  not_given: 'Not shown on this Aadhaar',
};

const yes = (v) => (v === true ? 'Linked' : v === false ? 'Not linked' : null);

const detail = (label, value) => (value === null || value === undefined || value === '' ? null : { label, value: String(value) });

const base = (stored, { providerName, checkedByName }) => {
  const text = STATUS_TEXT[stored.status] || STATUS_TEXT.could_not_check;
  const method = stored.method === 'provider' ? `Checked with ${providerName || 'your checking service'}` : METHOD_TEXT[stored.method] || '';
  return {
    status: stored.status,
    tone: text.tone,
    label: text.label,
    method: stored.method,
    methodLabel: method,
    checkedAt: stored.checkedAt || null,
    checkedBy: checkedByName || null,
  };
};

const nameSentence = (nameMatch, whose, officialName) => {
  if (!nameMatch) return '';
  if (nameMatch.result === 'match') return `The name ${whose} matches the name here.`;
  if (nameMatch.result === 'close') return `The name ${whose} is close to the name here: ${nameMatch.reason.charAt(0).toLowerCase()}${nameMatch.reason.slice(1)}`;
  return `The name ${whose} is different${officialName ? ` (${officialName})` : ''}. Please make sure this is the right person.`;
};

/** A PAN check, as shown. */
export const presentPan = (stored, ctx = {}) => {
  if (!stored?.status) return null;
  const out = base(stored, ctx);
  const o = stored.official || {};
  const problems = stored.problems || [];
  const warnings = [...(stored.warnings || [])];

  if (stored.status === 'not_valid') {
    out.summary = problems[0] || 'This PAN is not valid.';
    warnings.unshift(...problems.slice(1));
  } else if (stored.method === 'provider') {
    out.summary = nameSentence(stored.nameMatch, 'with the Income Tax Department', o.name) || 'The Income Tax Department has this PAN.';
  } else {
    out.summary = 'The PAN is in the right shape. A free check cannot confirm the name with the Income Tax Department.';
  }
  if (stored.providerError) warnings.push(stored.providerError);

  out.details = [
    detail('PAN', stored.valueTail),
    detail('Name as per Income Tax', o.name),
    detail('Holder type', PAN_HOLDER_TYPES[stored.holderType] || null),
    detail('PAN status', o.panStatus),
    detail('PAN–Aadhaar link', yes(o.aadhaarLinked)),
  ].filter(Boolean);
  out.warnings = warnings;
  return out;
};

/** A GST number check, as shown. */
export const presentGstin = (stored, ctx = {}) => {
  if (!stored?.status) return null;
  const out = base(stored, ctx);
  const o = stored.official || {};
  const problems = stored.problems || [];
  const warnings = [...(stored.warnings || [])];

  if (stored.status === 'not_valid') {
    out.summary = problems[0] || 'This GST number is not valid.';
    warnings.unshift(...problems.slice(1));
  } else if (stored.method === 'provider') {
    out.summary = nameSentence(stored.nameMatch, 'on the GST registration', o.legalName) || 'This GST registration exists.';
  } else {
    out.summary = 'The GST number is in the right shape and its last character adds up. A free check cannot tell whether the registration is active.';
  }
  if (stored.providerError) warnings.push(stored.providerError);

  out.details = [
    detail('GST number', stored.valueTail),
    detail('State', GST_STATE_CODES[stored.stateCode] || null),
    detail('Holder type', PAN_HOLDER_TYPES[stored.holderType] || null),
    detail('Legal name', o.legalName),
    detail('Trade name', o.tradeName),
    detail('GST status', o.gstStatus),
    detail('Registered on', o.registeredOn),
    detail('Type of business', o.constitution),
    detail('Address', o.address),
  ].filter(Boolean);
  out.warnings = warnings;
  return out;
};

/** An Aadhaar check, as shown. */
export const presentAadhaar = (stored, ctx = {}) => {
  if (!stored?.status) return null;
  const out = base(stored, ctx);
  const warnings = [];
  if (stored.status === 'not_valid') {
    out.summary = 'This Aadhaar was not signed by UIDAI, or it has been changed. Do not accept it; ask for the Aadhaar again.';
  } else {
    out.summary = nameSentence(stored.nameMatch, 'on Aadhaar', stored.nameOnAadhaar) || 'UIDAI\'s signature on this Aadhaar is genuine.';
    out.summary = `UIDAI's signature is genuine. ${out.summary}`;
    if (stored.dobMatch === 'differs') warnings.push('The date of birth on Aadhaar does not match the date of birth here.');
    if (stored.last4Matches === false) warnings.push('The last 4 digits of this Aadhaar are not the ones saved here. It may be someone else\'s Aadhaar.');
  }
  out.details = [
    detail('Name on Aadhaar', stored.nameOnAadhaar),
    detail('Aadhaar', stored.last4 ? `XXXX XXXX ${stored.last4}` : null),
    detail('Date of birth', DOB_TEXT[stored.dobMatch] || null),
  ].filter(Boolean);
  out.warnings = warnings;
  return out;
};

/** A PAN–Aadhaar link check, as shown. */
export const presentLink = (stored, ctx = {}) => {
  if (!stored?.checkedAt) return null;
  const linked = stored.linked;
  const status = linked === true ? 'verified' : linked === false ? 'details_differ' : 'could_not_check';
  const out = base({ ...stored, status, method: 'provider' }, ctx);
  out.label = linked === true ? 'Linked ✓' : linked === false ? 'Not linked' : "Couldn't check";
  out.summary =
    linked === true
      ? 'This PAN is linked with an Aadhaar.'
      : linked === false
        ? 'This PAN is not linked with Aadhaar. An unlinked PAN of a person can become inoperative; please ask them to link it.'
        : stored.error || 'The checking service could not say whether this PAN is linked with Aadhaar.';
  out.details = [];
  out.warnings = [];
  return out;
};
