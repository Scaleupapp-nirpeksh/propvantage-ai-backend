// tests/unit/calendarPermissions.test.js
// calendar:feed — "my calendar link" — is in the catalog and every default
// developer role has it (it only ever shows a person their own items).
import { PERMISSIONS, ALL_PERMISSIONS, ALL_CP_PERMISSIONS } from '../../config/permissions.js';
import { DEFAULT_ROLES } from '../../data/defaultRoles.js';
import {
  availableKinds,
  effectivePrefs,
  projectCondition,
  canOpenProject,
  leadDiaryQuery,
  instalmentDiaryQuery,
} from '../../services/calendar/diaryItems.js';

describe('calendar:feed permission', () => {
  it('is in the catalog', () => {
    expect(PERMISSIONS.CALENDAR.FEED).toBe('calendar:feed');
    expect(ALL_PERMISSIONS).toContain('calendar:feed');
  });

  it('is never a channel-partner permission', () => {
    expect(ALL_CP_PERMISSIONS).not.toContain('calendar:feed');
  });

  it.each(DEFAULT_ROLES.map((r) => r.name))('%s has it', (name) => {
    expect(DEFAULT_ROLES.find((r) => r.name === name).permissions).toContain('calendar:feed');
  });
});

describe('who may see what in the calendar', () => {
  const exec = {
    userId: '64b000000000000000000001',
    organization: '64b0000000000000000000aa',
    isOwner: false,
    permissions: ['leads:view', 'tasks:view'],
    accessibleProjectIds: ['64b000000000000000000011'],
  };

  it('offers only the kinds the person has permission for', () => {
    expect(availableKinds(exec)).toEqual({ siteVisits: true, followUps: true, tasks: true, milestones: false, payments: false });
    expect(effectivePrefs(exec, { include: { milestones: true } }).include.milestones).toBe(false);
  });

  it('owner sees every project; someone with no projects sees none', () => {
    expect(projectCondition({ isOwner: true })).toEqual({});
    expect(projectCondition({ isOwner: false, accessibleProjectIds: [] })).toEqual({ project: { $in: [] } });
    expect(canOpenProject({ isOwner: false, accessibleProjectIds: [] }, '64b000000000000000000001')).toBe(false);
  });

  it('lead query is limited to leads assigned to the person, open, in their projects', () => {
    const q = leadDiaryQuery(exec, { from: new Date(0), to: new Date() });
    expect(String(q.assignedTo)).toBe(exec.userId);
    expect(q.status.$nin).toEqual(expect.arrayContaining(['Booked', 'Lost', 'pending']));
    expect(q.project.$in.map(String)).toEqual(exec.accessibleProjectIds);
  });

  it('"mine" payment dues are limited to the person\'s bookings', () => {
    const q = instalmentDiaryQuery(exec, { from: new Date(0), to: new Date() }, ['64b000000000000000000009']);
    expect(q.sale.$in.map(String)).toEqual(['64b000000000000000000009']);
    expect(q.status.$in).not.toContain('paid');
  });
});
