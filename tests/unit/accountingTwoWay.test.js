// tests/unit/accountingTwoWay.test.js
// The return journey: payments recorded in the accounting system coming into
// PropVantage, plus the safety nets (changed-after-sending, balances).
// Real payment posting against an in-memory replica set and the practice
// NetSuite over real HTTP.
import { jest } from '@jest/globals';
import http from 'http';
import crypto from 'crypto';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const { default: AccountingConnection } = await import('../../models/accountingConnectionModel.js');
const { default: AccountingSyncRecord } = await import('../../models/accountingSyncRecordModel.js');
const { default: AccountingInboundRecord } = await import('../../models/accountingInboundRecordModel.js');
const { default: AccountingCustomerLink } = await import('../../models/accountingCustomerLinkModel.js');
const { default: DemoNetsuiteRecord } = await import('../../models/demoNetsuiteRecordModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Sale } = await import('../../models/salesModel.js');
const { default: Invoice } = await import('../../models/invoiceModel.js');
const { default: PaymentPlan } = await import('../../models/paymentPlanModel.js');
const { default: Installment } = await import('../../models/installmentModel.js');
const { default: PaymentTransaction } = await import('../../models/paymentTransactionModel.js');
const { default: Project } = await import('../../models/projectModel.js');
const { default: demoRouter } = await import('../../services/accounting/demoNetsuite/router.js');
const simulate = await import('../../services/accounting/demoNetsuite/simulate.js');
const client = await import('../../services/accounting/providers/netsuite/client.js');
const keys = await import('../../services/accounting/providers/netsuite/keys.js');
const { encrypt } = await import('../../utils/encryption.js');
const sync = await import('../../services/accounting/accountingSyncService.js');
const inbound = await import('../../services/accounting/accountingInboundService.js');
const reconcile = await import('../../services/accounting/accountingReconcileService.js');
const controller = await import('../../controllers/accountingController.js');

jest.setTimeout(180000);

let replset; let server;
const oid = () => new mongoose.Types.ObjectId();
const DAY = 86400000;
const USER = oid();

beforeAll(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replset.getUri());
  await Promise.all([
    AccountingConnection.init(), AccountingSyncRecord.init(), AccountingInboundRecord.init(), AccountingCustomerLink.init(),
    DemoNetsuiteRecord.init(),
  ]);
  // This model declares its receipt-number index twice (unique, then plain); the
  // unique one is built first and the second attempt is refused. That is the
  // index the "never added twice" guarantee rests on, so check it is there.
  await PaymentTransaction.init().catch(() => {});
  const indexes = await PaymentTransaction.collection.indexes();
  if (!indexes.some((i) => i.key.transactionNumber === 1 && i.unique)) throw new Error('unique receipt-number index missing');
  // Collections must exist before a multi-document transaction can write to them.
  await PaymentPlan.createCollection().catch(() => {});
  await Installment.createCollection().catch(() => {});
  await new Promise((resolve) => {
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use('/api/accounting/demo-netsuite/:account', demoRouter);
    server = http.createServer(app).listen(0, '127.0.0.1', () => {
      process.env.ACCOUNTING_DEMO_BASE_URL = `http://127.0.0.1:${server.address().port}/api/accounting/demo-netsuite`;
      resolve();
    });
  });
  client.setRetryBaseMs(1);
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await replset.stop();
});

afterEach(async () => {
  client.clearTokenCache();
  await Promise.all([
    AccountingConnection, AccountingSyncRecord, AccountingInboundRecord, AccountingCustomerLink, DemoNetsuiteRecord,
    PaymentTransaction, PaymentPlan, Installment,
  ].map((M) => M.deleteMany({})));
  await Promise.all([Lead, Sale, Invoice, Project].map((M) => M.collection.deleteMany({})));
});

// ─── Fixtures ───────────────────────────────────────────────────────────────

const MAPPING = {
  subsidiary: '1', taxMode: 'provider_calculates', gstItem: null,
  items: { default: '501', parking_charges: '504' }, deposit: { default: 'undeposited' }, segmentType: 'none', projects: {},
};

