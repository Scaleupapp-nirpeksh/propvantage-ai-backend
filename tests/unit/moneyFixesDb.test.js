// tests/unit/moneyFixesDb.test.js
// The money fixes end to end against an in-memory database (never the live
// one): invoices can be made, the instalment list with a linked payment, the
// status as of today, the duplicate payment guard, waivers, paid so far,
// outstanding, channel partner paid so far, unit counts for estimates, the
// lead score, sales filters, a grace period of 0 days, saved alert choices,
// and the two data scripts. Every name, number and amount here is made up.
import { jest } from '@jest/globals';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { default: Invoice } = await import('../../models/invoiceModel.js');
const { default: Sale } = await import('../../models/salesModel.js');
const { default: Unit } = await import('../../models/unitModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Project } = await import('../../models/projectModel.js');
const { default: User } = await import('../../models/userModel.js');
const { default: PaymentPlan } = await import('../../models/paymentPlanModel.js');
const { default: Installment } = await import('../../models/installmentModel.js');
const { default: PaymentTransaction } = await import('../../models/paymentTransactionModel.js');
const { default: ChannelPartner } = await import('../../models/channelPartnerModel.js');
const { default: CommissionRecord } = await import('../../models/commissionRecordModel.js');
const { resolveErrorResponse } = await import('../../middleware/errorMiddleware.js');
const { migrateInvoiceNumberIndex } = await import('../../utils/ensureIndexes.js');
const invoiceCtl = await import('../../controllers/invoiceController.js');
const paymentCtl = await import('../../controllers/paymentController.js');
const { getChannelPartnerDashboard } = await import('../../controllers/channelPartnerController.js');
const { inventoryMatchQuery } = await import('../../controllers/predictiveController.js');
const { getLeadScore } = await import('../../controllers/leadScoringController.js');
const { getSales, getSalesPipeline } = await import('../../controllers/salesController.js');
const { createPaymentPlanTemplate } = await import('../../controllers/projectPaymentController.js');
const { getPaymentSummary } = await import('../../services/paymentService.js');
const { getLeadershipOverview } = await import('../../services/leadershipDashboardService.js');
const { refreshInstallmentStatuses } = await import('../../data/refreshInstallmentStatuses.js');
const { recomputePaymentPlanSummaries } = await import('../../data/recomputePaymentPlanSummaries.js');

jest.setTimeout(240000);

const oid = () => new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;
const daysFromNow = (n) => new Date(Date.now() + n * DAY);

let replset;
beforeAll(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replset.getUri());
  for (const M of [Invoice, PaymentTransaction, PaymentPlan, Installment, CommissionRecord]) {
    await M.init().catch(() => {});
  }
});
afterAll(async () => { await mongoose.disconnect(); await replset.stop(); });

/** Call an express-async-handler controller with a fake request / response. */
const call = async (handler, { user, params = {}, query = {}, body = {} }) => {
  const res = {
    statusCode: 200, headers: {}, body: undefined, sent: undefined,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = JSON.parse(JSON.stringify(b)); return this; },
    send(b) { this.sent = b; return this; },
    setHeader(k, v) { this.headers[k] = v; },
  };
  let error = null;
  await handler({ user, params, query, body, hasFullProjectAccess: true, ip: '127.0.0.1' }, res, (e) => { error = e; });
  if (error) {
    const { statusCode, message } = resolveErrorResponse(error, res.statusCode, true);
    return { status: statusCode, message, res };
  }
  return { status: res.statusCode, body: res.body, sent: res.sent, res };
};

