// tests/unit/accountingConnector.test.js
// End-to-end test of the accounting connector against the built-in practice
// NetSuite, over real HTTP, with an in-memory database:
//   connect (signed OAuth 2.0 login) -> read the books -> match -> sync ->
//   log, retries, idempotency, tenant isolation.
import { jest } from '@jest/globals';
import http from 'http';
import crypto from 'crypto';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const { default: AccountingConnection } = await import('../../models/accountingConnectionModel.js');
const { default: AccountingSyncRecord } = await import('../../models/accountingSyncRecordModel.js');
const { default: DemoNetsuiteRecord } = await import('../../models/demoNetsuiteRecordModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Sale } = await import('../../models/salesModel.js');
const { default: Invoice } = await import('../../models/invoiceModel.js');
const { default: PaymentTransaction } = await import('../../models/paymentTransactionModel.js');
const { default: Project } = await import('../../models/projectModel.js');
const { default: demoRouter } = await import('../../services/accounting/demoNetsuite/router.js');
const { default: netsuite, buildInvoiceBody, buildCustomerBody, buildPaymentBody } =
  await import('../../services/accounting/providers/netsuite/index.js');
const client = await import('../../services/accounting/providers/netsuite/client.js');
const keys = await import('../../services/accounting/providers/netsuite/keys.js');
const { encrypt } = await import('../../utils/encryption.js');
const sync = await import('../../services/accounting/accountingSyncService.js');
const controller = await import('../../controllers/accountingController.js');

jest.setTimeout(120000);

let mongod; let server; let baseUrl;
const oid = () => new mongoose.Types.ObjectId();
const DAY = 86400000;

const startDemo = () => new Promise((resolve) => {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use('/api/accounting/demo-netsuite/:account', demoRouter);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(500).json({ message: err.message }));
  server = http.createServer(app).listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}/api/accounting/demo-netsuite`;
    process.env.ACCOUNTING_DEMO_BASE_URL = baseUrl;
    resolve();
  });
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([AccountingConnection.init(), AccountingSyncRecord.init(), DemoNetsuiteRecord.init()]);
  await startDemo();
  client.setRetryBaseMs(1);
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  client.clearTokenCache();
  await Promise.all([
    AccountingConnection.deleteMany({}), AccountingSyncRecord.deleteMany({}), DemoNetsuiteRecord.deleteMany({}),
    Lead.collection.deleteMany({}), Sale.collection.deleteMany({}), Invoice.collection.deleteMany({}),
    PaymentTransaction.collection.deleteMany({}), Project.collection.deleteMany({}),
  ]);
});

// ─── Fixtures ───────────────────────────────────────────────────────────────

const makeDemoConnection = async (organization, overrides = {}) => {
  const { privateKeyPem, certificatePem, expiresAt } = await keys.generateKeyMaterial();
  const clientId = crypto.randomBytes(16).toString('hex');
  const certificateId = crypto.randomBytes(8).toString('hex');
  const connection = await AccountingConnection.create({
    organization, provider: 'netsuite', mode: 'demo', status: 'setup',
    accountId: `DEMO${String(organization).slice(-8).toUpperCase()}`,
    credentials: { clientId: encrypt(clientId), certificateId: encrypt(certificateId), privateKey: encrypt(privateKeyPem) },
    publicCertificate: certificatePem, certificateExpiresAt: expiresAt,
    syncFrom: new Date(Date.now() - 30 * DAY),
    ...overrides,
  });
  return connection;
};

const MAPPING = {
  subsidiary: '1', taxMode: 'separate_line', gstItem: '509',
  items: { default: '501', parking_charges: '504', discounts: '510' },
  deposit: { default: 'undeposited', bank_transfer: '101' },
  segmentType: 'none', projects: {},
};

const activate = (connection, mapping = MAPPING) =>
  AccountingConnection.findOneAndUpdate(
    { _id: connection._id },
    { $set: { mapping, mappingCompletedAt: new Date(), status: 'active', 'flows.customers.enabled': true, 'flows.invoices.enabled': true, 'flows.payments.enabled': true } },
    { new: true }
  );

const seedSale = async (organization, { firstName = 'Asha', lastName = 'Rao', daysAgo = 2 } = {}) => {
  const project = { _id: oid(), organization, name: 'Alpha Residences' };
  const lead = { _id: oid(), organization, firstName, lastName, email: `${firstName.toLowerCase()}@example.com`, phone: '+91 98200 12345' };
  const when = new Date(Date.now() - daysAgo * DAY);
  const sale = { _id: oid(), organization, unit: oid(), lead: lead._id, project: project._id, status: 'Booked', bookingDate: when, salePrice: 5000000 };
  const invoice = {
    _id: oid(), organization, sale: sale._id, project: project._id, customer: lead._id,
    invoiceNumber: `INV-${String(lead._id).slice(-5)}`, status: 'generated', invoiceDate: when,
    lineItems: [
      { description: 'Base price', category: 'base_price', totalPrice: 1000000, gstRate: 5, gstAmount: 50000 },
      { description: 'Car parking', category: 'parking_charges', totalPrice: 100000, gstRate: 18, gstAmount: 18000 },
      { description: 'Discount Applied', category: 'discounts', totalPrice: -20000, gstRate: 0, gstAmount: 0 },
    ],
    financialSummary: { subtotal: 1080000, totalGstAmount: 68000, totalAmount: 1148000 },
  };
  const payment = {
    _id: oid(), organization, project: project._id, customer: lead._id, transactionNumber: `TXN-${String(lead._id).slice(-5)}`,
    amount: 250000, paymentDate: when, paymentMethod: 'bank_transfer', status: 'completed',
    paymentMethodDetails: { referenceNumber: 'UTR123456' },
  };
  await Project.collection.insertOne(project);
  await Lead.collection.insertOne(lead);
  await Sale.collection.insertOne(sale);
  await Invoice.collection.insertOne(invoice);
  await PaymentTransaction.collection.insertOne(payment);
  return { project, lead, sale, invoice, payment };
};

const ctxOf = async (organization) => sync.loadContext(organization);

// ─── Login ──────────────────────────────────────────────────────────────────

describe('login (OAuth 2.0 client credentials)', () => {
  it('connects with a correctly signed assertion', async () => {
    const org = oid();
    await makeDemoConnection(org);
    const { message } = await netsuite.testConnection(await ctxOf(org));
    expect(message).toMatch(/practice NetSuite/i);
  });

  it('is rejected, as a connection problem, when signed with a different key', async () => {
    const org = oid();
    const connection = await makeDemoConnection(org);
    const other = await keys.generateKeyMaterial();
    await AccountingConnection.updateOne({ _id: connection._id }, { $set: { 'credentials.privateKey': encrypt(other.privateKeyPem) } });
    const err = await netsuite.testConnection(await ctxOf(org)).catch((e) => e);
    expect(err.connection).toBe(true);
    expect(err.message).toMatch(/did not accept the login/i);
  });

  it('is rejected when the certificate id is wrong', async () => {
    const org = oid();
    await makeDemoConnection(org);
    const ctx = await ctxOf(org);
    ctx.credentials.certificateId = 'not-the-uploaded-certificate';
    const err = await netsuite.testConnection(ctx).catch((e) => e);
    expect(err.connection).toBe(true);
  });

  it('refuses calls without a token, and a token for another account', async () => {
    const orgA = oid(); const orgB = oid();
    const a = await makeDemoConnection(orgA);
    const b = await makeDemoConnection(orgB);
    await netsuite.testConnection(await ctxOf(orgA));

    const bare = await fetch(`${baseUrl}/${a.accountId}/services/rest/record/v1/customer/1`);
    expect(bare.status).toBe(401);

    // Get a real token for A, then present it to B.
    const ctx = await ctxOf(orgA);
    const tokenUrl = `${baseUrl}/${a.accountId}/services/rest/auth/oauth2/v1/token`;
    const assertion = keys.buildClientAssertion({
      clientId: ctx.credentials.clientId, certificateId: ctx.credentials.certificateId,
      privateKeyPem: ctx.credentials.privateKey, tokenUrl,
    });
    const tokenRes = await fetch(tokenUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion }),
    });
    const { access_token: token } = await tokenRes.json();
    expect(token).toBeTruthy();
    const cross = await fetch(`${baseUrl}/${b.accountId}/services/rest/record/v1/customer/1`, { headers: { Authorization: `Bearer ${token}` } });
    expect(cross.status).toBe(401);
  });

  it('turns away anything that came through the public web server', async () => {
    const org = oid();
    const a = await makeDemoConnection(org);
    const res = await fetch(`${baseUrl}/${a.accountId}/services/rest/auth/oauth2/v1/token`, {
      method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.9', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials',
    });
    expect(res.status).toBe(404);
  });

  it('builds the real NetSuite address from the account id and nothing else', () => {
    expect(client.baseUrlFor({ mode: 'live', accountId: '1234567_SB1' })).toBe('https://1234567-sb1.suitetalk.api.netsuite.com');
    expect(() => client.baseUrlFor({ mode: 'live', accountId: 'evil.example.com/x' })).toThrow();
    expect(() => netsuite.normaliseAccountId('127.0.0.1:8080')).toThrow();
    expect(netsuite.normaliseAccountId(' 1234567-sb1 ')).toBe('1234567_SB1');
  });
});

// ─── Matching the books ─────────────────────────────────────────────────────

describe('matching the books', () => {
  it('reads the lists, suggests answers, and rejects ids that are not in the books', async () => {
    const org = oid();
    await makeDemoConnection(org);
    const ref = await netsuite.fetchReferenceData(await ctxOf(org));
    expect(ref.subsidiaries).toHaveLength(2);
    expect(ref.items.find((i) => i.id === '501').name).toMatch(/Base Price/);
    expect(ref.bankAccounts.map((a) => a.id)).toEqual(['101', '102', '103']);
    expect(ref.accounts).toBeUndefined();

    const projects = [{ id: 'p1', name: 'Residential' }];
    const suggested = netsuite.suggestMapping(ref, { projects });
    expect(suggested.items.default).toBe('501');
    expect(suggested.items.parking_charges).toBe('504');
    expect(suggested.items.discounts).toBe('510');
    expect(suggested.segmentType).toBe('class');
    expect(suggested.projects.p1).toBe('11');
    expect(suggested.subsidiary).toBeNull(); // two companies: a person must choose

    const cleaned = netsuite.cleanMapping(
      { ...MAPPING, subsidiary: '999', items: { default: '501', base_price: 'nope', $where: '1' }, extra: 'x' }, ref, { projects }
    );
    expect(cleaned.subsidiary).toBeNull();
    expect(cleaned.items).toEqual({ default: '501' });
    expect(cleaned.extra).toBeUndefined();
    expect(netsuite.validateMapping(cleaned, ref)).toContain('Choose your company (subsidiary).');
    expect(netsuite.validateMapping(netsuite.cleanMapping(MAPPING, ref, { projects }), ref)).toEqual([]);

    const schema = netsuite.mappingSchema({ projects, referenceData: ref });
    expect(schema.map((s) => s.id)).toEqual(['company', 'items', 'tax', 'deposit', 'projects']);
  });
});

// ─── Record bodies ──────────────────────────────────────────────────────────

describe('record bodies', () => {
  const invoice = {
    invoiceNumber: 'INV-1', invoiceDate: new Date('2026-11-30T20:00:00Z'), // 1 Dec in India
    lineItems: [
      { description: 'Base', category: 'base_price', totalPrice: 1000, gstAmount: 50 },
      { description: 'Parking', category: 'parking_charges', totalPrice: 100, gstAmount: 18 },
    ],
    financialSummary: { totalGstAmount: 68, totalAmount: 1168 },
  };

  it('uses the India calendar date and the matched items', () => {
    const { body, expectedTotal } = buildInvoiceBody(MAPPING, invoice, '77', 'PV-INV-1');
    expect(body.tranDate).toBe('2026-12-01');
    expect(body.entity).toEqual({ id: '77' });
    expect(body.item.items.map((l) => [l.item.id, l.amount])).toEqual([['501', 1000], ['504', 100], ['509', 68]]);
    expect(expectedTotal).toBe(1168);
  });

  it('leaves GST out when NetSuite calculates it', () => {
    const { body } = buildInvoiceBody({ ...MAPPING, taxMode: 'provider_calculates', gstItem: null }, invoice, '77', 'PV-INV-1');
    expect(body.item.items).toHaveLength(2);
  });

  it('refuses an invoice whose lines do not add up to its total', () => {
    const bad = { ...invoice, financialSummary: { totalGstAmount: 68, totalAmount: 5000 } };
    expect(() => buildInvoiceBody(MAPPING, bad, '77', 'PV-INV-1')).toThrow(/does not add up/);
  });

  it('tags the project when projects are matched', () => {
    const mapping = { ...MAPPING, segmentType: 'class', projects: { abc: '11' } };
    const { body } = buildInvoiceBody(mapping, { ...invoice, project: { _id: 'abc', name: 'P' } }, '77', 'PV-INV-1');
    expect(body.class).toEqual({ id: '11' });
  });

  it('drops an unusable phone or email instead of failing the buyer', () => {
    const body = buildCustomerBody(MAPPING, { firstName: 'Ravi', phone: '123', email: 'not-an-email' }, 'PV-CUST-1');
    expect(body.phone).toBeUndefined();
    expect(body.email).toBeUndefined();
    expect(body.lastName).toBe('-');
    expect(body.subsidiary).toEqual({ id: '1' });
  });

  it('sends a receipt to the bank matched for its payment method', () => {
    const txn = { amount: 500, paymentDate: new Date(), paymentMethod: 'bank_transfer', transactionNumber: 'T1' };
    expect(buildPaymentBody(MAPPING, txn, '77', 'PV-PAY-1')).toMatchObject({ account: { id: '101' }, undepFunds: false, payment: 500 });
    expect(buildPaymentBody(MAPPING, { ...txn, paymentMethod: 'cash' }, '77', 'PV-PAY-1')).toMatchObject({ undepFunds: true });
    expect(() => buildPaymentBody(MAPPING, { ...txn, amount: 0 }, '77', 'PV-PAY-1')).toThrow();
  });
});

// ─── Syncing ────────────────────────────────────────────────────────────────

describe('sync', () => {
  it('sends the buyer, the invoice and the receipt, with matching totals', async () => {
    const org = oid();
    const connection = await activate(await makeDemoConnection(org));
    const { lead, invoice, payment } = await seedSale(org);

    const result = await sync.runSync(org);
    expect(result).toMatchObject({ started: true, sent: 3, failed: 0 });

    const rows = await AccountingSyncRecord.find({ connection: connection._id }).lean();
    expect(rows.map((r) => [r.flow, r.status]).sort()).toEqual([['customers', 'synced'], ['invoices', 'synced'], ['payments', 'synced']]);
    expect(rows.find((r) => r.flow === 'invoices')).toMatchObject({ label: invoice.invoiceNumber, amount: 1148000 });

    const stored = await DemoNetsuiteRecord.find({ account: connection.accountId }).lean();
    const ns = Object.fromEntries(stored.map((r) => [r.recordType, r]));
    expect(ns.customer.externalId).toBe(`PV-CUST-${lead._id}`);
    expect(ns.customer.body).toMatchObject({ firstName: 'Asha', lastName: 'Rao', subsidiary: { id: '1' } });
    expect(ns.invoice.body.entity.id).toBe(ns.customer.internalId);
    // GST sent as its own line on a non-taxed item, but the practice tax engine
    // also taxes the base price and parking lines: the totals differ, and the
    // log must say so rather than hide it.
    expect(rows.find((r) => r.flow === 'invoices').warning).toMatch(/Totals differ/);
    expect(ns.customerpayment.externalId).toBe(`PV-PAY-${payment._id}`);
    expect(ns.customerpayment.body).toMatchObject({ payment: 250000, account: { id: '101' }, customer: { id: ns.customer.internalId } });

    const after = await AccountingConnection.findById(connection._id);
    expect(after.syncLockUntil).toBeNull();
    expect(after.lastSync).toMatchObject({ sent: 3, failed: 0, trigger: 'manual' });
  });

  it('reports no difference when NetSuite calculates the same GST', async () => {
    const org = oid();
    const connection = await activate(await makeDemoConnection(org), { ...MAPPING, taxMode: 'provider_calculates', gstItem: null });
    await seedSale(org);
    await sync.runSync(org);
    const invoiceRow = await AccountingSyncRecord.findOne({ connection: connection._id, flow: 'invoices' });
    // Practice engine: 5% of 10,00,000 + 18% of 1,00,000 + 0% of the discount = 68,000.
    expect(invoiceRow.status).toBe('synced');
    expect(invoiceRow.warning).toBeNull();
  });

  it('sends nothing twice', async () => {
    const org = oid();
    const connection = await activate(await makeDemoConnection(org));
    await seedSale(org);
    await sync.runSync(org);
    const second = await sync.runSync(org);
    expect(second).toMatchObject({ sent: 0, failed: 0 });
    expect(await DemoNetsuiteRecord.countDocuments({ account: connection.accountId })).toBe(3);
  });

  it('does not create a duplicate when our own log was lost after a successful send', async () => {
    const org = oid();
    const connection = await activate(await makeDemoConnection(org));
    await seedSale(org);
    await sync.runSync(org);
    await AccountingSyncRecord.deleteMany({ connection: connection._id });
    const again = await sync.runSync(org);
    expect(again).toMatchObject({ sent: 3, failed: 0 });
    expect(await DemoNetsuiteRecord.countDocuments({ account: connection.accountId })).toBe(3);
  });

  it('never sends records dated before the start date', async () => {
    const org = oid();
    const connection = await activate(await makeDemoConnection(org, { syncFrom: new Date(Date.now() - DAY) }));
    await seedSale(org, { daysAgo: 10 });
    const result = await sync.runSync(org);
    expect(result).toMatchObject({ sent: 0, failed: 0 });
    expect(await DemoNetsuiteRecord.countDocuments({ account: connection.accountId })).toBe(0);
  });

  it('does not send drafts, cancelled invoices or bounced payments', async () => {
    const org = oid();
    const connection = await activate(await makeDemoConnection(org));
    const { invoice, payment } = await seedSale(org);
    await Invoice.collection.updateOne({ _id: invoice._id }, { $set: { status: 'draft' } });
    await PaymentTransaction.collection.updateOne({ _id: payment._id }, { $set: { status: 'bounced' } });
    const result = await sync.runSync(org);
    expect(result.sent).toBe(1); // the buyer only
    expect(await DemoNetsuiteRecord.countDocuments({ account: connection.accountId, recordType: { $ne: 'customer' } })).toBe(0);
  });

  it('logs a plain-language failure, leaves other records alone, and succeeds on retry once fixed', async () => {
    const org = oid();
    // Item 999 does not exist in the books.
    const connection = await activate(await makeDemoConnection(org), { ...MAPPING, items: { default: '999' } });
    await seedSale(org);

    const first = await sync.runSync(org);
    expect(first).toMatchObject({ sent: 2, failed: 1 });
    const failed = await AccountingSyncRecord.findOne({ connection: connection._id, status: 'failed' });
    expect(failed.flow).toBe('invoices');
    expect(failed.error).toMatch(/NetSuite did not accept this record/);
    expect(failed.error).toMatch(/Match your books/);
    expect(failed.retryable).toBe(false);
    expect(failed.errorDetail).toMatch(/INVALID_CONTENT/);

    // A person-fixable failure is not hammered by later runs.
    const second = await sync.runSync(org);
    expect(second).toMatchObject({ sent: 0, failed: 0 });

    await AccountingConnection.updateOne({ _id: connection._id }, { $set: { mapping: MAPPING } });
    const retried = await sync.retryRecord(org, failed._id);
    expect(retried.status).toBe('synced');
    expect(retried.error).toBeNull();
    expect(retried.attempts).toBe(2);
  });

  it('stops the run and marks the connection broken when the login stops working', async () => {
    const org = oid();
    const connection = await activate(await makeDemoConnection(org));
    await seedSale(org);
    await seedSale(org, { firstName: 'Vikram', lastName: 'Shah' });
    // The key on our side no longer matches the certificate the practice system holds.
    const other = await keys.generateKeyMaterial();
    await AccountingConnection.updateOne({ _id: connection._id }, { $set: { 'credentials.privateKey': encrypt(other.privateKeyPem) } });

    const result = await sync.runSync(org);
    expect(result.message).toMatch(/^Stopped:/);
    expect(result.failed).toBe(1); // stopped at the first record, did not fail them all
    const after = await AccountingConnection.findById(connection._id);
    expect(after.status).toBe('error');
    expect(after.syncLockUntil).toBeNull();
    const row = await AccountingSyncRecord.findOne({ connection: connection._id });
    expect(row.retryable).toBe(true); // not the record's fault
  });

  it('will not start while another run holds the lock, or when switched off', async () => {
    const org = oid();
    const connection = await activate(await makeDemoConnection(org));
    await AccountingConnection.updateOne({ _id: connection._id }, { $set: { syncLockUntil: new Date(Date.now() + 60000) } });
    expect(await sync.runSync(org)).toMatchObject({ started: false, message: 'A sync is already running.' });
    await AccountingConnection.updateOne({ _id: connection._id }, { $set: { syncLockUntil: null, status: 'paused' } });
    expect((await sync.runSync(org)).started).toBe(false);
  });

  it('keeps organizations apart', async () => {
    const orgA = oid(); const orgB = oid();
    const a = await activate(await makeDemoConnection(orgA));
    const b = await activate(await makeDemoConnection(orgB));
    await seedSale(orgA);
    await seedSale(orgB, { firstName: 'Meera', lastName: 'Iyer' });

    await sync.runSync(orgA);
    expect(await DemoNetsuiteRecord.countDocuments({ account: a.accountId })).toBe(3);
    expect(await DemoNetsuiteRecord.countDocuments({ account: b.accountId })).toBe(0);

    const rowOfA = await AccountingSyncRecord.findOne({ connection: a._id });
    await expect(sync.retryRecord(orgB, rowOfA._id)).rejects.toThrow(/not found/);
  });

  it('counts what is sent, failed and waiting', async () => {
    const org = oid();
    const connection = await activate(await makeDemoConnection(org));
    await seedSale(org);
    const before = await sync.getSummary(await AccountingConnection.findById(connection._id));
    expect(before.invoices).toMatchObject({ synced: 0, failed: 0, waiting: 1, enabled: true });
    await sync.runSync(org);
    const after = await sync.getSummary(await AccountingConnection.findById(connection._id));
    expect(after.customers).toMatchObject({ synced: 1, waiting: 0 });
    expect(after.payments).toMatchObject({ synced: 1, waiting: 0 });
  });
});

// ─── API handlers ───────────────────────────────────────────────────────────

describe('API', () => {
  const call = async (handler, { org, body = {}, query = {}, params = {} }) => {
    const req = { user: { _id: oid(), email: 'owner@example.com', organization: org }, body, query, params, get: () => 'jest', ip: '127.0.0.1', headers: {} };
    const res = {
      statusCode: 200, headers: {},
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
      setHeader(k, v) { this.headers[k] = v; },
      send(payload) { this.body = payload; return this; },
    };
    let error = null;
    await handler(req, res, (err) => { error = err || null; });
    return { res, error };
  };

  it('walks the whole setup in practice mode and never returns a secret', async () => {
    const org = oid();
    await seedSale(org);

    const connected = await call(controller.connectDemo, { org, body: { provider: 'netsuite' } });
    expect(connected.error).toBeNull();
    expect(connected.res.statusCode).toBe(201);
    expect(connected.res.body.data).toMatchObject({ mode: 'demo', status: 'setup', lastTestOk: true });
    expect(JSON.stringify(connected.res.body)).not.toMatch(/PRIVATE KEY|credentials|privateKey/);

    const again = await call(controller.connectDemo, { org, body: { provider: 'netsuite' } });
    expect(again.res.statusCode).toBe(409);

    const ref = await call(controller.getReferenceData, { org });
    expect(ref.res.body.data.schema.length).toBeGreaterThan(3);
    expect(ref.res.body.data.projects).toHaveLength(1);

    const tooEarly = await call(controller.saveSettings, { org, body: { active: true } });
    expect(tooEarly.res.statusCode).toBe(400);

    const incomplete = await call(controller.saveMapping, { org, body: { mapping: { ...MAPPING, subsidiary: null } } });
    expect(incomplete.res.statusCode).toBe(400);
    expect(incomplete.res.body.problems).toContain('Choose your company (subsidiary).');

    const mapped = await call(controller.saveMapping, { org, body: { mapping: MAPPING } });
    expect(mapped.res.body.data.status).toBe('paused');

    // Practice mode starts with receiving switched on; with that off too there is nothing to sync.
    const noFlows = await call(controller.saveSettings, { org, body: { active: true, inbound: { payments: { enabled: false } } } });
    expect(noFlows.res.statusCode).toBe(400);

    const future = await call(controller.saveSettings, { org, body: { syncFrom: new Date(Date.now() + DAY) } });
    expect(future.res.statusCode).toBe(400);

    const on = await call(controller.saveSettings, {
      org, body: { active: true, syncFrom: new Date(Date.now() - 30 * DAY), flows: { customers: { enabled: true }, invoices: { enabled: true }, payments: { enabled: true } } },
    });
    expect(on.res.body.data.status).toBe('active');

    await sync.runSync(org);
    const log = await call(controller.listRecords, { org, query: {} });
    expect(log.res.body.pagination.total).toBe(3);
    // GST was sent as its own line and the practice system also added tax: one "please check".
    const flagged = await call(controller.listRecords, { org, query: { status: 'warning' } });
    expect(flagged.res.body.data.map((r) => r.flow)).toEqual(['invoices']);
    expect(flagged.res.body.data[0].warning).toMatch(/Totals differ: PropVantage has ₹11,48,000/);
    const failedOnly = await call(controller.listRecords, { org, query: { status: 'failed' } });
    expect(failedOnly.res.body.pagination.total).toBe(0);
    const inbox = await call(controller.listDemoRecords, { org, query: { type: 'invoice' } });
    expect(inbox.res.body.data).toHaveLength(1);
    expect(inbox.res.body.data[0].body.total).toBeGreaterThan(0);

    const summary = await call(controller.getSyncSummary, { org });
    expect(summary.res.body.data.flows.invoices.synced).toBe(1);

    const gone = await call(controller.disconnect, { org });
    expect(gone.error).toBeNull();
    expect(await AccountingConnection.countDocuments({})).toBe(0);
    expect(await AccountingSyncRecord.countDocuments({})).toBe(0);
    expect(await DemoNetsuiteRecord.countDocuments({})).toBe(0);
  });

  it('issues a certificate for a real account and stores the private key only in encrypted form', async () => {
    const org = oid();
    const bad = await call(controller.startConnection, { org, body: { provider: 'netsuite', accountId: 'http://evil' } });
    expect(bad.res.statusCode).toBe(400);

    const started = await call(controller.startConnection, { org, body: { provider: 'netsuite', accountId: '1234567_sb1' } });
    expect(started.res.body.data).toMatchObject({ status: 'pending', accountId: '1234567_SB1', hasCertificate: true });

    const cert = await call(controller.downloadCertificate, { org });
    expect(cert.res.body).toMatch(/BEGIN CERTIFICATE/);
    expect(cert.res.body).not.toMatch(/PRIVATE KEY/);
    expect(new crypto.X509Certificate(cert.res.body).validTo).toBeTruthy();

    const raw = await AccountingConnection.collection.findOne({ organization: org });
    expect(raw.credentials.privateKey).not.toMatch(/PRIVATE KEY/);
    expect(raw.credentials.privateKey.split(':')).toHaveLength(3);

    const missing = await call(controller.verifyConnection, { org, body: { credentials: { clientId: 'abc' } } });
    expect(missing.res.statusCode).toBe(400);

    const notYet = await call(controller.getReferenceData, { org });
    expect(notYet.res.statusCode).toBe(404);
  });
});
