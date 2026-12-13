// tests/unit/tallyReader.test.js
// Reading files exported from Tally (XML both ways, Excel, CSV) and putting
// them next to PropVantage's payments. No database.
import ExcelJS from 'exceljs';
import {
  readTallyFile, readDate, readAmount, cleanParticulars, referenceFromNarration, TallyFileError,
} from '../../services/tally/tallyReader.js';
import { comparePayments, normLedger } from '../../services/tally/tallyCompare.js';
import { envelopeXml } from '../../services/tally/tallyXml.js';
import { decodeBuffer } from '../../services/tally/xmlRead.js';

// What Tally ERP 9 / Prime writes for Day Book -> Export -> XML (Data Interchange), trimmed.
const TALLY_DAYBOOK = `<ENVELOPE>
 <HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>
 <BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME></REQUESTDESC>
 <REQUESTDATA>
  <TALLYMESSAGE xmlns:UDF="TallyUDF">
   <VOUCHER REMOTEID="a1b2c3d4-0001" VCHTYPE="Receipt" ACTION="Create" OBJVIEW="Accounting Voucher View">
    <DATE>20241205</DATE><GUID>a1b2c3d4-0001</GUID>
    <NARRATION>Being amount recd. UTR HDFCR5202412&#4;</NARRATION>
    <VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><VOUCHERNUMBER>17</VOUCHERNUMBER>
    <PARTYLEDGERNAME>राहुल Shah - B-602 Skyline</PARTYLEDGERNAME>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>राहुल Shah - B-602 Skyline</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>250000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>HDFC Bank</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-250000.00</AMOUNT>
     <BANKALLOCATIONS.LIST><INSTRUMENTNUMBER>HDFCR52024120512345</INSTRUMENTNUMBER><AMOUNT>-250000.00</AMOUNT></BANKALLOCATIONS.LIST>
    </ALLLEDGERENTRIES.LIST>
   </VOUCHER>
  </TALLYMESSAGE>
  <TALLYMESSAGE xmlns:UDF="TallyUDF">
   <VOUCHER VCHTYPE="Sales" ACTION="Create"><DATE>20241204</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>X</LEDGERNAME><AMOUNT>-100.00</AMOUNT></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>100.00</AMOUNT></ALLLEDGERENTRIES.LIST>
   </VOUCHER>
  </TALLYMESSAGE>
  <TALLYMESSAGE xmlns:UDF="TallyUDF">
   <VOUCHER VCHTYPE="Receipt" ACTION="Create"><DATE>20241206</DATE><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><ISCANCELLED>Yes</ISCANCELLED>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Y</LEDGERNAME><AMOUNT>500.00</AMOUNT></ALLLEDGERENTRIES.LIST>
   </VOUCHER>
  </TALLYMESSAGE>
 </REQUESTDATA></IMPORTDATA></BODY>
</ENVELOPE>`;

const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

describe('small readers', () => {
  it('reads dates the way Tally and Indian accountants write them (day before month)', () => {
    expect(readDate('20241205')).toBe('2024-12-05');
    expect(readDate('5-Dec-2024')).toBe('2024-12-05');
    expect(readDate('05-Dec-24')).toBe('2024-12-05');
    expect(readDate('1-Apr-2024')).toBe('2024-04-01');
    expect(readDate('05/12/2024')).toBe('2024-12-05');
    expect(readDate('2024-12-05')).toBe('2024-12-05');
    expect(readDate(new Date(Date.UTC(2024, 11, 5)))).toBe('2024-12-05');
    expect(readDate(45631)).toBe('2024-12-05'); // Excel day number
    expect(readDate('31-02-2024')).toBeNull();
    expect(readDate('hello')).toBeNull();
  });

  it('reads amounts with Indian grouping, Dr/Cr marks and brackets', () => {
    expect(readAmount('1,23,456.50')).toBe(12345650);
    expect(readAmount('50000.00 Dr')).toBe(5000000);
    expect(readAmount('(500.00)')).toBe(50000);
    expect(readAmount('₹ 1,000')).toBe(100000);
    expect(readAmount(-250000)).toBe(25000000);
    expect(readAmount('')).toBe(0);
  });

  it('cleans "To" / "By" and Dr / Cr off a ledger name, and finds a UTR in a narration', () => {
    expect(cleanParticulars('By Rohan Shah - B-602 Skyline Dr')).toBe('Rohan Shah - B-602 Skyline');
    expect(cleanParticulars('To  HDFC Bank')).toBe('HDFC Bank');
    expect(referenceFromNarration('Being amount recd. UTR: HDFCR5202412 thanks')).toBe('HDFCR5202412');
    expect(referenceFromNarration('Chq No. 004512 dt 3/12')).toBe('004512');
    expect(referenceFromNarration('nothing here')).toBe('');
  });
});

