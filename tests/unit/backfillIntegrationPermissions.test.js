// tests/unit/backfillIntegrationPermissions.test.js
// The one-command backfill for the integration permissions
// (data/backfillIntegrationPermissions.js): order, dry run vs --apply, the
// Tally grant, the plain summary, and that an existing company's built-in
// roles end up with the same integration permissions a new company gets.
// Mocked models only — no database.
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import {
  INTEGRATION_BACKFILLS, runIntegrationBackfills, summaryLines, missingFilter,
} from '../../data/backfillIntegrationPermissions.js';
import { DEFAULT_ROLES } from '../../data/defaultRoles.js';
import { ALL_PERMISSIONS, ALL_CP_PERMISSIONS } from '../../config/permissions.js';

const DEV_ORG = 'org-builder-1';
const CP_ORG = 'org-cp-1';

// A small evaluator for the filter shapes the backfills use, so the tests can
// check which role documents a step really reaches.
const matches = (doc, filter) => Object.entries(filter).every(([key, cond]) => {
  if (key === '$or') return cond.some((f) => matches(doc, f));
  if (key === '$and') return cond.every((f) => matches(doc, f));
  const value = doc[key];
  const has = (v) => (Array.isArray(value) ? value.includes(v) : value === v);
  if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
    return Object.entries(cond).every(([op, arg]) => {
      if (op === '$in') return arg.some(has);
      if (op === '$nin') return !arg.some(has);
      if (op === '$ne') return !has(arg);
      throw new Error(`test matcher does not know ${op}`);
    });
  }
  return has(cond);
});

// In-memory Role and Organization models with the calls the script makes.
const makeModels = (roles) => {
  const Role = {
    countDocuments: jest.fn(async (filter) => roles.filter((r) => matches(r, filter)).length),
    updateMany: jest.fn(async (filter, update) => {
      let modifiedCount = 0;
      roles.filter((r) => matches(r, filter)).forEach((r) => {
        const before = r.permissions.length;
        update.$addToSet.permissions.$each.forEach((p) => { if (!r.permissions.includes(p)) r.permissions.push(p); });
        if (r.permissions.length !== before) modifiedCount += 1;
      });
      return { acknowledged: true, matchedCount: modifiedCount, modifiedCount };
    }),
  };
  const Organization = {
    distinct: jest.fn(async (field, filter) => {
      expect(field).toBe('_id');
      expect(filter).toEqual({ type: 'channel_partner' });
      return [CP_ORG];
    }),
  };
  return { Role, Organization };
};

const role = (slug, name, extra = {}) => ({
  slug, name, organization: DEV_ORG, isDefault: true, permissions: [], ...extra,
});

let roles;
beforeEach(() => {
  roles = [
    role('organization-owner', 'Organization Owner', { isOwnerRole: true }),
    role('business-head', 'Business Head'),
    role('project-director', 'Project Director'),
    role('sales-head', 'Sales Head'),
    role('marketing-head', 'Marketing Head'),
    role('finance-head', 'Finance Head'),
    role('sales-manager', 'Sales Manager'),
    role('finance-manager', 'Finance Manager'),
    role('sales-executive', 'Sales Executive'),
    role('site-accountant', 'Site Accountant', { isDefault: false }), // a company's own role
    role('cp-owner', 'CP Owner', { organization: CP_ORG, isOwnerRole: true }),
    role('cp-manager', 'CP Manager', { organization: CP_ORG }),
    role('cp-agent', 'CP Agent', { organization: CP_ORG }),
  ];
});
const permsOf = (slug) => roles.find((r) => r.slug === slug).permissions;

describe('the steps', () => {
  it('run in the agreed order: calendar, identity checks, WhatsApp, lead sources, Tally, bank statements, signing', () => {
    expect(INTEGRATION_BACKFILLS.map((s) => s.key)).toEqual([
      'calendar', 'kyc', 'whatsapp', 'lead-sources', 'tally', 'bank-statement', 'esign',
    ]);
  });

  it('only grant permissions that exist in the permission lists', () => {
    const known = new Set([...ALL_PERMISSIONS, ...ALL_CP_PERMISSIONS]);
    INTEGRATION_BACKFILLS.flatMap((s) => s.grants).flatMap((g) => g.permissions)
      .forEach((p) => expect(known.has(p)).toBe(true));
  });

  it('every grant says in words who gets it', () => {
    INTEGRATION_BACKFILLS.flatMap((s) => s.grants).forEach((g) => expect(g.who).toEqual(expect.any(String)));
  });
});

describe('dry run (the default)', () => {
  it('counts the roles that would change and writes nothing', async () => {
    const { Role, Organization } = makeModels(roles);
    const result = await runIntegrationBackfills({ Role, Organization });
    expect(result.apply).toBe(false);
    expect(Role.updateMany).not.toHaveBeenCalled();
    expect(Role.countDocuments).toHaveBeenCalledTimes(INTEGRATION_BACKFILLS.flatMap((s) => s.grants).length);
    roles.forEach((r) => expect(r.permissions).toEqual([]));
    const tally = result.steps.find((s) => s.key === 'tally').grants[0];
    expect(tally).toEqual({ permissions: ['accounting:tally'], who: expect.any(String), roles: 3 });
    expect(result.total).toBe(result.steps.flatMap((s) => s.grants).reduce((n, g) => n + g.roles, 0));
  });

  it('only counts roles still missing the permission', async () => {
    permsOf('finance-head').push('accounting:tally');
    const { Role, Organization } = makeModels(roles);
    const result = await runIntegrationBackfills({ Role, Organization, only: ['tally'] });
    expect(result.steps[0].grants[0].roles).toBe(2);
  });
});