const connect = async (organization, { autoPost = false, outbound = true } = {}) => {
  const { privateKeyPem, certificatePem, expiresAt } = await keys.generateKeyMaterial();
  return AccountingConnection.create({
    organization, provider: 'netsuite', mode: 'demo', status: 'active',
    accountId: `DEMO${String(organization).slice(-8).toUpperCase()}`,
    credentials: { clientId: encrypt('client'), certificateId: encrypt('cert'), privateKey: encrypt(privateKeyPem) },
    publicCertificate: certificatePem, certificateExpiresAt: expiresAt,
    syncFrom: new Date(Date.now() - 30 * DAY), mapping: MAPPING, mappingCompletedAt: new Date(),
    flows: { customers: { enabled: outbound }, invoices: { enabled: outbound }, payments: { enabled: outbound } },
    inbound: { payments: { enabled: true }, autoPost },
    connectedBy: USER,
  });
};

/** A buyer with a booked sale, an invoice, and a payment plan of three instalments of 5,00,000. */
const seedBuyer = async (organization, { firstName = 'Asha', lastName = 'Rao', plans = 1 } = {}) => {
  const project = { _id: oid(), organization, name: 'Alpha Residences' };
  const lead = { _id: oid(), organization, firstName, lastName, email: `${firstName.toLowerCase()}@example.com`, phone: '+91 98200 12345' };
  const when = new Date(Date.now() - 5 * DAY);
  await Project.collection.insertOne(project);
  await Lead.collection.insertOne(lead);
  const planDocs = [];
  for (let p = 0; p < plans; p += 1) {
    const sale = { _id: oid(), organization, unit: oid(), lead: lead._id, project: project._id, status: 'Booked', bookingDate: when, salePrice: 1500000 };
    await Sale.collection.insertOne(sale);
    const plan = await PaymentPlan.create({
      organization, project: project._id, sale: sale._id, customer: lead._id, planType: 'custom',
      totalAmount: 1500000, baseAmount: 1500000, amountBreakdown: { basePrice: 1500000 }, status: 'active', createdBy: USER,
    });
    for (let i = 1; i <= 3; i += 1) {
      await Installment.create({
        organization, project: project._id, paymentPlan: plan._id, sale: sale._id, customer: lead._id,
        installmentNumber: i, description: `Instalment ${i}`, milestoneType: 'time_based',
        originalAmount: 500000, currentAmount: 500000, pendingAmount: 500000, paidAmount: 0,
        originalDueDate: new Date(Date.now() + (i - 2) * 30 * DAY), currentDueDate: new Date(Date.now() + (i - 2) * 30 * DAY), createdBy: USER,
        status: 'pending',
      });
    }
    planDocs.push(plan);
  }
  await Invoice.collection.insertOne({
    _id: oid(), organization, project: project._id, customer: lead._id, invoiceNumber: `INV-${String(lead._id).slice(-5)}`,
    status: 'generated', invoiceDate: when, updatedAt: when,
    lineItems: [{ description: 'Base price', category: 'base_price', totalPrice: 1000000, gstRate: 5, gstAmount: 50000 }],
    financialSummary: { subtotal: 1000000, totalGstAmount: 50000, totalAmount: 1050000 },
  });
  return { project, lead, plans: planDocs };
};

const remoteCustomerOf = async (connection, lead) =>
  (await AccountingSyncRecord.findOne({ connection: connection._id, flow: 'customers', entityId: lead._id })).remoteId;

