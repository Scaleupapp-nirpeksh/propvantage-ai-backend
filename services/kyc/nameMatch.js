// File: services/kyc/nameMatch.js
// Compare a name from an official record (Aadhaar, Income Tax, GST) with the
// name we hold, and a date of birth with the one we hold. Pure.
//
// Indian names are written many ways: initials ("R K Sharma"), surname first
// ("Sharma Rajesh"), spelling variants ("Mohammed"/"Mohammad",
// "Agarwal"/"Aggarwal"), titles ("Shri", "Smt", "M/s"). The result is one of:
//   'match'   — the same name, allowing order, titles, and initials for middle names
//   'close'   — probably the same person, but initials or spellings differ a little
//   'differs' — not the same name

import { nameWords } from './pan.js';

// Words that carry no identity for companies and firms.
const BUSINESS_NOISE = new Set([
  'PVT', 'PRIVATE', 'LTD', 'LIMITED', 'LLP', 'CO', 'COMPANY', 'AND', 'INDIA', 'THE', 'OF',
  'PROPRIETOR', 'PROP', 'PROPRIETORSHIP', 'ENTERPRISES', 'ENTERPRISE',
]);

/** Fold common spelling differences so "Mohammed" and "Mohammad" read the same. */
export const skeleton = (word) => {
  let w = String(word || '').toUpperCase();
  w = w.replace(/^MD$/, 'MOHAMMAD').replace(/^MOHD$/, 'MOHAMMAD');
  w = w.replace(/PH/g, 'F').replace(/Z/g, 'J').replace(/W/g, 'V').replace(/Q/g, 'K');
  w = w.replace(/([BCDFGJKLMNPRSTVX])H/g, '$1'); // bh→b, dh→d, sh→s, th→t, kh→k
  w = w.replace(/EE/g, 'I').replace(/OO/g, 'U').replace(/Y/g, 'I');
  w = w.replace(/(.)\1+/g, '$1'); // double letters
  // vowels after the first letter carry most of the spelling noise
  w = w[0] + w.slice(1).replace(/[AEIOU]/g, '');
  return w;
};

const levenshtein = (a, b) => {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
};

/** How well two single words agree: 'same' | 'initial' | 'similar' | null. */
const wordAgreement = (a, b) => {
  if (a === b) return 'same';
  if (a.length === 1 || b.length === 1) return a[0] === b[0] ? 'initial' : null;
  if (skeleton(a) === skeleton(b)) return 'similar';
  const longest = Math.max(a.length, b.length);
  if (longest >= 5 && levenshtein(a, b) <= 1) return 'similar';
  if (longest >= 8 && levenshtein(a, b) <= 2) return 'similar';
  return null;
};

const wordsFor = (name, { business = false } = {}) => {
  let words = nameWords(name);
  if (business) words = words.filter((w) => !BUSINESS_NOISE.has(w));
  // "RAJESHKUMAR" vs "RAJESH KUMAR": keep both forms available by also adding the joined name
  return words;
};

/**
 * Pair each word of the shorter name with its best word in the longer name.
 * @returns {{ pairs: Array<{a,b,how}>, unmatchedShort: string[], unmatchedLong: string[] }}
 */
const pairWords = (short, long) => {
  const used = new Set();
  const pairs = [];
  const unmatchedShort = [];
  const rank = { same: 0, similar: 1, initial: 2 };
  // full words first, so initials do not steal a word a full word needs
  const order = short.map((w, i) => ({ w, i })).sort((x, y) => (y.w.length > 1) - (x.w.length > 1));
  for (const { w } of order) {
    let best = null;
    long.forEach((l, j) => {
      if (used.has(j)) return;
      const how = wordAgreement(w, l);
      if (how && (!best || rank[how] < rank[best.how])) best = { j, how, l };
    });
    if (best) {
      used.add(best.j);
      pairs.push({ a: w, b: best.l, how: best.how });
    } else {
      unmatchedShort.push(w);
    }
  }
  const unmatchedLong = long.filter((_, j) => !used.has(j));
  return { pairs, unmatchedShort, unmatchedLong };
};

/**
 * Compare two names.
 * @param {string} official  name on the official record
 * @param {string} onFile    name we hold
 * @param {{ business?: boolean }} [opts] business: ignore Pvt / Ltd / LLP …
 * @returns {{ result: 'match'|'close'|'differs', reason: string }}
 */
