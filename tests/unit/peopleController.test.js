// tests/unit/peopleController.test.js
// Unit tests for controllers/peopleController.js
// Mocks all service dependencies and models — no DB/network.
//
// Focus areas (per task requirements):
//   • /me returns the caller's own dashboard (self view)
//   • Range parsing: preset strings → correct windows; ?from&to → pass-through
//   • Access control: setTargets delegates guard to targetService.setTarget
//     (which throws for non-managers — controller propagates the error)
//   • getMoraleTeam / getMoraleOrg: scope and owner checks
//   • getFlags: defaults to self, supports ?userId= with guard

import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import mongoose from 'mongoose';

// =============================================================================
// IDs / USER STUBS
// =============================================================================
const ORG       = new mongoose.Types.ObjectId();
const OWNER_ID  = new mongoose.Types.ObjectId();
const HEAD_ID   = new mongoose.Types.ObjectId();
const MEMBER_ID = new mongoose.Types.ObjectId();

const OWNER_USER  = { _id: OWNER_ID,  organization: ORG, role: 'Business Head', roleRef: { isOwnerRole: true  } };
const HEAD_USER   = { _id: HEAD_ID,   organization: ORG, role: 'Sales Head',    roleRef: { isOwnerRole: false } };
const MEMBER_USER = { _id: MEMBER_ID, organization: ORG, role: 'Sales Executive', roleRef: { isOwnerRole: false } };

// =============================================================================
// MOCK SETUP
// =============================================================================

// dashboardService
const mockGetMemberDashboard = jest.fn();
const mockGetTeamDashboard   = jest.fn();
const mockGetOrgDashboard    = jest.fn();
const mockAssertCanView      = jest.fn();

jest.unstable_mockModule('../../services/people/dashboardService.js', () => ({
  getMemberDashboard: mockGetMemberDashboard,
  getTeamDashboard:   mockGetTeamDashboard,
  getOrgDashboard:    mockGetOrgDashboard,
  assertCanView:      mockAssertCanView,
  default: {},
}));

// redFlagService
const mockDetectFlags = jest.fn();
jest.unstable_mockModule('../../services/people/redFlagService.js', () => ({
  detectFlags: mockDetectFlags,
}));

// targetService
const mockGetOrSeedTarget = jest.fn();
const mockSetTarget       = jest.fn();
jest.unstable_mockModule('../../services/people/targetService.js', () => ({
  getOrSeedTarget: mockGetOrSeedTarget,
  setTarget:       mockSetTarget,
  computeAttainment: jest.fn(),
}));

// hierarchyService
const mockIsOwnerLevel = jest.fn();
const mockGetSubtree   = jest.fn();
jest.unstable_mockModule('../../services/people/hierarchyService.js', () => ({
  isOwnerLevel:        mockIsOwnerLevel,
  // Company performance access follows the owner-level mock in these tests.
  canViewCompany:      (...a) => mockIsOwnerLevel(...a),
  canViewTeam:         jest.fn(),
  getSubtree:          mockGetSubtree,
  getTeam:             jest.fn(),
  getManagerChain:     jest.fn(),
  DEPARTMENT_BY_ROLE:  {},
  HEAD_ROLE_BY_DEPARTMENT: {},
}));

// performanceSignalsService — for resolveWindow used in parseRange and controllers
const mockResolveWindow = jest.fn();
jest.unstable_mockModule('../../services/people/performanceSignalsService.js', () => ({
  resolveWindow: mockResolveWindow,
  computeMetrics: jest.fn(),
  teamMedians:    jest.fn(),
  METRIC_KEYS: [
    'leadsWorked', 'leadsConverted', 'conversionRate',
    'salesCount', 'salesValue',
    'tasksCompleted', 'tasksOverdue', 'taskSlaRate',
    'ticketsResolved', 'ticketAvgResolutionHrs', 'interactionsLogged',
  ],
}));

// MoraleSummary model
const mockMoraleFindOne = jest.fn();
jest.unstable_mockModule('../../models/moraleSummaryModel.js', () => ({
  default: {
    findOne: mockMoraleFindOne,
  },
}));

// User model
const mockUserFindById = jest.fn();
const mockUserFind     = jest.fn();
jest.unstable_mockModule('../../models/userModel.js', () => ({
  default: {
    findById: mockUserFindById,
    find:     mockUserFind,
    updateOne: jest.fn(),
  },
}));

