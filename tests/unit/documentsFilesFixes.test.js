// tests/unit/documentsFilesFixes.test.js
// Documents and files, end to end through the real routes against an
// in-memory database (never the live one) with storage faked:
//  - documents/search and documents/analytics are reachable (not taken as an id)
//  - approve / reject answer 200 and are logged
//  - a new version can be uploaded
//  - documents/upload answers 201, and a failure after the file reached storage
//    deletes the stored file again
//  - files/upload accepts the new record kinds, maps Payment / Commission to
//    their real models, and refuses bad input before anything is stored
//  - site photos and contractor papers can be added, and leave nothing behind
//    when they fail
// Every name, number and amount here is made up.
import { jest } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

// ─── Fake storage ───────────────────────────────────────────────────────────
const stored = new Set();
const deleted = [];
let counter = 0;
jest.unstable_mockModule('../../services/s3Service.js', () => ({
  uploadFileToS3: jest.fn(async (file, folder) => {
    const s3Key = `${folder}/${++counter}-${file.originalname}`;
    stored.add(s3Key);
    return { url: `https://bucket.s3.us-east-1.amazonaws.com/${s3Key}`, s3Key };
  }),
  deleteFileFromS3: jest.fn(async (s3Key) => { stored.delete(s3Key); deleted.push(s3Key); return true; }),
  getPresignedDownloadUrl: jest.fn(async (s3Key) => `https://signed.example/${s3Key}?X-Amz-Signature=test`),
}));

// ─── Fake sign-in: the x-test-user header picks a person ───────────────────
const people = new Map();
const actualAuth = await import('../../middleware/authMiddleware.js');
jest.unstable_mockModule('../../middleware/authMiddleware.js', () => ({
  ...actualAuth,
  protect: (req, res, next) => {
    const u = people.get(req.headers['x-test-user']);
    if (!u) { res.status(401); return next(new Error('Please sign in to continue.')); }
    req.user = u;
    req.isOwner = true;
    req.userPermissions = [];
    req.hasFullProjectAccess = true;
    return next();
  },
}));

const { default: File } = await import('../../models/fileModel.js');
const { default: DocumentCategory } = await import('../../models/documentCategoryModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Task } = await import('../../models/taskModel.js');
const { default: PaymentTransaction } = await import('../../models/paymentTransactionModel.js');
const { default: ConstructionMilestone } = await import('../../models/constructionMilestoneModel.js');
const { default: Contractor } = await import('../../models/contractorModel.js');
const { default: documentRoutes } = await import('../../routes/documentRoutes.js');
const { default: documentApprovalRoutes } = await import('../../routes/documentApprovalRoutes.js');
const { default: fileRoutes } = await import('../../routes/fileRoutes.js');
const { default: constructionRoutes } = await import('../../routes/constructionRoutes.js');
const { default: contractorRoutes } = await import('../../routes/contractorRoutes.js');
const { errorHandler } = await import('../../middleware/errorMiddleware.js');
const { resolveResourceType } = await import('../../services/storedFiles.js');

jest.setTimeout(120000);

const oid = () => new mongoose.Types.ObjectId();
const ORG = oid();
const OWNER = { _id: oid(), organization: ORG, firstName: 'Asha', lastName: 'Test', role: 'Business Head' };
const APPROVER = { _id: oid(), organization: ORG, firstName: 'Ravi', lastName: 'Test', role: 'Sales Head' };
people.set('owner', OWNER);
people.set('approver', APPROVER);

// Mounted in the same order as server.js.
const app = express();
app.use(express.json());
app.use('/api/files', fileRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/documents', documentApprovalRoutes);
app.use('/api/construction', constructionRoutes);
app.use('/api/contractors', contractorRoutes);
app.use(errorHandler);

const PDF = Buffer.from('%PDF-1.4 test');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let mongod;
let lead;
let plainCategory;
let approvalCategory;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await File.init().catch(() => {}); // the text index documents/search needs
  lead = await Lead.collection.insertOne({ organization: ORG, firstName: 'Test', lastName: 'Buyer', phone: '9000000001' })
    .then((r) => ({ _id: r.insertedId }));
  plainCategory = await DocumentCategory.create({ organization: ORG, name: 'Other', type: 'Other', createdBy: OWNER._id });
  approvalCategory = await DocumentCategory.create({
    organization: ORG, name: 'Agreements', type: 'Legal', createdBy: OWNER._id, requiresApproval: true,
    approvalWorkflow: { approvers: [APPROVER._id], requiredApprovals: 1 },
  });
});
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(() => { deleted.length = 0; });

const uploadDocument = (fields, file = PDF, name = 'agreement.pdf', type = 'application/pdf') => {
  let r = request(app).post('/api/documents/upload').set('x-test-user', 'owner');
  for (const [k, v] of Object.entries(fields)) r = r.field(k, String(v));
  return r.attach('file', file, { filename: name, contentType: type });
};

