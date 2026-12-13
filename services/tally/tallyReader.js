// File: services/tally/tallyReader.js
// Reads what Tally exports, so PropVantage can compare it with its own
// payments. Understands:
//   - Tally XML "Data Interchange" exports (Day Book or any voucher list):
//     ENVELOPE ... TALLYMESSAGE / VOUCHER, including PropVantage's own file;
//   - Tally XML report exports (Ledger Vouchers / Day Book as displayed):
//     DSPVCHDATE, DSPVCHLEDACCOUNT, DSPVCHTYPE, DSPVCHDRAMT, DSPVCHCRAMT …;
//   - Excel (.xlsx) and CSV exports of a ledger or the Day Book: a header row
//     with Date, Particulars, Vch Type, Vch No., Debit, Credit.
// Every row comes back in one shape:
//   { date: 'YYYY-MM-DD', voucherType, number, party, amountPaise, reference,
//     remoteId, narration, isReceipt }

import ExcelJS from 'exceljs';
import { parse as parseCsv } from 'csv-parse/sync';
import { decodeBuffer, parseXml, findAll, childText, childrenNamed, XmlError } from './xmlRead.js';
import { toPaise } from './tallyXml.js';

export class TallyFileError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 400;
  }
}

const NOTHING_FOUND =
  'We could not find any entries in this file. In Tally, open the Day Book or a ledger, choose Export, and pick XML (Data Interchange) or Excel. Then try again.';