const ctxOf = (organization) => sync.loadContext(organization);
const paidOn = async (plan) =>
  (await Installment.find({ paymentPlan: plan._id }).sort({ installmentNumber: 1 })).map((i) => i.paidAmount);

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('payments recorded in the accounting system', () => {
  it('waits for a person by default, then adds it once to the oldest unpaid instalment', async () => {
    const org = oid();
    const connection = await connect(org);
    const { lead, plans } = await seedBuyer(org);
    await sync.runSync(org); // sends the buyer and the invoice
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 600000 });

    const round = await sync.runSync(org);
    expect(round.inbound).toMatchObject({ found: 1, added: 0, waiting: 1 });
    expect(round.message).toMatch(/1 new payment found in NetSuite/);

    const row = await AccountingInboundRecord.findOne({ connection: connection._id });
    expect(row).toMatchObject({ state: 'needs_review', needs: 'approve', amount: 600000 });
    expect(String(row.lead)).toBe(String(lead._id));
    expect(await PaymentTransaction.countDocuments({})).toBe(0); // nothing touched yet
    expect(await paidOn(plans[0])).toEqual([0, 0, 0]);

    const added = await inbound.postInboundPayment(await ctxOf(org), row._id, { userId: USER });
    expect(added.state).toBe('posted');
    const txn = await PaymentTransaction.findById(added.transaction);
    expect(txn).toMatchObject({ amount: 600000, status: 'completed', transactionNumber: `NS-${connection.accountId}-${row.remoteId}` });
    expect(txn.externalSource.toObject()).toMatchObject({ system: 'netsuite', id: row.remoteId });
    expect(await paidOn(plans[0])).toEqual([500000, 100000, 0]);

    // Asking again changes nothing.
    const again = await inbound.postInboundPayment(await ctxOf(org), row._id, { userId: USER });
    expect(again.state).toBe('posted');
    expect(await PaymentTransaction.countDocuments({})).toBe(1);
    expect(await paidOn(plans[0])).toEqual([500000, 100000, 0]);
  });

  it('adds by itself when asked to, and never sends that receipt back out', async () => {
    const org = oid();
    const connection = await connect(org, { autoPost: true });
    const { lead, plans } = await seedBuyer(org);
    await sync.runSync(org);
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 200000 });

    const round = await sync.runSync(org);
    expect(round.inbound).toMatchObject({ found: 1, added: 1 });
    expect(await paidOn(plans[0])).toEqual([200000, 0, 0]);
    const row = await AccountingInboundRecord.findOne({ connection: connection._id });
    expect(row).toMatchObject({ state: 'posted', postedAutomatically: true });

    // Further rounds: not brought in again, and not sent back to the accounting system.
    const before = await DemoNetsuiteRecord.countDocuments({ account: connection.accountId, recordType: 'customerpayment' });
    const next = await sync.runSync(org);
    expect(next.inbound).toMatchObject({ found: 0, added: 0 });
    expect(next.sent).toBe(0);
    expect(await DemoNetsuiteRecord.countDocuments({ account: connection.accountId, recordType: 'customerpayment' })).toBe(before);
    expect(await PaymentTransaction.countDocuments({})).toBe(1);
  });

  it('does not bring back a receipt PropVantage itself sent', async () => {
    const org = oid();
    const connection = await connect(org, { autoPost: true });
    const { lead, plans, project } = await seedBuyer(org);
    await PaymentTransaction.collection.insertOne({
      _id: oid(), organization: org, project: project._id, paymentPlan: plans[0]._id, customer: lead._id,
      transactionNumber: 'TXN-OWN-1', amount: 100000, paymentDate: new Date(Date.now() - DAY), paymentMethod: 'cash', status: 'completed',
    });
    await sync.runSync(org); // sends it
    const round = await sync.runSync(org);
    expect(round.inbound.found).toBe(0);
    expect(await AccountingInboundRecord.countDocuments({})).toBe(0);
    expect(await PaymentTransaction.countDocuments({})).toBe(1);
    expect(connection.accountId).toBeTruthy();
  });

  it('holds back a payment that looks like one PropVantage already has, even with automatic adding on', async () => {
    const org = oid();
    const connection = await connect(org, { autoPost: true });
    const { lead, plans, project } = await seedBuyer(org);
    const when = new Date(Date.now() - DAY);
    await PaymentTransaction.collection.insertOne({
      _id: oid(), organization: org, project: project._id, paymentPlan: plans[0]._id, customer: lead._id,
      transactionNumber: 'TXN-TYPED-HERE', amount: 250000, paymentDate: when, paymentMethod: 'cheque', status: 'completed',
    });
    await sync.runSync(org);
    // The accounts team typed the same cheque into the books too.
    await simulate.recordPaymentThere(connection.accountId, {
      customerId: await remoteCustomerOf(connection, lead), amount: 250000, date: when.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
    });

    const round = await sync.runSync(org);
    expect(round.inbound).toMatchObject({ found: 1, added: 0 });
    const row = await AccountingInboundRecord.findOne({ connection: connection._id });
    expect(row).toMatchObject({ state: 'needs_review', needs: 'confirm_duplicate' });
    expect(row.reason).toMatch(/already has a receipt of ₹2,50,000/);

    // A plain "add" is refused; an explicit yes adds it.
    const refused = await inbound.postInboundPayment(await ctxOf(org), row._id, { userId: USER });
    expect(refused.state).toBe('needs_review');
    expect(await PaymentTransaction.countDocuments({})).toBe(1);
    const confirmed = await inbound.postInboundPayment(await ctxOf(org), row._id, { userId: USER, confirm: true });
    expect(confirmed.state).toBe('posted');
  });

  it('holds back a payment larger than what is left to pay', async () => {
    const org = oid();
    const connection = await connect(org, { autoPost: true });
    const { lead } = await seedBuyer(org);
    await sync.runSync(org);
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 9000000 });
    await sync.runSync(org);
    const row = await AccountingInboundRecord.findOne({ connection: connection._id });
    expect(row).toMatchObject({ state: 'needs_review', needs: 'confirm_overpayment' });
    expect(await PaymentTransaction.countDocuments({})).toBe(0);
  });

  it('asks which buyer when the customer is unknown, and remembers the answer', async () => {
    const org = oid();
    const connection = await connect(org, { autoPost: true });
    const { lead, plans } = await seedBuyer(org);
    await sync.runSync(org);
    const stranger = await simulate.createCustomerThere(connection.accountId, { firstName: 'A', lastName: 'Rao (old account)' });
    await simulate.recordPaymentThere(connection.accountId, { customerId: stranger.internalId, amount: 100000 });

    await sync.runSync(org);
    const row = await AccountingInboundRecord.findOne({ connection: connection._id });
    expect(row).toMatchObject({ state: 'needs_matching', needs: 'buyer', remoteCustomerName: 'A Rao (old account)' });
    expect(await PaymentTransaction.countDocuments({})).toBe(0);

    const added = await inbound.postInboundPayment(await ctxOf(org), row._id, { userId: USER, leadId: String(lead._id) });
    expect(added.state).toBe('posted');
    expect(await paidOn(plans[0])).toEqual([100000, 0, 0]);
    expect(await AccountingCustomerLink.countDocuments({ connection: connection._id, remoteCustomerId: stranger.internalId })).toBe(1);

    // The next payment from the same customer needs no question.
    await simulate.recordPaymentThere(connection.accountId, { customerId: stranger.internalId, amount: 50000, date: new Date(Date.now() - 10 * DAY).toLocaleDateString('en-CA') });
    const round = await sync.runSync(org);
    expect(round.inbound).toMatchObject({ found: 1, added: 1 });
    expect(await paidOn(plans[0])).toEqual([150000, 0, 0]);
  });

  it('asks which plan when the buyer has more than one, and refuses a plan that is not theirs', async () => {
    const org = oid();
    const connection = await connect(org, { autoPost: true });
    const { lead, plans } = await seedBuyer(org, { plans: 2 });
    const other = await seedBuyer(org, { firstName: 'Vikram', lastName: 'Shah' });
    await sync.runSync(org);
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 100000 });
    await sync.runSync(org);
    const row = await AccountingInboundRecord.findOne({ connection: connection._id });
    expect(row).toMatchObject({ state: 'needs_matching', needs: 'plan' });

    await expect(
      inbound.postInboundPayment(await ctxOf(org), row._id, { userId: USER, paymentPlanId: String(other.plans[0]._id) })
    ).rejects.toThrow(/does not belong to this buyer/);
    expect(await PaymentTransaction.countDocuments({})).toBe(0);

    const added = await inbound.postInboundPayment(await ctxOf(org), row._id, { userId: USER, paymentPlanId: String(plans[1]._id) });
    expect(added.state).toBe('posted');
    expect(await paidOn(plans[1])).toEqual([100000, 0, 0]);
    expect(await paidOn(plans[0])).toEqual([0, 0, 0]);
  });

  it('never alters a receipt when the payment is later edited, voided or deleted there: it tells a person', async () => {
    const org = oid();
    const connection = await connect(org, { autoPost: true });
    const { lead, plans } = await seedBuyer(org);
    await sync.runSync(org);
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 200000 });
    await sync.runSync(org);
    expect(await paidOn(plans[0])).toEqual([200000, 0, 0]);

    await simulate.changePaymentThere(connection.accountId, { amount: 99000 });
    const round = await sync.runSync(org);
    expect(round.inbound.changed).toBe(1);
    let row = await AccountingInboundRecord.findOne({ connection: connection._id });
    expect(row.state).toBe('changed');
    expect(row.reason).toMatch(/its amount changed from ₹2,00,000 to ₹99,000/);
    expect(row.reason).toMatch(/has NOT been altered/);
    expect((await PaymentTransaction.findOne({})).amount).toBe(200000);
    expect(await paidOn(plans[0])).toEqual([200000, 0, 0]);

    await inbound.acknowledgeChanged(org, row._id, USER);
    expect((await sync.runSync(org)).inbound.changed).toBe(0); // handled: not raised again

    await simulate.changePaymentThere(connection.accountId, { delete: true });
    await sync.runSync(org);
    row = await AccountingInboundRecord.findOne({ connection: connection._id });
    expect(row.state).toBe('changed');
    expect(row.reason).toMatch(/it was deleted in NetSuite/);
    expect(await PaymentTransaction.countDocuments({})).toBe(1);
  });

  it('drops a waiting payment that is voided there before anyone added it', async () => {
    const org = oid();
    const connection = await connect(org);
    const { lead } = await seedBuyer(org);
    await sync.runSync(org);
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 200000 });
    await sync.runSync(org);
    await simulate.changePaymentThere(connection.accountId, { void: true });
    await sync.runSync(org);
    const row = await AccountingInboundRecord.findOne({ connection: connection._id });
    expect(row).toMatchObject({ state: 'ignored', reason: 'Voided in NetSuite.' });
    await expect(inbound.postInboundPayment(await ctxOf(org), row._id, { userId: USER })).rejects.toThrow();
    expect(await PaymentTransaction.countDocuments({})).toBe(0);
  });

  it('respects "ignore" across later rounds, and can be restored', async () => {
    const org = oid();
    const connection = await connect(org, { autoPost: true });
    const { lead } = await seedBuyer(org, { plans: 2 });
    await sync.runSync(org);
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 100000 });
    await sync.runSync(org);
    const row = await AccountingInboundRecord.findOne({ connection: connection._id });
    await inbound.ignoreInbound(org, row._id, USER);
    await sync.runSync(org);
    expect((await AccountingInboundRecord.findById(row._id)).state).toBe('ignored');
    const restored = await inbound.restoreInbound(await ctxOf(org), row._id);
    expect(restored.state).toBe('needs_matching');
  });

  it('recovers when the receipt was written but the record of it was not (a crash in between)', async () => {
    const org = oid();
    const connection = await connect(org);
    const { lead, plans } = await seedBuyer(org);
    await sync.runSync(org);
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 100000 });
    await sync.runSync(org);
    const row = await AccountingInboundRecord.findOne({ connection: connection._id });
    await inbound.postInboundPayment(await ctxOf(org), row._id, { userId: USER });
    // Simulate the crash: the receipt exists, but the inbound record still says "waiting".
    await AccountingInboundRecord.updateOne({ _id: row._id }, { $set: { state: 'needs_review', transaction: null, claimUntil: null } });

    const again = await inbound.postInboundPayment(await ctxOf(org), row._id, { userId: USER });
    expect(again.state).toBe('posted');
    expect(await PaymentTransaction.countDocuments({})).toBe(1);
    expect(await paidOn(plans[0])).toEqual([100000, 0, 0]);
  });

  it('adds a payment only once when two people press Add at the same moment', async () => {
    const org = oid();
    const connection = await connect(org);
    const { lead, plans } = await seedBuyer(org);
    await sync.runSync(org);
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 100000 });
    await sync.runSync(org);
    const row = await AccountingInboundRecord.findOne({ connection: connection._id });
    const ctx = await ctxOf(org);
    const results = await Promise.allSettled([
      inbound.postInboundPayment(ctx, row._id, { userId: USER }),
      inbound.postInboundPayment(ctx, row._id, { userId: USER }),
    ]);
    expect(results.some((r) => r.status === 'fulfilled' && r.value.state === 'posted')).toBe(true);
    expect(await PaymentTransaction.countDocuments({})).toBe(1);
    expect(await paidOn(plans[0])).toEqual([100000, 0, 0]);
  });

  it('keeps the starting point where it was if a look fails part-way, so nothing is missed', async () => {
    const org = oid();
    const connection = await connect(org, { outbound: false });
    await seedBuyer(org);
    const stranger = await simulate.createCustomerThere(connection.accountId, { firstName: 'Walk', lastName: 'In' });
    await simulate.recordPaymentThere(connection.accountId, { customerId: stranger.internalId, amount: 50000 });

    const ctx = await ctxOf(org);
    const realGetPayment = ctx.provider.getPayment;
    ctx.provider.getPayment = async () => { throw new Error('socket hang up'); };
    await expect(inbound.pullPayments(ctx, { found: 0, added: 0, waiting: 0, changed: 0 })).rejects.toThrow();
    ctx.provider.getPayment = realGetPayment;
    let after = await AccountingConnection.findById(connection._id);
    expect(after.inbound.cursor).toBeNull();
    expect(after.inbound.lastPullOk).toBe(false);

    const round = await sync.runSync(org);
    expect(round.inbound.found).toBe(1);
    after = await AccountingConnection.findById(connection._id);
    expect(after.inbound.cursor).toBeInstanceOf(Date);
    expect(after.health.consecutiveFailures).toBe(0);
  });

  it('keeps organizations apart', async () => {
    const orgA = oid(); const orgB = oid();
    const a = await connect(orgA);
    await connect(orgB);
    const { lead } = await seedBuyer(orgA);
    const b = await seedBuyer(orgB, { firstName: 'Meera', lastName: 'Iyer' });
    await sync.runSync(orgA);
    await simulate.recordPaymentThere(a.accountId, { customerId: await remoteCustomerOf(a, lead), amount: 100000 });
    await sync.runSync(orgA);
    await sync.runSync(orgB);
    const row = await AccountingInboundRecord.findOne({ connection: a._id });
    expect(await AccountingInboundRecord.countDocuments({ organization: orgB })).toBe(0);
    // B cannot act on A's payment, and A cannot post it to B's buyer.
    await expect(inbound.postInboundPayment(await ctxOf(orgB), row._id, { userId: USER })).rejects.toThrow(/not found/);
    await expect(inbound.postInboundPayment(await ctxOf(orgA), row._id, { userId: USER, leadId: String(b.lead._id) })).rejects.toThrow(/buyer was not found/);
    expect(await PaymentTransaction.countDocuments({})).toBe(0);
  });
});