describe('--apply', () => {
  it('adds the permissions with $addToSet and reports what changed', async () => {
    const { Role, Organization } = makeModels(roles);
    const result = await runIntegrationBackfills({ Role, Organization, apply: true });
    expect(result.apply).toBe(true);
    expect(Role.countDocuments).not.toHaveBeenCalled();
    Role.updateMany.mock.calls.forEach(([, update]) => {
      expect(Object.keys(update)).toEqual(['$addToSet']);
      expect(update.$addToSet.permissions.$each.length).toBeGreaterThan(0);
    });
    expect(result.total).toBeGreaterThan(0);
  });

  it('is safe to run again: the second run changes nothing', async () => {
    const { Role, Organization } = makeModels(roles);
    await runIntegrationBackfills({ Role, Organization, apply: true });
    const snapshot = JSON.stringify(roles);
    const again = await runIntegrationBackfills({ Role, Organization, apply: true });
    expect(again.total).toBe(0);
    expect(JSON.stringify(roles)).toBe(snapshot);
  });

  it('gives Tally to Finance Head, Finance Manager and Business Head only', async () => {
    const { Role, Organization } = makeModels(roles);
    await runIntegrationBackfills({ Role, Organization, apply: true, only: ['tally'] });
    const withTally = roles.filter((r) => r.permissions.includes('accounting:tally')).map((r) => r.slug);
    expect(withTally.sort()).toEqual(['business-head', 'finance-head', 'finance-manager']);
  });

  it('gives the calendar link to every role of a developer company, own roles too, and none to channel partner firms', async () => {
    const { Role, Organization } = makeModels(roles);
    await runIntegrationBackfills({ Role, Organization, apply: true, only: ['calendar'] });
    roles.forEach((r) => expect(r.permissions.includes('calendar:feed')).toBe(r.organization === DEV_ORG));
  });

  it('never takes a permission away', async () => {
    permsOf('sales-executive').push('leads:view');
    const { Role, Organization } = makeModels(roles);
    await runIntegrationBackfills({ Role, Organization, apply: true });
    expect(permsOf('sales-executive')).toContain('leads:view');
  });
});

describe('an existing company ends up like a new one', () => {
  const integrationPerms = new Set(INTEGRATION_BACKFILLS.flatMap((s) => s.grants).flatMap((g) => g.permissions));
  const cpDefaults = {
    'cp-owner': ALL_CP_PERMISSIONS, // the manager and agent defaults carry none of the integration permissions
    'cp-manager': [],
    'cp-agent': [],
  };

  it('built-in roles get exactly the integration permissions a new company seeds', async () => {
    const { Role, Organization } = makeModels(roles);
    await runIntegrationBackfills({ Role, Organization, apply: true });
    const expected = [
      ...DEFAULT_ROLES.filter((d) => !d.isOwnerRole).map((d) => [d.slug, d.permissions]),
      ...Object.entries(cpDefaults),
    ];
    expected.forEach(([slug, seeded]) => {
      const want = seeded.filter((p) => integrationPerms.has(p)).sort();
      expect([slug, permsOf(slug).slice().sort()]).toEqual([slug, want]);
    });
  });
});

describe('choosing steps', () => {
  it('runs only the chosen steps', async () => {
    const { Role, Organization } = makeModels(roles);
    const result = await runIntegrationBackfills({ Role, Organization, only: ['tally'] });
    expect(result.steps.map((s) => s.key)).toEqual(['tally']);
    expect(Organization.distinct).not.toHaveBeenCalled();
  });

  it('refuses a step it does not know', async () => {
    const { Role, Organization } = makeModels(roles);
    await expect(runIntegrationBackfills({ Role, Organization, only: ['talley'] })).rejects.toThrow(/Unknown step: talley/);
    expect(Role.countDocuments).not.toHaveBeenCalled();
  });
});

describe('the summary', () => {
  it('says plainly that a dry run wrote nothing and how to write', () => {
    const lines = summaryLines({
      apply: false,
      total: 3,
      steps: [{ key: 'tally', title: 'Tally files', grants: [{ permissions: ['accounting:tally'], who: 'Finance roles', roles: 3 }] }],
    });
    expect(lines[0]).toBe('DRY RUN — nothing was written. Run again with --apply to write.');
    expect(lines).toContain('1. Tally files');
    expect(lines).toContain('   accounting:tally → Finance roles: 3 roles would be updated');
    expect(lines[lines.length - 1]).toBe('In all: 3 role updates would be made.');
  });

  it('says what was done after --apply, and when there was nothing to do', () => {
    const done = summaryLines({
      apply: true,
      total: 1,
      steps: [{ key: 'tally', title: 'Tally files', grants: [{ permissions: ['accounting:tally'], who: 'Finance roles', roles: 1 }] }],
    });
    expect(done[0]).toMatch(/^DONE/);
    expect(done).toContain('   accounting:tally → Finance roles: 1 role updated');
    expect(done[done.length - 1]).toBe('In all: 1 role update made.');
    expect(summaryLines({ apply: true, total: 0, steps: [] }).pop()).toBe('Nothing to do: every role already has what it needs.');
  });
});

describe('missingFilter', () => {
  it('matches a role that lacks any one of the permissions', () => {
    const f = missingFilter({ slug: 'x' }, ['a', 'b']);
    expect(matches({ slug: 'x', permissions: ['a'] }, f)).toBe(true);
    expect(matches({ slug: 'x', permissions: ['a', 'b'] }, f)).toBe(false);
    expect(matches({ slug: 'y', permissions: [] }, f)).toBe(false);
  });
});
