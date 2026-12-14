// tests/unit/bankStatementService.test.js
// "Match a bank statement" end to end against an in-memory database (never the
// live one): upload → matches → a person confirms → the payment is recorded by
// PropVantage's own payment service, once and only once. Plus who may do what.
// Every buyer, account and amount here is made up.
import { jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const { default: PaymentPlan } = await import('../../models/paymentPlanModel.js');
const { default: Installment } = await import('../../models/installmentModel.js');
const { default: PaymentTransaction } = await import('../../models/paymentTransactionModel.js');
const { default: Project } = await import('../../models/projectModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Sale } = await import('../../models/salesModel.js');
const { default: Unit } = await import('../../models/unitModel.js');
const { default: Tower } = await import('../../models/towerModel.js');
const { default: User } = await import('../../models/userModel.js');
const { default: Role } = await import('../../models/roleModel.js');
const { default: ProjectAssignment } = await import('../../models/projectAssignmentModel.js');
const { default: BankStatement } = await import('../../models/bankStatementModel.js');
const { default: BankStatementLine } = await import('../../models/bankStatementLineModel.js');
const { default: BankStatementLayout } = await import('../../models/bankStatementLayoutModel.js');
const { default: BankPayerLink } = await import('../../models/bankPayerLinkModel.js');
const { encrypt } = await import('../../utils/encryption.js');
const svc = await import('../../services/bankStatement/bankStatementService.js');
const { default: router } = await import('../../routes/bankStatementRoutes.js');
const { errorHandler } = await import('../../middleware/errorMiddleware.js');
const { DEFAULT_ROLES } = await import('../../data/defaultRoles.js');
const { ALL_PERMISSIONS } = await import('../../config/permissions.js');

jest.setTimeout(240000);

const here = path.dirname(fileURLToPath(import.meta.url));
const HDFC = fs.readFileSync(path.join(here, 'fixtures', 'bankStatement', 'hdfc-delimited.csv'));
const OTHER = fs.readFileSync(path.join(here, 'fixtures', 'bankStatement', 'other-bank.csv'));
const oid = () => new mongoose.Types.ObjectId();
const D = (s) => new Date(`${s}T00:00:00.000Z`);
const file = (buffer, originalname) => ({ buffer, originalname });

let replset;
beforeAll(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replset.getUri());
  await PaymentTransaction.init().catch(() => {});
  await Promise.all([PaymentPlan.createCollection(), Installment.createCollection(), BankStatement.init(), BankStatementLine.init(), BankStatementLayout.init(), BankPayerLink.init()].map((p) => p.catch(() => {})));
});
afterAll(async () => { await mongoose.disconnect(); await replset.stop(); });

