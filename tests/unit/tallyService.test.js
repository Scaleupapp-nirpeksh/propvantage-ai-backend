// tests/unit/tallyService.test.js
// Tally by files, end to end on an in-memory database (never the live one):
// names saved once -> plan -> make the file -> only new or changed next time
// -> "send these again" -> sent-then-cancelled items to fix by hand ->
// compare a Tally file -> permission checks on every route.
import { jest } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import mongoose from 'mongoose';
import ExcelJS from 'exceljs';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.JWT_SECRET = 'tally-unit-test-secret';

const { encrypt } = await import('../../utils/encryption.js');
const { default: TallySentItem } = await import('../../models/tallySentItemModel.js');
const { default: TallyExport } = await import('../../models/tallyExportModel.js');
const { default: TallySettings } = await import('../../models/tallySettingsModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Sale } = await import('../../models/salesModel.js');
const { default: Unit } = await import('../../models/unitModel.js');
const { default: Tower } = await import('../../models/towerModel.js');
const { default: Project } = await import('../../models/projectModel.js');
const { default: Invoice } = await import('../../models/invoiceModel.js');
const { default: PaymentPlan } = await import('../../models/paymentPlanModel.js');
const { default: PaymentTransaction } = await import('../../models/paymentTransactionModel.js');
const { default: CommissionRecord } = await import('../../models/commissionRecordModel.js');
const { default: ChannelPartner } = await import('../../models/channelPartnerModel.js');
const { default: User } = await import('../../models/userModel.js');
const { default: Role } = await import('../../models/roleModel.js');
const { default: ProjectAssignment } = await import('../../models/projectAssignmentModel.js');
const { DEFAULT_ROLES } = await import('../../data/defaultRoles.js');
const { PERMISSIONS, ALL_PERMISSIONS } = await import('../../config/permissions.js');
const svc = await import('../../services/tally/tallyService.js');
const { parseXml, findAll, childText, childrenNamed } = await import('../../services/tally/xmlRead.js');
const { toPaise } = await import('../../services/tally/tallyXml.js');
const { default: tallyRoutes } = await import('../../routes/tallyRoutes.js');
const { errorHandler } = await import('../../middleware/errorMiddleware.js');

jest.setTimeout(120000);
// The shared unit config allows 10 s per test; on a busy machine the database
// steps here can take longer, so every test in this file gets a minute.
const it = (name, fn) => globalThis.it(name, fn, 60000);

let mongod;
const oid = () => new mongoose.Types.ObjectId();
const ORG = oid();
const OTHER_ORG = oid();
const USER = { _id: oid(), firstName: 'Meena', lastName: 'Accounts' };
const IST = (day, time = '12:00') => new Date(`${day}T${time}:00+05:30`);

const ids = {};

const SETTINGS = {
  salesLedger: 'Sales - Flats',
  cgstLedger: 'Output CGST',
  sgstLedger: 'Output SGST',
  igstLedger: 'Output IGST',
  bankLedger: 'HDFC Bank',
  commissionExpenseLedger: 'Brokerage',
  tdsLedger: 'TDS 194H',
  include: { buyers: true, sales: true, receipts: true, commission: true },
};

const seed = async () => {
  ids.p1 = oid(); ids.p2 = oid(); ids.tower = oid(); ids.u1 = oid(); ids.u2 = oid();
  ids.l1 = oid(); ids.l2 = oid(); ids.s1 = oid(); ids.s2 = oid();
  ids.plan1 = oid(); ids.plan2 = oid(); ids.planNoSale = oid();
  ids.inv1 = oid(); ids.t1 = oid(); ids.t2 = oid(); ids.t3 = oid(); ids.t4 = oid();
  ids.cp = oid(); ids.rec = oid();

  await Project.collection.insertMany([
    { _id: ids.p1, organization: ORG, name: 'Skyline' },
    { _id: ids.p2, organization: ORG, name: 'Harbour' },
    { _id: oid(), organization: OTHER_ORG, name: 'Not ours' },
  ]);
  await Tower.collection.insertOne({ _id: ids.tower, project: ids.p1, organization: ORG, towerName: 'Tower B', towerCode: 'B' });
  await Unit.collection.insertMany([
    { _id: ids.u1, organization: ORG, project: ids.p1, tower: ids.tower, unitNumber: '602' },
    { _id: ids.u2, organization: ORG, project: ids.p2, unitNumber: '101' },
  ]);
  await Lead.collection.insertMany([
    { _id: ids.l1, organization: ORG, firstName: 'Rohan', lastName: 'Shah', address: 'Flat 12, Shanti Niwas, Thane 400601', kyc: { pan: encrypt('ABCDE1234F') } },
    { _id: ids.l2, organization: ORG, firstName: 'Asha', lastName: 'Rao' },
  ]);
  await Sale.collection.insertMany([
    { _id: ids.s1, organization: ORG, project: ids.p1, unit: ids.u1, lead: ids.l1, status: 'Booked', bookingDate: IST('2024-12-02'), salePrice: 1200000 },
    { _id: ids.s2, organization: ORG, project: ids.p2, unit: ids.u2, lead: ids.l2, status: 'Booked', bookingDate: IST('2024-12-03'), salePrice: 900000 },
  ]);
  await PaymentPlan.collection.insertMany([
    { _id: ids.plan1, organization: ORG, project: ids.p1, sale: ids.s1, customer: ids.l1 },
    { _id: ids.plan2, organization: ORG, project: ids.p2, sale: ids.s2, customer: ids.l2 },
    { _id: ids.planNoSale, organization: ORG, project: ids.p1, customer: ids.l1 },
  ]);
  await Invoice.collection.insertOne({
    _id: ids.inv1, organization: ORG, sale: ids.s1, project: ids.p1, unit: ids.u1, customer: ids.l1,
    invoiceNumber: 'INV-2024-25-000001', type: 'booking_invoice', status: 'generated', invoiceDate: IST('2024-12-04'),
    financialSummary: { subtotal: 1000000, discountAmount: 0, taxableAmount: 1000000, totalGstAmount: 50000, cgstAmount: 25000, sgstAmount: 25000, igstAmount: 0, totalAmount: 1050000 },
  });
  const txn = (over) => ({
    organization: ORG, recordedBy: USER._id, status: 'completed', originalAmount: over.amount, ...over,
  });
  await PaymentTransaction.collection.insertMany([
    txn({ _id: ids.t1, project: ids.p1, paymentPlan: ids.plan1, customer: ids.l1, transactionNumber: 'TXN-1', amount: 250000, paymentDate: IST('2024-12-05'), paymentMethod: 'bank_transfer', paymentMethodDetails: { referenceNumber: 'UTR111' } }),
    txn({ _id: ids.t2, project: ids.p1, paymentPlan: ids.plan1, customer: ids.l1, transactionNumber: 'TXN-2', amount: 50000, paymentDate: IST('2024-12-06'), paymentMethod: 'cash' }),
    txn({ _id: ids.t3, project: ids.p1, paymentPlan: ids.planNoSale, customer: ids.l1, transactionNumber: 'TXN-3', amount: 1000, paymentDate: IST('2024-12-06'), paymentMethod: 'cheque' }),
    txn({ _id: ids.t4, project: ids.p2, paymentPlan: ids.plan2, customer: ids.l2, transactionNumber: 'TXN-4', amount: 100000, paymentDate: IST('2024-12-07'), paymentMethod: 'cheque', paymentMethodDetails: { chequeNumber: '004512' } }),
    txn({ _id: oid(), project: ids.p1, paymentPlan: ids.plan1, customer: ids.l1, transactionNumber: 'TXN-OLD', amount: 7, paymentDate: IST('2024-10-01'), paymentMethod: 'cheque' }),
    txn({ _id: oid(), project: ids.p1, paymentPlan: ids.plan1, customer: ids.l1, transactionNumber: 'TXN-PEND', amount: 9, paymentDate: IST('2024-12-05'), paymentMethod: 'cheque', status: 'pending' }),
    txn({ _id: oid(), organization: OTHER_ORG, project: ids.p1, paymentPlan: ids.plan1, customer: ids.l1, transactionNumber: 'TXN-OTHER', amount: 11, paymentDate: IST('2024-12-05'), paymentMethod: 'cheque' }),
  ]);
  await ChannelPartner.collection.insertOne({ _id: ids.cp, organization: ORG, firmName: 'Sai Realty & Co', pan: 'PQRSX9876K', status: 'active' });
  await CommissionRecord.collection.insertOne({
    _id: ids.rec, organization: ORG, sale: ids.s1, channelPartner: ids.cp, grossAmount: 50000, tdsAmount: 2500, netAmount: 47500, status: 'partially_paid',
    payouts: [], payments: [{ amount: 20000, paidOn: IST('2024-12-08'), method: 'bank_transfer', reference: 'UTR555', invoice: null }],
    createdAt: IST('2024-12-02'),
  });
};

// The in-memory database can be slow to start on a busy machine: give it room.
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([TallySentItem.init(), TallySettings.init()]);
}, 180000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
}, 60000);