describe('reading Tally XML', () => {
  it('reads a UTF-16 Day Book export with Tally\'s stray control characters', async () => {
    const file = await readTallyFile({ buffer: utf16(TALLY_DAYBOOK), fileName: 'DayBook.xml' });
    expect(file.format).toBe('xml-vouchers');
    expect(file.skipped).toBe(1); // the cancelled receipt
    const receipt = file.rows.find((r) => r.isReceipt);
    expect(receipt).toMatchObject({
      date: '2024-12-05', party: 'राहुल Shah - B-602 Skyline', amountPaise: 25000000,
      reference: 'HDFCR52024120512345', number: '17', remoteId: 'a1b2c3d4-0001',
    });
    expect(file.rows.filter((r) => r.isReceipt)).toHaveLength(1);
    expect(file.rows.find((r) => r.voucherType === 'Sales').isReceipt).toBe(false);
  });

  it('reads UTF-8 and UTF-16 big-endian the same', () => {
    const be = Buffer.from(Buffer.from(TALLY_DAYBOOK, 'utf16le')).swap16();
    expect(decodeBuffer(Buffer.concat([Buffer.from([0xfe, 0xff]), be]))).toBe(TALLY_DAYBOOK);
    expect(decodeBuffer(Buffer.from(`﻿${TALLY_DAYBOOK}`, 'utf8'))).toBe(TALLY_DAYBOOK);
  });

  it('reads back the file PropVantage itself makes, with its references', async () => {
    const xml = envelopeXml('vouchers', [{
      remoteId: 'PV-RCPT-abc', voucherType: 'Bank Receipt', action: 'Create', date: '20241205', number: 'TXN1',
      reference: 'UTR1', party: 'A & B', narration: 'n',
      lines: [{ ledger: 'A & B', cr: 100, isParty: true }, { ledger: 'Bank', dr: 100 }],
    }]);
    const file = await readTallyFile({ buffer: Buffer.from(xml), fileName: 'x.xml', receiptTypeName: 'Bank Receipt' });
    expect(file.rows[0]).toMatchObject({ remoteId: 'PV-RCPT-abc', party: 'A & B', amountPaise: 100, isReceipt: true, reference: 'UTR1' });
  });

  it('reads a report-style XML export (Ledger Vouchers as displayed)', async () => {
    const xml = `<ENVELOPE>
      <DSPVCHDATE>5-Dec-2024</DSPVCHDATE><DSPVCHLEDACCOUNT>By Rohan Shah - B-602 Skyline</DSPVCHLEDACCOUNT>
      <DSPVCHTYPE>Rcpt</DSPVCHTYPE><DSPVCHDRAMT>-250000.00</DSPVCHDRAMT><DSPVCHCRAMT></DSPVCHCRAMT>
      <DSPVCHDATE>6-Dec-2024</DSPVCHDATE><DSPVCHLEDACCOUNT>To Office Rent</DSPVCHLEDACCOUNT>
      <DSPVCHTYPE>Pymt</DSPVCHTYPE><DSPVCHDRAMT></DSPVCHDRAMT><DSPVCHCRAMT>20000.00</DSPVCHCRAMT>
    </ENVELOPE>`;
    const file = await readTallyFile({ buffer: Buffer.from(xml), fileName: 'ledger.xml' });
    expect(file.format).toBe('xml-report');
    expect(file.rows).toEqual([
      expect.objectContaining({ date: '2024-12-05', party: 'Rohan Shah - B-602 Skyline', amountPaise: 25000000, isReceipt: true }),
      expect.objectContaining({ date: '2024-12-06', party: 'Office Rent', amountPaise: 2000000, isReceipt: false }),
    ]);
  });

  it('says plainly when a file has no entries, is damaged, or is an old .xls', async () => {
    await expect(readTallyFile({ buffer: Buffer.from('<ENVELOPE></ENVELOPE>'), fileName: 'a.xml' }))
      .rejects.toThrow(/could not find any entries/);
    await expect(readTallyFile({ buffer: Buffer.from('<ENVELOPE><A></ENVELOPE'), fileName: 'a.xml' }))
      .rejects.toThrow(TallyFileError);
    await expect(readTallyFile({ buffer: Buffer.from('xx'), fileName: 'a.xls' })).rejects.toThrow(/\.xlsx/);
    await expect(readTallyFile({ buffer: Buffer.from('PK\u0003\u0004junk'), fileName: 'a.xlsx' })).rejects.toThrow(/could not open this Excel/);
    await expect(readTallyFile({ buffer: Buffer.alloc(0), fileName: 'a.xml' })).rejects.toThrow(/empty/);
  });
});

