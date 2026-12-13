// File: services/bankStatement/parseStatement.js
// Finds the transaction table in a bank statement's rows and reads its lines.
// Pure: rows in, lines out. Works by the column headings, so it copes with the
// title block, account details and summaries banks put above and below.

import { BANKS, bankByCode, bankByIfsc, OTHER_BANK } from './banks.js';

const DAY_MS = 86400000;
const HEADER_SCAN_ROWS = 60;

// ─── Small readers ─────────────────────────────────────────────────────────

/** Column heading in a comparable form: lower case, no brackets, single spaces. */
export const normHeader = (h) => String(h ?? '')
  .toLowerCase()
  .replace(/\([^)]*\)/g, ' ')
  .replace(/₹|\brs\b\.?|\binr\b/g, ' ')
  .replace(/[|\\]/g, '/')
  .replace(/[._:#*\-]+/g, ' ')
  .replace(/\s*\/\s*/g, '/')
  .replace(/\s+/g, ' ')
  .trim();

/** Even more compact: letters and digits only. Used to compare whole heading rows. */
export const headerKey = (h) => normHeader(h).replace(/[^a-z0-9]/g, '');

const ROLE_RULES = [
  ['ignore', /^(s ?no|sr ?no|srl ?no|sl ?no|serial no|no|#|sol|sol id|branch|branch name|branch code|tran id|transaction id|txn id|init br|init branch)$/],
  ['valueDate', /^val(ue)? ?(date|dt|dat)$/],
  ['date', /^((txn|tran|trans|transaction|posting|post|book|booking)\s*)?(date|dt)$|^(txn|tran|transaction) posted date$|^date of transaction$/],
  ['type', /^(dr\/cr|cr\/dr|debit\/credit|credit\/debit|d\/c|c\/d|type|txn type|tran type|transaction type|cr dr|dr cr)$/],
  ['debit', /^(withdrawal|withdrawals|debit|debits|dr|withdrawal amt|withdrawal amount|withdrawals amount|debit amount|debit amt|paid out|money out|payments)$/],
  ['credit', /^(deposit|deposits|credit|credits|cr|deposit amt|deposit amount|deposits amount|credit amount|credit amt|paid in|money in|receipts)$/],
  ['amount', /^(amount|transaction amount|txn amount|tran amount|amt)$/],
  ['balance', /balance|^bal$/],
  ['reference', /\b(chq|cheque|check|chqno|chequeno|ref|reference|utr|instrument|instrument no)\b/],
  ['narration', /(narration|description|particulars|remarks|details)/],
];

export const roleOf = (heading) => {
  const h = normHeader(heading);
  if (!h) return null;
  for (const [role, re] of ROLE_RULES) if (re.test(h)) return role;
  return null;
};

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

const validDay = (y, m, d) => {
  if (!(y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1)) return null;
  const t = Date.UTC(y, m - 1, d);
  return new Date(t).getUTCDate() === d ? new Date(t) : null;
};
const fullYear = (y) => (String(y).length <= 2 ? 2000 + Number(y) : Number(y));

/**
 * Read a date the way Indian banks write them (day first): 01/12/26, 01-12-2026,
 * 01-Dec-2026, 1 Dec 2026, 2026-12-01, Excel dates and Excel day numbers.
 * Returns a Date at 00:00 UTC of that calendar day, or null.
 * @param {*} value
 * @param {'dmy'|'mdy'} [order]
 */
export function parseDate(value, order = 'dmy') {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return validDay(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
  }
  if (typeof value === 'number') {
    if (value > 20000 && value < 80000) {
      const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * DAY_MS);
      return validDay(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    }
    return null;
  }
  const s = String(value).trim();
  let m = s.match(/^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})(?:$|[\sT])/);
  if (m) return validDay(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[/.\- ](\d{1,2})[/.\- ](\d{2}|\d{4})(?:$|\s)/);
  if (m) {
    const [a, b] = [+m[1], +m[2]];
    return order === 'mdy' ? validDay(fullYear(m[3]), a, b) : validDay(fullYear(m[3]), b, a);
  }
  m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s\-/.,]*([A-Za-z]{3,9})[\s\-/.,]*(\d{2}|\d{4})(?:$|\s)/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase().slice(0, m[2].length > 3 && m[2].toLowerCase().startsWith('sept') ? 4 : 3)];
    return mon ? validDay(fullYear(m[3]), mon, +m[1]) : null;
  }
  m = s.match(/^([A-Za-z]{3,9})[\s\-/.]*(\d{1,2})(?:st|nd|rd|th)?[,\s\-/.]+(\d{2}|\d{4})(?:$|\s)/);
  if (m) {
    const mon = MONTHS[m[1].toLowerCase().slice(0, 3)];
    return mon ? validDay(fullYear(m[3]), mon, +m[2]) : null;
  }
  return null;
}