beforeEach(async () => {
  await Promise.all(mongoose.connection.modelNames().map((name) => mongoose.model(name).collection.deleteMany({})));
  await seed();
  await svc.saveSettings(ORG, SETTINGS, USER._id);
});

const DEC = { from: '2024-12-01', to: '2024-12-31' };
const make = (over = {}) => svc.makeExport({ organization: ORG, user: USER, ...DEC, ...over });
const plan = (over = {}) => svc.planExport({ organization: ORG, ...DEC, ...over });
const strictDoc = (buffer) => parseXml(buffer.toString('ascii'), { strict: true });

describe('your Tally names', () => {
  it('starts with plain-worded gaps, then remembers the names once saved', async () => {
    await TallySettings.deleteMany({});
    const before = await svc.getSettings(ORG);
    expect(before.problems).toContain('Fill in your sales ledger name.');
    expect(before.guide.warning).toMatch(/backup/i);
    expect(before.guide.steps.map((s) => s.title)).toContain('Bring in buyers first');

    const saved = await svc.saveSettings(ORG, {
      ...SETTINGS, rogue: 'x', projectBankLedgers: [{ project: String(ids.p1), ledger: 'ICICI RERA Skyline' }, { project: String(oid()), ledger: 'Ghost' }],
    }, USER._id);
    expect(saved.problems).toEqual([]);
    expect(saved.settings.rogue).toBeUndefined();
    expect(saved.settings.projectBankLedgers).toEqual([{ project: String(ids.p1), ledger: 'ICICI RERA Skyline' }]);
    expect((await svc.getSettings(ORG)).settings.salesLedger).toBe('Sales - Flats');
  });
});