/** A made-up developer with one project, two units, one buyer and one booking. */
async function seedCompany({ costSheetSnapshot } = {}) {
  const organization = oid();
  const user = { _id: oid(), organization, firstName: 'Meera', lastName: 'Iyer', role: 'Business Head' };
  await User.collection.insertOne({ ...user, email: `${user._id}@example-dev.test` });
  const project = await Project.create({
    organization, name: 'Skyline Towers', type: 'apartment', status: 'launched',
    location: { city: 'Pune', area: 'Baner' }, totalUnits: 2, priceRange: { min: 1, max: 2 }, targetRevenue: 10,
  });
  const unit = { _id: oid(), organization, project: project._id, unitNumber: 'B-602', type: '2BHK', status: 'sold' };
  const unit2 = { _id: oid(), organization, project: project._id, unitNumber: 'B-603', type: '2BHK', status: 'available' };
  await Unit.collection.insertMany([unit, unit2]);
  const lead = { _id: oid(), organization, project: project._id, firstName: 'Rohan', lastName: 'Shah', phone: '+919800000001' };
  await Lead.collection.insertOne(lead);
  const sale = {
    _id: oid(), organization, project: project._id, unit: unit._id, lead: lead._id, salesPerson: user._id,
    status: 'Booked', bookingDate: daysFromNow(-60), salePrice: 1000000, discountAmount: 0,
    costSheetSnapshot: costSheetSnapshot || { components: [{ name: 'Base Price', amount: 1000000, category: 'base_price', gstRate: 5 }] },
  };
  await Sale.collection.insertOne(sale);
  return { organization, user, project, unit, lead, sale };
}

async function seedPlan(co, insts, { planStatus = 'active' } = {}) {
  const plan = await PaymentPlan.create({
    organization: co.organization, project: co.project._id, sale: co.sale._id, customer: co.lead._id, planType: 'custom',
    totalAmount: 1000000, baseAmount: 1000000, amountBreakdown: { basePrice: 1000000 }, status: planStatus, createdBy: co.user._id,
  });
  const made = [];
  for (const [n, amount, dueInDays, extra = {}] of insts) {
    made.push(await Installment.create({
      organization: co.organization, project: co.project._id, paymentPlan: plan._id, sale: co.sale._id, customer: co.lead._id,
      installmentNumber: n, description: `Instalment ${n}`, milestoneType: 'time_based',
      originalAmount: amount, currentAmount: amount, pendingAmount: amount, paidAmount: 0,
      originalDueDate: daysFromNow(dueInDays), currentDueDate: daysFromNow(dueInDays),
      gracePeriodEndDate: daysFromNow(dueInDays + 7), createdBy: co.user._id, status: 'pending', ...extra,
    }));
  }
  return { plan, installments: made };
}

// ─── 1. Invoices ────────────────────────────────────────────────────────────

describe('invoices can be made', () => {
  test('from a booking: 201 with financial year, due date and number; a second company gets its own first number', async () => {
    const a = await seedCompany();
    const first = await call(invoiceCtl.createInvoiceFromSale, { user: a.user, params: { saleId: String(a.sale._id) } });
    expect(first.status).toBe(201);
    expect(first.body.data.financialYear).toMatch(/^\d{4}-\d{2}$/);
    expect(first.body.data.invoiceNumber).toBe(`INV-${first.body.data.financialYear}-000001`);
    expect(new Date(first.body.data.dueDate).getTime()).toBeGreaterThan(Date.now() + 29 * DAY);

    const b = await seedCompany();
    const other = await call(invoiceCtl.createInvoiceFromSale, { user: b.user, params: { saleId: String(b.sale._id) } });
    expect(other.status).toBe(201);
    expect(other.body.data.invoiceNumber).toBe(first.body.data.invoiceNumber);
  });

  test('a booking with no itemised cost sheet: a plain 400', async () => {
    const co = await seedCompany({ costSheetSnapshot: { basePrice: 900000, totalAmount: 950000 } });
    const r = await call(invoiceCtl.createInvoiceFromSale, { user: co.user, params: { saleId: String(co.sale._id) } });
    expect(r.status).toBe(400);
    expect(r.message).toMatch(/no itemised cost sheet/);
  });

  test('an invoice that does not exist: 404, not 500', async () => {
    const co = await seedCompany();
    expect((await call(invoiceCtl.getInvoice, { user: co.user, params: { id: String(oid()) } })).status).toBe(404);
    expect((await call(invoiceCtl.getInvoice, { user: co.user, params: { id: 'not-an-id' } })).status).toBe(404);
  });

  test('export: an invoice whose buyer was removed still exports, cells quoted', async () => {
    const co = await seedCompany();
    const made = await call(invoiceCtl.createInvoiceFromSale, { user: co.user, params: { saleId: String(co.sale._id) } });
    expect(made.status).toBe(201);
    await Lead.collection.deleteOne({ _id: co.lead._id });
    const r = await call(invoiceCtl.exportInvoices, { user: co.user, query: {} });
    expect(r.status).toBe(200);
    const [header, line] = r.sent.trim().split('\n');
    expect(header).toMatch(/^"Invoice Number",/);
    expect(line).toContain('"Skyline Towers"');
    expect(line).toContain('"B-602"');
  });

  test('the old database-wide unique index on invoiceNumber is dropped, the per-company one kept', async () => {
    await Invoice.collection.deleteMany({});
    await Invoice.collection.createIndex({ invoiceNumber: 1 }, { unique: true, name: 'invoiceNumber_1' });
    expect(await migrateInvoiceNumberIndex()).toBe('migrated');
    const names = (await Invoice.collection.indexes()).map((i) => i.name);
    expect(names).not.toContain('invoiceNumber_1');
    expect(names).toContain('organization_1_invoiceNumber_1');
    expect(await migrateInvoiceNumberIndex()).toBe('already-migrated');
  });
});

