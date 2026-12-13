// File: services/kyc/pan.js
// Free PAN check: shape, holder type (4th letter) and the name letter (5th).
// Pure — no database, no outside service. Says only whether the number is
// well formed; it cannot say whether the Income Tax Department issued it.

export const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

// The 4th letter of a PAN says what kind of holder it belongs to.
export const PAN_HOLDER_TYPES = Object.freeze({
  P: 'Person',
  C: 'Company',
  H: 'Hindu Undivided Family (HUF)',
  F: 'Firm or LLP',
  A: 'Association of persons (AOP)',
  T: 'Trust',
  B: 'Body of individuals (BOI)',
  L: 'Local authority',
  J: 'Artificial juridical person',
  G: 'Government',
  E: 'Limited liability partnership (LLP)',
});

// What we expect for each kind of record. Anything else is a warning, never a
// failure: a company can buy a flat, and a one-person broker firm uses the
// owner's own PAN.
export const EXPECTED_HOLDER_TYPES = Object.freeze({
  buyer: ['P'],
  co_applicant: ['P'],
  individual_agent: ['P'],
  broker_firm: ['F', 'C', 'E', 'P'],
  corporate: ['C', 'F', 'E'],
  digital_aggregator: ['C', 'F', 'E'],
  firm: ['F', 'C', 'E', 'P'],
});

/** Upper-case and drop spaces / dashes people type in the middle. */
export const normalisePan = (value) => String(value ?? '').toUpperCase().replace(/[\s.-]/g, '');

/** "ABCDE1234F" → "XXXXXX234F" (same rule the server already uses for partner PANs). */
export const maskPanValue = (value) => {
  const s = normalisePan(value);
  if (!s) return '';
  if (s.length <= 4) return 'X'.repeat(s.length);
  return 'X'.repeat(s.length - 4) + s.slice(-4);
};

const NAME_NOISE = new Set(['MR', 'MRS', 'MS', 'MISS', 'DR', 'SHRI', 'SRI', 'SMT', 'KUMARI', 'KU', 'LATE', 'M/S', 'MS.', 'THE', 'MESSRS']);

/** The words of a name, without titles such as Mr / Smt / M/s. */
export const nameWords = (name) =>
  String(name ?? '')
    .toUpperCase()
    .replace(/M\/S\.?/g, ' ')
    .replace(/[^A-Z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !NAME_NOISE.has(w));

/**
 * Check a PAN without any outside service.
 *
 * @param {string} value  the PAN
 * @param {object} [opts]
 * @param {string}   [opts.name]      the holder's name as we have it (for the 5th letter)
 * @param {string[]} [opts.expected]  holder-type letters we expect (see EXPECTED_HOLDER_TYPES)
 * @param {string}   [opts.expectedLabel] words for what we expected, e.g. "a buyer"
 * @returns {{ valid: boolean, pan: string, problems: string[], warnings: string[],
 *            holderType: string|null, holderTypeLabel: string|null }}
 */
export const checkPan = (value, { name = '', expected = null, expectedLabel = '' } = {}) => {
  const pan = normalisePan(value);
  const problems = [];
  const warnings = [];

  if (!pan) {
    return { valid: false, pan, problems: ['No PAN was given.'], warnings, holderType: null, holderTypeLabel: null };
  }
  if (pan.length !== 10) {
    problems.push(`A PAN has 10 characters; this one has ${pan.length}.`);
  } else if (!PAN_PATTERN.test(pan)) {
    problems.push('A PAN is 5 letters, then 4 numbers, then 1 letter (like ABCDE1234F). This one is not in that shape.');
  }
  if (problems.length) {
    return { valid: false, pan, problems, warnings, holderType: null, holderTypeLabel: null };
  }

  const holderType = pan[3];
  const holderTypeLabel = PAN_HOLDER_TYPES[holderType] || null;
  if (!holderTypeLabel) {
    problems.push(`The 4th letter of a PAN says who holds it. "${holderType}" is not one of the letters the Income Tax Department uses.`);
    return { valid: false, pan, problems, warnings, holderType, holderTypeLabel };
  }

  if (Array.isArray(expected) && expected.length && !expected.includes(holderType)) {
    const want = expected.map((l) => PAN_HOLDER_TYPES[l]).filter(Boolean).join(' or ');
    warnings.push(
      `This PAN belongs to a ${holderTypeLabel.toLowerCase()}. For ${expectedLabel || 'this record'} we usually expect ${want.toLowerCase()}. ` +
        'That can be right (for example, buying in a company\'s name), but please make sure.'
    );
  }

  // 5th letter: first letter of the surname (person) or of the name (others).
  const words = nameWords(name);
  if (words.length) {
    const fifth = pan[4];
    const key = holderType === 'P' ? words[words.length - 1] : words[0];
    if (key && key[0] !== fifth) {
      warnings.push(
        holderType === 'P'
          ? `The 5th letter of a person's PAN is usually the first letter of their surname (${key[0]} for ${titleCase(key)}). This PAN has ${fifth}. Please check it was typed correctly.`
          : `The 5th letter of this kind of PAN is usually the first letter of the name (${key[0]} for ${titleCase(key)}). This PAN has ${fifth}. Please check it was typed correctly.`
      );
    }
  }

  return { valid: true, pan, problems, warnings, holderType, holderTypeLabel };
};

const titleCase = (w) => (w ? w[0] + w.slice(1).toLowerCase() : w);
