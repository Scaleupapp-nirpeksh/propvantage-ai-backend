// File: services/bankStatement/names.js
// Does "R SHAH", "ROHANSHAH", "SHAH ROHAN K" or "MOHD RAFIQ SK" look like a
// buyer's name? Indian names are written many ways in bank narrations:
// initials, surname first, run together, cut short, and with spelling
// variants (Mohammed/Mohd, Lakshmi/Laxmi, Choudhary/Chaudhari...).

const TITLES = new Set(['MR', 'MRS', 'MS', 'MISS', 'SMT', 'SHRI', 'SHREE', 'SRI', 'KUM', 'KUMARI', 'DR', 'PROF', 'MASTER', 'MAST', 'BABY', 'LATE', 'MX', 'ADV']);

// Spellings that are the same name.
const SAME = [
  ['MOHAMMAD', 'MOHAMMED', 'MOHAMED', 'MOHAMAD', 'MUHAMMAD', 'MUHAMMED', 'MOHD', 'MD', 'MAHAMMAD', 'MOHAMMEDALI'],
  ['SHAIKH', 'SHEIKH', 'SHAIK', 'SHEIK', 'SK', 'SHK'],
  ['KUMAR', 'KR', 'KMR'],
  ['LAKSHMI', 'LAXMI', 'LUXMI', 'LAKSHMY', 'LAKHSMI'],
  ['CHOUDHARY', 'CHAUDHARY', 'CHOUDHURY', 'CHOWDHURY', 'CHAUDHARI', 'CHOUDHARI', 'CHAUDHURI', 'CHOWDHARY', 'CHOUDHRY'],
  ['AGARWAL', 'AGRAWAL', 'AGGARWAL', 'AGGRAWAL', 'AGARWALLA', 'AGRAWALA', 'AGERWAL'],
  ['SRIVASTAVA', 'SRIVASTAV', 'SHRIVASTAVA', 'SHRIVASTAV', 'SRIWASTAVA'],
  ['CHATTERJEE', 'CHATTERJI', 'CHATTOPADHYAY'],
  ['BANERJEE', 'BANERJI', 'BANNERJEE', 'BANDOPADHYAY', 'BANDYOPADHYAY'],
  ['MUKHERJEE', 'MUKHERJI', 'MUKERJEE', 'MUKHOPADHYAY'],
  ['GANESH', 'GANESHA'],
  ['VENKATESH', 'VENKATESAN', 'VENKAT'],
  ['SATYANARAYANA', 'SATYANARAYAN', 'SATHYANARAYANA'],
  ['SURESH', 'SURESHA'],
  ['MAHESH', 'MAHESHA'],
  ['PRASAD', 'PRASADH'],
  ['IYER', 'AIYER', 'AYYAR'],
];
const CANON = new Map();
for (const group of SAME) for (const v of group) CANON.set(v.toUpperCase(), group[0]);

/** Words of a name, upper case, titles removed. "Mr. R.K. Sharma" → ["R", "K", "SHARMA"] */
export function nameWords(name) {
  const words = String(name || '').toUpperCase().replace(/[^A-Z\s.]/g, ' ').replace(/\./g, ' ').split(/\s+/).filter(Boolean);
  const kept = words.filter((w) => !TITLES.has(w));
  return kept.length ? kept : words;
}

/** A rough sound-alike key: "AGGARWAL" and "AGARWAL", "PHADKE" and "FADKE" come out the same. */
export function soundKey(word) {
  const w = CANON.get(word) || word;
  return w
    .replace(/PH/g, 'F').replace(/W/g, 'V').replace(/Z/g, 'J').replace(/Q/g, 'K').replace(/X/g, 'KS')
    .replace(/([BCDGJKPST])H/g, '$1')
    .replace(/EE|II|IE|EI/g, 'I').replace(/OO|OU/g, 'U').replace(/AA/g, 'A')
    .replace(/Y$/, 'I')
    .replace(/(.)\1+/g, '$1')
    .replace(/(?<=.)[AEIOU]+$/, '');
}

/** Jaro-Winkler similarity, 0..1. */
export function jaroWinkler(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const am = new Array(a.length).fill(false);
  const bm = new Array(b.length).fill(false);
  let matches = 0;
  for (let i = 0; i < a.length; i += 1) {
    for (let j = Math.max(0, i - range); j < Math.min(b.length, i + range + 1); j += 1) {
      if (!bm[j] && a[i] === b[j]) { am[i] = true; bm[j] = true; matches += 1; break; }
    }
  }
  if (!matches) return 0;
  let t = 0;
  let k = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (!am[i]) continue;
    while (!bm[k]) k += 1;
    if (a[i] !== b[k]) t += 1;
    k += 1;
  }
  const jaro = (matches / a.length + matches / b.length + (matches - t / 2) / matches) / 3;
  let prefix = 0;
  while (prefix < 4 && a[prefix] && a[prefix] === b[prefix]) prefix += 1;
  return jaro + prefix * 0.1 * (1 - jaro);
}