describe('safety nets', () => {
  it('flags a sent invoice that is cancelled afterwards, without touching the books', async () => {
    const org = oid();
    const connection = await connect(org);
    await seedBuyer(org);
    await sync.runSync(org);
    const record = await AccountingSyncRecord.findOne({ connection: connection._id, flow: 'invoices' });
    expect(record.fingerprint).toBe('1050000|live');

    await Invoice.collection.updateOne({ _id: record.entityId }, { $set: { status: 'cancelled', updatedAt: new Date() } });
    const round = await sync.runSync(org);
    expect(round.checks.drifted).toBe(1);
    const flagged = await AccountingSyncRecord.findById(record._id);
    expect(flagged.drift).toMatch(/was cancelled in PropVantage after it was sent/);
    expect(await DemoNetsuiteRecord.countDocuments({ account: connection.accountId, recordType: 'invoice' })).toBe(1);

    expect((await sync.runSync(org)).checks.drifted).toBe(0); // told once, not every round
    await reconcile.acknowledgeDrift(org, record._id);
    expect((await AccountingSyncRecord.findById(record._id)).drift).toBeNull();
    expect((await sync.runSync(org)).checks.drifted).toBe(0);
  });

  it('compares balances, counting payments it knows about but has not added yet', async () => {
    const org = oid();
    const connection = await connect(org);
    const { lead } = await seedBuyer(org);
    await sync.runSync(org);
    let buyer = await AccountingSyncRecord.findOne({ connection: connection._id, flow: 'customers' });
    expect(buyer).toMatchObject({ remoteBalance: 1050000, expectedBalance: 1050000 });

    // A payment recorded there and seen here (still waiting) is not a difference.
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 50000 });
    await sync.runSync(org);
    buyer = await AccountingSyncRecord.findById(buyer._id);
    expect(buyer).toMatchObject({ remoteBalance: 1000000, expectedBalance: 1000000 });
    expect((await sync.getOverview(await AccountingConnection.findById(connection._id))).balanceDifferences).toBe(0);

    // Something done there that PropVantage cannot see at all IS a difference.
    await DemoNetsuiteRecord.create({
      account: connection.accountId, recordType: 'invoice', internalId: '7777', externalId: null,
      body: { entity: { id: buyer.remoteId }, total: 25000, item: { items: [] } },
    });
    await sync.runSync(org);
    const overview = await sync.getOverview(await AccountingConnection.findById(connection._id));
    expect(overview.balanceDifferences).toBe(1);
    expect(overview.inbound).toMatchObject({ waiting: 1, added: 0 });
  });

  it('carries on receiving when sending has a problem that is not the connection', async () => {
    const org = oid();
    const connection = await connect(org);
    const { lead } = await seedBuyer(org);
    await sync.runSync(org);
    await simulate.recordPaymentThere(connection.accountId, { customerId: await remoteCustomerOf(connection, lead), amount: 50000 });
    // Break the matching so the next invoice fails as a record-level problem.
    await AccountingConnection.updateOne({ _id: connection._id }, { $set: { 'mapping.items.default': '999' } });
    const second = await seedBuyer(org, { firstName: 'Vikram', lastName: 'Shah' });
    expect(second.lead).toBeTruthy();
    const round = await sync.runSync(org);
    expect(round.failed).toBe(1);
    expect(round.inbound.found).toBe(1); // receiving still happened
  });
});