// reflectionService (for getMemberReflections)
const mockListForUserId = jest.fn();
jest.unstable_mockModule('../../services/people/reflectionService.js', () => ({
  listForUserId: mockListForUserId,
  currentStatus: jest.fn(),
}));

// backfillService
const mockBackfillSnapshots = jest.fn();
jest.unstable_mockModule('../../services/people/backfillService.js', () => ({
  backfillSnapshots: mockBackfillSnapshots,
}));

// demoSeedService
const mockSeedDemoPeopleData = jest.fn();
jest.unstable_mockModule('../../services/people/demoSeedService.js', () => ({
  seedDemoPeopleData: mockSeedDemoPeopleData,
}));

// =============================================================================
// IMPORT SUT + parseRange (after mocks registered)
// =============================================================================
const {
  parseRange,
  getMe,
  getMember,
  getTeam,
  getOrg,
  getFlags,
  getTargets,
  setTargets,
  getMoraleTeam,
  getMoraleOrg,
  runBackfill,
  seedDemo,
  getMemberReflections,
} = await import('../../controllers/peopleController.js');

// =============================================================================
// TEST HELPERS
// =============================================================================

/** Create a minimal Express mock res object */
const mockRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json   = jest.fn((payload) => { res._json = payload; return res; });
  return res;
};

/** Wrap an asyncHandler so we can await its promise and get thrown errors */
const call = async (handler, req, res) => {
  // asyncHandler wraps the fn; we call it as-is since we already import the fn directly
  try {
    await handler(req, res, (err) => { if (err) throw err; });
  } catch (e) {
    throw e;
  }
};

// =============================================================================
// SHARED RESET
// =============================================================================
beforeEach(() => {
  jest.clearAllMocks();
  // Default resolveWindow: returns a sensible month window
  mockResolveWindow.mockImplementation(() => ({
    periodStart: new Date('2026-06-01T00:00:00Z'),
    periodEnd:   new Date('2026-07-01T00:00:00Z'),
  }));
  mockAssertCanView.mockResolvedValue(undefined); // allow by default
  mockIsOwnerLevel.mockReturnValue(false);
  mockGetSubtree.mockResolvedValue({ scope: 'department', userIds: [MEMBER_ID] });
  mockDetectFlags.mockResolvedValue({ staleLeads: { count: 0 } });
  mockGetOrSeedTarget.mockResolvedValue({ targets: {} });
  mockSetTarget.mockResolvedValue({ targets: {} });
  mockMoraleFindOne.mockReturnValue({
    sort: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(null),
  });
  mockGetMemberDashboard.mockResolvedValue({ user: { _id: MEMBER_ID }, metrics: {} });
  mockGetTeamDashboard.mockResolvedValue({ members: [], rollup: {}, medians: {} });
  mockGetOrgDashboard.mockResolvedValue({ heads: [], orgRollup: {} });
  mockBackfillSnapshots.mockResolvedValue({ built: 40, users: 5 });
  mockSeedDemoPeopleData.mockResolvedValue({ reflections: 20, interactions: 10, morale: 3 });
  // Default: User.find returns empty list (hydration no-ops by default)
  mockUserFind.mockReturnValue({ select: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]) });
  mockListForUserId.mockResolvedValue([]);
});

