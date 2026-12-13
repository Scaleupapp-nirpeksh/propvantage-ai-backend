// tests/unit/bankStatementRead.test.js
// Reading bank statements: the file kinds banks actually hand out, each bank's
// layout, dates and amounts as Indian banks write them, and the
// "which column is which" fallback. All statements are made up.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import ExcelJS from 'exceljs';
import { readStatementFile, PDF_NOTE } from '../../services/bankStatement/readFile.js';
import { readXls } from '../../services/bankStatement/xlsReader.js';
import { analyseStatement, parseDate, parseAmount, roleOf, accountLast4From } from '../../services/bankStatement/parseStatement.js';
import { referencesOf, nameSegmentsOf, maskNarration } from '../../services/bankStatement/narration.js';
import { makeXls } from './helpers/makeXls.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(here, 'fixtures', 'bankStatement', name));
const day = (d) => d.toISOString().slice(0, 10);
const read = async (buf, name, opts = {}) => analyseStatement((await readStatementFile(buf, name)).sheets, { fileName: name, ...opts });
const credits = (a) => a.transactions.filter((t) => t.credit > 0);

describe('dates and amounts the way Indian banks write them', () => {
  it.each([
    ['01/12/26', '2026-12-01'], ['01/12/2026', '2026-12-01'], ['1-12-2026', '2026-12-01'], ['01.12.2026', '2026-12-01'],
    ['01-Dec-2026', '2026-12-01'], ['1 Dec 2026', '2026-12-01'], ['01 December 2026', '2026-12-01'], ['1-Sept-2026', '2026-09-01'],
    ['Dec 01, 2026', '2026-12-01'], ['2026-12-01', '2026-12-01'], ['01/12/2026 10:42:11', '2026-12-01'],
  ])('%s', (text, want) => expect(day(parseDate(text))).toBe(want));

  it('reads Excel dates and day numbers, and refuses nonsense', () => {
    expect(day(parseDate(new Date(Date.UTC(2026, 11, 1))))).toBe('2026-12-01');
    expect(day(parseDate(46357))).toBe('2026-12-01');
    expect(parseDate('31/02/2026')).toBeNull();
    expect(parseDate('Opening Balance')).toBeNull();
    expect(parseDate('*****')).toBeNull();
  });

  it('reads amounts with Indian commas, Cr/Dr and brackets', () => {
    expect(parseAmount('5,00,000.00')).toEqual({ value: 500000, side: null });
    expect(parseAmount('₹ 1,23,456.50')).toEqual({ value: 123456.5, side: null });
    expect(parseAmount('500.00 Cr')).toEqual({ value: 500, side: 'credit' });
    expect(parseAmount('500.00 DR')).toEqual({ value: 500, side: 'debit' });
    expect(parseAmount('(250.00)').value).toBe(-250);
    expect(parseAmount('250.00-').value).toBe(-250);
    expect(parseAmount('-').value).toBeNull();
    expect(parseAmount('').value).toBeNull();
  });

  it('knows each bank’s column names', () => {
    expect(roleOf('Chq./Ref.No.')).toBe('reference');
    expect(roleOf('Value Dt')).toBe('valueDate');
    expect(roleOf('Value Dat')).toBe('valueDate');
    expect(roleOf('Withdrawal Amount (INR )')).toBe('debit');
    expect(roleOf('Deposit (Cr.)')).toBe('credit');
    expect(roleOf('Dr / Cr')).toBe('type');
    expect(roleOf('DR|CR')).toBe('type');
    expect(roleOf('CR')).toBe('credit');
    expect(roleOf('Transaction Remarks')).toBe('narration');
    expect(roleOf('Ref No./Cheque No.')).toBe('reference');
    expect(roleOf('Txn Posted Date')).toBe('date');
    expect(roleOf('Closing Balance')).toBe('balance');
  });

  it('keeps only the last 4 digits of the account number', () => {
    expect(accountLast4From([['Account No :50200012344821   Cust ID :99887766']])).toBe('4821');
    expect(accountLast4From([['Account Number', ':_00000032012347788']])).toBe('7788');
    expect(accountLast4From([['A/C No.', 'XXXXXXXX3345']])).toBe('3345');
    expect(accountLast4From([['Account Name', 'SKYLINE']])).toBeNull();
  });
});