// ─── Small readers ──────────────────────────────────────────────────────────

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');
const fullYear = (y) => {
  const n = Number(y);
  if (String(y).length <= 2) return n + (n < 70 ? 2000 : 1900);
  return n;
};
const validDay = (y, m, d) => {
  if (!(y > 1900 && y < 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
};

/** A date the way Tally or an Indian accountant writes it, to 'YYYY-MM-DD'. Day comes before month. */
export const readDate = (value) => {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return validDay(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
  }
  if (typeof value === 'number' && value > 20000 && value < 80000) {
    // An Excel serial day number.
    const dt = new Date(Date.UTC(1899, 11, 30) + value * 86400000);
    return validDay(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }
  const s = String(value).trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return validDay(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return validDay(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[-/. ]([A-Za-z]{3,4})[A-Za-z]*[-/. ,]+(\d{2,4})$/.exec(s);
  if (m && MONTHS[m[2].toLowerCase()]) return validDay(fullYear(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]));
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(s);
  if (m) return validDay(fullYear(m[3]), Number(m[2]), Number(m[1]));
  return null;
};

/** "1,23,456.50", "(500.00)", "50000 Dr", "₹ 1,000" to paise (always positive here). */
export const readAmount = (value) => {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return Math.abs(toPaise(value));
  const s = String(value).replace(/[₹,\s]|Rs\.?|INR/gi, '').replace(/(Dr|Cr)$/i, '').replace(/^\((.*)\)$/, '$1');
  const n = Number(s);
  return Number.isFinite(n) ? Math.abs(toPaise(n)) : 0;
};

/** "To HDFC Bank", "By Rohan Shah - B-602 Skyline Dr" -> the ledger name alone. */
export const cleanParticulars = (value) =>
  String(value ?? '').replace(/\s+/g, ' ').trim().replace(/^(To|By)\s+/i, '').replace(/\s+(Dr|Cr)\.?$/i, '').trim();

const UTR_RE = /\b(?:UTR|Ref(?:erence)?|Chq|Cheque|Txn|Transaction|DD|No)\b\.?\s*(?:no\b\.?|number\b|#)?\s*[:.\-]?\s*((?=[A-Z0-9]*\d)[A-Z0-9]{5,30})\b/i;
/** A UTR / cheque number written in a narration, if any. */
export const referenceFromNarration = (text) => {
  const m = UTR_RE.exec(String(text || ''));
  return m ? m[1] : '';
};

const isReceiptType = (type, receiptTypeName) => {
  const t = String(type || '').trim().toLowerCase();
  if (!t) return false;
  if (receiptTypeName && t === String(receiptTypeName).trim().toLowerCase()) return true;
  return /receipt|rcpt/.test(t);
};

// ─── XML ────────────────────────────────────────────────────────────────────

const ledgerEntries = (voucher) =>
  [...childrenNamed(voucher, 'ALLLEDGERENTRIES.LIST'), ...childrenNamed(voucher, 'LEDGERENTRIES.LIST')].map((e) => {
    const raw = Number(String(childText(e, 'AMOUNT')).replace(/,/g, ''));
    const bank = childrenNamed(e, 'BANKALLOCATIONS.LIST')[0];
    return {
      ledger: childText(e, 'LEDGERNAME'),
      paise: Number.isFinite(raw) ? toPaise(raw) : 0, // negative = debit, positive = credit
      instrument: bank ? childText(bank, 'INSTRUMENTNUMBER') || childText(bank, 'UNIQUEREFERENCENUMBER') : '',
    };
  });

const readVoucherXml = (doc, receiptTypeName) => {
  const vouchers = findAll(doc, 'VOUCHER');
  const rows = [];
  let skipped = 0;
  vouchers.forEach((v) => {
    const action = String(v.attrs.ACTION || '').toLowerCase();
    if (action === 'delete' || /^yes$/i.test(childText(v, 'ISCANCELLED')) || /^yes$/i.test(childText(v, 'ISDELETED'))) {
      skipped += 1;
      return;
    }
    const voucherType = childText(v, 'VOUCHERTYPENAME') || v.attrs.VCHTYPE || '';
    const entries = ledgerEntries(v);
    const party = childText(v, 'PARTYLEDGERNAME') || entries.find((e) => e.paise > 0)?.ledger || '';
    const partyCredit = entries.filter((e) => e.ledger === party && e.paise > 0).reduce((s, e) => s + e.paise, 0);
    const debits = entries.filter((e) => e.paise < 0).reduce((s, e) => s - e.paise, 0);
    const narration = childText(v, 'NARRATION');
    rows.push({
      date: readDate(childText(v, 'DATE')),
      voucherType,
      number: childText(v, 'VOUCHERNUMBER'),
      party,
      amountPaise: partyCredit || debits,
      reference: entries.find((e) => e.instrument)?.instrument || childText(v, 'REFERENCE') || referenceFromNarration(narration),
      remoteId: v.attrs.REMOTEID || childText(v, 'GUID') || '',
      narration,
      isReceipt: isReceiptType(voucherType, receiptTypeName),
    });
  });
  return { rows, skipped };
};

const readReportXml = (doc, receiptTypeName) => {
  // Report exports are a flat run of tags; each DSPVCHDATE starts a new line.
  const flat = [];
  const walk = (n) => (n.children || []).forEach((c) => { flat.push(c); walk(c); });
  walk(doc);
  const rows = [];
  let row = null;
  flat.forEach((node) => {
    const name = node.name.toUpperCase();
    const text = (node.text || '').trim();
    if (name === 'DSPVCHDATE') {
      row = { date: readDate(text), voucherType: '', number: '', party: '', debit: 0, credit: 0, narration: '' };
      rows.push(row);
      return;
    }
    if (!row) return;
    if (name === 'DSPVCHLEDACCOUNT' || name === 'DSPVCHACCOUNT') row.party = row.party || cleanParticulars(text);
    else if (name === 'DSPVCHTYPE') row.voucherType = text;
    else if (/^DSPVCH(NUMBER|NO|VCHNO|VCHNUMBER)$/.test(name)) row.number = text;
    else if (name === 'DSPVCHDRAMT') row.debit = readAmount(text);
    else if (name === 'DSPVCHCRAMT') row.credit = readAmount(text);
    else if (/NARR/.test(name)) row.narration = row.narration || text;
  });
  return rows.filter((r) => r.date).map((r) => ({
    date: r.date,
    voucherType: r.voucherType,
    number: r.number,
    party: r.party,
    amountPaise: r.debit || r.credit,
    reference: referenceFromNarration(r.narration),
    remoteId: '',
    narration: r.narration,
    isReceipt: isReceiptType(r.voucherType, receiptTypeName),
  }));
};

// ─── Tables (Excel, CSV) ────────────────────────────────────────────────────

const HEADER_TESTS = {
  date: (h) => /^date$/.test(h),
  particulars: (h) => /^particulars$|^ledger( name)?$|^account$/.test(h),
  voucherType: (h) => /^(vch\.? ?type|voucher type)$/.test(h),
  number: (h) => /^(vch\.? ?no\.?|voucher no\.?|voucher number)$/.test(h),
  debit: (h) => /debit/.test(h),
  credit: (h) => /credit/.test(h),
  narration: (h) => /narration/.test(h),
  reference: (h) => /utr|cheque|instrument|reference/.test(h),
};

const cellText = (v) => {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((r) => r.text).join('');
    if (v.text != null) return String(v.text);
    if (v.result != null) return String(v.result);
    return '';
  }
  return String(v);
};

/** Read a grid (array of rows of cell values) laid out like a Tally ledger or Day Book. */
export const readGrid = (grid, receiptTypeName) => {
  let headerAt = -1;
  let cols = null;
  for (let r = 0; r < Math.min(grid.length, 40); r += 1) {
    const heads = (grid[r] || []).map((v) => cellText(v).trim().toLowerCase());
    const found = {};
    heads.forEach((h, idx) => {
      Object.entries(HEADER_TESTS).forEach(([key, test]) => {
        if (found[key] == null && h && test(h)) found[key] = idx;
      });
    });
    if (found.date != null && found.particulars != null && (found.debit != null || found.credit != null)) {
      headerAt = r;
      cols = found;
      break;
    }
  }
  if (headerAt < 0) return { rows: [], ledgerName: '', period: null };

  // The ledger a ledger report is for: the line above "Ledger Account", or "Ledger: X".
  let ledgerName = '';
  let period = null;
  for (let r = 0; r < headerAt; r += 1) {
    const texts = (grid[r] || []).map((v) => cellText(v).trim()).filter(Boolean);
    const line = texts.join(' ');
    const m = /^ledger\s*:\s*(.+)$/i.exec(line);
    if (m) ledgerName = cleanParticulars(m[1]);
    if (/^ledger account$/i.test(line) && r > 0) {
      const prev = (grid[r - 1] || []).map((v) => cellText(v).trim()).filter(Boolean).join(' ');
      if (prev) ledgerName = cleanParticulars(prev);
    }
    const p = /(\d{1,2}[-/ ][A-Za-z0-9]{1,9}[-/ ]\d{2,4})\s+to\s+(\d{1,2}[-/ ][A-Za-z0-9]{1,9}[-/ ]\d{2,4})/i.exec(line);
    if (p && readDate(p[1]) && readDate(p[2])) period = { from: readDate(p[1]), to: readDate(p[2]) };
  }

  const rows = [];
  let last = null;
  for (let r = headerAt + 1; r < grid.length; r += 1) {
    const cells = grid[r] || [];
    const at = (key) => (cols[key] == null ? null : cells[cols[key]]);
    const particulars = cleanParticulars(cellText(at('particulars')));
    if (/^(opening balance|closing balance|current total|grand total|total)\b/i.test(particulars)) continue;
    const rawDate = at('date');
    const date = readDate(rawDate instanceof Date || typeof rawDate === 'number' ? rawDate : cellText(rawDate).trim());
    if (!date) {
      // A line under an entry: usually its narration.
      if (last && particulars && !readAmount(at('debit')) && !readAmount(at('credit'))) {
        last.narration = last.narration ? `${last.narration} ${particulars}` : particulars;
        if (!last.reference) last.reference = referenceFromNarration(last.narration);
      }
      continue;
    }
    const voucherType = cellText(at('voucherType')).trim();
    const narration = cellText(at('narration')).trim();
    last = {
      date,
      voucherType,
      number: cellText(at('number')).trim(),
      party: particulars,
      amountPaise: readAmount(at('debit')) || readAmount(at('credit')),
      reference: cellText(at('reference')).trim() || referenceFromNarration(narration),
      remoteId: '',
      narration,
      isReceipt: isReceiptType(voucherType, receiptTypeName),
    };
    rows.push(last);
  }
  return { rows, ledgerName, period };
};

const workbookGrid = async (buffer) => {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw new TallyFileError('We could not open this Excel file. Save it again as an Excel Workbook (.xlsx) and try again.');
  }
  const grids = [];
  wb.eachSheet((sheet) => {
    const grid = [];
    sheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      const values = Array.isArray(row.values) ? row.values.slice(1) : [];
      grid[rowNumber - 1] = values.map((v) => (v && typeof v === 'object' && !(v instanceof Date) && v.result !== undefined ? v.result : v));
    });
    grids.push(Array.from(grid, (r) => r || []));
  });
  return grids;
};

// ─── Entry point ────────────────────────────────────────────────────────────

/**
 * @param {{ buffer: Buffer, fileName: string, receiptTypeName?: string }} input
 * @returns {Promise<{ format: string, rows: object[], ledgerName: string, period: object|null, skipped: number }>}
 */
export const readTallyFile = async ({ buffer, fileName = '', receiptTypeName = 'Receipt' }) => {
  const name = String(fileName || '').toLowerCase();
  if (!buffer || !buffer.length) throw new TallyFileError('This file is empty.');

  if (/\.xls$/.test(name)) {
    throw new TallyFileError('This is an older Excel file (.xls). Open it in Excel, save it as an Excel Workbook (.xlsx), and try again. Or export from Tally as XML.');
  }

  const isZip = buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (/\.xlsx$/.test(name) || isZip) {
    const grids = await workbookGrid(buffer);
    for (const grid of grids) {
      const got = readGrid(grid, receiptTypeName);
      if (got.rows.length) return { format: 'excel', skipped: 0, ...got };
    }
    throw new TallyFileError(NOTHING_FOUND);
  }

  const text = decodeBuffer(buffer);
  if (/\.xml$/.test(name) || /^\s*</.test(text)) {
    let doc;
    try {
      doc = parseXml(text);
    } catch (err) {
      if (err instanceof XmlError) throw new TallyFileError('This XML file looks damaged. Export it from Tally again and try once more.');
      throw err;
    }
    const vouchers = readVoucherXml(doc, receiptTypeName);
    if (vouchers.rows.length) return { format: 'xml-vouchers', rows: vouchers.rows, ledgerName: '', period: null, skipped: vouchers.skipped };
    const report = readReportXml(doc, receiptTypeName);
    if (report.length) return { format: 'xml-report', rows: report, ledgerName: '', period: null, skipped: 0 };
    throw new TallyFileError(NOTHING_FOUND);
  }

  if (/\.csv$/.test(name) || /\.txt$/.test(name)) {
    let grid;
    try {
      grid = parseCsv(text.replace(/^﻿/, ''), { relax_column_count: true, skip_empty_lines: false, bom: true });
    } catch {
      throw new TallyFileError('We could not read this CSV file. Export it from Tally again and try once more.');
    }
    const got = readGrid(grid, receiptTypeName);
    if (got.rows.length) return { format: 'csv', skipped: 0, ...got };
    throw new TallyFileError(NOTHING_FOUND);
  }

  throw new TallyFileError('Choose a file Tally exported: XML, Excel (.xlsx) or CSV.');
};
