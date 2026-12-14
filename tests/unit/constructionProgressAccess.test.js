// Who may update a construction milestone's progress is decided by permissions
// ("Update construction progress" = construction:progress), not by the old role name.
// The owner — whatever their old role name says — and company-made roles that hold the
// permission may update it; the person the milestone is assigned to still may; someone
// without the permission, or outside the project, may not. Runs the real routes against
// an in-memory database. Every name here is made up.
import { jest } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

jest.unstable_mockModule('../../services/s3Service.js', () => ({
  uploadFileToS3: jest.fn(), deleteFileFromS3: jest.fn(), getPresignedDownloadUrl: jest.fn(),
}));

// Fake sign-in: the x-test-user header picks a person with their role's permissions.
const people = new Map();
const actualAuth = await import('../../middleware/authMiddleware.js');
jest.unstable_mockModule('../../middleware/authMiddleware.js', () => ({
  ...actualAuth,
  protect: (req, res, next) => {
    const p = people.get(req.headers['x-test-user']);
    if (!p) { res.status(401); return next(new Error('Please sign in to continue.')); }
    req.user = p.user; req.isOwner = !!p.isOwner; req.userPermissions = p.permissions || [];
    req.hasFullProjectAccess = !!p.allProjects; req.accessibleProjectIds = p.projects || [];
    return next();
  },
}));

const { default: ConstructionMilestone } = await import('../../models/constructionMilestoneModel.js');
const { default: constructionRoutes } = await import('../../routes/constructionRoutes.js');
const { errorHandler } = await import('../../middleware/errorMiddleware.js');

jest.setTimeout(60000);

const oid = () => new mongoose.Types.ObjectId();
const ORG = oid(); const PROJECT = oid();
const person = (firstName, role) => ({ _id: oid(), organization: ORG, firstName, lastName: 'Test', role });
const SITE = person('Kiran', 'Sales Executive');

// Owner whose old role name is not one of the three the code used to list.
people.set('owner', { user: person('Asha', 'Sales Executive'), isOwner: true, allProjects: true });
// A role the company made itself, holding the progress permission, on this project.
people.set('site-engineer', { user: person('Ravi', 'Sales Executive'), permissions: ['construction:view', 'construction:progress'], projects: [String(PROJECT)] });
// The person the milestone is assigned to.
people.set('assigned', { user: SITE, permissions: ['construction:view', 'construction:progress'], projects: [String(PROJECT)] });
// Can look at construction but not update progress — even with the old "Business Head" role name.
people.set('viewer', { user: person('Meena', 'Business Head'), permissions: ['construction:view'], allProjects: true });
// Holds the permission but is not on this project.
people.set('elsewhere', { user: person('Neel', 'Project Director'), permissions: ['construction:progress'], projects: [String(oid())] });

const app = express();
app.use(express.json());
app.use('/api/construction', constructionRoutes);
app.use(errorHandler);

let mongod; let milestone;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  milestone = await ConstructionMilestone.create({
    organization: ORG, project: PROJECT, name: 'Slab casting', type: 'Structure', category: 'Civil Work',
    phase: ConstructionMilestone.schema.path('phase').enumValues[0],
    plannedStartDate: new Date('2026-01-01'), plannedEndDate: new Date('2026-03-01'),
    budget: { plannedCost: 100000 }, assignedTo: SITE._id, createdBy: SITE._id,
  });
});
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const update = (who, percentage) => request(app).put(`/api/construction/milestones/${milestone._id}/progress`).set('x-test-user', who).send({ percentage });

describe('construction progress · decided by permission, not role name', () => {
  test('the owner may update progress, whatever their old role name', async () => {
    const res = await update('owner', 20);
    expect(res.status).toBe(200);
    expect(res.body.data.progress.percentage).toBe(20);
  });

  test('a company-made role with "Update construction progress" may update a milestone not assigned to them', async () => {
    const res = await update('site-engineer', 35);
    expect(res.status).toBe(200);
    expect((await ConstructionMilestone.findById(milestone._id)).progress.percentage).toBe(35);
  });

  test('the person the milestone is assigned to may update it', async () => {
    expect((await update('assigned', 50)).status).toBe(200);
  });

  test('without the permission the answer is no — an old role name does not help', async () => {
    const res = await update('viewer', 90);
    expect(res.status).toBe(403);
    expect(res.body.message).not.toMatch(/construction:|stack|Error:/);
    expect((await ConstructionMilestone.findById(milestone._id)).progress.percentage).toBe(50);
  });

  test('the permission does not reach a project the person is not on', async () => {
    expect((await update('elsewhere', 90)).status).toBe(403);
  });

  test('the controller no longer compares role names', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../controllers/constructionController.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/req\.user\.role\b/);
  });
});