// ─── 2–7. Instalments and payments ──────────────────────────────────────────

describe('instalments and payments', () => {
  let co; let plan; let insts;
  beforeAll(async () => {
    co = await seedCompany();
    ({ plan, installments: insts } = await seedPlan(co, [
      [1, 200000, -40],           // due 40 days ago, grace over → overdue
      [2, 300000, -1],            // due yesterday, within grace → due
      [3, 500000, 30],            // later → pending
    ]));
  });

  test('the instalment list answers 200 after a payment is linked, with statuses as of today', async () => {
    const recorded = await call(paymentCtl.recordPayment, {
      user: co.user,
      body: { paymentPlanId: String(plan._id), amount: 100000, paymentDate: new Date().toISOString(), paymentMethod: 'bank_transfer', paymentReference: 'UTR-ONE-1' },
    });
    expect(recorded.status).toBe(201);
    expect(recorded.body.data.transaction.transactionNumber).toMatch(/^TXN\d{13}[0-9A-Z]{6}$/);

    const r = await call(paymentCtl.getInstallments, { user: co.user, params: { planId: String(plan._id) } });
    expect(r.status).toBe(200);
    const [one, two, three] = r.body.data;
    expect(one.status).toBe('partially_paid');
    expect(one.linkedTransactions[0].totalAllocated).toBe(100000);
    expect(two.status).toBe('due');
    expect(three.status).toBe('pending');

    const overdueOnly = await call(paymentCtl.getInstallments, { user: co.user, params: { planId: String(plan._id) }, query: { status: 'due' } });
    expect(overdueOnly.body.data.map((i) => i.installmentNumber)).toEqual([2]);
  });

  test('the same payment again within 10 minutes: 409; allowDuplicate records it', async () => {
    const body = { sale: String(co.sale._id), amount: 100000, paymentDate: new Date().toISOString(), paymentMethod: 'bank_transfer', paymentReference: 'utr-one-1' };
    const again = await call(paymentCtl.recordPayment, { user: co.user, body });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('POSSIBLE_DUPLICATE_PAYMENT');
    expect(again.body.message).toMatch(/^A payment of ₹1,00,000 for this booking was recorded a few minutes ago/);
    expect(await PaymentTransaction.countDocuments({ paymentPlan: plan._id })).toBe(1);

    const other = await call(paymentCtl.recordPayment, { user: co.user, body: { ...body, paymentReference: 'UTR-TWO-2' } });
    expect(other.status).toBe(201);
    const sure = await call(paymentCtl.recordPayment, { user: co.user, body: { ...body, allowDuplicate: true } });
    expect(sure.status).toBe(201);
    expect(await PaymentTransaction.countDocuments({ paymentPlan: plan._id })).toBe(3);
  });

  test('paid so far leaves out a bounced payment', async () => {
    const bounced = await PaymentTransaction.findOne({ paymentPlan: plan._id, 'paymentMethodDetails.referenceNumber': 'UTR-TWO-2' });
    await PaymentTransaction.updateOne({ _id: bounced._id }, { $set: { status: 'bounced' } });
    const summary = await getPaymentSummary(plan._id);
    expect(summary.financialSummary.totalPaid).toBe(200000);
    expect(summary.installments.find((i) => i.installmentNumber === 3).status).toBe('pending');
  });

  test('an ordinary instalment can be waived by someone allowed to; a paid one cannot', async () => {
    const third = await Installment.findById(insts[2]._id);
    expect(third.canBeWaived).toBe(false);
    const r = await call(paymentCtl.waiveInstallment, { user: co.user, params: { installmentId: String(third._id) }, body: { reason: 'Goodwill for the delay' } });
    expect(r.status).toBe(200);
    expect((await Installment.findById(third._id)).status).toBe('waived');

    const paidOne = await Installment.create({
      organization: co.organization, project: co.project._id, paymentPlan: plan._id, sale: co.sale._id, customer: co.lead._id,
      installmentNumber: 9, description: 'Paid', milestoneType: 'custom', originalAmount: 10, currentAmount: 10, paidAmount: 10, pendingAmount: 0,
      originalDueDate: daysFromNow(-5), currentDueDate: daysFromNow(-5), createdBy: co.user._id, status: 'paid',
    });
    const refused = await call(paymentCtl.waiveInstallment, { user: co.user, params: { installmentId: String(paidOne._id) }, body: { reason: 'x' } });
    expect(refused.status).toBe(400);
    expect(refused.message).toBe('This instalment is already paid in full, so there is nothing to waive.');
    await Installment.deleteOne({ _id: paidOne._id });
  });
});

