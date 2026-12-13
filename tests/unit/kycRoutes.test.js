// tests/unit/kycRoutes.test.js
// The identity-check routes end to end, with an in-memory database: the real
// route file and permission checks (only sign-in is stood in for), the free
// checks, Aadhaar (test-key signed), the company's provider (a fake one), the
// check log — and that nothing beyond the last 4 digits of Aadhaar is stored.
import { jest } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const users = new Map();
const actualAuth = await import('../../middleware/authMiddleware.js');
jest.unstable_mockModule('../../middleware/authMiddleware.js', () => ({
  ...actualAuth,
  protect: (req, res, next) => {
    const u = users.get(req.headers['x-test-user']);
    if (!u) { res.status(401); return next(new Error('Please sign in to continue.')); }
    req.user = u.user;
    req.isOwner = u.isOwner;
    req.userPermissions = u.permissions;
    req.hasFullProjectAccess = true;
    return next();
  },
}));

const { default: kycRoutes } = await import('../../routes/kycRoutes.js');
const { setKycHttpForTesting } = await import('../../controllers/kycController.js');
const { setCertificatesForTesting } = await import('../../services/kyc/aadhaar/certs.js');
const { default: Organization } = await import('../../models/organizationModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: ChannelPartner } = await import('../../models/channelPartnerModel.js');
const { default: KycRecord } = await import('../../models/kycRecordModel.js');
const { default: KycCheckLog } = await import('../../models/kycCheckLogModel.js');
const { default: KycProviderConnection } = await import('../../models/kycProviderConnectionModel.js');
const { makeTestKey, testCert, makeSecureQr, makeOfflineZip } = await import('./helpers/kycAadhaarFixtures.js');

jest.setTimeout(120000);

const uidai = makeTestKey();
const stranger = makeTestKey();
let mongod; let app; let devOrg; let cpOrg; let lead; let firm;
const oid = () => new mongoose.Types.ObjectId();

const addUser = (name, { org, isOwner = false, permissions = [], role = 'Sales Manager' }) => {
  users.set(name, { user: { _id: oid(), organization: org._id, role, email: `${name}@example.com`, firstName: name, lastName: 'Test' }, isOwner, permissions });
};

// The fake provider: answers like Surepass.
let providerCalls = [];
let providerReply = () => ({ status: 200, data: { success: true, data: { full_name: 'RAJESH SHARMA' } } });
const fakeHttp = async (config) => { providerCalls.push(config); return providerReply(config); };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([KycRecord.init(), KycCheckLog.init(), KycProviderConnection.init()]);
  setCertificatesForTesting([testCert(uidai)]);
  setKycHttpForTesting(fakeHttp);

  devOrg = await Organization.create({ name: 'Test Developer', type: 'builder', country: 'India', city: 'Pune' });
  cpOrg = await Organization.create({ name: 'Rao Realty', type: 'channel_partner', country: 'India', city: 'Pune', category: 'broker_firm' });
  addUser('owner', { org: devOrg, isOwner: true });
  addUser('finance', { org: devOrg, permissions: ['kyc:check', 'leads:view'], role: 'Finance Manager' });
  addUser('exec', { org: devOrg, permissions: ['leads:view'], role: 'Sales Executive' });
  addUser('cpowner', { org: cpOrg, isOwner: true });
  addUser('cpagent', { org: cpOrg, permissions: ['cp_org:view'] });

  app = express();
  app.use(express.json());
  app.use('/api/kyc', kycRoutes);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(res.statusCode && res.statusCode !== 200 ? res.statusCode : 500).json({ message: err.message }));
});