describe('reading Tally Excel and CSV exports', () => {
  it('reads a ledger exported to Excel, with the ledger name and period from the top lines', async () => {
    const wb = new ExcelJS.Workbook();
    const sh = wb.addWorksheet('Ledger');
    sh.addRow(['Skyline Developers Pvt Ltd']);
    sh.addRow(['Thane']);
    sh.addRow(['Rohan Shah - B-602 Skyline']);
    sh.addRow(['Ledger Account']);
    sh.addRow(['1-Apr-2024 to 31-Mar-2025']);
    sh.addRow([]);
    sh.addRow(['Date', 'Particulars', 'Vch Type', 'Vch No.', 'Debit', 'Credit']);
    sh.addRow(['', 'Opening Balance', '', '', '', '']);
    sh.addRow([new Date(Date.UTC(2024, 11, 4)), 'To Sales - Flats', 'Sales', '12', 1285795.88, null]);
    sh.addRow([new Date(Date.UTC(2024, 11, 5)), 'By HDFC Bank', 'Receipt', '17', null, '2,50,000.00']);
    sh.addRow(['', 'UTR HDFCR52024120512345', '', '', '', '']);
    sh.addRow(['', 'Closing Balance', '', '', '', '1035795.88']);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    const file = await readTallyFile({ buffer, fileName: 'Rohan.xlsx' });
    expect(file.format).toBe('excel');
    expect(file.ledgerName).toBe('Rohan Shah - B-602 Skyline');
    expect(file.period).toEqual({ from: '2024-04-01', to: '2025-03-31' });
    expect(file.rows).toHaveLength(2);
    expect(file.rows[1]).toMatchObject({ date: '2024-12-05', party: 'HDFC Bank', amountPaise: 25000000, isReceipt: true, reference: 'HDFCR52024120512345' });
  });

  it('reads a Day Book saved as CSV', async () => {
    const csv = '﻿Date,Particulars,Vch Type,Vch No.,Debit Amount,Credit Amount\r\n05-12-2024,Rohan Shah - B-602 Skyline,Receipt,17,"2,50,000.00",\r\n06-12-2024,Office Rent,Payment,3,,20000\r\n';
    const file = await readTallyFile({ buffer: Buffer.from(csv, 'utf8'), fileName: 'daybook.csv' });
    expect(file.format).toBe('csv');
    expect(file.rows.map((r) => [r.date, r.party, r.amountPaise, r.isReceipt])).toEqual([
      ['2024-12-05', 'Rohan Shah - B-602 Skyline', 25000000, true],
      ['2024-12-06', 'Office Rent', 2000000, false],
    ]);
  });
});