describe('API', () => {
  const call = async (handler, { org, body = {}, query = {}, params = {} }) => {
    const req = { user: { _id: USER, email: 'owner@example.com', organization: org }, body, query, params, get: () => 'jest', ip: '127.0.0.1', headers: {} };
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(p) { this.body = p; return this; } };
    let error = null;
    await handler(req, res, (err) => { error = err || null; });
    return { res, error };
  };

  it('lists what is waiting with the choices a person needs, and acts on it', async () => {
    const org = oid();
    const connection = await connect(org);
    const { lead } = await seedBuyer(org, { plans: 2 });
    await sync.runSync(org);
    for (const action of ['payment_known', 'payment_unknown']) {
      const sim = await call(controller.simulateDemo, { org, body: { action } });
      expect(sim.error).toBeNull();
    }
    await sync.runSync(org);

    const list = await call(controller.listInbound, { org, query: { state: 'waiting' } });
    expect(list.res.body.pagination.total).toBe(2);
    const known = list.res.body.data.find((r) => r.buyer);
    expect(known.buyer.name).toBe('Asha Rao');
    expect(known.plans).toHaveLength(2);
    expect(known.plans[0].label).toMatch(/Alpha Residences/);
    const unknown = list.res.body.data.find((r) => !r.buyer);
    expect(unknown.needs).toBe('buyer');

    const buyers = await call(controller.searchBuyers, { org, query: { search: 'ash' } });
    expect(buyers.res.body.data.map((b) => b.name)).toEqual(['Asha Rao']);
    expect((await call(controller.searchBuyers, { org, query: { search: '.*' } })).res.body.data).toEqual([]);

    const added = await call(controller.addInbound, { org, params: { id: String(known.id) }, body: { paymentPlanId: known.plans[1].id } });
    expect(added.res.body.data.state).toBe('posted');
    const ignored = await call(controller.ignoreInboundRecord, { org, params: { id: String(unknown.id) } });
    expect(ignored.res.body.data.state).toBe('ignored');

    const summary = await call(controller.getSyncSummary, { org });
    expect(summary.res.body.data.inbound).toMatchObject({ waiting: 0, added: 1, ignored: 1, enabled: true });
    expect(summary.res.body.data.health.consecutiveFailures).toBe(0);
    expect(String(lead._id)).toBeTruthy();

    // Settings: the return journey can be switched off and automatic adding on.
    const saved = await call(controller.saveSettings, { org, body: { inbound: { payments: { enabled: false }, autoPost: true } } });
    expect(saved.res.body.data.inbound).toMatchObject({ payments: { enabled: false }, autoPost: true, supported: true });

    // Disconnecting forgets the waiting list but keeps the receipt already added.
    await call(controller.disconnect, { org });
    expect(await AccountingInboundRecord.countDocuments({})).toBe(0);
    expect(await PaymentTransaction.countDocuments({ organization: org })).toBe(1);
    expect(connection.accountId).toBeTruthy();
  });
});