describe('documents', () => {
  test('documents/upload answers 201, works out the extension and logs the upload', async () => {
    const res = await uploadDocument({ associatedResource: lead._id, resourceType: 'Lead', categoryId: plainCategory._id, title: 'Sale agreement' });
    expect(res.status).toBe(201);
    expect(res.body.data.fileExtension).toBe('pdf');
    const saved = await File.findById(res.body.data._id).lean();
    expect(saved.accessLog.map((a) => a.action)).toEqual(['upload']);
    expect(stored.has(saved.s3Key)).toBe(true);
  });

  test('a document that needs approval gets a pending decision for each named approver', async () => {
    const res = await uploadDocument({ associatedResource: lead._id, resourceType: 'Lead', categoryId: approvalCategory._id });
    expect(res.status).toBe(201);
    expect(res.body.requiresApproval).toBe(true);
    expect(res.body.data.approvalWorkflow.approvals).toEqual([
      expect.objectContaining({ approver: String(APPROVER._id), status: 'pending' }),
    ]);
    const pending = await request(app).get('/api/documents/approvals/pending').set('x-test-user', 'approver');
    expect(pending.status).toBe(200);
    expect(pending.body.data.documents.map((d) => d._id)).toContain(res.body.data._id);
  });

  test('a failure after the file reached storage deletes the stored file', async () => {
    const spy = jest.spyOn(File, 'create').mockRejectedValueOnce(new Error('database is busy'));
    const res = await uploadDocument({ associatedResource: lead._id, resourceType: 'Lead', categoryId: plainCategory._id });
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(deleted).toHaveLength(1);
    expect(stored.has(deleted[0])).toBe(false);
  });

  test('an unknown record kind is refused before anything is stored', async () => {
    const before = counter;
    const res = await uploadDocument({ associatedResource: lead._id, resourceType: 'Spaceship', categoryId: plainCategory._id });
    expect(res.status).toBe(400);
    expect(counter).toBe(before);
  });

  test('documents/search and documents/analytics are reachable', async () => {
    await uploadDocument({ associatedResource: lead._id, resourceType: 'Lead', categoryId: plainCategory._id, title: 'Possession letter' });
    const search = await request(app).get('/api/documents/search?q=possession').set('x-test-user', 'owner');
    expect(search.status).toBe(200);
    expect(search.body.data.documents.map((d) => d.title)).toContain('Possession letter');

    const analytics = await request(app).get('/api/documents/analytics').set('x-test-user', 'owner');
    expect(analytics.status).toBe(200);
    expect(analytics.body.data.analytics.statusDistribution.length).toBeGreaterThan(0);
  });

  test('approve answers 200 and is logged', async () => {
    const up = await uploadDocument({ associatedResource: lead._id, resourceType: 'Lead', categoryId: approvalCategory._id });
    const res = await request(app).post(`/api/documents/${up.body.data._id}/approve`).set('x-test-user', 'approver').send({ comment: 'Looks right' });
    expect(res.status).toBe(200);
    expect(res.body.data.approvalStatus).toBe('approved');
    const saved = await File.findById(up.body.data._id).lean();
    expect(saved.approvalStatus).toBe('approved');
    expect(saved.accessLog.map((a) => a.action)).toEqual(['upload', 'approve']);
  });

  test('reject answers 200 and is logged', async () => {
    const up = await uploadDocument({ associatedResource: lead._id, resourceType: 'Lead', categoryId: approvalCategory._id });
    const res = await request(app).post(`/api/documents/${up.body.data._id}/reject`).set('x-test-user', 'approver').send({ comment: 'Wrong unit number' });
    expect(res.status).toBe(200);
    const saved = await File.findById(up.body.data._id).lean();
    expect(saved.approvalStatus).toBe('rejected');
    expect(saved.accessLog.map((a) => a.action)).toEqual(['upload', 'reject']);
  });

  test('a new version can be uploaded; the old one stops being the latest', async () => {
    const up = await uploadDocument({ associatedResource: lead._id, resourceType: 'Lead', categoryId: plainCategory._id });
    const res = await request(app).post(`/api/documents/${up.body.data._id}/new-version`).set('x-test-user', 'owner')
      .field('changeLog', 'Signed copy').attach('file', PDF, { filename: 'agreement-signed.PDF', contentType: 'application/pdf' });
    expect(res.status).toBe(201);
    expect(res.body.data.version).toBe(2);
    expect(res.body.data.fileExtension).toBe('pdf');
    expect((await File.findById(up.body.data._id).lean()).isLatestVersion).toBe(false);
  });

  test('a failed new version deletes its stored file and keeps the old one the latest', async () => {
    const up = await uploadDocument({ associatedResource: lead._id, resourceType: 'Lead', categoryId: plainCategory._id });
    const spy = jest.spyOn(File, 'create').mockRejectedValueOnce(new Error('database is busy'));
    const res = await request(app).post(`/api/documents/${up.body.data._id}/new-version`).set('x-test-user', 'owner')
      .attach('file', PDF, { filename: 'v2.pdf', contentType: 'application/pdf' });
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(deleted).toHaveLength(1);
    expect((await File.findById(up.body.data._id).lean()).isLatestVersion).toBe(true);
  });
});

