// tests/unit/tallyXml.test.js
// The Tally import file, built from fixture records: well-formed, escaped,
// pure ASCII, amounts with 2 decimals, YYYYMMDD dates, Tally's debit/credit
// signs (ISDEEMEDPOSITIVE), and every voucher balancing. No database.
import {
  toPaise, formatAmount, tallyDate, xmlEscape, envelopeXml, voucherImbalance, rupeesText, cleanName,
} from '../../services/tally/tallyXml.js';
import {
  normaliseSettings, settingsProblems, buyerLedgerBaseName, uniqueName, buyerMaster, partnerMaster,
  saleVoucher, receiptVoucher, commissionFromInvoice, commissionFromRecord, commissionPaymentVoucher,
  fingerprintOf, voucherIsSound, addressLines, bankLedgerFor,
} from '../../services/tally/tallyEntries.js';
import { parseXml, findAll, childText, childrenNamed, XmlError } from '../../services/tally/xmlRead.js';

const SETTINGS = normaliseSettings({
  salesLedger: 'Sales - Flats & Shops',
  cgstLedger: 'Output CGST @ 9%',
  sgstLedger: 'Output SGST <State>',
  igstLedger: 'Output IGST',
  bankLedger: 'HDFC Bank "RERA" A/c',
  cashLedger: 'Cash',
  commissionExpenseLedger: "Brokerage & Commission",
  tdsLedger: 'TDS Payable 194H',
  commissionGstLedger: 'Input GST on brokerage',
  include: { buyers: true, sales: true, receipts: true, commission: true },
  billWise: true,
  bankDetails: true,
});

const BOOKING = {
  saleId: '64a000000000000000000001',
  buyerName: "राहुल D'Souza",
  unitLabel: 'B-602',
  projectName: 'Skyline & Sons <Phase 1>',
  projectId: '64a0000000000000000000aa',
  bookingDate: new Date('2024-12-02T05:00:00Z'),
  address: 'Flat 12, Shanti Niwas, ठाणे पश्चिम, Thane 400601',
  pan: 'abcde1234f',
};

const INVOICE = {
  _id: '64a000000000000000000101',
  invoiceNumber: 'INV-2024-25-000012',
  type: 'booking_invoice',
  project: '64a0000000000000000000aa',
  invoiceDate: new Date('2024-12-03T19:00:00Z'), // 4 Dec in India
  financialSummary: {
    subtotal: 1234567.5,
    discountAmount: 10000,
    taxableAmount: 1224567.5,
    totalGstAmount: 61228.375,
    cgstAmount: 30614.1875, // stored halves with more than 2 decimals
    sgstAmount: 30614.1875,
    igstAmount: 0,
    totalAmount: 1285795.875,
  },
};

const PAYMENT = {
  _id: '64a000000000000000000201',
  project: '64a0000000000000000000aa',
  amount: 250000,
  paymentDate: new Date('2024-12-05T10:00:00Z'),
  paymentMethod: 'bank_transfer',
  paymentMethodDetails: { referenceNumber: 'HDFCR52024120512345', bankName: 'HDFC Bank' },
  transactionNumber: 'TXN1733390000000ABCDEF',
};

const CP_BILL = {
  _id: '64a000000000000000000301',
  invoiceNumber: 'CP-INV-2024-25-0007',
  baseAmount: 100000,
  gstAmount: 18000,
  tdsAmount: 5123.45, // as stored; NOT 5% of the base
  netPayable: 112876.55,
  decidedAt: new Date('2024-12-06T06:00:00Z'),
};