/** Most banks write day/month; a file re-saved on a US computer may not. Decide per column. */
export function dateOrderOf(values) {
  let order = 'dmy';
  for (const v of values.slice(0, 400)) {
    if (typeof v !== 'string') continue;
    const m = v.trim().match(/^(\d{1,2})[/.\- ](\d{1,2})[/.\- ](\d{2}|\d{4})/);
    if (!m) continue;
    if (+m[1] > 12) return 'dmy';
    if (+m[2] > 12) order = 'mdy';
  }
  return order;
}

/**
 * Read an amount: "1,23,456.00", "₹ 5,000", "(500.00)", "500.00 Cr", "500.00-".
 * @returns {{ value: number|null, side: 'credit'|'debit'|null }}
 */
export function parseAmount(v) {
  if (v === null || v === undefined || v === '') return { value: null, side: null };
  if (typeof v === 'number') return { value: Number.isFinite(v) ? v : null, side: null };
  let s = String(v).trim();
  if (!s || /^[-–—.]+$/.test(s)) return { value: null, side: null };
  let side = null;
  const tail = s.match(/\s*\(?\b(cr|dr)\b\.?\)?$/i);
  if (tail) { side = tail[1].toLowerCase() === 'cr' ? 'credit' : 'debit'; s = s.slice(0, tail.index).trim(); }
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  s = s.replace(/₹|\binr\b|\brs\b\.?/gi, '').replace(/[,\s]/g, '');
  if (s.endsWith('-')) { negative = true; s = s.slice(0, -1); }
  if (s.startsWith('-')) { negative = !negative; s = s.slice(1); }
  if (s.startsWith('+')) s = s.slice(1);
  if (!/^\d*\.?\d+$/.test(s)) return { value: null, side: null };
  const n = Number(s);
  return { value: negative ? -n : n, side };
}

/** A cell as display text. */
export const cellText = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'number') return Number.isInteger(v) ? v.toFixed(0) : String(v);
  return String(v).replace(/\s+/g, ' ').trim();
};