describe('each bank’s statement', () => {
  it('HDFC Bank — "Delimited" download: only money in, value date, reference, account ending', async () => {
    const a = await read(fixture('hdfc-delimited.csv'), 'hdfc-delimited.csv');
    expect(a.bank.code).toBe('hdfc');
    expect(a.accountLast4).toBe('4821');
    expect(a.transactions).toHaveLength(6);
    const c = credits(a);
    expect(c.map((t) => t.credit)).toEqual([500000, 750000, 300000, 100000, 1234.5]);
    expect(day(c[2].date)).toBe('2026-12-05');
    expect(day(c[2].valueDate)).toBe('2026-12-06');
    expect(c[0].reference).toBe('ICICN52026120112345');
    expect(day(a.periodFrom)).toBe('2026-12-01');
    expect(day(a.periodTo)).toBe('2026-12-10');
  });

  it('State Bank of India — the ".xls" that is really tab-separated text, with a wrapped narration', async () => {
    const a = await read(fixture('sbi-statement.xls'), 'sbi-statement.xls');
    expect(a.bank.code).toBe('sbi');
    expect(a.accountLast4).toBe('7788');
    const c = credits(a);
    expect(c).toHaveLength(2);
    expect(c[1].narration).toMatch(/HDFCR52026120400012345- PRIYA NAIR$/);
    // A reference column holding words ("TRANSFER FROM 999...") is not taken as the reference.
    expect(referencesOf(c[0].narration, c[0].reference).primary).toBe('N123260012345678');
  });

  it('Axis Bank — the ".xls" that is really a web page', async () => {
    const a = await read(fixture('axis-statement.xls'), 'axis-statement.xls');
    expect(a.bank.code).toBe('axis');
    expect(a.accountLast4).toBe('5566');
    expect(credits(a).map((t) => t.credit)).toEqual([300000, 250000]);
    expect(a.transactions.find((t) => t.debit).narration).toBe('BY CLG/CHQ 000777/STEEL & CO');
  });

  it('Kotak — one amount column with Dr/Cr, and the opening balance line ignored', async () => {
    const a = await read(fixture('kotak-statement.csv'), 'kotak-statement.csv');
    expect(a.bank.code).toBe('kotak');
    expect(a.accountLast4).toBe('3345');
    expect(credits(a).map((t) => t.credit)).toEqual([500000, 750000]);
    expect(credits(a)[1].narration).toBe('IMPS 634511112222 PRIYA NAIR');
  });

  it('ICICI Bank — a genuine old-format Excel file (.xls)', async () => {
    const rows = [
      ['DETAILED STATEMENT'], ['Account Number', '012345678901 ( INR ) - SKYLINE DEVELOPERS'], [],
      ['S No.', 'Value Date', 'Transaction Date', 'Cheque Number', 'Transaction Remarks', 'Withdrawal Amount (INR )', 'Deposit Amount (INR )', 'Balance (INR )'],
      [1, new Date(Date.UTC(2026, 11, 1)), new Date(Date.UTC(2026, 11, 1)), null, 'NEFT-HDFCN52026120111111-ROHAN SHAH-B602-XXXX1234-HDFC0000001', 0, 500000, 1500000],
      [2, '02/12/2026', '02/12/2026', '654321', 'CLG/MOHAMMED RAFIQ SHAIKH/654321/BOM', null, 100000.5, 1600000.5],
      [3, '03/12/2026', '03/12/2026', null, 'BIL/ONL/000123/ELECTRICITY', 2500, null, 1598000.5],
    ];
    const a = await read(makeXls([{ name: 'OpTransactionHistory', rows }]), 'OpTransactionHistory.xls');
    expect(a.bank.code).toBe('icici');
    expect(a.accountLast4).toBe('8901');
    expect(credits(a).map((t) => [day(t.valueDate), t.credit, t.reference])).toEqual([
      ['2026-12-01', 500000, ''], ['2026-12-02', 100000.5, '654321'],
    ]);
  });

  it('reads a large .xls (regular sectors) and text split across continuation records', () => {
    const rows = [['Tran Date', 'CHQNO', 'PARTICULARS', 'DR', 'CR', 'BAL', 'SOL']];
    for (let i = 0; i < 400; i += 1) rows.push([`${String((i % 28) + 1).padStart(2, '0')}-12-2026`, null, `NEFT/UTIBN5202612${String(i).padStart(6, '0')}/PAYER NUMBER ${i} WITH A LONG NAME FOR TESTING/BANK`, null, 1000 + i, 5000, 1]);
    const buf = makeXls([{ name: 'Statement', rows }], { sstChunk: 300 });
    expect(buf.length).toBeGreaterThan(4096 * 4);
    const { sheets } = readXls(buf);
    expect(sheets[0].rows).toHaveLength(401);
    expect(sheets[0].rows[400][2]).toBe('NEFT/UTIBN5202612000399/PAYER NUMBER 399 WITH A LONG NAME FOR TESTING/BANK');
    expect(sheets[0].rows[400][4]).toBe(1399);
  });

  it('Yes Bank and IDFC First Bank — .xlsx downloads', async () => {
    const make = async (rows) => { const wb = new ExcelJS.Workbook(); wb.addWorksheet('Statement').addRows(rows); return Buffer.from(await wb.xlsx.writeBuffer()); };
    const yes = await read(await make([
      ['YES BANK LTD'], ['Account Number: 001234500009911'], [],
      ['Transaction Date', 'Value Date', 'Cheque No/Reference No', 'Description', 'Withdrawals', 'Deposits', 'Running Balance'],
      ['01/12/2026', '01/12/2026', 'YESBN52026120100001', 'NEFT CR PRIYA NAIR', '', '7,50,000.00', '9,50,000.00'],
    ]), 'statement.xlsx');
    expect(yes.bank.code).toBe('yes');
    expect(yes.accountLast4).toBe('9911');
    expect(credits(yes)[0].credit).toBe(750000);

    const idfc = await read(await make([
      ['Account Statement'], ['IFSC: IDFB0040101'],
      ['Transaction Date', 'Value Date', 'Particulars', 'Cheque No.', 'Debit', 'Credit', 'Balance'],
      ['01-Dec-2026', '02-Dec-2026', 'IMPS/634500002222/RAJESH K SHARMA/HDFC', '', '', '3,00,000.00', '6,00,000.00'],
    ]), 'acct.xlsx');
    expect(idfc.bank.code).toBe('idfc');
    expect(day(credits(idfc)[0].valueDate)).toBe('2026-12-02');
  });
});

