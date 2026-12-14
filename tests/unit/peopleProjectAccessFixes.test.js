// tests/unit/peopleProjectAccessFixes.test.js
// The owner (full project access, accessibleProjectIds null) can grant project
// access without a server error, and "my projects" means all projects for them.
// Also: the CP assistant answers 503 in plain words when the AI fails.
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import mongoose from 'mongoose';

const oid = () => new mongoose.Types.ObjectId();
const ORG = oid();

const chain = (value) => {
  const q = {
    populate: () => q, select: () => q, sort: () => q, lean: () => q,
    then: (ok, bad) => Promise.resolve(value).then(ok, bad),
  };
  return q;
};

const mockProjectFind = jest.fn();
const mockProjectFindOne = jest.fn();
const mockUserFind = jest.fn();
const mockUserFindOne = jest.fn();
const mockAssignFind = jest.fn();
const mockAssignFindOne = jest.fn();
const mockAssignCreate = jest.fn();
const mockAssignInsertMany = jest.fn();

jest.unstable_mockModule('../../models/projectModel.js', () => ({
  default: { find: (...a) => chain(mockProjectFind(...a)), findOne: (...a) => chain(mockProjectFindOne(...a)) },
}));
jest.unstable_mockModule('../../models/userModel.js', () => ({
  default: { find: (...a) => chain(mockUserFind(...a)), findOne: (...a) => chain(mockUserFindOne(...a)) },
}));
jest.unstable_mockModule('../../models/projectAssignmentModel.js', () => ({
  default: {
    find: (...a) => chain(mockAssignFind(...a)),
    findOne: (...a) => chain(mockAssignFindOne(...a)),
    create: (...a) => Promise.resolve(mockAssignCreate(...a)),
    insertMany: (...a) => Promise.resolve(mockAssignInsertMany(...a)),
  },
}));

const mockProcess = jest.fn();
jest.unstable_mockModule('../../services/cpCopilotService.js', () => ({ processCpCopilotMessage: mockProcess }));
jest.unstable_mockModule('../../services/ai/aiUsageMeterService.js', () => ({ incrementMeter: jest.fn() }));

const ctrl = await import('../../controllers/projectAccessController.js');
const { cpCopilotMessage } = await import('../../controllers/cpCopilotController.js');

const res = () => {
  const r = { statusCode: 200 };
  r.status = jest.fn((c) => { r.statusCode = c; return r; });
  r.json = jest.fn((b) => { r.body = b; return r; });
  return r;
};
const run = (fn, req, r) => fn(req, r, (err) => { if (err) throw err; });

const OWNER_REQ = (extra = {}) => ({
  user: { _id: oid(), organization: ORG, firstName: 'Owner', lastName: 'One' },
  isOwner: true,
  hasFullProjectAccess: true,
  accessibleProjectIds: null,
  ...extra,
});

beforeEach(() => {
  [mockProjectFind, mockProjectFindOne, mockUserFind, mockUserFindOne, mockAssignFind,
    mockAssignFindOne, mockAssignCreate, mockAssignInsertMany, mockProcess].forEach((m) => m.mockReset());
});

describe('project access for the owner', () => {
  test('the owner can give access to a project (no TypeError on accessibleProjectIds null)', async () => {
    const projectId = oid(); const userId = oid();
    mockUserFindOne.mockReturnValue({ _id: userId, firstName: 'Ravi', lastName: 'K' });
    mockProjectFindOne.mockReturnValue({ _id: projectId, name: 'Tower A' });
    mockAssignFindOne.mockReturnValue(null);
    mockAssignCreate.mockReturnValue({ _id: oid() });
    const r = res();
    await run(ctrl.assignUserToProject, OWNER_REQ({ body: { userId: String(userId), projectId: String(projectId) } }), r);
    expect(r.statusCode).toBe(201);
  });

  test('the owner can bulk-give access (no TypeError)', async () => {
    const p1 = oid(); const u1 = oid();
    mockUserFind.mockReturnValue([{ _id: u1 }]);
    mockProjectFind.mockReturnValue([{ _id: p1 }]);
    mockAssignFind.mockReturnValue([]);
    mockAssignInsertMany.mockReturnValue([{ _id: oid() }]);
    const r = res();
    await run(ctrl.bulkAssignUsers, OWNER_REQ({ body: { userIds: [String(u1)], projectIds: [String(p1)] } }), r);
    expect(r.statusCode).not.toBe(403);
    expect(r.statusCode).toBeLessThan(500);
  });

  test('someone without the project still cannot give access to it', async () => {
    const projectId = oid(); const userId = oid();
    mockUserFindOne.mockReturnValue({ _id: userId });
    mockProjectFindOne.mockReturnValue({ _id: projectId, name: 'Tower A' });
    const req = { ...OWNER_REQ(), isOwner: false, hasFullProjectAccess: false, accessibleProjectIds: [], body: { userId: String(userId), projectId: String(projectId) } };
    await expect(run(ctrl.assignUserToProject, req, res())).rejects.toThrow(/projects you have access to/);
  });

  test('"my projects" lists every project for the owner, in the assignment shape', async () => {
    const projects = [{ _id: oid(), name: 'A' }, { _id: oid(), name: 'B' }];
    mockProjectFind.mockReturnValue(projects);
    const r = res();
    await run(ctrl.getMyProjects, OWNER_REQ(), r);
    expect(r.body.fullAccess).toBe(true);
    expect(r.body.count).toBe(2);
    expect(r.body.data.map((a) => a.project.name)).toEqual(['A', 'B']);
    expect(mockAssignFind).not.toHaveBeenCalled();
  });

  test('"my projects" for everyone else is still their assignments', async () => {
    mockAssignFind.mockReturnValue([{ project: { name: 'A' } }]);
    const r = res();
    await run(ctrl.getMyProjects, { ...OWNER_REQ(), isOwner: false, hasFullProjectAccess: false, accessibleProjectIds: [] }, r);
    expect(r.body.fullAccess).toBe(false);
    expect(r.body.count).toBe(1);
  });
});

describe('channel partner assistant errors', () => {
  test('the AI provider failing answers 503 in plain words, never the vendor text', async () => {
    class APIConnectionError extends Error {}
    mockProcess.mockRejectedValue(new APIConnectionError('Connection error. request to https://api.openai.com failed'));
    const r = res();
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await run(cpCopilotMessage, { body: { message: 'hi' }, user: { organization: ORG } }, r);
    spy.mockRestore();
    expect(r.statusCode).toBe(503);
    expect(r.body.message).toMatch(/not available right now/);
    expect(JSON.stringify(r.body)).not.toMatch(/openai|stack/i);
  });

  test('an empty message is refused in plain words', async () => {
    await expect(run(cpCopilotMessage, { body: {}, user: { organization: ORG } }, res())).rejects.toThrow(/Type a message/);
  });
});
