// File: services/bankStatement/narration.js
// Reads a bank narration such as
//   "NEFT CR-ICIC0000123-R SHAH-HDFC BANK LTD-ICICN52026120312345"
//   "IMPS-634512345678-ROHAN SHAH-ICIC-XXXXXXX1234-B602 INST3"
//   "BY TRANSFER-NEFT*HDFC0000001*N123260012345678*ROHAN SHAH--"
//   "UPI/P2A/634512345678/ROHANSHAH/HDFC/B602"
// for the references in it (UTR, IMPS/UPI reference, cheque number), the text
// that may be the payer's name, and a copy safe to keep (long account numbers
// cut to their last 4 digits).

// Words in narrations that are never part of a payer's name.
const NOT_A_NAME = new Set(`
NEFT RTGS IMPS UPI CR DR BY TO FROM TRANSFER TRF TFR DEP DEPOSIT INB MOB MB IB P2A P2M P2P MMT INF BIL CLG CHQ CHEQUE
NO UTR REF REFERENCE PAYMENT PAYMT PMT PAY FT FUND FUNDS CASH CMS NACH ECS ACH INWARD OUTWARD REMITTANCE CREDIT DEBIT
BRANCH SELF TXN TRAN TRANSACTION ONLINE NET BANKING VIA FOR AND THE OF AC ACCOUNT INSTALMENT INSTALLMENT INST EMI
BOOKING FLAT UNIT TOWER WING APT APARTMENT RECEIVED RECD AMT AMOUNT MICR CTS CLEARING OW IW RET RETURN BULK SALARY INT
INTEREST CHARGES GST TDS NA NULL LTD LIMITED PVT PRIVATE BANK HDFC ICICI ICIC SBI SBIN AXIS UTIB KOTAK KKBK YES YESB IDFC
IDFB FIRST STATE INDIA MAHINDRA PUNJAB NATIONAL BARODA CANARA UNION IDBI INDUSIND FEDERAL RBL BANDHAN AU CITI CITIBANK
HSBC STANDARD CHARTERED DBS SCB PNB BOB BOI UCO CENTRAL INDIAN OVERSEAS IOB KARUR VYSYA SOUTH DHANLAXMI JANATA SAHAKARI
COOPERATIVE COOP CO OP SMALL FINANCE PAYTM PHONEPE GPAY GOOGLE BHIM AMAZON YBL IBL AXL OKICICI OKHDFCBANK OKAXIS OKSBI
SENT RCVD RECEIPT PART FULL ADVANCE BALANCE TOKEN INB RRN SETTLEMENT LOAN DISB DISBURSEMENT HOME HOUSING HFC HDFCLTD
LIC LICHFL PNBHFL BAJAJ TATA CAPITAL PROPERTY PROJECT TOWERS HEIGHTS RESIDENCY DEVELOPERS BUILDERS REALTY INFRA
`.trim().split(/\s+/));