afterAll(async () => {
  setCertificatesForTesting(null);
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  providerCalls = [];
  await Promise.all([KycRecord.deleteMany({}), KycCheckLog.deleteMany({}), KycProviderConnection.deleteMany({}),
    Lead.collection.deleteMany({}), ChannelPartner.collection.deleteMany({})]);
  lead = await Lead.create({
    organization: devOrg._id, project: oid(), firstName: 'Rajesh', lastName: 'Kumar Sharma', phone: '9000000001',
    profile: { dateOfBirth: new Date('1985-04-12T00:00:00Z') },
    kyc: { pan: 'ABCPS1234K' },
    coApplicants: [{ name: 'Sunita Sharma', relation: 'Spouse', pan: 'ABCPS5678L', dateOfBirth: new Date('1987-01-20T00:00:00Z') }],
  });
  firm = await ChannelPartner.create({
    organization: devOrg._id, firmName: 'Fast Track Estates', category: 'broker_firm', pan: 'AAPFU0939F', gstin: '27AAPFU0939F1ZV',
  });
});

const as = (who) => ({ 'x-test-user': who });
const person = (view, key) => view.people.find((p) => p.person === key);

describe('permissions', () => {
  test('anyone who can see the lead sees results; only kyc:check runs checks', async () => {
    const view = await request(app).get(`/api/kyc/leads/${lead._id}`).set(as('exec'));
    expect(view.status).toBe(200);
    expect(view.body.data.canCheck).toBe(false);
    const run = await request(app).post(`/api/kyc/leads/${lead._id}/pan`).set(as('exec')).send({ person: 'buyer' });
    expect(run.status).toBe(403);
  });

  test('a sales executive cannot open someone else\'s lead', async () => {
    await Lead.updateOne({ _id: lead._id }, { $set: { assignedTo: oid() } });
    const res = await request(app).get(`/api/kyc/leads/${lead._id}`).set(as('exec'));
    expect(res.status).toBe(403);
  });

  test('provider settings are for the owner only (kyc:manage_provider)', async () => {
    expect((await request(app).get('/api/kyc/provider').set(as('finance'))).status).toBe(403);
    expect((await request(app).get('/api/kyc/provider').set(as('owner'))).status).toBe(200);
  });

  test('a developer cannot open a partner\'s own-firm checks, and a partner cannot open a lead', async () => {
    expect((await request(app).get('/api/kyc/my-firm').set(as('owner'))).status).toBe(403);
    expect((await request(app).get(`/api/kyc/leads/${lead._id}`).set(as('cpowner'))).status).toBe(403);
  });

  test('another organisation\'s lead is not found', async () => {
    const other = await Lead.create({ organization: oid(), project: oid(), firstName: 'X', phone: '9000000002' });
    expect((await request(app).get(`/api/kyc/leads/${other._id}`).set(as('owner'))).status).toBe(404);
  });
});