/** A made-up developer: two projects (Skyline's collection account ends 4821), four bookings. */
async function seedCompany() {
  const organization = oid();
  const userId = oid();
  const skyline = { _id: oid(), organization, name: 'Skyline Towers', paymentConfiguration: { bankAccountDetails: [{ bankName: 'HDFC Bank', accountNumber: encrypt('50200012344821'), ifscCode: 'HDFC0001234', accountHolderName: 'Skyline', isActive: true }] } };
  const lakeview = { _id: oid(), organization, name: 'Lakeview', paymentConfiguration: { bankAccountDetails: [{ bankName: 'ICICI Bank', accountNumber: encrypt('000100029999'), ifscCode: 'ICIC0000001', accountHolderName: 'Lakeview', isActive: true }] } };
  await Project.collection.insertMany([skyline, lakeview]);
  const book = async (project, first, last, towerCode, unitNumber, insts) => {
    const tower = { _id: oid(), organization, project: project._id, towerCode, towerName: `Tower ${towerCode}` };
    const unit = { _id: oid(), organization, project: project._id, tower: tower._id, unitNumber };
    const lead = { _id: oid(), organization, project: project._id, firstName: first, lastName: last, phone: `+91 98${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}` };
    const sale = { _id: oid(), organization, project: project._id, unit: unit._id, lead: lead._id, status: 'Booked', bookingDate: D('2026-06-01'), salePrice: 5000000 };
    await Promise.all([Tower.collection.insertOne(tower), Unit.collection.insertOne(unit), Lead.collection.insertOne(lead), Sale.collection.insertOne(sale)]);
    const plan = await PaymentPlan.create({
      organization, project: project._id, sale: sale._id, customer: lead._id, planType: 'custom',
      totalAmount: 5000000, baseAmount: 5000000, amountBreakdown: { basePrice: 5000000 }, status: 'active', createdBy: userId,
    });
    const made = [];
    for (const [n, amount, due] of insts) {
      made.push(await Installment.create({
        organization, project: project._id, paymentPlan: plan._id, sale: sale._id, customer: lead._id,
        installmentNumber: n, description: `Instalment ${n}`, milestoneType: 'time_based',
        originalAmount: amount, currentAmount: amount, pendingAmount: amount, paidAmount: 0,
        originalDueDate: D(due), currentDueDate: D(due), createdBy: userId, status: 'due',
      }));
    }
    return { lead, sale, plan, installments: made, project };
  };
  const rohan = await book(skyline, 'Rohan', 'Shah', 'B', '602', [[3, 500000, '2026-12-01'], [4, 500000, '2027-01-01']]);
  const priya = await book(skyline, 'Priya', 'Nair', 'A', '1203', [[2, 750000, '2026-11-25']]);
  const rafiq = await book(skyline, 'Mohammed Rafiq', 'Shaikh', 'C', '101', [[1, 100000, '2026-12-08']]);
  const rajesh = await book(lakeview, 'Rajesh Kumar', 'Sharma', 'B', '1104', [[5, 300000, '2026-12-05'], [6, 300000, '2027-01-05']]);
  const user = { _id: userId, organization, firstName: 'Meera', lastName: 'Iyer' };
  return { organization, user, skyline, lakeview, rohan, priya, rafiq, rajesh };
}

const lineFor = (lines, text) => lines.find((l) => l.narration.includes(text));