describe('files/upload', () => {
  const uploadFile = (fields) => {
    let r = request(app).post('/api/files/upload').set('x-test-user', 'owner');
    for (const [k, v] of Object.entries(fields)) r = r.field(k, String(v));
    return r.attach('file', PDF, { filename: 'note.pdf', contentType: 'application/pdf' });
  };

  test('maps the older names to the real models, and knows the new record kinds', () => {
    expect(resolveResourceType('Payment')).toBe('PaymentTransaction');
    expect(resolveResourceType('Commission')).toBe('CommissionRecord');
    for (const t of ['Task', 'ConstructionMilestone', 'Contractor', 'SupportTicket', 'Conversation', 'Lead']) {
      expect(resolveResourceType(t)).toBe(t);
    }
    expect(resolveResourceType('Spaceship')).toBeNull();
  });

  test('keeps a file with a task', async () => {
    const task = await Task.collection.insertOne({ organization: ORG, title: 'Collect cheque' }).then((r) => r.insertedId);
    const res = await uploadFile({ associatedResource: task, resourceType: 'Task', category: plainCategory._id });
    expect(res.body.message).toBeUndefined();
    expect(res.status).toBe(201);
    expect(res.body.resourceType).toBe('Task');
  });

  test('keeps a file with a payment (sent as "Payment")', async () => {
    const pay = await PaymentTransaction.collection.insertOne({ organization: ORG, amount: 100000 }).then((r) => r.insertedId);
    const res = await uploadFile({ associatedResource: pay, resourceType: 'Payment', category: plainCategory._id });
    expect(res.status).toBe(201);
    expect(res.body.resourceType).toBe('PaymentTransaction');
  });

  test('refuses a category that is not a kind of paper, before storing anything', async () => {
    const before = counter;
    const res = await uploadFile({ associatedResource: lead._id, resourceType: 'Lead', category: 'progress_photo' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Please choose a kind of paper for this file.');
    expect(counter).toBe(before);
  });

  test('a record in another company is not found, and nothing is stored', async () => {
    const other = await Lead.collection.insertOne({ organization: oid(), firstName: 'Other' }).then((r) => r.insertedId);
    const before = counter;
    const res = await uploadFile({ associatedResource: other, resourceType: 'Lead', category: plainCategory._id });
    expect(res.status).toBe(404);
    expect(counter).toBe(before);
  });
});

describe('site photos and contractor papers', () => {
  let milestone;
  let contractor;
  beforeAll(async () => {
    milestone = await ConstructionMilestone.create({
      organization: ORG, project: oid(), name: 'Slab casting', type: 'Structure', category: 'Civil Work',
      phase: ConstructionMilestone.schema.path('phase').enumValues[0],
      plannedStartDate: new Date('2026-01-01'), plannedEndDate: new Date('2026-03-01'),
      budget: { plannedCost: 100000 }, assignedTo: OWNER._id, createdBy: OWNER._id,
    });
    contractor = await Contractor.create({
      organization: ORG, name: 'Test Builders', type: 'General Contractor', createdBy: OWNER._id,
      contactInfo: { primaryContact: { name: 'Site Lead', phone: '9000000002' } },
      address: { street: '1 Test Road', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
    });
  });

  test('site photos are kept under "Site photos"', async () => {
    const res = await request(app).post(`/api/construction/milestones/${milestone._id}/photos`).set('x-test-user', 'owner')
      .attach('photos', PNG, { filename: 'slab.png', contentType: 'image/png' })
      .attach('photos', PNG, { filename: 'slab2.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body.data.uploadedPhotos).toHaveLength(2);
    const files = await File.find({ associatedResource: milestone._id }).populate('category', 'name').lean();
    expect(files).toHaveLength(2);
    expect(files[0].category.name).toBe('Site photos');
    expect(files[0].resourceType).toBe('ConstructionMilestone');
  });

  test('a failed photo upload leaves no stored photo and no file record', async () => {
    const spy = jest.spyOn(ConstructionMilestone.prototype, 'save').mockRejectedValueOnce(new Error('database is busy'));
    const before = await File.countDocuments({ associatedResource: milestone._id });
    const res = await request(app).post(`/api/construction/milestones/${milestone._id}/photos`).set('x-test-user', 'owner')
      .attach('photos', PNG, { filename: 'wall.png', contentType: 'image/png' });
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(deleted).toHaveLength(1);
    expect(await File.countDocuments({ associatedResource: milestone._id })).toBe(before);
  });

  test('contractor papers are kept under "Contractor documents"', async () => {
    const res = await request(app).post(`/api/contractors/${contractor._id}/documents`).set('x-test-user', 'owner')
      .field('type', 'License').field('name', 'Trade licence')
      .attach('document', PDF, { filename: 'licence.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(201);
    const file = await File.findById(res.body.data.file._id).populate('category', 'name').lean();
    expect(file.category.name).toBe('Contractor documents');
  });

  test('a paper type the list does not have is refused before anything is stored', async () => {
    const before = counter;
    const res = await request(app).post(`/api/contractors/${contractor._id}/documents`).set('x-test-user', 'owner')
      .field('type', 'Selfie').field('name', 'Odd paper')
      .attach('document', PDF, { filename: 'odd.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(400);
    expect(counter).toBe(before);
  });
});
