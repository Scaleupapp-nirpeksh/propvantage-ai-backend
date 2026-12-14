// tests/unit/peopleRoleFixes.test.js
// DB-free tests for the people fixes: giving and inviting company-made roles,
// the role-change checks on PUT /api/users/:id, a project-only edit, and
// "remove" hiding the person from the people lists.
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import mongoose from 'mongoose';

const oid = () => new mongoose.Types.ObjectId();
const ORG = oid();

// ─── Model mocks ──────────────────────────────────────────────────────────────
const mockUserFindOne = jest.fn();
const mockUserFind = jest.fn();
const mockUserCount = jest.fn();
const mockRoleFindOne = jest.fn();
const mockRoleFind = jest.fn();
const mockRoleFindById = jest.fn();

// A query that can be chained (.populate/.select/.sort/.skip/.limit/.lean) and awaited.
const chain = (value) => {
  const q = {
    populate: () => q, select: () => q, sort: () => q, skip: () => q, limit: () => q, lean: () => q,
    then: (ok, bad) => Promise.resolve(value).then(ok, bad),
  };
  return q;
};

class FakeUser {
  constructor(data) { Object.assign(this, data); }
  async save() { this.saved = true; return this; }
  toObject() { const { saved, ...rest } = this; return { ...rest }; }
}
const MockUser = function MockUser(data) { return new FakeUser(data); };
MockUser.findOne = (...a) => chain(mockUserFindOne(...a));
MockUser.find = (...a) => chain(mockUserFind(...a));
MockUser.countDocuments = (...a) => Promise.resolve(mockUserCount(...a));

jest.unstable_mockModule('../../models/userModel.js', () => ({ default: MockUser }));
jest.unstable_mockModule('../../models/roleModel.js', () => ({
  default: {
    findOne: (...a) => chain(mockRoleFindOne(...a)),
    find: (...a) => chain(mockRoleFind(...a)),
    findById: (...a) => chain(mockRoleFindById(...a)),
  },
}));
jest.unstable_mockModule('../../models/organizationModel.js', () => ({
  default: { findById: () => chain({ _id: ORG, name: 'Test Co', type: 'builder', isActive: true }) },
}));

const userCtrl = await import('../../controllers/userController.js');
const roleCtrl = await import('../../controllers/roleController.js');
const inviteCtrl = await import('../../controllers/invitationController.js');
const { legacyRoleForRole, LEGACY_ROLE_NAMES } = await import('../../utils/legacyRole.js');

// ─── Helpers ──────────────────────────────────────────────────────────────────
const res = () => {
  const r = { statusCode: 200 };
  r.status = jest.fn((c) => { r.statusCode = c; return r; });
  r.json = jest.fn((b) => { r.body = b; return r; });
  return r;
};
const run = (fn, req, r) => fn(req, r, (err) => { if (err) throw err; });

const role = (name, level, extra = {}) => ({ _id: oid(), organization: ORG, name, slug: name.toLowerCase().replace(/\s+/g, '-'), level, isActive: true, permissions: [], ...extra });
const OWNER_ROLE = role('Organization Owner', 0, { isOwnerRole: true });
const SALES_HEAD = role('Sales Head', 3);
const SALES_EXEC = role('Sales Executive', 5);
const SITE_LEAD = role('Site Visit Lead', 6); // company-made
const REGIONAL_HEAD = role('Regional Head', 2); // company-made, senior

const person = (roleDoc, extra = {}) => new FakeUser({
  _id: oid(), organization: ORG, firstName: 'Asha', lastName: 'Rao', email: 'a@example.com',
  role: legacyRoleForRole(roleDoc), roleRef: roleDoc, isActive: true, invitationStatus: 'accepted', ...extra,
});

const reqAs = (actor, { params = {}, body = {}, query = {} } = {}) => ({
  user: actor,
  params, body, query,
  userRoleLevel: actor.roleRef?.level ?? 100,
  isOwner: actor.roleRef?.isOwnerRole === true,
});

beforeEach(() => {
  [mockUserFindOne, mockUserFind, mockUserCount, mockRoleFindOne, mockRoleFind, mockRoleFindById].forEach((m) => m.mockReset());
  mockUserCount.mockReturnValue(0);
  mockUserFind.mockReturnValue([]);
  mockRoleFind.mockReturnValue([]);
});

// ─── 1. Legacy role mapping ──────────────────────────────────────────────────
describe('legacyRoleForRole', () => {
  test('a built-in role keeps its own name', () => {
    expect(legacyRoleForRole({ name: 'Sales Manager', level: 4 })).toBe('Sales Manager');
  });
  test('a company-made role gets a valid built-in name, never more senior than itself', () => {
    expect(legacyRoleForRole({ name: 'Site Visit Lead', level: 6 })).toBe('Sales Executive');
    expect(legacyRoleForRole({ name: 'Collections Lead', level: 4, department: 'Finance Head' })).toBe('Finance Manager');
    expect(legacyRoleForRole({ name: 'Head of Legal', level: 3, department: 'Legal Head' })).toBe('Legal Head');
    expect(legacyRoleForRole({ name: 'Regional Head', level: 2 })).toBe('Project Director');
    for (const r of [{ name: 'X', level: 9 }, { name: 'Y', level: 1 }, { name: 'Z' }]) {
      expect(LEGACY_ROLE_NAMES).toContain(legacyRoleForRole(r));
    }
  });
  test('channel partner roles map to their older names', () => {
    expect(legacyRoleForRole({ name: 'CP Agent', level: 2 })).toBe('Channel Partner Agent');
  });
});