// =============================================================================
// parseRange
// =============================================================================
describe('parseRange', () => {
  test('no params → this_month (default)', () => {
    mockResolveWindow.mockReturnValue({
      periodStart: new Date('2026-06-01'),
      periodEnd:   new Date('2026-07-01'),
    });
    const range = parseRange({});
    expect(range.from).toEqual(new Date('2026-06-01'));
    expect(range.to).toEqual(new Date('2026-07-01'));
  });

  test('?range=this_month → resolveWindow(month, now)', () => {
    mockResolveWindow.mockReturnValue({
      periodStart: new Date('2026-06-01'),
      periodEnd:   new Date('2026-07-01'),
    });
    const range = parseRange({ range: 'this_month' });
    expect(mockResolveWindow).toHaveBeenCalledWith('month', expect.any(Date));
    expect(range.from).toEqual(new Date('2026-06-01'));
  });

  test('?range=this_week → resolveWindow(week, now)', () => {
    mockResolveWindow.mockReturnValue({
      periodStart: new Date('2026-06-15'),
      periodEnd:   new Date('2026-06-22'),
    });
    const range = parseRange({ range: 'this_week' });
    expect(mockResolveWindow).toHaveBeenCalledWith('week', expect.any(Date));
    expect(range.from).toEqual(new Date('2026-06-15'));
  });

  test('?range=last_week → resolveWindow(week, 7-days-ago)', () => {
    mockResolveWindow.mockReturnValue({
      periodStart: new Date('2026-06-08'),
      periodEnd:   new Date('2026-06-15'),
    });
    const range = parseRange({ range: 'last_week' });
    expect(mockResolveWindow).toHaveBeenCalledWith('week', expect.any(Date));
    expect(range.from).toEqual(new Date('2026-06-08'));
  });

  test('?range=last_2_weeks → from 14-days-ago Monday, to now', () => {
    mockResolveWindow.mockReturnValue({
      periodStart: new Date('2026-06-08'),
      periodEnd:   new Date('2026-06-22'),
    });
    const range = parseRange({ range: 'last_2_weeks' });
    expect(mockResolveWindow).toHaveBeenCalledWith('week', expect.any(Date));
    // to should be approximately now (within a few ms of test execution)
    expect(range.to.getTime()).toBeCloseTo(Date.now(), -3);
  });

  test('?from&?to → pass-through as Dates', () => {
    const range = parseRange({ from: '2026-05-01', to: '2026-05-31' });
    expect(range.from).toEqual(new Date('2026-05-01'));
    expect(range.to).toEqual(new Date('2026-05-31'));
  });

  test('invalid ?from → throws 400', () => {
    expect(() => parseRange({ from: 'not-a-date', to: '2026-07-01' })).toThrow();
  });
});

// =============================================================================
// getMe
// =============================================================================
describe('getMe', () => {
  test('returns caller own dashboard', async () => {
    const req = { user: MEMBER_USER, query: {} };
    const res = mockRes();

    await call(getMe, req, res);

    expect(mockGetMemberDashboard).toHaveBeenCalledWith(
      MEMBER_USER,
      MEMBER_USER._id,
      expect.any(Object)
    );
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });
});

// =============================================================================
// getMember
// =============================================================================
describe('getMember', () => {
  test('passes userId from params to getMemberDashboard', async () => {
    const req = { user: HEAD_USER, params: { userId: MEMBER_ID.toString() }, query: {} };
    const res = mockRes();

    await call(getMember, req, res);

    expect(mockGetMemberDashboard).toHaveBeenCalledWith(
      HEAD_USER,
      MEMBER_ID.toString(),
      expect.any(Object)
    );
  });

  test('propagates 403 from getMemberDashboard (outside-team access)', async () => {
    const forbidden = new Error('Access denied');
    forbidden.statusCode = 403;
    mockGetMemberDashboard.mockRejectedValueOnce(forbidden);

    const req = { user: MEMBER_USER, params: { userId: HEAD_ID.toString() }, query: {} };
    const res = mockRes();

    await expect(call(getMember, req, res)).rejects.toMatchObject({ statusCode: 403 });
  });
});