/** Are two name words the same, allowing spelling variants and a cut-short ending? */
export function sameWord(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length === 1 || b.length === 1) return false;
  const ca = CANON.get(a) || a;
  const cb = CANON.get(b) || b;
  if (ca === cb) return true;
  if (Math.min(a.length, b.length) >= 4) {
    const ka = soundKey(a);
    const kb = soundKey(b);
    if (ka === kb && ka.length >= 3) return true;
    if (jaroWinkler(ca, cb) >= 0.92) return true;
  }
  // Narrations are often cut off: "ROHAN SHA", "SHARM"
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

const COMMON_SURNAMES = new Set(['SHAH', 'PATEL', 'SINGH', 'KUMAR', 'SHARMA', 'GUPTA', 'JAIN', 'MEHTA', 'DESAI', 'JOSHI', 'REDDY', 'RAO', 'NAIR', 'IYER', 'KHAN', 'SHAIKH', 'DAS', 'YADAV', 'VERMA', 'AGARWAL', 'MISHRA', 'PANDEY', 'PILLAI', 'MENON', 'NAIK', 'PATIL', 'KULKARNI', 'DESHPANDE', 'CHOUDHARY']);

/**
 * How much a narration's name text looks like a buyer's name.
 * @param {string} buyerName  e.g. "Rohan Kumar Shah"
 * @param {string[][]} segments  name-like word groups from the narration
 * @returns {{ score: number, kind: string, text: string }}  score 0..1
 *   1.0  first and last name   ("ROHAN SHAH", "SHAH ROHAN")
 *   0.95 run together          ("ROHANSHAH")
 *   0.85 initials and surname  ("R K SHAH" for Rohan Kumar Shah)
 *   0.8  first initial and surname ("R SHAH")
 *   0.9  a one-word name in full
 *   0.3/0.2 surname only (common surnames count for less), 0.35 first name only
 */
export function nameLikeness(buyerName, segments) {
  const words = nameWords(buyerName);
  const none = { score: 0, kind: 'none', text: '' };
  if (!words.length || !segments?.length) return none;
  const first = words[0];
  const last = words.length > 1 ? words[words.length - 1] : null;
  const middles = words.slice(1, -1);
  const joinedForms = new Set([
    words.join(''),
    last ? first + last : first,
    last ? last + first : first,
  ].filter((s) => s.length >= 6));

  let best = none;
  const consider = (score, kind, text) => { if (score > best.score) best = { score, kind, text }; };

  for (const seg of segments) {
    const segWords = seg.flatMap(nameWords);
    if (!segWords.length) continue;
    const text = seg.join(' ');

    // Run together: "ROHANSHAH", or cut short "ROHANSHA"
    for (const w of segWords) {
      if (w.length < 6) continue;
      for (const form of joinedForms) {
        if (w === form || (w.length >= 8 && form.startsWith(w)) || jaroWinkler(w, form) >= 0.94) consider(0.95, 'joined', text);
      }
    }

    const hasFirst = segWords.some((w) => sameWord(w, first));
    const hasLast = last ? segWords.some((w) => sameWord(w, last)) : false;
    const initials = segWords.filter((w) => w.length === 1);
    const firstInitial = initials.includes(first[0]) || segWords.some((w) => w.length === 2 && w[0] === first[0] && middles.some((m) => m[0] === w[1]));
    const middleInitials = middles.filter((m) => initials.includes(m[0]) || segWords.some((w) => sameWord(w, m))).length;

    if (!last) {
      if (hasFirst && first.length >= 4) consider(0.9, 'full', text);
      continue;
    }
    if (hasFirst && hasLast) consider(1, 'full', text);
    else if (firstInitial && hasLast) consider(middles.length && middleInitials ? 0.85 : 0.8, 'initials', text);
    else if (hasLast) {
      // surname plus a middle name, e.g. "KUMAR SHAH" for Rohan Kumar Shah
      if (middles.some((m) => segWords.some((w) => sameWord(w, m)))) consider(0.6, 'surname', text);
      else consider(COMMON_SURNAMES.has(CANON.get(last) || last) ? 0.2 : 0.3, 'surname', text);
    } else if (hasFirst && first.length >= 4) consider(0.35, 'first', text);
  }
  return best;
}