const cleanReference = (v) => {
  const t = cellText(v).replace(/^'+/, '');
  if (!t || /^[-0.\s]+$/.test(t)) return '';
  return t.slice(0, 64);
};

const nonEmpty = (row) => (row || []).filter((v) => v !== null && v !== undefined && String(v).trim() !== '').length;

// ─── Finding the table ─────────────────────────────────────────────────────

/** Work out which column holds what in one heading row. */
export function columnsFromHeadings(headings) {
  const roles = headings.map(roleOf);
  const first = (role, from = 0) => {
    const i = roles.findIndex((r, idx) => r === role && idx >= from);
    return i >= 0 ? i : null;
  };
  const dates = roles.map((r, i) => (r === 'date' ? i : -1)).filter((i) => i >= 0);
  const date = dates.find((i) => !/posted/.test(normHeader(headings[i]))) ?? dates[0] ?? null;
  const amount = first('amount');
  const type = amount !== null ? (first('type', amount + 1) ?? first('type')) : first('type');
  return {
    date,
    valueDate: first('valueDate'),
    narration: first('narration'),
    reference: first('reference'),
    credit: first('credit'),
    debit: first('debit'),
    amount: first('credit') !== null ? null : amount,
    type: first('credit') !== null ? null : type,
  };
}

const usable = (c) => c.date !== null && c.narration !== null && (c.credit !== null || c.amount !== null);
const strength = (c) => Object.values(c).filter((v) => v !== null).length;

export const signatureOf = (row) => (row || []).map(headerKey).filter(Boolean).join('|');

/** The heading row of the transaction table, judged by its words. */
export function findHeaderRow(rows) {
  let best = null;
  for (let r = 0; r < Math.min(rows.length, HEADER_SCAN_ROWS); r += 1) {
    const row = rows[r] || [];
    if (nonEmpty(row) < 3) continue;
    const columns = columnsFromHeadings(row.map(cellText));
    if (!usable(columns)) continue;
    const s = strength(columns);
    if (!best || s > best.strength) best = { headerRow: r, columns, strength: s };
  }
  return best;
}

/** Which known bank layout these headings are, if any. */
export function bankFromHeadings(headings) {
  const have = new Set(headings.map(headerKey).filter(Boolean));
  let best = null;
  for (const bank of BANKS) {
    for (const layout of bank.layouts) {
      const keys = layout.map(headerKey);
      const hits = keys.filter((k) => have.has(k)).length;
      const score = hits / Math.max(keys.length, have.size);
      if (score >= 0.85 && (!best || score > best.score)) best = { bank, score };
    }
  }
  return best ? best.bank : null;
}

const BANK_NAME_HINTS = BANKS.map((b) => [b, b.names]);

/** Which bank, from the words above the table (IFSC, name) or the file name. */
export function bankFromText(text, fileName = '') {
  const ifsc = String(text).toUpperCase().match(/\b(HDFC|ICIC|SBIN|UTIB|KKBK|YESB|IDFB)0[A-Z0-9]{6}\b/);
  if (ifsc) return bankByIfsc(ifsc[1]);
  for (const [bank, names] of BANK_NAME_HINTS) if (names.some((re) => re.test(text))) return bank;
  const f = String(fileName).toLowerCase();
  if (/hdfc/.test(f)) return bankByCode('hdfc');
  if (/icici/.test(f)) return bankByCode('icici');
  if (/\bsbi\b|state ?bank/.test(f)) return bankByCode('sbi');
  if (/axis/.test(f)) return bankByCode('axis');
  if (/kotak/.test(f)) return bankByCode('kotak');
  if (/yes ?bank|yesb/.test(f)) return bankByCode('yes');
  if (/idfc/.test(f)) return bankByCode('idfc');
  return null;
}

/** The last 4 digits of the statement's own account number, from the title block. Never more. */
export function accountLast4From(rows) {
  for (const row of rows.slice(0, 40)) {
    const line = (row || []).map(cellText).filter(Boolean).join(' ');
    const m = line.match(/\b(?:account|a\/c|acct|ac)\.?\s*(?:no|number|num|#)?\.?\s*[^A-Za-z0-9]{0,4}\s*([0-9Xx*_][0-9Xx*_ -]{3,30})/i);
    if (!m) continue;
    const digits = m[1].replace(/\D/g, '');
    if (digits.length >= 4) return digits.slice(-4);
  }
  return null;
}

// ─── Reading the lines ─────────────────────────────────────────────────────

const SKIP_NARRATION = /^(opening|closing)\s*balance|^balance\s*(b\/f|c\/f|brought|carried|forward)|^b\/f\b|^c\/f\b|^brought\s*forward|^carried\s*forward|^total\b/i;

/**
 * Read the transactions below a heading row.
 * @returns {{ transactions: object[], problem: string|null }}
 */
export function readTransactions(rows, headerRow, columns) {
  const col = (row, key) => (columns[key] === null || columns[key] === undefined ? null : row[columns[key]]);
  const body = rows.slice(headerRow + 1);
  const order = dateOrderOf(body.map((r) => (r || [])[columns.date]));
  const valueOrder = columns.valueDate !== null && columns.valueDate !== undefined
    ? dateOrderOf(body.map((r) => (r || [])[columns.valueDate]))
    : order;
  const headerSig = signatureOf(rows[headerRow]);

  // One column for both directions and no Cr/Dr column: only signed amounts can be told apart.
  let signedAmounts = false;
  if (columns.credit === null && columns.amount !== null && (columns.type === null || columns.type === undefined)) {
    signedAmounts = body.some((r) => (parseAmount((r || [])[columns.amount]).value || 0) < 0);
    const suffixed = body.some((r) => parseAmount((r || [])[columns.amount]).side);
    if (!signedAmounts && !suffixed) {
      return { transactions: [], problem: 'Choose the Cr / Dr column too, so we can tell money in from money out.' };
    }
  }

  const transactions = [];
  let last = null;
  for (let i = 0; i < body.length; i += 1) {
    const row = body[i] || [];
    const r = headerRow + 1 + i;
    if (!nonEmpty(row)) { last = null; continue; }
    if (signatureOf(row) === headerSig) { last = null; continue; } // the heading repeated on a new page
    const date = parseDate(col(row, 'date'), order);
    const narration = cellText(col(row, 'narration'));
    if (!date) {
      // A narration that wrapped onto the next line.
      // Only the narration cell filled, right under the previous line, and not a balance line.
      if (last && narration && nonEmpty(row) === 1 && !SKIP_NARRATION.test(narration) && last.lastRow === r - 1) {
        last.narration = `${last.narration} ${narration}`.slice(0, 600);
        last.lastRow = r;
      } else last = null;
      continue;
    }
    if (SKIP_NARRATION.test(narration)) { last = null; continue; }

    let credit = 0;
    let debit = 0;
    if (columns.credit !== null && columns.credit !== undefined) {
      const c = parseAmount(col(row, 'credit'));
      const d = parseAmount(col(row, 'debit'));
      if (c.value) credit = Math.abs(c.value);
      if (d.value) debit = Math.abs(d.value);
      if (c.value && c.value < 0 && !d.value) { debit = Math.abs(c.value); credit = 0; }
    } else {
      const a = parseAmount(col(row, 'amount'));
      if (a.value) {
        let side = a.side;
        const typeText = cellText(col(row, 'type')).toLowerCase().replace(/[^a-z]/g, '');
        if (/^(cr|c|credit|deposit|dep)$/.test(typeText)) side = 'credit';
        else if (/^(dr|d|debit|withdrawal|wdl)$/.test(typeText)) side = 'debit';
        else if (!side && signedAmounts) side = a.value < 0 ? 'debit' : 'credit';
        if (side === 'credit') credit = Math.abs(a.value);
        else if (side === 'debit') debit = Math.abs(a.value);
      }
    }
    if (!credit && !debit) { last = null; continue; }

    const tx = {
      rowNumber: r + 1,
      date,
      valueDate: parseDate(col(row, 'valueDate'), valueOrder) || date,
      narration,
      reference: cleanReference(col(row, 'reference')),
      credit: Math.round(credit * 100) / 100,
      debit: Math.round(debit * 100) / 100,
      lastRow: r,
    };
    transactions.push(tx);
    last = tx;
  }
  return { transactions: transactions.map(({ lastRow, ...t }) => t), problem: null };
}

// ─── Putting it together ───────────────────────────────────────────────────

const FIELDS = [
  { key: 'date', label: 'Date', required: true },
  { key: 'valueDate', label: 'Value date' },
  { key: 'narration', label: 'Narration / description', required: true },
  { key: 'reference', label: 'Cheque or reference number' },
  { key: 'credit', label: 'Money in (deposit / credit)' },
  { key: 'debit', label: 'Money out (withdrawal / debit)' },
  { key: 'amount', label: 'Amount (one column for both)' },
  { key: 'type', label: 'Cr / Dr column' },
];
export const MAPPING_FIELDS = FIELDS;
const COLUMN_KEYS = FIELDS.map((f) => f.key);

/** Check a person's "which column is which" answer. Returns an error message or null. */
export function mappingProblem(mapping, width) {
  if (!mapping || typeof mapping !== 'object' || !mapping.columns || typeof mapping.columns !== 'object') {
    return 'Choose which column is which.';
  }
  if (!Number.isInteger(mapping.headerRow) || mapping.headerRow < 0) return 'Choose which column is which.';
  for (const key of COLUMN_KEYS) {
    const v = mapping.columns[key];
    if (v === null || v === undefined) continue;
    if (!Number.isInteger(v) || v < 0 || v >= width) return 'One of the chosen columns is not in this file. Choose again.';
  }
  const c = mapping.columns;
  if (!Number.isInteger(c.date)) return 'Choose the date column.';
  if (!Number.isInteger(c.narration)) return 'Choose the narration (description) column.';
  if (!Number.isInteger(c.credit) && !Number.isInteger(c.amount)) return 'Choose the money-in column, or the amount column with its Cr / Dr column.';
  return null;
}

const pickSheet = (sheets) => {
  let best = sheets[0];
  let bestCount = -1;
  for (const s of sheets) {
    const n = s.rows.filter((r) => nonEmpty(r) > 0).length;
    if (n > bestCount) { best = s; bestCount = n; }
  }
  return best;
};

const guessHeaderRowLoosely = (rows) => {
  let best = 0;
  let bestN = -1;
  for (let r = 0; r < Math.min(rows.length, HEADER_SCAN_ROWS); r += 1) {
    const row = rows[r] || [];
    const texts = row.filter((v) => typeof v === 'string' && v.trim() && parseAmount(v).value === null && !parseDate(v));
    if (texts.length > bestN) { bestN = texts.length; best = r; }
  }
  return best;
};

const suggestColumns = (rows, headerRow) => {
  const headings = (rows[headerRow] || []).map(cellText);
  const c = columnsFromHeadings(headings);
  const body = rows.slice(headerRow + 1, headerRow + 60);
  const width = Math.max(headings.length, ...body.map((r) => (r || []).length));
  if (c.date === null) {
    for (let i = 0; i < width; i += 1) {
      const hits = body.filter((r) => parseDate((r || [])[i])).length;
      if (hits >= Math.max(2, body.length / 2)) { c.date = i; break; }
    }
  }
  if (c.narration === null) {
    let bestLen = 0;
    for (let i = 0; i < width; i += 1) {
      if (i === c.date) continue;
      const len = body.reduce((n, r) => n + (typeof (r || [])[i] === 'string' && parseAmount(r[i]).value === null ? r[i].length : 0), 0);
      if (len > bestLen) { bestLen = len; c.narration = i; }
    }
  }
  return c;
};

/**
 * Read a statement.
 * @param {{ name: string, rows: any[][] }[]} sheets
 * @param {object} opts
 * @param {string} [opts.bankCode]        what the person chose ('other' or empty = work it out)
 * @param {string} [opts.fileName]
 * @param {object} [opts.mapping]         { headerRow, columns } from "which column is which"
 * @param {object[]} [opts.savedLayouts]  this company's remembered layouts: { bankCode, signature, columns }
 * @returns {object} either { needsMapping: true, ... } or the statement's lines
 */
export function analyseStatement(sheets, { bankCode, fileName = '', mapping = null, savedLayouts = [] } = {}) {
  const chosenBank = bankCode && bankCode !== 'other' ? bankByCode(bankCode) : null;

  let found = null; // { sheet, headerRow, columns, layoutName, savedLayoutId }
  if (mapping) {
    const sheet = pickSheet(sheets);
    const width = Math.max(0, ...sheet.rows.slice(0, 200).map((r) => (r || []).length));
    const problem = mappingProblem(mapping, width);
    if (problem) return { error: problem };
    const columns = Object.fromEntries(COLUMN_KEYS.map((k) => [k, Number.isInteger(mapping.columns[k]) ? mapping.columns[k] : null]));
    if (columns.credit !== null) { columns.amount = null; columns.type = null; }
    found = { sheet, headerRow: mapping.headerRow, columns, layoutName: 'Your chosen columns', fromMapping: true };
  }

  if (!found && savedLayouts.length) {
    for (const sheet of sheets) {
      for (let r = 0; r < Math.min(sheet.rows.length, HEADER_SCAN_ROWS) && !found; r += 1) {
        const sig = signatureOf(sheet.rows[r]);
        if (!sig) continue;
        const saved = savedLayouts.find((l) => l.signature === sig && (!chosenBank || l.bankCode === chosenBank.code || l.bankCode === 'other'));
        if (saved) found = { sheet, headerRow: r, columns: { ...saved.columns }, layoutName: 'Your saved columns', savedLayout: saved };
      }
      if (found) break;
    }
  }

  if (!found) {
    let best = null;
    for (const sheet of sheets) {
      const h = findHeaderRow(sheet.rows);
      if (h && (!best || h.strength > best.strength)) best = { ...h, sheet };
    }
    if (best) found = { sheet: best.sheet, headerRow: best.headerRow, columns: best.columns, layoutName: null };
  }

  const needsMapping = (message) => {
    // The same sheet the person's answer will be applied to (see `mapping` above).
    const sheet = pickSheet(sheets);
    const sameSheet = found && found.sheet === sheet;
    const headerRow = sameSheet ? found.headerRow : guessHeaderRowLoosely(sheet.rows);
    const headers = (sheet.rows[headerRow] || []).map(cellText);
    const samples = sheet.rows.slice(headerRow + 1).filter((r) => nonEmpty(r) > 0).slice(0, 8);
    const width = Math.max(headers.length, ...samples.map((r) => r.length));
    while (headers.length < width) headers.push('');
    const preamble = sheet.rows.slice(0, headerRow).map((r) => (r || []).map(cellText).join(' ')).join(' ');
    const bank = chosenBank || bankFromText(preamble, fileName);
    return {
      needsMapping: true,
      message,
      bankCode: bank?.code || 'other',
      headerRow,
      headers,
      sampleRows: samples.map((r) => Array.from({ length: width }, (_, i) => cellText(r[i]))),
      suggested: sameSheet ? found.columns : suggestColumns(sheet.rows, headerRow),
      fields: FIELDS,
    };
  };

  if (!found) return needsMapping('We could not tell which column is which in this file. Choose them below.');

  const { transactions, problem } = readTransactions(found.sheet.rows, found.headerRow, found.columns);
  if (problem) return found.fromMapping ? { error: problem } : needsMapping(problem);
  if (!transactions.length) {
    if (found.fromMapping) return { error: 'We could not find any transactions with those columns. Check the date and amount columns.' };
    return needsMapping('We found the column names but could not read any transactions under them. Check which column is which.');
  }

  const rows = found.sheet.rows;
  const headings = (rows[found.headerRow] || []).map(cellText);
  const preambleRows = rows.slice(0, found.headerRow);
  const preamble = preambleRows.map((r) => (r || []).map(cellText).join(' ')).join(' ');
  const bank = chosenBank
    || (found.savedLayout && found.savedLayout.bankCode !== 'other' ? bankByCode(found.savedLayout.bankCode) : null)
    || bankFromText(preamble, fileName)
    || bankFromHeadings(headings)
    || OTHER_BANK;
  const knownLayout = bankFromHeadings(headings);

  const dates = transactions.map((t) => t.date.getTime());
  return {
    needsMapping: false,
    bank: { code: bank.code, name: bank.name },
    layoutName: found.layoutName || (knownLayout ? knownLayout.name : 'Read by column names'),
    headerRow: found.headerRow,
    headers: headings,
    signature: signatureOf(rows[found.headerRow]),
    columns: found.columns,
    savedLayout: found.savedLayout || null,
    accountLast4: accountLast4From(preambleRows),
    periodFrom: new Date(Math.min(...dates)),
    periodTo: new Date(Math.max(...dates)),
    rowsRead: transactions.length,
    transactions,
  };
}