describe('stored instalment statuses and plan summaries (the data scripts)', () => {
  test('refresh: dry run counts, --apply moves, a second run finds nothing', async () => {
    const co = await seedCompany();
    const { installments } = await seedPlan(co, [[1, 1000, -40], [2, 1000, -1], [3, 1000, 30], [4, 1000, -40, { paidAmount: 10, status: 'partially_paid' }]]);
    const dry = await refreshInstallmentStatuses({ Installment, organization: co.organization });
    expect(dry).toEqual({ apply: false, overdue: 1, due: 1, total: 2 });
    expect((await Installment.findById(installments[0]._id)).status).toBe('pending');
    const applied = await refreshInstallmentStatuses({ Installment, organization: co.organization, apply: true });
    expect(applied.total).toBe(2);
    const after = await Installment.find({ paymentPlan: installments[0].paymentPlan }).sort({ installmentNumber: 1 });
    expect(after.map((i) => i.status)).toEqual(['overdue', 'due', 'pending', 'partially_paid']);
    expect((await refreshInstallmentStatuses({ Installment, organization: co.organization, apply: true })).total).toBe(0);
  });

  test('recompute plan summaries: dry run writes nothing; --apply fixes a summary left at 0', async () => {
    const co = await seedCompany();
    const { plan } = await seedPlan(co, [[1, 400000, -40], [2, 600000, 30]]);
    const filter = { _id: plan._id };
    const dry = await recomputePaymentPlanSummaries({ PaymentPlan, filter });
    expect(dry).toEqual({ apply: false, plans: 1, changed: 1 });
    expect((await PaymentPlan.findById(plan._id).lean()).financialSummary?.totalOutstanding || 0).toBe(0);
    await recomputePaymentPlanSummaries({ PaymentPlan, filter, apply: true });
    const fs = (await PaymentPlan.findById(plan._id).lean()).financialSummary;
    expect(fs.totalOutstanding).toBe(1000000);
    expect(fs.totalOverdue).toBe(400000);
    expect(fs.nextDueAmount).toBe(400000);
    expect((await recomputePaymentPlanSummaries({ PaymentPlan, filter, apply: true })).changed).toBe(0);
  });
});

describe('leadership: outstanding comes from the instalments', () => {
  test('a plan whose stored summary says 0 still shows what is unpaid', async () => {
    const co = await seedCompany();
    await seedPlan(co, [[1, 400000, -40, { status: 'overdue' }], [2, 600000, 30], [3, 50000, -100, { status: 'waived' }]]);
    const overview = await getLeadershipOverview(String(co.organization), '30');
    expect(overview.revenue.totalOverdue).toBe(400000);
    expect(overview.revenue.totalOutstanding).toBe(1000000);
  });
});

// ─── 6b. Channel partner paid so far ────────────────────────────────────────