// ─── 1 + 2. PUT /api/users/:id ───────────────────────────────────────────────
describe('updateUser role changes', () => {
  test('the owner can give someone a company-made role; the older field stays a valid built-in name', async () => {
    const owner = person(OWNER_ROLE, { role: 'Business Head' });
    const target = person(SALES_EXEC);
    mockUserFindOne.mockReturnValue(target);
    mockRoleFindOne.mockReturnValue(SITE_LEAD);
    const r = res();
    await run(userCtrl.updateUser, reqAs(owner, { params: { id: String(target._id) }, body: { roleRef: String(SITE_LEAD._id) } }), r);
    expect(r.statusCode).toBe(200);
    expect(target.roleRef).toEqual(SITE_LEAD._id);
    expect(target.role).toBe('Sales Executive');
    expect(LEGACY_ROLE_NAMES).toContain(target.role);
    expect(target.saved).toBe(true);
  });

  test('a role named by its name (company-made) is accepted too', async () => {
    const owner = person(OWNER_ROLE, { role: 'Business Head' });
    const target = person(SALES_EXEC);
    mockUserFindOne.mockReturnValue(target);
    mockRoleFindOne.mockReturnValue(SITE_LEAD);
    const r = res();
    await run(userCtrl.updateUser, reqAs(owner, { params: { id: String(target._id) }, body: { role: 'Site Visit Lead' } }), r);
    expect(r.statusCode).toBe(200);
    expect(target.roleRef).toEqual(SITE_LEAD._id);
  });

  test('a manager cannot change the role of someone they may not manage, even through roleRef', async () => {
    const head = person(SALES_HEAD);
    const senior = person(REGIONAL_HEAD); // level 2, above the Sales Head
    mockUserFindOne.mockReturnValue(senior);
    mockRoleFindOne.mockReturnValue(SITE_LEAD); // level 6, a role the head may give
    const r = res();
    await run(userCtrl.updateUser, reqAs(head, { params: { id: String(senior._id) }, body: { roleRef: String(SITE_LEAD._id) } }), r);
    expect(r.statusCode).toBe(403);
    expect(senior.saved).toBeUndefined();
    expect(senior.roleRef).toBe(REGIONAL_HEAD);
  });

  test('nobody can change their own role (no self-demotion)', async () => {
    const head = person(SALES_HEAD);
    mockUserFindOne.mockReturnValue(head);
    mockRoleFindOne.mockReturnValue(SITE_LEAD);
    const r = res();
    await run(userCtrl.updateUser, reqAs(head, { params: { id: String(head._id) }, body: { roleRef: String(SITE_LEAD._id) } }), r);
    expect(r.statusCode).toBe(403);
    expect(r.body.code).toBe('SELF_ROLE_MODIFICATION_FORBIDDEN');
    expect(head.saved).toBeUndefined();
  });

  test('a manager cannot give a role at or above their own level', async () => {
    const head = person(SALES_HEAD);
    const target = person(SALES_EXEC);
    mockUserFindOne.mockReturnValue(target);
    mockRoleFindOne.mockReturnValue(REGIONAL_HEAD);
    const r = res();
    await run(userCtrl.updateUser, reqAs(head, { params: { id: String(target._id) }, body: { roleRef: String(REGIONAL_HEAD._id) } }), r);
    expect(r.statusCode).toBe(403);
  });

  test('saving the same role (a project-only edit on the website) is not an error', async () => {
    const owner = person(OWNER_ROLE, { role: 'Business Head' });
    const target = person(SALES_EXEC);
    mockUserFindOne.mockReturnValue(target);
    mockRoleFindOne.mockReturnValue(SALES_EXEC);
    const r = res();
    await run(userCtrl.updateUser, reqAs(owner, { params: { id: String(target._id) }, body: { roleRef: String(SALES_EXEC._id) } }), r);
    expect(r.statusCode).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.data.changes).toEqual([]);
    expect(target.saved).toBeUndefined();
  });
});