describe('upload → review → confirm', () => {
  let co; let st; let lines;

  beforeAll(async () => {
    co = await seedCompany();
    const res = await svc.uploadStatement({ organization: co.organization, user: co.user, file: file(HDFC, 'HDFC-Dec.csv'), access: null });
    expect(res.needsMapping).toBe(false);
    st = res.statement;
    lines = (await svc.getStatement({ organization: co.organization, id: st._id })).lines;
  });

  it('reads only the money in, and keeps no more than the last 4 digits of the account', async () => {
    expect(st.bankName).toBe('HDFC Bank');
    expect(st.accountLast4).toBe('4821');
    expect(st.projectName).toBe('Skyline Towers');
    expect(st.summary.credits).toEqual({ count: 5, total: 1651234.5 });
    expect(st.summary.debitsSkipped).toBe(1);
    const stored = JSON.stringify(await BankStatement.findById(st._id).lean()) + JSON.stringify(await BankStatementLine.find({ statement: st._id }).lean());
    expect(stored).not.toMatch(/50200012344821|5020001234/);
  });

  it('suggests a match for each deposit, with how sure and why', () => {
    const r = lineFor(lines, 'R SHAH');
    expect(r.confidence).toBe('sure');
    expect(r.match).toMatchObject({ buyerName: 'Rohan Shah', unit: 'B-602', projectName: 'Skyline Towers', hidden: false });
    expect(r.message).toBe("Amount matches instalment 3 of B-602 (₹5,00,000, due 1 Dec 2026); name 'R SHAH' looks like Rohan Shah.");
    expect(lineFor(lines, 'PRIYA NAIR').match.reasons).toContain('Narration mentions A-1203');
    expect(lineFor(lines, 'MOHDRAFIQ').confidence).toBe('sure');
    // Rajesh's booking is in Lakeview, but this is Skyline's collection account.
    const rj = lineFor(lines, 'RAJESH');
    expect(rj.match.buyerName).toBe('Rajesh Kumar Sharma');
    expect(rj.confidence).not.toBe('sure');
    expect(lineFor(lines, 'INTEREST').confidence).toBe('none');
    expect(st.summary.sure).toEqual({ count: 3, total: 1350000 });
  });

  it('records a confirmed line through the payment service: bank transfer, UTR, value date, note — once', async () => {
    const r = lineFor(lines, 'R SHAH');
    const out = await svc.confirmLine({ organization: co.organization, statementId: st._id, lineId: r._id, user: co.user });
    expect(out.outcome).toBe('recorded');
    expect(out.line.state).toBe('recorded');
    const txn = await PaymentTransaction.findById(out.line.recorded.transactionId).lean();
    expect(txn).toMatchObject({ amount: 500000, paymentMethod: 'bank_transfer', status: 'completed', notes: 'From bank statement HDFC-Dec.csv' });
    expect(txn.paymentMethodDetails.referenceNumber).toBe('ICICN52026120112345');
    expect(txn.paymentDate.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    // The same receipt numbering as a payment recorded by hand; the deposit's
    // once-only key is kept apart (sourceKey).
    expect(txn.transactionNumber).toMatch(/^TXN\d{13}[0-9A-Z]{6}$/);
    expect(txn.sourceKey).toMatch(/^BS-[0-9A-F]{24}$/);
    expect(txn.paymentAllocations.map((a) => String(a.installment))).toEqual([String(co.rohan.installments[0]._id)]);
    expect((await Installment.findById(co.rohan.installments[0]._id)).status).toBe('paid');
    expect(out.statement.summary.recorded).toEqual({ count: 1, total: 500000 });

    await expect(svc.confirmLine({ organization: co.organization, statementId: st._id, lineId: r._id, user: co.user }))
      .rejects.toMatchObject({ statusCode: 409, message: 'This deposit is already recorded.' });
    expect(await PaymentTransaction.countDocuments({ organization: co.organization })).toBe(1);
    // The payer is remembered for next time.
    expect(await BankPayerLink.findOne({ organization: co.organization, payerKey: 'RSHAH' })).toBeTruthy();
  });

  it('the same file again opens the earlier upload; an overlapping statement shows the deposit as already recorded', async () => {
    const again = await svc.uploadStatement({ organization: co.organization, user: co.user, file: file(HDFC, 'HDFC-Dec (1).csv') });
    expect(again.alreadyUploaded).toBe(true);
    expect(again.statement._id).toBe(st._id);
    expect(await BankStatement.countDocuments({ organization: co.organization })).toBe(1);

    // "Not a buyer payment" is also remembered across uploads.
    const interest = lineFor(lines, 'INTEREST');
    await svc.markNotBuyer({ organization: co.organization, statementId: st._id, lineId: interest._id, user: co.user, note: 'Bank interest' });

    const overlapping = Buffer.from(`${HDFC.toString('utf8')}12/12/26,NEFT CR-KKBK0000001-NEW PAYER-KKBKN52026121200001,12/12/26,0.00,10000.00,KKBKN52026121200001,3511234.50\n`);
    const res = await svc.uploadStatement({ organization: co.organization, user: co.user, file: file(overlapping, 'HDFC-Dec-full.csv') });
    expect(res.alreadyUploaded).toBe(false);
    const l2 = (await svc.getStatement({ organization: co.organization, id: res.statement._id })).lines;
    expect(lineFor(l2, 'R SHAH').state).toBe('already_recorded');
    expect(lineFor(l2, 'R SHAH').alreadyRecorded.why).toBe('Recorded from an earlier upload of this statement');
    expect(lineFor(l2, 'INTEREST').state).toBe('not_buyer');
    await expect(svc.confirmLine({ organization: co.organization, statementId: res.statement._id, lineId: lineFor(l2, 'R SHAH')._id, user: co.user }))
      .rejects.toMatchObject({ statusCode: 409 });

    // Recording Priya from the second upload marks her line in the first upload too.
    await svc.confirmLine({ organization: co.organization, statementId: res.statement._id, lineId: lineFor(l2, 'PRIYA NAIR')._id, user: co.user });
    const first = (await svc.getStatement({ organization: co.organization, id: st._id })).lines;
    expect(lineFor(first, 'PRIYA NAIR').state).toBe('already_recorded');
    expect(await PaymentTransaction.countDocuments({ organization: co.organization })).toBe(2);
  });

  it('"Confirm all Sure ones" checks the count and total the person saw', async () => {
    const view = await svc.getStatement({ organization: co.organization, id: st._id });
    expect(view.statement.summary.sure).toEqual({ count: 1, total: 100000 });
    await expect(svc.confirmAllSure({ organization: co.organization, statementId: st._id, user: co.user, count: 3, total: 1350000 }))
      .rejects.toMatchObject({ statusCode: 409, message: 'The list changed since you looked. Please check it again.' });
    const out = await svc.confirmAllSure({ organization: co.organization, statementId: st._id, user: co.user, count: 1, total: 100000 });
    expect(out.recorded).toBe(1);
    expect(out.failed).toEqual([]);
    expect(out.statement.summary.sure.count).toBe(0);
    expect(lineFor(out.lines, 'MOHDRAFIQ').state).toBe('recorded');
  });

  it('a person can change the match and split it across instalments', async () => {
    const rj = lineFor((await svc.getStatement({ organization: co.organization, id: st._id })).lines, 'RAJESH');
    const changed = await svc.changeMatch({ organization: co.organization, statementId: st._id, lineId: rj._id, user: co.user, saleId: String(co.rajesh.sale._id) });
    expect(changed.line.confidence).toBe('chosen');
    expect(changed.line.message).toBe('Chosen by Meera Iyer: Rajesh Kumar Sharma (B-1104).');

    const [i5, i6] = co.rajesh.installments.map((i) => String(i._id));
    await expect(svc.confirmLine({ organization: co.organization, statementId: st._id, lineId: rj._id, user: co.user, body: { allocation: { [i5]: 250000, [i6]: 100000 } } }))
      .rejects.toMatchObject({ statusCode: 400, message: 'The split adds up to more than the deposit.' });
    const out = await svc.confirmLine({ organization: co.organization, statementId: st._id, lineId: rj._id, user: co.user, body: { allocation: { [i5]: 200000, [i6]: 100000 } } });
    expect(out.line.state).toBe('recorded');
    const paid = (await Installment.find({ paymentPlan: co.rajesh.plan._id }).sort({ installmentNumber: 1 })).map((i) => i.paidAmount);
    expect(paid).toEqual([200000, 100000]);
  });

  it('"Not a buyer payment" and "Put back"', async () => {
    const view = await svc.getStatement({ organization: co.organization, id: st._id, show: 'all' });
    const interest = lineFor(view.lines, 'INTEREST');
    expect(interest.state).toBe('not_buyer');
    expect(interest.note).toBe('Bank interest');
    const back = await svc.reopenLine({ organization: co.organization, statementId: st._id, lineId: interest._id });
    expect(back.line.state).toBe('to_review');
    expect(back.statement.summary.leftOver).toEqual({ count: 1, total: 1234.5 });
    await expect(svc.confirmLine({ organization: co.organization, statementId: st._id, lineId: interest._id, user: co.user }))
      .rejects.toMatchObject({ statusCode: 400, message: 'Choose the booking this deposit is for.' });
  });
});

describe('safety', () => {
  it('two confirms of the same deposit at once record it only once', async () => {
    const co = await seedCompany();
    const { statement } = await svc.uploadStatement({ organization: co.organization, user: co.user, file: file(HDFC, 'a.csv') });
    const line = lineFor((await svc.getStatement({ organization: co.organization, id: statement._id })).lines, 'R SHAH');
    const results = await Promise.allSettled([1, 2, 3].map(() => svc.confirmLine({ organization: co.organization, statementId: statement._id, lineId: line._id, user: co.user })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await PaymentTransaction.countDocuments({ organization: co.organization })).toBe(1);
  });

  it('a payment already typed in with the same UTR is shown as already recorded', async () => {
    const co = await seedCompany();
    await PaymentTransaction.collection.insertOne({
      _id: oid(), organization: co.organization, project: co.skyline._id, paymentPlan: co.priya.plan._id, customer: co.priya.lead._id,
      transactionNumber: 'TXN-HAND-1', amount: 750000, originalAmount: 750000, paymentDate: D('2026-12-02'), paymentMethod: 'bank_transfer',
      paymentMethodDetails: { referenceNumber: '634512345678' }, status: 'completed', recordedBy: co.user._id,
    });
    const { statement } = await svc.uploadStatement({ organization: co.organization, user: co.user, file: file(HDFC, 'b.csv') });
    const priya = lineFor((await svc.getStatement({ organization: co.organization, id: statement._id })).lines, 'PRIYA NAIR');
    expect(priya.state).toBe('already_recorded');
    expect(priya.message).toBe('Already recorded: ₹7,50,000 from Priya Nair on 2 Dec 2026 (receipt TXN-HAND-1).');
  });

  it('someone limited to one project sees other projects’ matches hidden and cannot record them', async () => {
    const co = await seedCompany();
    const { statement } = await svc.uploadStatement({ organization: co.organization, user: co.user, file: file(HDFC, 'c.csv') });
    const onlyLakeview = [String(co.lakeview._id)];
    const view = await svc.getStatement({ organization: co.organization, id: statement._id, access: onlyLakeview });
    const r = lineFor(view.lines, 'R SHAH');
    expect(r.match).toMatchObject({ hidden: true, buyerName: null });
    expect(r.message).toBe('Matched to a booking in a project you do not have access to.');
    expect(view.statement.summary.sure.count).toBe(0);
    await expect(svc.confirmLine({ organization: co.organization, statementId: statement._id, lineId: r._id, user: co.user, access: onlyLakeview }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(await PaymentTransaction.countDocuments({ organization: co.organization })).toBe(0);
  });

  it('a file it cannot read asks which column is which, and the answer is remembered for the company and bank', async () => {
    const co = await seedCompany();
    const ask = await svc.uploadStatement({ organization: co.organization, user: co.user, file: file(OTHER, 'other.csv') });
    expect(ask.needsMapping).toBe(true);
    expect(await BankStatement.countDocuments({ organization: co.organization })).toBe(0);
    const mapping = JSON.stringify({ headerRow: ask.headerRow, columns: ask.suggested });
    const done = await svc.uploadStatement({ organization: co.organization, user: co.user, file: file(OTHER, 'other.csv'), bankCode: 'other', mapping });
    expect(done.statement.summary.credits.count).toBe(2);
    expect(await BankStatementLayout.countDocuments({ organization: co.organization, bankCode: 'other' })).toBe(1);
    const next = await svc.uploadStatement({ organization: co.organization, user: co.user, file: file(Buffer.from(`${OTHER}04.12.2026,FROM ROHAN SHAH,UTRX20261204CCC3,,1000,1631000\n`), 'other-2.csv') });
    expect(next.needsMapping).toBe(false);
    expect(next.statement.layout).toBe('Your saved columns');
    const { banks, savedLayouts } = await svc.banksAndLayouts({ organization: co.organization });
    expect(banks.map((b) => b.code)).toEqual(['hdfc', 'icici', 'sbi', 'axis', 'kotak', 'yes', 'idfc', 'other']);
    expect(savedLayouts).toHaveLength(1);
  });

  it('finds bookings by buyer name or unit for "Change"', async () => {
    const co = await seedCompany();
    const byName = await svc.searchBookings({ organization: co.organization, q: 'priya' });
    expect(byName.bookings).toEqual([expect.objectContaining({ buyerName: 'Priya Nair', unit: 'A-1203', outstanding: 750000 })]);
    const byUnit = await svc.searchBookings({ organization: co.organization, q: 'B-602' });
    expect(byUnit.bookings[0].buyerName).toBe('Rohan Shah');
    expect(byUnit.bookings[0].installments).toHaveLength(2);
    await expect(svc.searchBookings({ organization: co.organization, q: 'a' })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('who may do what (over HTTP, real sign-in check)', () => {
  let co; let app;
  const tokenFor = async (permissions, { owner = false } = {}) => {
    const role = { _id: oid(), organization: co.organization, name: `R${Math.random()}`, slug: `r-${Math.random()}`, level: 3, permissions, isOwnerRole: owner };
    const user = { _id: oid(), organization: co.organization, firstName: 'Test', lastName: 'Person', email: `${role.slug}@example.com`, roleRef: role._id, isActive: true };
    await Role.collection.insertOne(role);
    await User.collection.insertOne(user);
    await ProjectAssignment.collection.insertMany([co.skyline, co.lakeview].map((p) => ({ _id: oid(), organization: co.organization, user: user._id, project: p._id })));
    return `Bearer ${jwt.sign({ userId: String(user._id) }, process.env.JWT_SECRET, { algorithm: 'HS256' })}`;
  };

  beforeAll(async () => {
    co = await seedCompany();
    app = express();
    app.use(express.json());
    app.use('/api/payments/bank-statements', router);
    app.use(errorHandler);
  });

  it('the new permission exists and the finance roles have it by default', () => {
    expect(ALL_PERMISSIONS).toContain('payments:bank_statement');
    const roles = Object.fromEntries(DEFAULT_ROLES.map((r) => [r.name, r.permissions]));
    for (const name of ['Organization Owner', 'Finance Head', 'Finance Manager']) expect(roles[name]).toContain('payments:bank_statement');
    for (const name of ['Sales Executive', 'Sales Manager', 'Marketing Head', 'Project Director', 'Sales Head']) expect(roles[name]).not.toContain('payments:bank_statement');
  });

  it('without the permission: refused', async () => {
    const auth = await tokenFor(['payments:view', 'payments:record']);
    const res = await request(app).get('/api/payments/bank-statements').set('Authorization', auth);
    expect(res.status).toBe(403);
  });

  it('with the permission but not "record payments": can upload and review, cannot confirm', async () => {
    const auth = await tokenFor(['payments:bank_statement']);
    const up = await request(app).post('/api/payments/bank-statements').set('Authorization', auth).attach('file', HDFC, 'HDFC-Dec.csv');
    expect(up.status).toBe(201);
    const id = up.body.data.statement._id;
    const one = await request(app).get(`/api/payments/bank-statements/${id}?show=sure`).set('Authorization', auth);
    expect(one.status).toBe(200);
    expect(one.body.data.lines.every((l) => l.confidence === 'sure')).toBe(true);
    const lineId = one.body.data.lines[0]._id;
    const confirm = await request(app).post(`/api/payments/bank-statements/${id}/lines/${lineId}/confirm`).set('Authorization', auth).send({});
    expect(confirm.status).toBe(403);
    const all = await request(app).post(`/api/payments/bank-statements/${id}/confirm-sure`).set('Authorization', auth).send({ count: 1, total: 1 });
    expect(all.status).toBe(403);
    const list = await request(app).get('/api/payments/bank-statements').set('Authorization', auth);
    expect(list.body.data.undoNote).toMatch(/cannot be undone from here/);
  });

  it('with both: confirms; the owner passes every check', async () => {
    const auth = await tokenFor(['payments:bank_statement', 'payments:record']);
    const list = await request(app).get('/api/payments/bank-statements').set('Authorization', auth);
    const id = list.body.data.statements[0]._id;
    const one = await request(app).get(`/api/payments/bank-statements/${id}?show=sure`).set('Authorization', auth);
    const res = await request(app).post(`/api/payments/bank-statements/${id}/lines/${one.body.data.lines[0]._id}/confirm`).set('Authorization', auth).send({});
    expect(res.status).toBe(200);
    expect(res.body.data.line.state).toBe('recorded');
    const owner = await tokenFor([], { owner: true });
    expect((await request(app).get('/api/payments/bank-statements/banks').set('Authorization', owner)).status).toBe(200);
  });

  it('refuses a PDF and a file over 10 MB in plain words', async () => {
    const auth = await tokenFor(['payments:bank_statement']);
    const pdf = await request(app).post('/api/payments/bank-statements').set('Authorization', auth).attach('file', Buffer.from('%PDF-1.7 made up'), 'statement.pdf');
    expect(pdf.status).toBe(400);
    expect(pdf.body.message).toMatch(/PDF statements cannot be read/);
    const big = await request(app).post('/api/payments/bank-statements').set('Authorization', auth).attach('file', Buffer.alloc(10 * 1024 * 1024 + 10, 65), 'big.csv');
    expect(big.status).toBe(400);
    expect(big.body.message).toMatch(/too big/);
  });
});