describe('files that cannot be read', () => {
  it('refuses a PDF with plain words', async () => {
    await expect(readStatementFile(Buffer.from('%PDF-1.7 ...'), 'statement.pdf')).rejects.toThrow(PDF_NOTE);
    await expect(readStatementFile(Buffer.from('%PDF-1.4'), 'statement.xls')).rejects.toThrow(PDF_NOTE);
  });
  it('refuses a file over 10 MB, an empty file and other kinds', async () => {
    await expect(readStatementFile(Buffer.alloc(10 * 1024 * 1024 + 1, 65), 'big.csv')).rejects.toThrow(/too big/);
    await expect(readStatementFile(Buffer.alloc(0), 'empty.csv')).rejects.toThrow(/empty/);
    await expect(readStatementFile(Buffer.from('hello'), 'notes.docx')).rejects.toThrow(/Excel file \(XLS or XLSX\) or a CSV/);
  });
  it('says plainly when an .xls is damaged', async () => {
    const broken = makeXls([{ name: 'S', rows: [['a']] }]).subarray(0, 600);
    await expect(readStatementFile(broken, 'x.xls')).rejects.toThrow(/could not be read/);
  });
});

describe('"which column is which"', () => {
  it('asks when the columns are not recognised, suggesting what it can', async () => {
    const a = await read(fixture('other-bank.csv'), 'other-bank.csv');
    expect(a.needsMapping).toBe(true);
    expect(a.headers).toEqual(['Posted On', 'Remarks', 'Instrument', 'Paid Out', 'Paid In', 'Running Total']);
    expect(a.headerRow).toBe(2);
    expect(a.suggested).toMatchObject({ date: 0, narration: 1, credit: 4, debit: 3 });
    expect(a.sampleRows[0][1]).toBe('FROM ROHAN SHAH FOR B602');
  });

  it('reads with the person’s answer, and later by the remembered layout', async () => {
    const buf = fixture('other-bank.csv');
    const mapping = { headerRow: 2, columns: { date: 0, narration: 1, reference: 2, debit: 3, credit: 4 } };
    const a = await read(buf, 'other-bank.csv', { mapping });
    expect(a.needsMapping).toBe(false);
    expect(credits(a).map((t) => t.credit)).toEqual([500000, 750000]);
    expect(a.layoutName).toBe('Your chosen columns');

    const saved = [{ bankCode: 'other', signature: a.signature, columns: a.columns }];
    const again = await read(buf, 'other-bank.csv', { savedLayouts: saved });
    expect(again.needsMapping).toBe(false);
    expect(again.layoutName).toBe('Your saved columns');
  });

  it('refuses an answer that cannot work, in plain words', async () => {
    const buf = fixture('other-bank.csv');
    const bad = await read(buf, 'other-bank.csv', { mapping: { headerRow: 2, columns: { date: 0, narration: 1 } } });
    expect(bad.error).toMatch(/money-in column/);
    const amountOnly = await read(buf, 'other-bank.csv', { mapping: { headerRow: 2, columns: { date: 0, narration: 1, amount: 4 } } });
    expect(amountOnly.error).toMatch(/Cr \/ Dr column/);
  });
});