export const matchNames = (official, onFile, { business = false } = {}) => {
  const a = wordsFor(official, { business });
  const b = wordsFor(onFile, { business });
  if (!a.length || !b.length) return { result: 'differs', reason: 'One of the names is empty.' };

  const joinedA = a.join('');
  const joinedB = b.join('');
  if (joinedA === joinedB) return { result: 'match', reason: 'The names are the same.' };
  if ([...a].sort().join(' ') === [...b].sort().join(' ')) {
    return { result: 'match', reason: 'The same name, in a different order.' };
  }
  if (skeleton(joinedA) === skeleton(joinedB)) {
    return { result: 'close', reason: 'The same name with a small spelling difference.' };
  }

  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const { pairs, unmatchedShort, unmatchedLong } = pairWords(short, long);
  const fullPairs = pairs.filter((p) => p.how !== 'initial');

  if (unmatchedShort.length === 0 && fullPairs.length >= 1) {
    const allSame = pairs.every((p) => p.how === 'same');
    const onlyMiddleMissing = unmatchedLong.length <= 1;
    const firstAndLastAgree =
      pairs.some((p) => p.b === long[0] || p.a === short[0]) &&
      pairs.some((p) => p.b === long[long.length - 1] || p.a === short[short.length - 1]);
    // "RAJESH SHARMA" vs "RAJESH KUMAR SHARMA": a missing middle name is a match.
    if (allSame && onlyMiddleMissing && firstAndLastAgree && short.length >= 2 && fullPairs.length >= 2) {
      return { result: 'match', reason: unmatchedLong.length ? 'The same name; one has a middle name the other leaves out.' : 'The names are the same.' };
    }
    if (pairs.some((p) => p.how === 'initial')) {
      return { result: 'close', reason: 'The same surname; one name uses initials.' };
    }
    if (unmatchedLong.length <= 1) {
      return { result: 'close', reason: 'Nearly the same name; the spelling or a middle name differs a little.' };
    }
  }

  // At least the surname and one other word agree, the rest differ.
  if (fullPairs.length >= 2 && unmatchedShort.length <= 1) {
    return { result: 'close', reason: 'Most of the name agrees, but not all of it.' };
  }
  return { result: 'differs', reason: 'The names are different.' };
};

/** The best of several comparisons, e.g. legal name and trade name of a firm. */
export const bestNameMatch = (official, candidates = [], opts = {}) => {
  const order = { match: 0, close: 1, differs: 2 };
  let best = { result: 'differs', reason: 'No name to compare with.' };
  for (const c of candidates.filter(Boolean)) {
    const m = matchNames(official, c, opts);
    if (order[m.result] < order[best.result]) best = m;
  }
  return best;
};

// ─── Date of birth ────────────────────────────────────────────────────────────

const pad = (n) => String(n).padStart(2, '0');

/** A stored Date as YYYY-MM-DD in India time and in UTC (a date saved at midnight in either zone). */
const storedDays = (date) => {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return [];
  const india = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const utc = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return [...new Set([india, utc])];
};

/**
 * Read a date of birth as printed on Aadhaar: "DD-MM-YYYY", "DD/MM/YYYY",
 * "YYYY-MM-DD" or just a year "YYYY".
 * @returns {{ day: string|null, year: string|null }} day as YYYY-MM-DD
 */
export const parseOfficialDob = (value) => {
  const s = String(value ?? '').trim();
  let m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return { day: `${m[3]}-${pad(m[2])}-${pad(m[1])}`, year: m[3] };
  m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return { day: `${m[1]}-${pad(m[2])}-${pad(m[3])}`, year: m[1] };
  m = s.match(/^(\d{4})$/);
  if (m) return { day: null, year: m[1] };
  return { day: null, year: null };
};

/**
 * Compare a date of birth from an official record with the one on file.
 * @returns {'match'|'year_matches'|'differs'|'not_on_file'|'not_given'}
 */
export const matchDob = (official, onFile) => {
  const { day, year } = parseOfficialDob(official);
  if (!day && !year) return 'not_given';
  if (!onFile) return 'not_on_file';
  const days = storedDays(onFile);
  if (!days.length) return 'not_on_file';
  if (day) return days.includes(day) ? 'match' : 'differs';
  return days.some((d) => d.startsWith(`${year}-`)) ? 'year_matches' : 'differs';
};