const build = () => {
  const party = buyerLedgerBaseName(BOOKING);
  const partner = 'Sai Realty & Associates';
  return {
    party,
    partner,
    masters: [
      buyerMaster(BOOKING, party, SETTINGS),
      partnerMaster({ key: 'cp-1', firmName: partner, pan: 'PQRSX9876K', gstin: '27PQRSX9876K1Z5', address: 'Office 4, Link Road, Mumbai' }, partner, SETTINGS),
    ],
    vouchers: [
      saleVoucher(INVOICE, BOOKING, party, SETTINGS).entry,
      receiptVoucher(PAYMENT, BOOKING, party, SETTINGS).entry,
      commissionFromInvoice(CP_BILL, { partnerName: partner, bookingWords: 'B-602 (राहुल)' }, partner, SETTINGS).entry,
      commissionPaymentVoucher({
        key: 'inv-64a000000000000000000301-1', number: 'CP-INV-2024-25-0007-P1', amount: 112876.55,
        paidOn: new Date('2024-12-10T06:00:00Z'), method: 'bank_transfer', reference: 'UTR998877', billName: 'CP-INV-2024-25-0007',
        partnerName: partner,
      }, partner, SETTINGS).entry,
    ],
  };
};

// A second, much simpler check written here, independent of xmlRead.js: every
// tag opened is closed in the right order, and no bare & or < is left in text.
const tagsBalance = (xml) => {
  const body = xml.replace(/^<\?xml[^>]*\?>/, '');
  const stack = [];
  for (const [, close, name, selfClose] of body.matchAll(/<(\/?)([A-Za-z_][\w.:-]*)(?:\s+[^<>]*?)?(\/?)>/g)) {
    if (selfClose) continue;
    if (!close) stack.push(name);
    else if (stack.pop() !== name) return false;
  }
  const text = body.replace(/<[^<>]*>/g, '');
  return stack.length === 0 && !text.includes('<') && !/&(?!(amp|lt|gt|quot|apos|#\d+);)/.test(text);
};

const fileOf = (part, entries) =>
  envelopeXml(part, entries.map((e) => (part === 'masters' ? { ...e.master, action: 'Create' } : { ...e.voucher, action: 'Create' })));

describe('money and dates', () => {
  it('rounds stored rupees to paise, half away from zero, without float drift', () => {
    expect(toPaise(617.285)).toBe(61729);
    expect(toPaise(1.005)).toBe(101);
    expect(toPaise(-0.5)).toBe(-50);
    expect(toPaise('1234.5')).toBe(123450);
    expect(toPaise(null)).toBe(0);
  });

  it('writes amounts with exactly two decimals and a minus for debits', () => {
    expect(formatAmount(123456789)).toBe('1234567.89');
    expect(formatAmount(-5)).toBe('-0.05');
    expect(formatAmount(100)).toBe('1.00');
    expect(formatAmount(0)).toBe('0.00');
    expect(rupeesText(12345650)).toBe('₹1,23,456.50');
  });

  it('writes dates as YYYYMMDD in India time', () => {
    expect(tallyDate(new Date('2024-03-31T20:00:00Z'))).toBe('20240401'); // already 1 April in India
    expect(tallyDate('2024-12-03T05:00:00Z')).toBe('20241203');
    expect(tallyDate(null)).toBeNull();
  });
});

describe('escaping', () => {
  it('escapes &, <, >, both quotes, and writes every non-ASCII character as a reference', () => {
    expect(xmlEscape(`A & B <C> "D" 'E'`)).toBe('A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;');
    expect(xmlEscape('राहुल')).toBe('&#2352;&#2366;&#2361;&#2369;&#2354;');
    expect(xmlEscape('₹ 500')).toBe('&#8377; 500');
    expect(xmlEscape('ગુજરાતી')).toMatch(/^(&#\d+;)+$/);
  });

  it('drops characters XML does not allow and keeps line breaks as references', () => {
    expect(xmlEscape('a\u0004b\u0000c')).toBe('abc');
    expect(xmlEscape('line1\r\nline2')).toBe('line1&#13;&#10;line2');
  });

  it('keeps names on one line and short', () => {
    expect(cleanName('  Rohan \n  Shah\t ')).toBe('Rohan Shah');
    expect(cleanName('x'.repeat(200)).length).toBe(99);
  });
});

describe('the import file built from fixture records', () => {
  const { masters, vouchers, party } = build();
  const mastersXml = fileOf('masters', masters);
  const vouchersXml = fileOf('vouchers', vouchers);

  it('is well-formed XML (our strict reader and a separate simple check agree)', () => {
    for (const xml of [mastersXml, vouchersXml]) {
      expect(() => parseXml(xml, { strict: true })).not.toThrow();
      expect(tagsBalance(xml)).toBe(true);
    }
    // The simple check is not a pushover either.
    expect(tagsBalance('<A><B></A></B>')).toBe(false);
    expect(tagsBalance('<A>Tom & Jerry</A>')).toBe(false);
    expect(tagsBalance('<A><B/></A>')).toBe(true);
  });

  it('is pure ASCII, so Tally reads it the same whatever encoding it assumes', () => {
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(mastersXml)).toBe(true);
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(vouchersXml)).toBe(true);
  });

  it('has Tally\'s envelope: ENVELOPE / HEADER / BODY / IMPORTDATA / REQUESTDESC / REQUESTDATA / TALLYMESSAGE', () => {
    const doc = parseXml(vouchersXml, { strict: true });
    const env = doc.children[0];
    expect(env.name).toBe('ENVELOPE');
    expect(childText(childrenNamed(env, 'HEADER')[0], 'TALLYREQUEST')).toBe('Import Data');
    const importData = findAll(env, 'IMPORTDATA')[0];
    expect(childText(findAll(importData, 'REQUESTDESC')[0], 'REPORTNAME')).toBe('Vouchers');
    expect(findAll(importData, 'TALLYMESSAGE')).toHaveLength(4);
    expect(findAll(parseXml(mastersXml), 'REPORTNAME')[0].text).toBe('All Masters');
  });

  it('brings special and Indian characters back exactly when read', () => {
    const doc = parseXml(mastersXml, { strict: true });
    const ledger = findAll(doc, 'LEDGER')[0];
    expect(ledger.attrs.NAME).toBe(party);
    expect(party).toBe("राहुल D'Souza - B-602 Skyline & Sons <Phase 1>");
    expect(childText(childrenNamed(ledger, 'NAME.LIST')[0], 'NAME')).toBe(party);
    expect(childText(ledger, 'PARENT')).toBe('Sundry Debtors');
    expect(childText(ledger, 'INCOMETAXNUMBER')).toBe('ABCDE1234F');
    expect(findAll(ledger, 'ADDRESS').map((a) => a.text).join(' ')).toContain('ठाणे पश्चिम');
    const vdoc = parseXml(vouchersXml, { strict: true });
    expect(findAll(vdoc, 'LEDGERNAME').map((l) => l.text)).toEqual(expect.arrayContaining([
      'Sales - Flats & Shops', 'Output SGST <State>', 'HDFC Bank "RERA" A/c', 'Brokerage & Commission',
    ]));
  });

  it('writes every amount with two decimals and every date as YYYYMMDD', () => {
    const doc = parseXml(vouchersXml, { strict: true });
    const amounts = findAll(doc, 'AMOUNT').map((a) => a.text);
    expect(amounts.length).toBeGreaterThan(10);
    amounts.forEach((a) => expect(a).toMatch(/^-?\d+\.\d{2}$/));
    findAll(doc, 'DATE').forEach((d) => expect(d.text).toMatch(/^\d{8}$/));
    expect(childText(findAll(doc, 'VOUCHER')[0], 'DATE')).toBe('20241204');
  });

  it('follows Tally\'s sign rule: debit = negative amount + ISDEEMEDPOSITIVE Yes; credit = positive + No', () => {
    const doc = parseXml(vouchersXml, { strict: true });
    const entries = findAll(doc, 'ALLLEDGERENTRIES.LIST');
    entries.forEach((e) => {
      const amount = Number(childText(e, 'AMOUNT'));
      const deemed = childText(e, 'ISDEEMEDPOSITIVE');
      if (amount < 0) expect(deemed).toBe('Yes');
      else expect(deemed).toBe('No');
      // Bill-wise lines carry the same sign as their ledger line.
      childrenNamed(e, 'BILLALLOCATIONS.LIST').forEach((b) => expect(Number(childText(b, 'AMOUNT'))).toBe(amount));
    });
    const sale = findAll(doc, 'VOUCHER')[0];
    const lines = childrenNamed(sale, 'ALLLEDGERENTRIES.LIST');
    expect(childText(lines[0], 'LEDGERNAME')).toBe(party);
    expect(childText(lines[0], 'ISDEEMEDPOSITIVE')).toBe('Yes'); // buyer is debited
    expect(childText(lines[1], 'ISDEEMEDPOSITIVE')).toBe('No'); // sales credited
    const receipt = findAll(doc, 'VOUCHER')[1];
    const rl = childrenNamed(receipt, 'ALLLEDGERENTRIES.LIST');
    expect(childText(rl[0], 'ISDEEMEDPOSITIVE')).toBe('No'); // buyer credited
    expect(childText(rl[0], 'AMOUNT')).toBe('250000.00');
    expect(childText(rl[1], 'ISDEEMEDPOSITIVE')).toBe('Yes'); // bank debited
    expect(childText(rl[1], 'AMOUNT')).toBe('-250000.00');
  });

  it('balances every voucher to the paisa', () => {
    const doc = parseXml(vouchersXml, { strict: true });
    findAll(doc, 'VOUCHER').forEach((v) => {
      const sum = childrenNamed(v, 'ALLLEDGERENTRIES.LIST').reduce((s, e) => s + toPaise(childText(e, 'AMOUNT')), 0);
      expect(sum).toBe(0);
    });
    vouchers.forEach((e) => {
      expect(voucherImbalance(e.voucher)).toBe(0);
      expect(voucherIsSound(e.voucher)).toBe(true);
    });
  });

  it('carries a REMOTEID that stays the same for the same record, and the UTR as reference', () => {
    const doc = parseXml(vouchersXml, { strict: true });
    const [sale, receipt] = findAll(doc, 'VOUCHER');
    expect(sale.attrs.REMOTEID).toBe('PV-SALE-64a000000000000000000101');
    expect(receipt.attrs.REMOTEID).toBe('PV-RCPT-64a000000000000000000201');
    expect(receipt.attrs.VCHTYPE).toBe('Receipt');
    expect(childText(receipt, 'REFERENCE')).toBe('HDFCR52024120512345');
    const bank = findAll(receipt, 'BANKALLOCATIONS.LIST')[0];
    expect(childText(bank, 'INSTRUMENTNUMBER')).toBe('HDFCR52024120512345');
    expect(childText(bank, 'TRANSACTIONTYPE')).toBe('e-Fund Transfer');
    expect(build().vouchers[1].voucher.remoteId).toBe(vouchers[1].voucher.remoteId);
  });
});

describe('GST and TDS are taken as stored, never worked out', () => {
  it('posts the stored CGST and SGST, rounded so they add up to the stored GST total', () => {
    const { entry } = saleVoucher(INVOICE, BOOKING, 'Buyer', SETTINGS);
    const by = Object.fromEntries(entry.voucher.lines.map((l) => [l.ledger, l]));
    expect(by['Output CGST @ 9%'].cr + by['Output SGST <State>'].cr).toBe(toPaise(61228.375));
    expect(Math.abs(by['Output CGST @ 9%'].cr - 3061419)).toBeLessThanOrEqual(1);
    expect(by['Output IGST']).toBeUndefined(); // no IGST stored, no IGST line
    expect(by.Buyer.dr).toBe(toPaise(1285795.875));
    expect(by['Sales - Flats & Shops'].cr).toBe(toPaise(1285795.875) - toPaise(61228.375));
  });

  it('uses IGST when that is what the invoice stores', () => {
    const inv = { ...INVOICE, financialSummary: { subtotal: 100000, discountAmount: 0, totalGstAmount: 5000, cgstAmount: 0, sgstAmount: 0, igstAmount: 5000, totalAmount: 105000 } };
    const { entry } = saleVoucher(inv, BOOKING, 'Buyer', SETTINGS);
    expect(entry.voucher.lines.map((l) => [l.ledger, l.cr || -l.dr])).toEqual([
      ['Buyer', -10500000], ['Sales - Flats & Shops', 10000000], ['Output IGST', 500000],
    ]);
  });

  it('leaves an invoice out (with a reason) when GST is stored as one figure with no split', () => {
    const inv = { ...INVOICE, financialSummary: { subtotal: 100000, totalGstAmount: 5000, totalAmount: 105000 } };
    const result = saleVoucher(inv, BOOKING, 'Buyer', SETTINGS);
    expect(result.entry).toBeUndefined();
    expect(result.heldBack.reason).toMatch(/not split into CGST, SGST and IGST/);
  });

  it('leaves out an invoice whose own figures do not add up', () => {
    const inv = { ...INVOICE, financialSummary: { subtotal: 100000, discountAmount: 0, totalGstAmount: 5000, cgstAmount: 2500, sgstAmount: 2500, totalAmount: 110000 } };
    expect(saleVoucher(inv, BOOKING, 'Buyer', SETTINGS).heldBack.reason).toMatch(/does not add up/);
  });

  it('puts a paisa difference on the Round off ledger when the company has one, never on a tax line', () => {
    const s = normaliseSettings({ ...SETTINGS, roundOffLedger: 'Rounded Off' });
    const inv = { ...INVOICE, financialSummary: { subtotal: 1000.01, discountAmount: 0, totalGstAmount: 50, cgstAmount: 25, sgstAmount: 25, totalAmount: 1050 } };
    const { entry } = saleVoucher(inv, BOOKING, 'Buyer', s);
    const by = Object.fromEntries(entry.voucher.lines.map((l) => [l.ledger, l]));
    expect(by['Sales - Flats & Shops'].cr).toBe(100001);
    expect(by['Rounded Off'].dr).toBe(1);
    expect(by['Output CGST @ 9%'].cr).toBe(2500);
    expect(voucherImbalance(entry.voucher)).toBe(0);
  });

  it('posts TDS exactly as the commission stores it', () => {
    const { entry } = commissionFromInvoice(CP_BILL, { partnerName: 'P' }, 'P', SETTINGS);
    const by = Object.fromEntries(entry.voucher.lines.map((l) => [l.ledger, l]));
    expect(by['TDS Payable 194H'].cr).toBe(512345);
    expect(by['Brokerage & Commission'].dr).toBe(10000000);
    expect(by['Input GST on brokerage'].dr).toBe(1800000);
    expect(by.P.cr).toBe(11287655);
    expect(voucherImbalance(entry.voucher)).toBe(0);

    const rec = commissionFromRecord({ _id: '64a000000000000000000401', grossAmount: 50000, tdsAmount: 2500, netAmount: 47500 },
      { partnerName: 'P', date: new Date('2024-12-02') }, 'P', SETTINGS).entry;
    expect(rec.voucher.lines.map((l) => [l.ledger, l.dr || -l.cr])).toEqual([
      ['Brokerage & Commission', 5000000], ['P', -4750000], ['TDS Payable 194H', -250000],
    ]);
  });

  it('refuses a commission whose TDS has nowhere to go', () => {
    const s = normaliseSettings({ ...SETTINGS, tdsLedger: '' });
    expect(commissionFromInvoice(CP_BILL, { partnerName: 'P' }, 'P', s).heldBack.reason).toMatch(/TDS ledger/);
  });
});

describe('receipts and banks', () => {
  it('uses the project\'s own bank ledger when one is chosen, and the cash ledger for cash', () => {
    const s = normaliseSettings({ ...SETTINGS, projectBankLedgers: [{ project: '64a0000000000000000000aa', ledger: 'ICICI RERA Skyline' }] });
    expect(bankLedgerFor(s, '64a0000000000000000000aa', 'cheque')).toBe('ICICI RERA Skyline');
    expect(bankLedgerFor(s, '64a0000000000000000000bb', 'cheque')).toBe('HDFC Bank "RERA" A/c');
    expect(bankLedgerFor(s, '64a0000000000000000000aa', 'cash')).toBe('Cash');
    const noCash = normaliseSettings({ ...SETTINGS, cashLedger: '' });
    expect(receiptVoucher({ ...PAYMENT, paymentMethod: 'cash' }, BOOKING, 'B', noCash).heldBack.reason).toMatch(/Cash ledger/);
  });

  it('marks a receipt "On Account" for bill-by-bill buyers and leaves bills off when that is switched off', () => {
    const on = receiptVoucher(PAYMENT, BOOKING, 'B', SETTINGS).entry.voucher.lines[0];
    expect(on.bill).toEqual({ type: 'On Account' });
    const off = receiptVoucher(PAYMENT, BOOKING, 'B', normaliseSettings({ ...SETTINGS, billWise: false })).entry.voucher.lines[0];
    expect(off.bill).toBeNull();
  });

  it('sees a change of amount or date as a change, but not a reworded narration', () => {
    const a = receiptVoucher(PAYMENT, BOOKING, 'B', SETTINGS).entry;
    const b = receiptVoucher({ ...PAYMENT, amount: 250001 }, BOOKING, 'B', SETTINGS).entry;
    const c = receiptVoucher(PAYMENT, { ...BOOKING, buyerName: 'Someone else' }, 'B', SETTINGS).entry;
    expect(fingerprintOf(a)).not.toBe(fingerprintOf(b));
    expect(fingerprintOf(a)).toBe(fingerprintOf(c));
  });
});

describe('names and settings', () => {
  it('makes ledger names unique without caring about case', () => {
    const taken = new Set(['rohan shah - b-602 skyline']);
    expect(uniqueName('Rohan Shah - B-602 Skyline', taken)).toBe('Rohan Shah - B-602 Skyline (2)');
    expect(uniqueName('Asha Rao - A-101 Skyline', taken)).toBe('Asha Rao - A-101 Skyline');
  });

  it('splits an address into Tally address lines', () => {
    expect(addressLines('Flat 12, Shanti Niwas, Ghodbunder Road, Thane West, Thane, Maharashtra 400601'))
      .toEqual(['Flat 12, Shanti Niwas, Ghodbunder Road, Thane West, Thane', 'Maharashtra 400601']);
    expect(addressLines('')).toEqual([]);
  });

  it('keeps PAN and GSTIN only when they look right', () => {
    expect(buyerMaster({ ...BOOKING, pan: 'NOT-A-PAN' }, 'X', SETTINGS).master.pan).toBe('');
    expect(partnerMaster({ key: 'k', firmName: 'F', gstin: 'bad' }, 'F', SETTINGS).master.gstin).toBe('');
  });

  it('says plainly what is missing before a file can be made', () => {
    expect(settingsProblems(normaliseSettings({}))).toEqual([
      'Fill in your sales ledger name.',
      'Fill in the bank ledger that buyer payments go into.',
    ]);
    expect(settingsProblems(SETTINGS)).toEqual([]);
    expect(normaliseSettings({ voucherTypes: { receipt: '  Bank Receipt ' }, bookingVoucher: 'journal' }).voucherTypes)
      .toEqual({ sales: 'Sales', journal: 'Journal', receipt: 'Bank Receipt', payment: 'Payment' });
  });
});

describe('the strict reader really catches broken XML', () => {
  it.each([
    ['an unescaped &', '<A>Tom & Jerry</A>'],
    ['an unescaped <', '<A>1 < 2</A>'],
    ['a wrong closing tag', '<A><B></A></B>'],
    ['an unclosed tag', '<A><B></B>'],
    ['a quote clash in an attribute', '<A NAME="x"y"></A>'],
    ['a control character reference', '<A>&#4;</A>'],
  ])('refuses %s', (_, xml) => {
    expect(() => parseXml(xml, { strict: true })).toThrow(XmlError);
  });
});