const UTR_RE = /(?<![A-Z0-9])([A-Z]{4}[A-Z0-9]{7,18})(?![A-Z0-9])/g;
const SHORT_UTR_RE = /(?<![A-Z0-9])([A-Z]{1,2}\d{11,20})(?![A-Z0-9])/g;
const RRN_RE = /(?<![0-9])(\d{12})(?![0-9])/g;
const CHEQUE_RE = /\b(?:CHQ|CHEQUE|CHK|CHEQ)\.?\s*(?:NO\.?|NUMBER)?\s*[:\-#]?\s*(\d{6})(?!\d)/g;
const LABELLED_RE = /\b(?:UTR|REF|REFERENCE|RRN|TXN)\s*(?:NO\.?|NUMBER|ID)?\s*[:\-#]?\s*([A-Z0-9]{6,22})(?![A-Z0-9])/g;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const digitCount = (s) => (s.match(/\d/g) || []).length;
const isUtrLike = (s) => s.length >= 11 && s.length <= 22 && digitCount(s) >= 8 && !IFSC_RE.test(s) && /^[A-Z]/.test(s);

/** Comparable form of a reference: upper case, letters and digits only, no leading zeros on all-digit ones. */
export const normRef = (r) => {
  const s = String(r || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^\d+$/.test(s) ? s.replace(/^0+(?=\d{6})/, '') : s;
};

/**
 * Every reference in a line: the bank's reference column first, then what the narration holds.
 * @returns {{ references: string[], primary: string, cheques: string[] }}
 */
export function referencesOf(narration, referenceCell = '') {
  // A reference column holding words ("TRANSFER FROM 4897...") is read like narration, not taken whole.
  const cellRaw = String(referenceCell || '').trim();
  const cellIsOneCode = /^[A-Za-z0-9/-]{4,30}$/.test(cellRaw);
  const text = `${String(narration || '')} ${cellIsOneCode ? '' : cellRaw}`.toUpperCase();
  const found = [];
  const cheques = [];
  const add = (r) => { const n = normRef(r); if (n.length >= 6 && !found.includes(n)) found.push(n); };

  const cell = cellIsOneCode ? normRef(cellRaw) : '';
  for (const m of text.matchAll(LABELLED_RE)) if (digitCount(m[1]) >= 5) add(m[1]);
  for (const m of text.matchAll(UTR_RE)) if (isUtrLike(m[1])) add(m[1]);
  for (const m of text.matchAll(SHORT_UTR_RE)) add(m[1]);
  if (/\b(IMPS|UPI|RRN|MMT|P2A|P2P|P2M)\b|^IMPS|^UPI/.test(text)) for (const m of text.matchAll(RRN_RE)) add(m[1]);
  for (const m of text.matchAll(CHEQUE_RE)) { add(m[1]); cheques.push(m[1]); }

  // The bank's own reference column: a cheque number, a UTR, or the bank's internal number.
  let primary = '';
  if (cell.length >= 6) {
    if (/^\d{6}$/.test(cell)) cheques.push(cell);
    const narrationHasUtr = found.some((r) => isUtrLike(r));
    primary = narrationHasUtr && !isUtrLike(cell) && !/^\d{6}$/.test(cell) ? found.find((r) => isUtrLike(r)) : cell;
    if (!found.includes(cell)) found.unshift(cell);
  } else {
    primary = found.find((r) => isUtrLike(r)) || found[0] || '';
  }
  return { references: found.slice(0, 8), primary, cheques: [...new Set(cheques)] };
}

/**
 * The pieces of a narration that may be a person's name, e.g. "R SHAH", "ROHANSHAH" (from rohanshah@okicici).
 * @returns {{ segments: string[][], payerName: string }}  segments: lists of name-like words
 */
export function nameSegmentsOf(narration) {
  const text = String(narration || '').toUpperCase();
  const segments = [];
  for (const raw of text.split(/[-/*:|,\\_#;]+|\s{2,}/)) {
    const piece = raw.trim();
    if (!piece) continue;
    if (piece.includes('@')) {
      const local = piece.split('@')[0].replace(/[^A-Z]/g, '');
      if (local.length >= 4 && !NOT_A_NAME.has(local)) segments.push([local]);
      continue;
    }
    if (IFSC_RE.test(piece) || /^X{2,}\d*$/.test(piece)) continue;
    // Words made only of letters; anything glued to digits ("ICICN5202...", "B602") is a reference or remark.
    const words = piece.split(/\s+/)
      .filter((w) => /^[A-Z.]+$/.test(w))
      .flatMap((w) => w.split('.'))
      .filter(Boolean);
    const nameWords = words.filter((w) => !NOT_A_NAME.has(w));
    if (!nameWords.length || nameWords.length > 6) continue;
    if (!nameWords.some((w) => w.length >= 3)) continue;
    segments.push(nameWords);
  }
  const payer = segments.find((s) => s.length >= 2 || (s.length === 1 && s[0].length >= 5)) || segments[0] || [];
  return { segments, payerName: payer.join(' ').slice(0, 80) };
}

/** A short, stable key for "who paid", used to remember a person's choice. */
export const payerKeyOf = (payerName) => {
  const k = String(payerName || '').toUpperCase().replace(/[^A-Z]/g, '');
  return k.length >= 4 ? k : '';
};

/**
 * The narration as kept: any run of 9 to 18 digits standing alone (an account
 * or phone number) is cut to its last 4 digits, except the references found.
 */
export function maskNarration(narration, keep = []) {
  const keepSet = new Set(keep.map(normRef));
  return String(narration || '')
    .replace(/(?<![A-Za-z0-9])\d{9,18}(?![A-Za-z0-9])/g, (m) => (keepSet.has(normRef(m)) ? m : `${'X'.repeat(m.length - 4)}${m.slice(-4)}`))
    .slice(0, 500);
}

/** Letters and digits only, upper case: for spotting "B-602" written as "B602" or "B 602". */
export const compact = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