describe('planning and making a file', () => {
  it('plans buyers, invoices, receipts and commission for the period, and says what was left out and why', async () => {
    const p = await plan();
    expect(p.problems).toEqual([]);
    expect(p.counts.buyers).toMatchObject({ total: 2, new: 2 });
    expect(p.counts.partners).toMatchObject({ total: 1, new: 1 });
    expect(p.counts.sales).toMatchObject({ total: 1, amountPaise: 105000000 });
    expect(p.counts.receipts).toMatchObject({ total: 2, amountPaise: 35000000 });
    expect(p.counts.commission).toMatchObject({ total: 1, amountPaise: 4750000 });
    expect(p.counts.commissionPayments).toMatchObject({ total: 1, amountPaise: 2000000 });
    const reasons = p.heldBack.map((h) => h.reason);
    expect(reasons).toEqual(expect.arrayContaining([
      expect.stringMatching(/cash payment and your Cash ledger name is not filled in/),
      expect.stringMatching(/not linked to a booking/),
    ]));
    expect(p.masters.map((m) => m.master.name).sort()).toEqual(['Asha Rao - 101 Harbour', 'Rohan Shah - B-602 Skyline', 'Sai Realty & Co']);
  });

  it('makes the file, keeps it, and marks everything "sent to Tally" with the date', async () => {
    const exp = await make();
    expect(exp.status).toBe('made');
    expect(exp.masters).toHaveLength(3);
    expect(exp.vouchers).toHaveLength(5);

    const masters = await svc.exportFile(exp, 'masters');
    expect(masters.fileName).toBe('tally-2024-12-01-to-2024-12-31-1-buyers.xml');
    const mdoc = strictDoc(masters.buffer);
    const rohan = findAll(mdoc, 'LEDGER').find((l) => l.attrs.NAME === 'Rohan Shah - B-602 Skyline');
    expect(childText(rohan, 'INCOMETAXNUMBER')).toBe('ABCDE1234F'); // PAN read back from its locked form
    expect(childText(rohan, 'PARENT')).toBe('Sundry Debtors');
    expect(childText(findAll(mdoc, 'LEDGER').find((l) => l.attrs.NAME === 'Sai Realty & Co'), 'PARENT')).toBe('Sundry Creditors');

    const vouchers = await svc.exportFile(exp, 'vouchers');
    const vdoc = strictDoc(vouchers.buffer);
    const all = findAll(vdoc, 'VOUCHER');
    // In date order: commission on the booking day (2 Dec), invoice 4 Dec, receipts 5 and 7 Dec, commission paid 8 Dec.
    expect(all.map((v) => v.attrs.VCHTYPE)).toEqual(['Journal', 'Sales', 'Receipt', 'Receipt', 'Payment']);
    all.forEach((v) => {
      expect(childrenNamed(v, 'ALLLEDGERENTRIES.LIST').reduce((s, e) => s + toPaise(childText(e, 'AMOUNT')), 0)).toBe(0);
      expect(v.attrs.ACTION).toBe('Create');
    });
    const commission = all[0];
    expect(childrenNamed(commission, 'ALLLEDGERENTRIES.LIST').map((e) => [childText(e, 'LEDGERNAME'), childText(e, 'AMOUNT')])).toEqual([
      ['Brokerage', '-50000.00'], ['Sai Realty & Co', '47500.00'], ['TDS 194H', '2500.00'],
    ]);

    const excel = await svc.exportFile(exp, 'excel');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(excel.buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Entries', 'Buyers and partners', 'Left out', 'Fix by hand in Tally']);
    expect(wb.getWorksheet('Left out').rowCount).toBe(3); // header + 2 left out
    const csv = (await svc.exportFile(exp, 'csv')).buffer.toString('utf8');
    expect(csv.split('\r\n')[0]).toContain('Debit (Rs)');
    expect(csv).toContain('UTR111');

    const sent = await svc.sentStatus(ORG, 'receipt', [String(ids.t1), String(ids.t4), String(ids.t2)]);
    expect(sent.map((s) => s.key).sort()).toEqual([String(ids.t1), String(ids.t4)].sort());
    expect(sent[0].firstSentAt).toBeInstanceOf(Date);
    expect(await TallySentItem.countDocuments({ organization: ORG })).toBe(8);
  });

  it('includes only new or changed items next time, and sends a changed one as an alteration', async () => {
    await make();
    const again = await plan();
    expect(again.counts.vouchers).toBe(0);
    expect(again.counts.masters).toBe(0);
    expect(again.counts.alreadySent).toBe(8);
    await expect(make()).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/already been sent/) });

    await PaymentTransaction.collection.updateOne({ _id: ids.t1 }, { $set: { amount: 260000 } });
    const newPayment = oid();
    await PaymentTransaction.collection.insertOne({
      _id: newPayment, organization: ORG, project: ids.p1, paymentPlan: ids.plan1, customer: ids.l1, transactionNumber: 'TXN-5',
      amount: 5000, originalAmount: 5000, paymentDate: IST('2024-12-20'), paymentMethod: 'online_payment', status: 'cleared', recordedBy: USER._id,
    });
    const next = await plan();
    expect(next.counts.receipts).toMatchObject({ total: 2, new: 1, changed: 1 });
    expect(next.counts.masters).toBe(0); // Rohan's ledger was sent already and has not changed

    const exp = await make();
    const doc = strictDoc((await svc.exportFile(exp, 'vouchers')).buffer);
    const byId = Object.fromEntries(findAll(doc, 'VOUCHER').map((v) => [v.attrs.REMOTEID, v]));
    expect(byId[`PV-RCPT-${ids.t1}`].attrs.ACTION).toBe('Alter');
    expect(byId[`PV-RCPT-${newPayment}`].attrs.ACTION).toBe('Create');
    await expect(svc.exportFile(exp, 'masters')).rejects.toMatchObject({ statusCode: 404 });
    const log = await TallySentItem.findOne({ organization: ORG, kind: 'receipt', key: String(ids.t1) }).lean();
    expect(log.timesSent).toBe(2);
  });

  it('keeps a buyer\'s ledger name for good once sent, even if the buyer is renamed', async () => {
    await make();
    await Lead.collection.updateOne({ _id: ids.l1 }, { $set: { firstName: 'Rohit' } });
    await PaymentTransaction.collection.updateOne({ _id: ids.t1 }, { $set: { amount: 1 } });
    const p = await plan();
    const receipt = p.vouchers.find((v) => v.key === String(ids.t1));
    expect(receipt.voucher.party).toBe('Rohan Shah - B-602 Skyline');
  });

  it('sends everything again when asked, and says so', async () => {
    await make();
    const p = await plan({ everything: true });
    expect(p.counts.vouchers).toBe(5);
    expect(p.vouchers.every((v) => v.state === 'again')).toBe(true);
  });

  it('puts a file back when it was never imported, so its entries come again', async () => {
    const first = await make();
    await PaymentTransaction.collection.updateOne({ _id: ids.t1 }, { $set: { amount: 260000 } });
    const second = await make();
    expect(second.vouchers).toHaveLength(1);

    const back = await svc.takeBack({ organization: ORG, exportId: second._id, user: USER });
    expect(back.restored).toBe(1);
    const p = await plan();
    expect(p.counts.receipts).toMatchObject({ total: 1, changed: 1 });

    await svc.takeBack({ organization: ORG, exportId: first._id, user: USER });
    expect((await plan()).counts.vouchers).toBe(5);
    await expect(svc.takeBack({ organization: ORG, exportId: first._id, user: USER })).rejects.toMatchObject({ statusCode: 409 });
    await expect(svc.takeBack({ organization: OTHER_ORG, exportId: second._id, user: USER })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('lists what was sent and later bounced or cancelled, to fix by hand in Tally, until marked done', async () => {
    await make();
    await PaymentTransaction.collection.updateOne({ _id: ids.t4 }, { $set: { status: 'bounced' } });
    await Invoice.collection.updateOne({ _id: ids.inv1 }, { $set: { status: 'cancelled' } });
    const list = await svc.listAttention(ORG);
    expect(list.map((a) => a.reason).sort()).toEqual([
      'This invoice was cancelled in PropVantage after it was sent.',
      'This payment bounced in PropVantage after it was sent.',
    ]);
    expect(list.find((a) => a.kind === 'receipt').todo).toMatch(/Cancel the receipt Payment TXN-4 .*₹1,00,000, 07-12-2024/);
    const p = await plan();
    expect(p.counts.attention).toBe(2);
    await svc.markAttentionDone(ORG, list[0].id, USER._id);
    expect(await svc.listAttention(ORG)).toHaveLength(1);
    await expect(svc.markAttentionDone(OTHER_ORG, list[1].id, USER._id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('keeps to the projects a person may open', async () => {
    const p = await plan({ accessibleProjectIds: [String(ids.p2)] });
    expect(p.masters.map((m) => m.master.name)).toEqual(['Asha Rao - 101 Harbour']);
    expect(p.vouchers.map((v) => v.kind)).toEqual(['receipt']);
    await expect(plan({ project: String(ids.p1), accessibleProjectIds: [String(ids.p2)] })).rejects.toMatchObject({ statusCode: 403 });
    const none = await plan({ accessibleProjectIds: [] });
    expect(none.counts.vouchers + none.counts.masters).toBe(0);
  });

  it('never marks the same entries twice when two people make a file at the same moment', async () => {
    const results = await Promise.allSettled([make(), make()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected').reason;
    expect([400, 409]).toContain(refused.statusCode);
    expect(await TallyExport.countDocuments({ organization: ORG })).toBe(1);
    expect(await TallySentItem.countDocuments({ organization: ORG })).toBe(8);
  });

  it('refuses bad periods in plain words', async () => {
    await expect(plan({ from: '2024-12-31', to: '2024-12-01' })).rejects.toThrow('The start date must be on or before the end date.');
    await expect(plan({ from: 'yesterday', to: '2024-12-01' })).rejects.toThrow('Choose a start date and an end date.');
    await expect(plan({ from: '2022-01-01', to: '2024-12-01' })).rejects.toThrow('Choose at most one year at a time.');
  });
});

describe('comparing a file exported from Tally', () => {
  it('reads Tally\'s own export and tells, per buyer, what differs', async () => {
    const exp = await make();
    let xml = (await svc.exportFile(exp, 'vouchers')).buffer.toString('ascii');
    // In Tally: Rohan's receipt typed as 2,05,000; Asha's receipt never imported; one extra receipt.
    xml = xml.replace('<AMOUNT>250000.00</AMOUNT>', '<AMOUNT>205000.00</AMOUNT>').replace('<AMOUNT>-250000.00</AMOUNT>', '<AMOUNT>-205000.00</AMOUNT>');
    xml = xml.replace(/<TALLYMESSAGE xmlns:UDF="TallyUDF">\s*<VOUCHER REMOTEID="PV-RCPT-[^"]+" VCHTYPE="Receipt" ACTION="Create" OBJVIEW="Accounting Voucher View">\s*<DATE>20241207<\/DATE>[\s\S]*?<\/TALLYMESSAGE>\n/, '');
    xml = xml.replace('</REQUESTDATA>', `<TALLYMESSAGE><VOUCHER VCHTYPE="Receipt"><DATE>20241209</DATE><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><PARTYLEDGERNAME>Rohan Shah - B-602 Skyline</PARTYLEDGERNAME>
      <ALLLEDGERENTRIES.LIST><LEDGERNAME>Rohan Shah - B-602 Skyline</LEDGERNAME><AMOUNT>15000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
      <ALLLEDGERENTRIES.LIST><LEDGERNAME>HDFC Bank</LEDGERNAME><AMOUNT>-15000.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE></REQUESTDATA>`);

    const r = await svc.compareWithTally({ organization: ORG, buffer: Buffer.from(xml, 'utf16le'), fileName: 'DayBook.xml', ...DEC });
    expect(r.file).toMatchObject({ format: 'xml-vouchers', receipts: 2 });
    expect(r.summary).toMatchObject({ amountDiffers: 1, onlyInPropVantage: 3, onlyInTally: 1 });
    expect(r.buyers.find((b) => b.name === 'Not linked to a booking').items[0].words)
      .toBe('₹1,000 received on 6 Dec 2024 is in PropVantage but not in Tally.');
    const rohan = r.buyers.find((b) => b.saleId === String(ids.s1));
    expect(rohan.items.map((i) => i.words)).toEqual(expect.arrayContaining([
      'Payment (UTR111) on 5 Dec 2024: PropVantage has ₹2,50,000, Tally has ₹2,05,000.',
      '₹50,000 received on 6 Dec 2024 is in PropVantage but not in Tally.', // the cash payment that was left out
      '₹15,000 on 9 Dec 2024 is in Tally but not in PropVantage.',
    ]));
    const asha = r.buyers.find((b) => b.saleId === String(ids.s2));
    expect(asha.items[0].words).toBe('₹1,00,000 received on 7 Dec 2024 (004512) is in PropVantage but not in Tally.');
  });

  it('compares only one buyer when the file is that buyer\'s ledger', async () => {
    await make();
    const wb = new ExcelJS.Workbook();
    const sh = wb.addWorksheet('L');
    sh.addRow(['Asha Rao - 101 Harbour']);
    sh.addRow(['Ledger Account']);
    sh.addRow(['1-Dec-2024 to 31-Dec-2024']);
    sh.addRow(['Date', 'Particulars', 'Vch Type', 'Vch No.', 'Debit', 'Credit']);
    sh.addRow([new Date(Date.UTC(2024, 11, 7)), 'By HDFC Bank', 'Receipt', '9', null, 100000]);
    const r = await svc.compareWithTally({ organization: ORG, buffer: Buffer.from(await wb.xlsx.writeBuffer()), fileName: 'Asha.xlsx' });
    expect(r.period).toEqual({ from: '2024-12-01', to: '2024-12-31' });
    expect(r.scopeWords).toMatch(/Asha Rao - 101 Harbour only/);
    expect(r.summary).toMatchObject({ matched: 1, onlyInPropVantage: 0, onlyInTally: 0 });
    expect(r.headline).toMatch(/^Everything matches/);
  });
});

// ─── Routes: permission on every route ──────────────────────────────────────

describe('routes', () => {
  let app;
  const tokens = {};

  const makeUser = async (name, role, projects = []) => {
    const roleId = oid();
    await Role.collection.insertOne({ _id: roleId, organization: ORG, ...role });
    const userId = oid();
    await User.collection.insertOne({ _id: userId, organization: ORG, firstName: name, lastName: 'T', email: `${name}@x.in`, roleRef: roleId, isActive: true });
    for (const project of projects) {
      await ProjectAssignment.collection.insertOne({ organization: ORG, user: userId, project, assignedBy: userId, createdAt: new Date() });
    }
    tokens[name] = jwt.sign({ userId: String(userId) }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '10m' });
  };

  beforeEach(async () => {
    app = express();
    app.use(express.json());
    app.use('/api/tally', tallyRoutes);
    app.use(errorHandler);
    const role = (name) => DEFAULT_ROLES.find((r) => r.name === name);
    await makeUser('owner', { name: 'Organization Owner', slug: 'organization-owner', level: 0, isOwnerRole: true, permissions: ALL_PERMISSIONS });
    await makeUser('finance', { ...role('Finance Head'), isOwnerRole: false }, [ids.p1, ids.p2]);
    await makeUser('sales', { ...role('Sales Executive'), isOwnerRole: false }, [ids.p1, ids.p2]);
  });

  const as = (who) => ({ Authorization: `Bearer ${tokens[who]}` });

  it('gives the permission to the owner, Finance Head and Finance Manager by default, and checks it on every route', async () => {
    expect(PERMISSIONS.TALLY.USE).toBe('accounting:tally');
    expect(ALL_PERMISSIONS).toContain('accounting:tally');
    const holders = DEFAULT_ROLES.filter((r) => r.permissions.includes('accounting:tally')).map((r) => r.name);
    expect(holders).toEqual(['Organization Owner', 'Business Head', 'Finance Head', 'Finance Manager']);

    const routes = [
      ['get', '/api/tally/settings'], ['put', '/api/tally/settings'], ['post', '/api/tally/preview'], ['post', '/api/tally/exports'],
      ['get', '/api/tally/exports'], ['get', `/api/tally/exports/${oid()}`], ['get', `/api/tally/exports/${oid()}/file?part=vouchers`],
      ['post', `/api/tally/exports/${oid()}/send-again`], ['get', '/api/tally/attention'], ['post', `/api/tally/attention/${oid()}/done`],
      ['get', '/api/tally/sent?kind=receipt&keys=a'], ['post', '/api/tally/compare'],
    ];
    for (const [method, path] of routes) {
      const anon = await request(app)[method](path);
      expect(anon.status).toBe(401);
      const refused = await request(app)[method](path).set(as('sales'));
      expect(refused.status).toBe(403);
      expect(refused.body.message).toMatch(/do not have permission/);
    }
  });

  it('lets finance preview, make, download, and compare', async () => {
    const settings = await request(app).get('/api/tally/settings').set(as('finance'));
    expect(settings.status).toBe(200);
    expect(settings.body.data.projects.map((p) => p.name)).toEqual(['Harbour', 'Skyline']);

    const preview = await request(app).post('/api/tally/preview').set(as('finance')).send(DEC);
    expect(preview.status).toBe(200);
    expect(preview.body.data.counts.vouchers).toBe(5);
    expect(preview.body.data.items[0]).toEqual(expect.objectContaining({ kind: expect.any(String), label: expect.any(String), state: 'new' }));

    const made = await request(app).post('/api/tally/exports').set(as('finance')).send(DEC);
    expect(made.status).toBe(201);
    expect(made.body.data.files).toEqual({ masters: true, vouchers: true });

    const file = await request(app).get(`/api/tally/exports/${made.body.data.id}/file?part=vouchers`).set(as('finance'));
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toMatch(/application\/xml/);
    expect(file.headers['content-disposition']).toContain('tally-2024-12-01-to-2024-12-31-2-entries.xml');

    const history = await request(app).get('/api/tally/exports').set(as('finance'));
    expect(history.body.data).toHaveLength(1);
    expect(history.body.data[0]).toMatchObject({ from: '2024-12-01', createdByName: 'finance T', status: 'made' });

    const nothing = await request(app).post('/api/tally/exports').set(as('finance')).send(DEC);
    expect(nothing.status).toBe(400);
    expect(nothing.body.message).toMatch(/already been sent/);

    const compared = await request(app).post('/api/tally/compare').set(as('finance'))
      .attach('file', Buffer.from(file.text || file.body), 'entries.xml');
    expect(compared.status).toBe(200);
    expect(compared.body.data.summary.onlyInTally).toBe(0);

    const wrong = await request(app).post('/api/tally/compare').set(as('finance')).attach('file', Buffer.from('x'), 'photo.jpg');
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toMatch(/XML, Excel \(.xlsx\) or CSV/);
    const missing = await request(app).post('/api/tally/compare').set(as('finance'));
    expect(missing.status).toBe(400);

    const sent = await request(app).get(`/api/tally/sent?kind=receipt&keys=${ids.t1}`).set(as('finance'));
    expect(sent.body.data[0].key).toBe(String(ids.t1));
  });
});