// ─── 1. Invites with a company-made role ─────────────────────────────────────
describe('generateInvitationLink', () => {
  const body = (extra) => ({ firstName: 'Ravi', lastName: 'Kumar', email: 'ravi@example.com', ...extra });

  test('a company-made role named by slug (what the website sends) is accepted', async () => {
    const owner = person(OWNER_ROLE, { role: 'Business Head' });
    mockUserFindOne.mockReturnValue(null);
    mockRoleFindOne.mockReturnValue(SITE_LEAD);
    const r = res();
    await inviteCtrl.generateInvitationLink(reqAs(owner, { body: body({ role: 'site-visit-lead' }) }), r);
    expect(r.statusCode).toBe(201);
    expect(r.body.data.user.role).toBe('Sales Executive');
    expect(String(r.body.data.user.roleRef)).toBe(String(SITE_LEAD._id));
    expect(r.body.data.user.roleName).toBe('Site Visit Lead');
  });

  test('a company-made role named by roleRef is accepted', async () => {
    const owner = person(OWNER_ROLE, { role: 'Business Head' });
    mockUserFindOne.mockReturnValue(null);
    mockRoleFindOne.mockReturnValue(SITE_LEAD);
    const r = res();
    await inviteCtrl.generateInvitationLink(reqAs(owner, { body: body({ roleRef: String(SITE_LEAD._id) }) }), r);
    expect(r.statusCode).toBe(201);
  });

  test('an unknown role is refused in plain words', async () => {
    const owner = person(OWNER_ROLE, { role: 'Business Head' });
    mockRoleFindOne.mockReturnValue(null);
    const r = res();
    await inviteCtrl.generateInvitationLink(reqAs(owner, { body: body({ role: 'Astronaut' }) }), r);
    expect(r.statusCode).toBe(400);
    expect(r.body.message).toMatch(/Pick a role from the list/);
  });

  test('inviting at or above your own level is refused', async () => {
    const head = person(SALES_HEAD);
    mockRoleFindOne.mockReturnValue(REGIONAL_HEAD);
    const r = res();
    await inviteCtrl.generateInvitationLink(reqAs(head, { body: body({ role: 'Regional Head' }) }), r);
    expect(r.statusCode).toBe(403);
  });
});

// ─── 4. Remove hides the person; the record stays ────────────────────────────
describe('removing a person', () => {
  test('remove keeps the record, sets deletedAt / deletedBy and says "removed"', async () => {
    const owner = person(OWNER_ROLE, { role: 'Business Head' });
    const target = person(SALES_EXEC);
    mockUserFindOne.mockReturnValue(target);
    const r = res();
    await run(userCtrl.deleteUser, reqAs(owner, { params: { id: String(target._id) } }), r);
    expect(r.statusCode).toBe(200);
    expect(target.isActive).toBe(false);
    expect(target.deletedAt).toBeInstanceOf(Date);
    expect(target.deletedBy).toBe(owner._id);
    expect(target.saved).toBe(true);
    expect(r.body.message).toMatch(/has been removed/);
    // Already-removed people are not found again (no second "Remove").
    expect(mockUserFindOne.mock.calls[0][0]).toMatchObject({ deletedAt: null });
  });

  test('removing someone with an open invite stops the invite link', async () => {
    const owner = person(OWNER_ROLE, { role: 'Business Head' });
    const target = person(SALES_EXEC, { isActive: false, invitationStatus: 'pending' });
    mockUserFindOne.mockReturnValue(target);
    await run(userCtrl.deleteUser, reqAs(owner, { params: { id: String(target._id) } }), res());
    expect(target.invitationStatus).toBe('revoked');
  });

  test('the people lists (including switched-off) leave removed people out', async () => {
    const owner = person(OWNER_ROLE, { role: 'Business Head' });
    const r = res();
    await run(userCtrl.getUsers, reqAs(owner, { query: { includeInactive: 'true' } }), r);
    expect(r.statusCode).toBe(200);
    expect(mockUserFind.mock.calls[0][0]).toMatchObject({ deletedAt: null });
    for (const call of mockUserCount.mock.calls) expect(call[0]).toMatchObject({ deletedAt: null });
  });
});

// ─── 12. The Business Head role is protected ─────────────────────────────────
describe('Business Head role', () => {
  const owner = () => person(OWNER_ROLE, { role: 'Business Head' });
  const bhRole = () => ({ ...role('Business Head', 1), save: jest.fn() });

  test('deleting it is refused in plain words', async () => {
    const bh = bhRole();
    mockRoleFindOne.mockReturnValue(bh);
    const req = reqAs(owner(), { params: { id: String(bh._id) } });
    await expect(run(roleCtrl.deleteRole, req, res())).rejects.toThrow(/Business Head role cannot be deleted/);
    expect(bh.save).not.toHaveBeenCalled();
  });

  test('renaming it is refused (ownership transfer finds it by its slug)', async () => {
    const bh = bhRole();
    mockRoleFindOne.mockReturnValue(bh);
    const req = reqAs(owner(), { params: { id: String(bh._id) }, body: { name: 'Chief' } });
    await expect(run(roleCtrl.updateRole, req, res())).rejects.toThrow(/cannot be renamed/);
    expect(bh.save).not.toHaveBeenCalled();
  });

  test('another company role can still be deleted', async () => {
    const other = { ...role('Site Visit Lead', 6), save: jest.fn() };
    mockRoleFindOne.mockReturnValue(other);
    mockUserCount.mockReturnValue(0);
    const r = res();
    await run(roleCtrl.deleteRole, reqAs(owner(), { params: { id: String(other._id) } }), r);
    expect(other.isActive).toBe(false);
    expect(r.body.success).toBe(true);
  });
});