describe('free PAN and GST checks', () => {
  test('buyer PAN: looks right, masked, logged as free', async () => {
    const res = await request(app).post(`/api/kyc/leads/${lead._id}/pan`).set(as('finance')).send({ person: 'buyer' });
    expect(res.status).toBe(200);
    const pan = person(res.body.data, 'buyer').checks.pan;
    expect(pan.onFile).toBe('XXXXXX234K');
    expect(pan.result.status).toBe('looks_right');
    expect(pan.result.details).toEqual(expect.arrayContaining([{ label: 'Holder type', value: 'Person' }]));
    expect(JSON.stringify(res.body)).not.toContain('ABCPS1234K');
    const log = await KycCheckLog.findOne({ kind: 'pan' }).lean();
    expect(log.billable).toBe(false);
    expect(log.valueHint).toBe('XXXXXX234K');
  });

  test('buyer GST number typed in the check is kept encrypted and checked', async () => {
    const res = await request(app).post(`/api/kyc/leads/${lead._id}/gstin`).set(as('finance')).send({ person: 'buyer', gstin: '27AAPFU0939F1ZV' });
    expect(res.status).toBe(200);
    const g = person(res.body.data, 'buyer').checks.gstin;
    expect(g.result.status).toBe('looks_right');
    expect(g.onFile).toBe('27XXXXXXXXXX1ZV');
    expect(g.result.warnings.join(' ')).toMatch(/not the same as the buyer's PAN/);
    const raw = await KycRecord.collection.findOne({ person: 'buyer' });
    expect(raw.onFile.gstin).not.toContain('27AAPFU0939F1ZV');
  });

  test('channel partner firm: GST number masked for someone who does not pay commission', async () => {
    const res = await request(app).post(`/api/kyc/channel-partners/${firm._id}/gstin`).set(as('finance')).send({});
    expect(res.status).toBe(200);
    const g = person(res.body.data, 'firm').checks.gstin;
    expect(g.onFile).toBe('27XXXXXXXXXX1ZV');
    expect(g.result.status).toBe('looks_right');
  });

  test('the same PAN on two buyers is warned about (found by keyed hash)', async () => {
    const twin = await Lead.create({ organization: devOrg._id, project: lead.project, firstName: 'Ramesh', lastName: 'Shah', phone: '9000000003', kyc: { pan: 'ABCPS1234K' } });
    await request(app).post(`/api/kyc/leads/${lead._id}/pan`).set(as('finance')).send({ person: 'buyer' });
    const res = await request(app).post(`/api/kyc/leads/${twin._id}/pan`).set(as('finance')).send({ person: 'buyer' });
    const pan = person(res.body.data, 'buyer').checks.pan;
    expect(pan.result.duplicates).toHaveLength(1);
    expect(pan.result.warnings.join(' ')).toMatch(/same PAN is also on: Rajesh Kumar Sharma \(buyer\)/);
    const raw = await KycRecord.collection.findOne({ subjectId: twin._id });
    expect(raw.panHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(raw)).not.toContain('ABCPS1234K');
  });
});

describe('Aadhaar', () => {
  const FORBIDDEN = ['20190308114407437', '12-04-1985', 'Kothrud', '411038', 'S/O', '/9j/4AAQ', 'Paud Road'];

  test('Secure QR: genuine, name and date of birth match; only the last 4 and the name are kept', async () => {
    const qrText = makeSecureQr({ privateKey: uidai.privateKey, name: 'Rajesh Kumar Sharma' });
    const res = await request(app).post(`/api/kyc/leads/${lead._id}/aadhaar/qr`).set(as('finance')).send({ person: 'buyer', qrText });
    expect(res.status).toBe(200);
    const a = person(res.body.data, 'buyer').checks.aadhaar;
    expect(a.result.status).toBe('verified');
    expect(a.result.label).toBe('Checked ✓ name matches');
    expect(a.result.details).toEqual(expect.arrayContaining([{ label: 'Aadhaar', value: 'XXXX XXXX 4821' }, { label: 'Date of birth', value: 'Matches' }]));

    const raw = await KycRecord.collection.findOne({ person: 'buyer' });
    expect(Object.keys(raw.aadhaar).sort()).toEqual(
      ['checkedAt', 'checkedBy', 'dobMatch', 'last4', 'method', 'nameMatch', 'nameOnAadhaar', 'status'].sort()
    );
    expect(raw.aadhaar.last4).toBe('4821');
    const everything = JSON.stringify(raw) + JSON.stringify(await KycCheckLog.collection.find({}).toArray()) + JSON.stringify(res.body);
    for (const bit of [...FORBIDDEN, qrText.slice(0, 40)]) expect(everything).not.toContain(bit);

    // The verified last 4 digits are filled in on the buyer's details.
    expect((await Lead.findById(lead._id).lean()).kyc.aadhaarLast4).toBe('4821');
  });

  test('Secure QR signed by someone else: not valid, and nothing from it is kept', async () => {
    const qrText = makeSecureQr({ privateKey: stranger.privateKey });
    const res = await request(app).post(`/api/kyc/leads/${lead._id}/aadhaar/qr`).set(as('finance')).send({ person: 'buyer', qrText });
    expect(person(res.body.data, 'buyer').checks.aadhaar.result.status).toBe('not_valid');
    const raw = await KycRecord.collection.findOne({ person: 'buyer' });
    expect(raw.aadhaar.last4).toBeUndefined();
    expect(raw.aadhaar.nameOnAadhaar).toBeUndefined();
    expect((await Lead.findById(lead._id).lean()).kyc.aadhaarLast4).toBeUndefined();
  });

  test('a different name on Aadhaar shows "Name differs"', async () => {
    const qrText = makeSecureQr({ privateKey: uidai.privateKey, name: 'Priya Mehta' });
    const res = await request(app).post(`/api/kyc/leads/${lead._id}/aadhaar/qr`).set(as('finance')).send({ person: 'buyer', qrText });
    expect(person(res.body.data, 'buyer').checks.aadhaar.result.label).toBe('Name differs');
  });

  test('offline file for a co-applicant: genuine; wrong share code is refused and keeps nothing', async () => {
    const zip = makeOfflineZip({ privateKey: uidai.privateKey, name: 'Sunita Sharma', dob: '20-01-1987', last4: '7310' }, '5521');
    const wrong = await request(app).post(`/api/kyc/leads/${lead._id}/aadhaar/offline`).set(as('finance'))
      .field('person', 'co:0').field('shareCode', '1111').attach('file', zip, 'offlineaadhaar.zip');
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toMatch(/share code is not right/);
    expect(await KycRecord.countDocuments({ person: 'co:0' })).toBe(0);

    const ok = await request(app).post(`/api/kyc/leads/${lead._id}/aadhaar/offline`).set(as('finance'))
      .field('person', 'co:0').field('shareCode', '5521').attach('file', zip, 'offlineaadhaar.zip');
    expect(ok.status).toBe(200);
    const a = person(ok.body.data, 'co:0').checks.aadhaar;
    expect(a.result.status).toBe('verified');
    expect(a.result.methodLabel).toBe('Aadhaar offline file');
    const raw = await KycRecord.collection.findOne({ person: 'co:0' });
    expect(raw.aadhaar.last4).toBe('7310');
    for (const bit of ['20-01-1987', '20190308114407437', '/9j/4AAQ', '411038']) expect(JSON.stringify(raw)).not.toContain(bit);
    expect((await Lead.findById(lead._id).lean()).coApplicants[0].aadhaarLast4).toBe('7310');
  });

  test('with no UIDAI certificate installed, Aadhaar checking says so and keeps nothing', async () => {
    setCertificatesForTesting([]);
    try {
      const view = await request(app).get(`/api/kyc/leads/${lead._id}`).set(as('finance'));
      expect(view.body.data.aadhaarReady).toBe(false);
      const res = await request(app).post(`/api/kyc/leads/${lead._id}/aadhaar/qr`).set(as('finance'))
        .send({ person: 'buyer', qrText: makeSecureQr({ privateKey: uidai.privateKey }) });
      expect(res.status).toBe(503);
      expect(res.body.message).toMatch(/not switched on yet/);
      expect(await KycRecord.countDocuments({})).toBe(0);
    } finally {
      setCertificatesForTesting([testCert(uidai)]);
    }
  });
});

describe('the company\'s own provider account', () => {
  const connect = () => request(app).put('/api/kyc/provider').set(as('owner')).send({ provider: 'surepass', environment: 'live', key: 'sp_live_secret_9F3K' });

  test('connecting tests the key, stores it encrypted, and shows only the last 4', async () => {
    providerReply = () => ({ status: 422, data: { success: false } });
    const res = await connect();
    expect(res.status).toBe(200);
    expect(res.body.data.connection.keyHint).toBe('••••9F3K');
    expect(JSON.stringify(res.body)).not.toContain('sp_live_secret');
    const raw = await KycProviderConnection.collection.findOne({});
    expect(raw.credentials.key).not.toContain('sp_live_secret');
    expect(providerCalls[0].headers.Authorization).toBe('Bearer sp_live_secret_9F3K');
  });

  test('a key the provider refuses is not saved', async () => {
    providerReply = () => ({ status: 401, data: {} });
    const res = await connect();
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/did not accept your key/);
    expect(await KycProviderConnection.countDocuments({})).toBe(0);
  });

  test('checks then go to the provider, are logged as paid, and counted for the month', async () => {
    providerReply = () => ({ status: 422, data: {} });
    await connect();
    providerReply = () => ({ status: 200, data: { success: true, data: { full_name: 'RAJESH KUMAR SHARMA' } } });
    providerCalls = [];
    const res = await request(app).post(`/api/kyc/leads/${lead._id}/pan`).set(as('finance')).send({ person: 'buyer' });
    const pan = person(res.body.data, 'buyer').checks.pan;
    expect(pan.result.status).toBe('verified');
    expect(pan.result.methodLabel).toBe('Checked with Surepass');
    expect(pan.result.details).toEqual(expect.arrayContaining([{ label: 'Name as per Income Tax', value: 'RAJESH KUMAR SHARMA' }]));
    expect(providerCalls).toHaveLength(1);
    expect(providerCalls[0].data).toEqual({ id_number: 'ABCPS1234K' });

    // A second click within a minute does not pay twice.
    await request(app).post(`/api/kyc/leads/${lead._id}/pan`).set(as('finance')).send({ person: 'buyer' });
    expect(providerCalls).toHaveLength(1);

    const settings = await request(app).get('/api/kyc/provider').set(as('owner'));
    expect(settings.body.data.usage.thisMonth.total).toBe(1);
    expect(settings.body.data.usage.thisMonth.byKind).toEqual({ pan: 1 });
    const log = await request(app).get('/api/kyc/provider/log').set(as('owner'));
    expect(log.body.data.items[0]).toEqual(expect.objectContaining({ what: 'PAN', number: 'XXXXXX234K', paid: true, result: 'Checked ✓ name matches' }));
  });

  test('a number that fails the free check is never sent (no charge)', async () => {
    providerReply = () => ({ status: 422, data: {} });
    await connect();
    await Lead.updateOne({ _id: lead._id }, { $set: { 'kyc.pan': 'ABCZS1234K' } });
    providerCalls = [];
    const res = await request(app).post(`/api/kyc/leads/${lead._id}/pan`).set(as('finance')).send({ person: 'buyer' });
    expect(person(res.body.data, 'buyer').checks.pan.result.status).toBe('not_valid');
    expect(providerCalls).toHaveLength(0);
  });

  test('if the provider is down, the free result is shown with a plain note', async () => {
    providerReply = () => ({ status: 422, data: {} });
    await connect();
    providerReply = () => { throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }); };
    const res = await request(app).post(`/api/kyc/leads/${lead._id}/pan`).set(as('finance')).send({ person: 'buyer' });
    const pan = person(res.body.data, 'buyer').checks.pan;
    expect(pan.result.status).toBe('looks_right');
    expect(pan.result.warnings.join(' ')).toMatch(/could not reach Surepass/);
  });
});

describe('a channel partner\'s own firm', () => {
  test('the partner owner types and checks the firm\'s PAN; it is kept encrypted', async () => {
    const res = await request(app).post('/api/kyc/my-firm/pan').set(as('cpowner')).send({ pan: 'AAPFR1234K' });
    expect(res.status).toBe(200);
    const pan = person(res.body.data, 'firm').checks.pan;
    expect(pan.onFile).toBe('XXXXXX234K');
    expect(pan.result.status).toBe('looks_right');
    const raw = await KycRecord.collection.findOne({ subjectType: 'cp_org' });
    expect(raw.onFile.pan).not.toContain('AAPFR1234K');
  });

  test('a partner agent can see but not run the check', async () => {
    expect((await request(app).get('/api/kyc/my-firm').set(as('cpagent'))).status).toBe(200);
    expect((await request(app).post('/api/kyc/my-firm/pan').set(as('cpagent')).send({ pan: 'AAPFR1234K' })).status).toBe(403);
  });
});