describe('comparing with PropVantage', () => {
  const ROHAN = { saleId: 's1', name: 'Rohan Shah - B-602 Skyline' };
  const ASHA = { saleId: 's2', name: 'Asha Rao - A-101 Skyline' };
  const ledgerToBooking = new Map([[normLedger(ROHAN.name), ROHAN], [normLedger(ASHA.name), ASHA]]);
  const pv = (over) => ({ buyerName: 'x', ledgerName: null, reference: '', remoteId: '', number: '', ...over });

  it('pairs by PropVantage reference, by UTR, and by buyer + amount, and says what differs', () => {
    const pvPayments = [
      pv({ id: 'p1', saleId: 's1', ledgerName: ROHAN.name, amountPaise: 25000000, date: '2024-12-05', remoteId: 'PV-RCPT-p1' }),
      pv({ id: 'p2', saleId: 's1', ledgerName: ROHAN.name, amountPaise: 10000000, date: '2024-12-10', reference: 'CHQ004512' }),
      pv({ id: 'p3', saleId: 's2', ledgerName: ASHA.name, amountPaise: 5000000, date: '2024-12-11' }),
      pv({ id: 'p4', saleId: 's2', ledgerName: ASHA.name, amountPaise: 7500000, date: '2024-12-12', reference: 'UTR777' }),
    ];
    const tallyRows = [
      { date: '2024-12-05', party: ROHAN.name, amountPaise: 25000000, reference: '', remoteId: 'PV-RCPT-p1', narration: '' },
      { date: '2024-12-10', party: ROHAN.name, amountPaise: 1000000, reference: 'chq-004512', remoteId: '', narration: '' }, // typed 1,00,000 as 10,000
      { date: '2024-12-14', party: 'asha rao - a-101 skyline', amountPaise: 5000000, reference: '', remoteId: '', narration: '' }, // 3 days later
      { date: '2024-12-15', party: 'Suspense A/c', amountPaise: 99900, reference: '', remoteId: '', narration: '' },
    ];
    const r = comparePayments({ pvPayments, tallyRows, ledgerToBooking });
    expect(r.summary).toMatchObject({ matched: 1, amountDiffers: 1, dateDiffers: 1, onlyInPropVantage: 1, onlyInTally: 1 });
    expect(r.headline).toBe('3 differences found across 3 buyers.');

    const rohan = r.buyers.find((b) => b.saleId === 's1');
    expect(rohan.items[0]).toMatchObject({ status: 'amount_differs' });
    expect(rohan.items[0].words).toBe('Payment (CHQ004512) on 10 Dec 2024: PropVantage has ₹1,00,000, Tally has ₹10,000.');
    expect(rohan.differencePaise).toBe(9000000);

    const asha = r.buyers.find((b) => b.saleId === 's2');
    expect(asha.items.map((i) => i.status)).toEqual(['only_pv', 'date_differs']);
    expect(asha.items[0].words).toBe('₹75,000 received on 12 Dec 2024 (UTR777) is in PropVantage but not in Tally.');
    expect(asha.items[1].words).toBe('₹50,000 is in both, but dated 11 Dec 2024 in PropVantage and 14 Dec 2024 in Tally.');

    const unknown = r.buyers.find((b) => !b.saleId);
    expect(unknown.name).toBe('Suspense A/c');
    expect(unknown.items[0].words).toBe('₹999 on 15 Dec 2024 is in Tally (Suspense A/c) but not in PropVantage.');
  });

  it('pairs by PropVantage receipt number written in the Tally narration', () => {
    const r = comparePayments({
      pvPayments: [pv({ id: 'p1', saleId: 's1', amountPaise: 100, date: '2024-12-01', number: 'TXN1733390000000ABCDEF' })],
      tallyRows: [{ date: '2024-12-01', party: 'Someone', amountPaise: 100, narration: 'PropVantage receipt TXN1733390000000ABCDEF.' }],
      ledgerToBooking,
    });
    expect(r.summary.matched).toBe(1);
  });

  it('uses the file\'s own ledger as the buyer when the file is one buyer\'s ledger', () => {
    const r = comparePayments({
      pvPayments: [pv({ id: 'p1', saleId: 's1', amountPaise: 100, date: '2024-12-01' })],
      tallyRows: [{ date: '2024-12-03', party: 'HDFC Bank', amountPaise: 100 }],
      ledgerToBooking,
      fileLedgerName: 'Rohan Shah - B-602 Skyline',
    });
    expect(r.summary).toMatchObject({ dateDiffers: 1, onlyInTally: 0, onlyInPropVantage: 0 });
  });

  it('never pairs a buyer it does not know unless exactly one payment fits that day and amount', () => {
    const two = [pv({ id: 'a', saleId: 's1', amountPaise: 100, date: '2024-12-01' }), pv({ id: 'b', saleId: 's2', amountPaise: 100, date: '2024-12-01' })];
    const r = comparePayments({ pvPayments: two, tallyRows: [{ date: '2024-12-01', party: '??', amountPaise: 100 }], ledgerToBooking });
    expect(r.summary).toMatchObject({ matched: 0, onlyInTally: 1, onlyInPropVantage: 2 });
  });

  it('says when everything matches', () => {
    const r = comparePayments({
      pvPayments: [pv({ id: 'a', saleId: 's1', amountPaise: 100, date: '2024-12-01' })],
      tallyRows: [{ date: '2024-12-01', party: ROHAN.name, amountPaise: 100 }],
      ledgerToBooking,
    });
    expect(r.headline).toBe('Everything matches: 1 payment are the same in PropVantage and Tally.');
  });
});