// =============================================================================
// getTeam
// =============================================================================
describe('getTeam', () => {
  test('calls getTeamDashboard with req.user and parsed range', async () => {
    const req = { user: HEAD_USER, query: {} };
    const res = mockRes();

    await call(getTeam, req, res);

    expect(mockGetTeamDashboard).toHaveBeenCalledWith(HEAD_USER, expect.any(Object));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('plain member (scope=self) gets 403', async () => {
    mockGetSubtree.mockResolvedValue({ scope: 'self', userIds: [MEMBER_ID] });
    const req = { user: MEMBER_USER, query: {} };
    const res = mockRes();

    await expect(call(getTeam, req, res)).rejects.toThrow(/team performance/i);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockGetTeamDashboard).not.toHaveBeenCalled();
  });
});

// =============================================================================
// getOrg
// =============================================================================
describe('getOrg', () => {
  test('owner can access org dashboard', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    const req = { user: OWNER_USER, query: {} };
    const res = mockRes();

    await call(getOrg, req, res);

    expect(mockGetOrgDashboard).toHaveBeenCalledWith(OWNER_USER, expect.any(Object));
  });

  test('non-owner gets 403', async () => {
    mockIsOwnerLevel.mockReturnValue(false);
    const req = { user: HEAD_USER, query: {} };
    const res = mockRes();

    await expect(call(getOrg, req, res)).rejects.toThrow(/owner/i);
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

// =============================================================================
// getFlags
// =============================================================================
describe('getFlags', () => {
  test('no ?userId → detects flags for self', async () => {
    const req = { user: MEMBER_USER, query: {} };
    const res = mockRes();

    await call(getFlags, req, res);

    expect(mockDetectFlags).toHaveBeenCalledWith(
      MEMBER_USER.organization,
      MEMBER_USER,
      expect.any(Date)
    );
  });

  test('?userId with guard passing → detects flags for that user', async () => {
    const targetUser = { ...HEAD_USER };
    mockAssertCanView.mockResolvedValue(undefined);
    mockUserFindById.mockReturnValue({ lean: jest.fn().mockResolvedValue(targetUser) });

    const req = { user: OWNER_USER, query: { userId: HEAD_ID.toString() } };
    const res = mockRes();

    await call(getFlags, req, res);

    expect(mockAssertCanView).toHaveBeenCalledWith(OWNER_USER, HEAD_ID.toString());
    expect(mockDetectFlags).toHaveBeenCalledWith(
      targetUser.organization,
      targetUser,
      expect.any(Date)
    );
  });

  test('?userId with guard rejecting → propagates 403', async () => {
    const forbidden = new Error('Access denied');
    forbidden.statusCode = 403;
    mockAssertCanView.mockRejectedValueOnce(forbidden);

    const req = { user: MEMBER_USER, query: { userId: STRANGER_ID.toString() } };
    const res = mockRes();

    await expect(call(getFlags, req, res)).rejects.toMatchObject({ statusCode: 403 });
  });
});

// =============================================================================
// getTargets / setTargets
// =============================================================================
describe('getTargets', () => {
  test('calls assertCanView then getOrSeedTarget', async () => {
    mockGetOrSeedTarget.mockResolvedValue({ targets: { salesCount: 5 } });
    const req = { user: HEAD_USER, params: { userId: MEMBER_ID.toString() }, query: {} };
    const res = mockRes();

    await call(getTargets, req, res);

    expect(mockAssertCanView).toHaveBeenCalledWith(HEAD_USER, MEMBER_ID.toString());
    expect(mockGetOrSeedTarget).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('propagates 403 from assertCanView', async () => {
    const forbidden = new Error('Access denied');
    forbidden.statusCode = 403;
    mockAssertCanView.mockRejectedValueOnce(forbidden);

    const req = { user: MEMBER_USER, params: { userId: STRANGER_ID.toString() }, query: {} };
    const res = mockRes();

    await expect(call(getTargets, req, res)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('setTargets', () => {
  test('delegates guard to targetService.setTarget', async () => {
    mockSetTarget.mockResolvedValue({ targets: { salesCount: 10 } });
    const req = {
      user: HEAD_USER,
      params: { userId: MEMBER_ID.toString() },
      query: {},
      body: { targets: { salesCount: 10 } },
    };
    const res = mockRes();

    await call(setTargets, req, res);

    expect(mockSetTarget).toHaveBeenCalledWith(
      HEAD_USER,
      MEMBER_ID.toString(),
      expect.any(Date),
      { salesCount: 10 }
    );
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('propagates error from setTarget (non-manager throws 403)', async () => {
    const forbidden = new Error('Not authorized to set targets');
    forbidden.statusCode = 403;
    mockSetTarget.mockRejectedValueOnce(forbidden);

    const req = {
      user: MEMBER_USER,
      params: { userId: HEAD_ID.toString() },
      query: {},
      body: { targets: { salesCount: 10 } },
    };
    const res = mockRes();

    await expect(call(setTargets, req, res)).rejects.toMatchObject({ statusCode: 403 });
  });
});

// =============================================================================
// getMoraleTeam / getMoraleOrg
// =============================================================================
describe('getMoraleTeam', () => {
  test('Head (scope=department) can read team morale', async () => {
    mockGetSubtree.mockResolvedValue({ scope: 'department', userIds: [MEMBER_ID] });
    const req = { user: HEAD_USER, query: {} };
    const res = mockRes();

    await call(getMoraleTeam, req, res);

    expect(mockMoraleFindOne).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('Member (scope=self) gets 403 for team morale', async () => {
    mockGetSubtree.mockResolvedValue({ scope: 'self', userIds: [MEMBER_ID] });
    const req = { user: MEMBER_USER, query: {} };
    const res = mockRes();

    await expect(call(getMoraleTeam, req, res)).rejects.toThrow(/team morale/i);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('Owner (scope=org) can read team morale', async () => {
    mockGetSubtree.mockResolvedValue({ scope: 'org', userIds: [] });
    const req = { user: OWNER_USER, query: {} };
    const res = mockRes();

    await call(getMoraleTeam, req, res);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('Owner with invalid ?headId gets 400', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    mockGetSubtree.mockResolvedValue({ scope: 'org', userIds: [] });
    const req = { user: OWNER_USER, query: { headId: 'not-a-valid-objectid' } };
    const res = mockRes();

    await expect(call(getMoraleTeam, req, res)).rejects.toThrow(/invalid headId/i);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockMoraleFindOne).not.toHaveBeenCalled();
  });
});

describe('getMoraleOrg', () => {
  test('Owner can read org morale', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    const req = { user: OWNER_USER, query: {} };
    const res = mockRes();

    await call(getMoraleOrg, req, res);

    expect(mockMoraleFindOne).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'org' })
    );
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('non-Owner gets 403 for org morale', async () => {
    mockIsOwnerLevel.mockReturnValue(false);
    const req = { user: HEAD_USER, query: {} };
    const res = mockRes();

    await expect(call(getMoraleOrg, req, res)).rejects.toThrow(/owner/i);
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

// Extra: STRANGER_ID used in one scope
const STRANGER_ID = new mongoose.Types.ObjectId();

// =============================================================================
// getMoraleTeam — hydration tests
// =============================================================================
describe('getMoraleTeam — hydration', () => {
  test('peopleToCheckIn[].user is hydrated to { _id, firstName, lastName } object', async () => {
    const checkInUserId = new mongoose.Types.ObjectId();
    mockGetSubtree.mockResolvedValue({ scope: 'department', userIds: [MEMBER_ID] });
    mockMoraleFindOne.mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue({
        moraleScore: 70,
        peopleToCheckIn: [{ user: checkInUserId, reason: 'Burnout signals' }],
      }),
    });
    // User.find called for hydration
    mockUserFind.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: checkInUserId, firstName: 'Alice', lastName: 'Smith' },
      ]),
    });

    const req = { user: HEAD_USER, query: {} };
    const res = mockRes();
    await call(getMoraleTeam, req, res);

    const payload = res._json.data;
    expect(payload.peopleToCheckIn).toHaveLength(1);
    expect(payload.peopleToCheckIn[0].user).toMatchObject({
      firstName: 'Alice',
      lastName: 'Smith',
    });
    expect(typeof payload.peopleToCheckIn[0].user).toBe('object');
  });
});

// =============================================================================
// getMoraleOrg — hydration tests
// =============================================================================
describe('getMoraleOrg — hydration', () => {
  test('peopleToCheckIn[].user is hydrated to { _id, firstName, lastName } object (org scope)', async () => {
    const checkInUserId = new mongoose.Types.ObjectId();
    mockIsOwnerLevel.mockReturnValue(true);
    mockMoraleFindOne.mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue({
        moraleScore: 55,
        peopleToCheckIn: [{ user: checkInUserId, reason: 'Flight risk' }],
      }),
    });
    mockUserFind.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: checkInUserId, firstName: 'Bob', lastName: 'Jones' },
      ]),
    });

    const req = { user: OWNER_USER, query: {} };
    const res = mockRes();
    await call(getMoraleOrg, req, res);

    const payload = res._json.data;
    expect(payload.peopleToCheckIn).toHaveLength(1);
    expect(payload.peopleToCheckIn[0].user).toMatchObject({
      firstName: 'Bob',
      lastName: 'Jones',
    });
  });
});

// =============================================================================
// getMemberReflections
// =============================================================================
describe('getMemberReflections', () => {
  const TARGET_USER_ID = new mongoose.Types.ObjectId();

  test('owner can read any member reflections', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    mockAssertCanView.mockResolvedValue(undefined);
    const fakeReflections = [
      { _id: new mongoose.Types.ObjectId(), isoWeek: '2026-W25', status: 'submitted' },
    ];
    mockListForUserId.mockResolvedValue(fakeReflections);

    const req = { user: OWNER_USER, params: { userId: TARGET_USER_ID.toString() } };
    const res = mockRes();

    await call(getMemberReflections, req, res);

    expect(mockAssertCanView).toHaveBeenCalledWith(OWNER_USER, TARGET_USER_ID.toString());
    expect(mockListForUserId).toHaveBeenCalledWith(
      OWNER_USER.organization,
      TARGET_USER_ID.toString(),
      12,
    );
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: fakeReflections,
    });
  });

  test('member requesting a user outside their subtree gets 403', async () => {
    const denied = new Error('Access denied: user is not in your subtree');
    denied.statusCode = 403;
    mockAssertCanView.mockRejectedValueOnce(denied);

    const req = { user: MEMBER_USER, params: { userId: STRANGER_ID.toString() } };
    const res = mockRes();

    await expect(call(getMemberReflections, req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(mockListForUserId).not.toHaveBeenCalled();
  });

  test('returns empty array when no reflections exist for target user', async () => {
    mockAssertCanView.mockResolvedValue(undefined);
    mockListForUserId.mockResolvedValue([]);

    const req = { user: HEAD_USER, params: { userId: MEMBER_ID.toString() } };
    const res = mockRes();

    await call(getMemberReflections, req, res);

    expect(res.json).toHaveBeenCalledWith({ success: true, data: [] });
  });

  test('returned list is scoped to the target user (listForUserId called with correct userId)', async () => {
    mockAssertCanView.mockResolvedValue(undefined);
    mockListForUserId.mockResolvedValue([]);

    const req = { user: HEAD_USER, params: { userId: MEMBER_ID.toString() } };
    const res = mockRes();

    await call(getMemberReflections, req, res);

    expect(mockListForUserId).toHaveBeenCalledWith(
      HEAD_USER.organization,
      MEMBER_ID.toString(),
      12,
    );
  });
});

// =============================================================================
// runBackfill
// =============================================================================
describe('runBackfill', () => {
  test('returns 403 when caller is not owner level', async () => {
    mockIsOwnerLevel.mockReturnValue(false);
    const req = { user: MEMBER_USER, query: {} };
    const res = mockRes();
    await expect(call(runBackfill, req, res)).rejects.toMatchObject({ message: expect.stringContaining('owner') });
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('owner can run backfill — returns { success: true, data }', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    const req = { user: OWNER_USER, query: {} };
    const res = mockRes();
    await call(runBackfill, req, res);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: { built: 40, users: 5 },
    });
  });

  test('passes ?weeks query param to backfillSnapshots', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    const req = { user: OWNER_USER, query: { weeks: '12' } };
    const res = mockRes();
    await call(runBackfill, req, res);
    expect(mockBackfillSnapshots).toHaveBeenCalledWith(
      OWNER_USER.organization,
      { weeks: 12 },
    );
  });

  test('uses default weeks=8 when ?weeks is absent', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    const req = { user: OWNER_USER, query: {} };
    const res = mockRes();
    await call(runBackfill, req, res);
    expect(mockBackfillSnapshots).toHaveBeenCalledWith(
      OWNER_USER.organization,
      { weeks: 8 },
    );
  });
});

// =============================================================================
// seedDemo
// =============================================================================
describe('seedDemo', () => {
  test('returns 403 when caller is not owner level', async () => {
    mockIsOwnerLevel.mockReturnValue(false);
    const req = { user: MEMBER_USER, query: { confirm: 'true' } };
    const res = mockRes();
    await expect(call(seedDemo, req, res)).rejects.toMatchObject({ message: expect.stringContaining('owner') });
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('returns 400 when ?confirm=true is missing', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    const req = { user: OWNER_USER, query: {} };
    const res = mockRes();
    await expect(call(seedDemo, req, res)).rejects.toMatchObject({ message: expect.stringContaining('confirm') });
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('returns 400 when ?confirm is not the string "true"', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    const req = { user: OWNER_USER, query: { confirm: 'yes' } };
    const res = mockRes();
    await expect(call(seedDemo, req, res)).rejects.toMatchObject({ message: expect.stringContaining('confirm') });
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('owner with confirm=true calls seedDemoPeopleData and returns { success, data }', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    const req = { user: OWNER_USER, query: { confirm: 'true' } };
    const res = mockRes();
    await call(seedDemo, req, res);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: { reflections: 20, interactions: 10, morale: 3 },
    });
  });

  test('passes ?weeks to seedDemoPeopleData', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    const req = { user: OWNER_USER, query: { confirm: 'true', weeks: '6' } };
    const res = mockRes();
    await call(seedDemo, req, res);
    expect(mockSeedDemoPeopleData).toHaveBeenCalledWith(
      OWNER_USER.organization,
      { weeks: 6 },
    );
  });

  test('uses default weeks=4 when ?weeks is absent', async () => {
    mockIsOwnerLevel.mockReturnValue(true);
    const req = { user: OWNER_USER, query: { confirm: 'true' } };
    const res = mockRes();
    await call(seedDemo, req, res);
    expect(mockSeedDemoPeopleData).toHaveBeenCalledWith(
      OWNER_USER.organization,
      { weeks: 4 },
    );
  });
});
