// File: services/tally/tallySheets.js
// The same entries as the Tally file, as a sheet an accountant can check
// before importing: CSV (one table) and Excel (entries, buyers and partners,
// what was left out, what to fix by hand in Tally).

import ExcelJS from 'exceljs';
import { tallyDateToIndian } from './tallyXml.js';

const STATE_WORDS = { new: 'New', changed: 'Changed since last sent', again: 'Sent before (sending again)' };

/** Text that a spreadsheet must not mistake for a formula. */
const safeText = (value) => {
  const s = String(value ?? '');
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
};

const rupees = (paise) => (paise ? Math.round(paise) / 100 : '');

/** One row per ledger line, grouped by voucher. */
export const entryRows = (vouchers = []) => {
  const rows = [];
  vouchers.forEach((entry) => {
    const v = entry.voucher;
    v.lines.forEach((line, index) => {
      rows.push({
        date: tallyDateToIndian(v.date),
        voucherType: v.voucherType,
        number: v.number,
        ledger: line.ledger,
        debit: line.dr ? rupees(line.dr) : '',
        credit: line.cr ? rupees(line.cr) : '',
        reference: index === 0 ? v.reference || '' : '',
        narration: index === 0 ? v.narration || '' : '',
        state: index === 0 ? STATE_WORDS[entry.state] || '' : '',
        remoteId: index === 0 ? v.remoteId : '',
      });
    });
  });
  return rows;
};

const ENTRY_COLUMNS = [
  ['date', 'Date'], ['voucherType', 'Voucher type'], ['number', 'Voucher no.'], ['ledger', 'Ledger'],
  ['debit', 'Debit (Rs)'], ['credit', 'Credit (Rs)'], ['reference', 'Reference (UTR / cheque)'],
  ['narration', 'Narration'], ['state', 'New or changed'], ['remoteId', 'PropVantage reference'],
];

const csvCell = (value) => {
  const s = typeof value === 'number' ? value.toFixed(2) : safeText(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** CSV of every voucher line (UTF-8 with a byte-order mark so Excel shows ₹ and Indian names). */
export const entriesCsv = (vouchers = []) => {
  const lines = [ENTRY_COLUMNS.map(([, title]) => csvCell(title)).join(',')];
  entryRows(vouchers).forEach((row) => {
    lines.push(ENTRY_COLUMNS.map(([key]) => csvCell(row[key])).join(','));
  });
  return `﻿${lines.join('\r\n')}\r\n`;
};

const styleHeader = (sheet) => {
  const header = sheet.getRow(1);
  header.font = { bold: true };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3F8' } };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
};

/**
 * Excel workbook of an export.
 * @param {object} exp { masters, vouchers, heldBack, attention, from, to }
 */
export const exportWorkbook = async (exp) => {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'PropVantage';

  const entries = wb.addWorksheet('Entries');
  entries.columns = ENTRY_COLUMNS.map(([key, header]) => ({
    key, header, width: { narration: 60, ledger: 36, remoteId: 34, state: 22, reference: 24 }[key] || 14,
  }));
  entryRows(exp.vouchers).forEach((row) => {
    entries.addRow(Object.fromEntries(ENTRY_COLUMNS.map(([key]) => [key, typeof row[key] === 'number' ? row[key] : safeText(row[key])])));
  });
  ['debit', 'credit'].forEach((key) => { entries.getColumn(key).numFmt = '#,##0.00'; });
  styleHeader(entries);

  const masters = wb.addWorksheet('Buyers and partners');
  masters.columns = [
    { key: 'name', header: 'Ledger name', width: 40 },
    { key: 'parent', header: 'Group', width: 18 },
    { key: 'mailingName', header: 'Mailing name', width: 28 },
    { key: 'address', header: 'Address', width: 50 },
    { key: 'pan', header: 'PAN', width: 14 },
    { key: 'gstin', header: 'GSTIN', width: 18 },
    { key: 'state', header: 'New or changed', width: 22 },
  ];
  (exp.masters || []).forEach((entry) => {
    const m = entry.master;
    masters.addRow({
      name: safeText(m.name),
      parent: safeText(m.parent),
      mailingName: safeText(m.mailingName),
      address: safeText((m.address || []).join(', ')),
      pan: m.pan || '',
      gstin: m.gstin || '',
      state: STATE_WORDS[entry.state] || '',
    });
  });
  styleHeader(masters);

  const left = wb.addWorksheet('Left out');
  left.columns = [
    { key: 'label', header: 'What', width: 44 },
    { key: 'date', header: 'Date', width: 12 },
    { key: 'amount', header: 'Amount (Rs)', width: 14 },
    { key: 'reason', header: 'Why it was left out', width: 80 },
  ];
  (exp.heldBack || []).forEach((h) => {
    left.addRow({ label: safeText(h.label), date: tallyDateToIndian(h.date), amount: h.amountPaise ? h.amountPaise / 100 : '', reason: safeText(h.reason) });
  });
  left.getColumn('amount').numFmt = '#,##0.00';
  styleHeader(left);

  const fix = wb.addWorksheet('Fix by hand in Tally');
  fix.columns = [
    { key: 'label', header: 'What', width: 44 },
    { key: 'sentOn', header: 'Sent to Tally on', width: 16 },
    { key: 'reason', header: 'What happened in PropVantage', width: 50 },
    { key: 'todo', header: 'What to do in Tally', width: 60 },
  ];
  (exp.attention || []).forEach((a) => {
    fix.addRow({
      label: safeText(a.label),
      sentOn: a.sentAt ? new Date(a.sentAt).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata' }) : '',
      reason: safeText(a.reason),
      todo: safeText(a.todo),
    });
  });
  styleHeader(fix);

  return Buffer.from(await wb.xlsx.writeBuffer());
};