describe('narrations', () => {
  it('finds UTRs, IMPS/UPI references and cheque numbers', () => {
    expect(referencesOf('NEFT CR-ICIC0000123-R SHAH-HDFC BANK LTD-ICICN52026120112345').references).toContain('ICICN52026120112345');
    expect(referencesOf('IMPS-634512345678-PRIYA NAIR-SBIN-XXXXXXX9876').references).toContain('634512345678');
    expect(referencesOf('BY TRANSFER-RTGS UTR NO: HDFCR52026120400012345-PRIYA NAIR').primary).toBe('HDFCR52026120400012345');
    expect(referencesOf('CHQ DEP - MICR CLG - CHQ NO 123456').cheques).toContain('123456');
  });

  it('finds the payer’s name', () => {
    expect(nameSegmentsOf('NEFT CR-ICIC0000123-R SHAH-HDFC BANK LTD-ICICN52026120112345').payerName).toBe('R SHAH');
    expect(nameSegmentsOf('UPI/P2A/634512345678/ROHANSHAH/HDFC/B602').payerName).toBe('ROHANSHAH');
    expect(nameSegmentsOf('NEFT ICICN52026120155555 ROHAN SHAH').payerName).toBe('ROHAN SHAH');
    expect(nameSegmentsOf('NEFT/AXISN52026120100123/MR. R.K. SHARMA/HDFC BANK').segments).toContainEqual(['MR', 'R', 'K', 'SHARMA']);
  });

  it('cuts account and phone numbers to their last 4 digits, keeping references', () => {
    const kept = maskNarration('IMPS-634512345678-PRIYA NAIR-FROM 50200012344821-MOB 9820012345', ['634512345678']);
    expect(kept).toBe('IMPS-634512345678-PRIYA NAIR-FROM XXXXXXXXXX4821-MOB XXXXXX2345');
  });
});