describe('channel partner firm: paid so far', () => {
  test('part payments and commission paid on a booking cancelled since are counted', async () => {
    const co = await seedCompany();
    const cp = { _id: oid(), organization: co.organization, firmName: 'Metro Realty', status: 'active' };
    await ChannelPartner.collection.insertOne(cp);
    const rec = (status, payouts) => ({ _id: oid(), organization: co.organization, sale: oid(), channelPartner: cp._id, status, netAmount: payouts.reduce((s, p) => s + p.amount, 0), payouts, payments: [] });
    await CommissionRecord.collection.insertMany([
      rec('accrued', [{ label: 'On booking', amount: 246107, status: 'pending', paidAmount: 0 }]),
      rec('partially_paid', [{ label: 'On booking', amount: 139374, status: 'pending', paidAmount: 840.7 }]),
      rec('cancelled', [{ label: 'On booking', amount: 212790, status: 'paid', paidAmount: 212790 }]),
    ]);
    const r = await call(getChannelPartnerDashboard, { user: co.user });
    expect(r.status).toBe(200);
    const row = r.body.data.leaderboard.find((x) => x.firmName === 'Metro Realty');
    expect(row.commissionNet).toBe(385481);
    expect(row.commissionPaid).toBeCloseTo(213630.7, 2);
    expect(row.commissionPending).toBeCloseTo(384640.3, 2);
    expect(row.commissionPaidOnCancelledBookings).toBe(212790);
  });
});

// ─── 8, 12, 13, 14 ──────────────────────────────────────────────────────────

describe('estimates, lead score, sales filters, grace period, alert settings', () => {
  test('estimates count the units of one project', async () => {
    const co = await seedCompany();
    const rows = await Unit.aggregate([
      { $match: inventoryMatchQuery(co.organization, String(co.project._id), 'all') },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);
    expect(rows.reduce((s, r) => s + r.count, 0)).toBe(2);
  });

  test('GET /api/leads/:id/score answers 200', async () => {
    const co = await seedCompany();
    const r = await call(getLeadScore, { user: co.user, params: { id: String(co.lead._id) } });
    expect(r.status).toBe(200);
    expect(typeof r.body.needsRecalculation).toBe('boolean');
  });

  test('sales totals and the pipeline follow the project filter', async () => {
    const co = await seedCompany();
    const other = await Project.create({
      organization: co.organization, name: 'Lakeview', type: 'apartment', status: 'launched',
      location: { city: 'Pune', area: 'Wakad' }, totalUnits: 1, priceRange: { min: 1, max: 2 }, targetRevenue: 10,
    });
    await Sale.collection.insertOne({ _id: oid(), organization: co.organization, project: other._id, unit: oid(), lead: co.lead._id, salesPerson: co.user._id, status: 'Booked', bookingDate: daysFromNow(-3), salePrice: 7000000, costSheetSnapshot: { a: 1 } });

    const all = await call(getSales, { user: co.user, query: {} });
    expect(all.body.stats.totalRevenue).toBe(8000000);
    const one = await call(getSales, { user: co.user, query: { project: String(other._id) } });
    expect(one.body.stats.totalRevenue).toBe(7000000);
    expect(one.body.stats.totalSales).toBe(1);

    const pipe = await call(getSalesPipeline, { user: co.user, query: { project: String(other._id) } });
    expect(pipe.status).toBe(200);
    expect(pipe.body.data).toEqual([{ status: 'Booked', count: 1, totalValue: 7000000 }]);
    const recent = await call(getSalesPipeline, { user: co.user, query: { period: '30' } });
    expect(recent.body.data).toEqual([{ status: 'Booked', count: 1, totalValue: 7000000 }]);
    expect((await call(getSalesPipeline, { user: co.user, query: { project: 'nope' } })).status).toBe(400);
  });

  test('a payment plan template with a grace period of 0 days keeps 0', async () => {
    const co = await seedCompany();
    const r = await call(createPaymentPlanTemplate, {
      user: co.user, params: { projectId: String(co.project._id) },
      body: { name: 'No grace', planType: 'time_based', gracePeriodDays: 0, lateFeeRate: 0, installments: [{ installmentNumber: 1, description: 'All', percentage: 100, dueAfterDays: 0, milestoneType: 'booking' }] },
    });
    expect(r.status).toBe(201);
    expect(r.body.data.gracePeriodDays).toBe(0);
  });

  test('switching off "Commission to recover" alerts is kept', async () => {
    const co = await seedCompany();
    await User.findByIdAndUpdate(co.user._id, { $set: { 'preferences.notificationPreferences.commission_recovery_created': false } });
    const saved = await User.findById(co.user._id).select('preferences.notificationPreferences').lean();
    expect(saved.preferences.notificationPreferences.commission_recovery_created).toBe(false);
  });
});
