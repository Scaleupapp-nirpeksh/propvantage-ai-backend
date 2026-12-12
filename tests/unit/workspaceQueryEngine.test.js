// tests/unit/workspaceQueryEngine.test.js
// Engine integration test against an in-memory Mongo. Seeds leads across two
// orgs/projects and asserts: cross-org isolation, project-access scoping, a
// derived-field filter (daysSinceLastCPFollowUp gte 15), metric count mode,
// display materialization of derived columns (Fix 1), and ref-field label
// resolution via $lookup (Fix 2). Also covers the projects module (Theme D1).
import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Lead from '../../models/leadModel.js';
import User from '../../models/userModel.js';
import ChannelPartner from '../../models/channelPartnerModel.js';
import Project from '../../models/projectModel.js';
import SupportTicket from '../../models/supportTicketModel.js';
import { runQueryPlan } from '../../services/workspace/queryEngine.js';

jest.setTimeout(60000);

let mongod;
const ORG_A = new mongoose.Types.ObjectId();
const ORG_B = new mongoose.Types.ObjectId();
const PROJ_A1 = new mongoose.Types.ObjectId();
const PROJ_A2 = new mongoose.Types.ObjectId();
const USER_A = new mongoose.Types.ObjectId();

const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

const seedLead = (over) => Lead.create({
  firstName: 'Seed',
  phone: '9000000000',
  organization: ORG_A,
  project: PROJ_A1,
  source: 'Channel Partner',
  status: 'New',
  ...over,
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  // Org A / Project A1 — stale CP lead: last CP history 20 days ago.
  await seedLead({
    project: PROJ_A1, assignedTo: USER_A, score: 90,
    channelPartnerAttribution: {
      viaChannelPartner: true,
      history: [{ at: daysAgo(40), action: 'tagged' }, { at: daysAgo(20), action: 'note' }],
    },
  });
  // Org A / Project A1 — fresh CP lead: last CP history 3 days ago.
  await seedLead({
    project: PROJ_A1, score: 50,
    channelPartnerAttribution: { viaChannelPartner: true, history: [{ at: daysAgo(3), action: 'note' }] },
  });
  // Org A / Project A2 — stale, but in a project USER_A cannot access.
  await seedLead({
    project: PROJ_A2, score: 70,
    channelPartnerAttribution: { viaChannelPartner: true, history: [{ at: daysAgo(30), action: 'note' }] },
  });
  // Org B — different tenant, very stale; must never leak into Org A queries.
  await seedLead({
    organization: ORG_B, project: new mongoose.Types.ObjectId(), score: 99,
    channelPartnerAttribution: { viaChannelPartner: true, history: [{ at: daysAgo(99), action: 'note' }] },
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

const ownerViewer = (org) => ({
  organization: org, userId: USER_A, accessibleProjectIds: null, isOwner: true, permissions: [],
});
const scopedViewer = (org, projectIds) => ({
  organization: org, userId: USER_A, accessibleProjectIds: projectIds, isOwner: false, permissions: [],
});

const stalePlan = (over = {}) => ({
  module: 'leads',
  logic: 'AND',
  filters: [{ field: 'daysSinceLastCPFollowUp', op: 'gte', value: 15 }],
  sort: { field: 'daysSinceLastCPFollowUp', dir: 'desc' },
  limit: 50,
  nlSource: null,
  ...over,
});

describe('runQueryPlan — list mode', () => {
  it('(a) cross-org isolation: an Org A owner never sees Org B rows', async () => {
    const { rows, total } = await runQueryPlan(stalePlan(), ownerViewer(ORG_A));
    expect(total).toBe(2); // two stale CP leads in Org A (PROJ_A1 + PROJ_A2)
    // List rows carry only the catalog's columns, so check the tenant in the database.
    const orgs = await Lead.find({ _id: { $in: rows.map((r) => r._id) } }).distinct('organization');
    expect(orgs.map(String)).toEqual([ORG_A.toString()]);
  });

  it('(b) project-access scoping: a user limited to PROJ_A1 only sees that project', async () => {
    const { rows, total } = await runQueryPlan(stalePlan(), scopedViewer(ORG_A, [PROJ_A1.toString()]));
    expect(total).toBe(1);
    expect(rows[0].project.toString()).toBe(PROJ_A1.toString());
  });

  it('(c) derived filter daysSinceLastCPFollowUp gte 15 returns the right rows, sorted desc', async () => {
    const { rows } = await runQueryPlan(stalePlan(), ownerViewer(ORG_A));
    expect(rows.every((r) => r.daysSinceLastCPFollowUp >= 15)).toBe(true);
    // newest-stale-first: PROJ_A2 (30d) ahead of PROJ_A1 stale (20d)
    expect(rows[0].daysSinceLastCPFollowUp).toBeGreaterThanOrEqual(rows[1].daysSinceLastCPFollowUp);
  });

  it('respects accessibleProjectIds: [] (no access) -> no rows', async () => {
    const { rows, total } = await runQueryPlan(stalePlan(), scopedViewer(ORG_A, []));
    expect(total).toBe(0);
    expect(rows).toEqual([]);
  });

  it('(d2) temp "__"-prefixed fields are stripped from returned rows', async () => {
    const { rows } = await runQueryPlan(stalePlan(), ownerViewer(ORG_A));
    expect(rows.length).toBeGreaterThan(0);
    expect(Object.keys(rows[0]).some((k) => k.startsWith('__'))).toBe(false);
    expect(rows[0].__lastCPFollowUpAt).toBeUndefined();
    expect(typeof rows[0].daysSinceLastCPFollowUp).toBe('number');
  });
});

describe('runQueryPlan — global project filter (scopeProjectId)', () => {
  it('owner + scopeProjectId narrows to that one project', async () => {
    const { rows, total } = await runQueryPlan(
      stalePlan(),
      { ...ownerViewer(ORG_A), scopeProjectId: PROJ_A1.toString() },
    );
    expect(total).toBe(1);
    expect(rows[0].project.toString()).toBe(PROJ_A1.toString());
  });

  it('owner + scopeProjectId for a different project narrows to that project', async () => {
    const { rows, total } = await runQueryPlan(
      stalePlan(),
      { ...ownerViewer(ORG_A), scopeProjectId: PROJ_A2.toString() },
    );
    expect(total).toBe(1);
    expect(rows[0].project.toString()).toBe(PROJ_A2.toString());
  });

  it('non-owner with access to both + scopeProjectId narrows to the selected one', async () => {
    const { rows, total } = await runQueryPlan(
      stalePlan(),
      { ...scopedViewer(ORG_A, [PROJ_A1.toString(), PROJ_A2.toString()]), scopeProjectId: PROJ_A1.toString() },
    );
    expect(total).toBe(1);
    expect(rows[0].project.toString()).toBe(PROJ_A1.toString());
  });

  it('SECURITY: a scopeProjectId outside the viewer access is ignored (no leak)', async () => {
    // User can only access PROJ_A1, but selects PROJ_A2 (a project with a stale lead).
    const { rows, total } = await runQueryPlan(
      stalePlan(),
      { ...scopedViewer(ORG_A, [PROJ_A1.toString()]), scopeProjectId: PROJ_A2.toString() },
    );
    expect(total).toBe(1); // falls back to the access scope, never PROJ_A2
    expect(rows[0].project.toString()).toBe(PROJ_A1.toString());
  });

  it('a malformed scopeProjectId is ignored (full access scope stands)', async () => {
    const { total } = await runQueryPlan(
      stalePlan(),
      { ...ownerViewer(ORG_A), scopeProjectId: 'not-a-valid-objectid' },
    );
    expect(total).toBe(2);
  });
});

describe('runQueryPlan — metric (count) mode', () => {
  it('(d) returns a count value for the stale-CP plan under the viewer scope', async () => {
    const { value } = await runQueryPlan(
      stalePlan(),
      ownerViewer(ORG_A),
      { renderMode: 'metric', metricConfig: { agg: 'count', field: null } },
    );
    expect(value).toBe(2);
  });

  it('metric count honours project scoping', async () => {
    const { value } = await runQueryPlan(
      stalePlan(),
      scopedViewer(ORG_A, [PROJ_A1.toString()]),
      { renderMode: 'metric', metricConfig: { agg: 'count', field: null } },
    );
    expect(value).toBe(1);
  });

  it('metric sum over an unknown field rejects with /Unknown field/', async () => {
    await expect(
      runQueryPlan(stalePlan(), ownerViewer(ORG_A), {
        renderMode: 'metric',
        metricConfig: { agg: 'sum', field: 'nonexistentField' },
      }),
    ).rejects.toThrow(/Unknown field/);
  });

  it('metric sum over a valid catalog field returns a number', async () => {
    const { value } = await runQueryPlan(stalePlan(), ownerViewer(ORG_A), {
      renderMode: 'metric',
      metricConfig: { agg: 'sum', field: 'score' },
    });
    expect(typeof value).toBe('number');
  });
});

// ---- Fix 1 + Fix 2: display materialization and ref-label resolution --------
describe('runQueryPlan — display materialization and ref labels', () => {
  let seededUser;

  beforeAll(async () => {
    // Seed a User in ORG_A so we can verify assignedTo_label resolution.
    // Required fields: organization, firstName, lastName, email.
    // password is only required when invitationStatus === 'accepted' (default is 'pending').
    seededUser = await User.create({
      organization: ORG_A,
      firstName: 'Rohan',
      lastName: 'Marwah',
      email: 'rohan.marwah@test-workspace.example.com',
    });

    // Seed two leads in ORG_A/PROJ_A1 assigned to seededUser, with CP history
    // so daysSinceLastCPFollowUp is computable. Status = 'New' so filtered by status.
    await seedLead({
      project: PROJ_A1,
      status: 'New',
      assignedTo: seededUser._id,
      channelPartnerAttribution: {
        viaChannelPartner: true,
        history: [{ at: daysAgo(5), action: 'note' }],
      },
    });
    await seedLead({
      project: PROJ_A1,
      status: 'New',
      assignedTo: seededUser._id,
      channelPartnerAttribution: {
        viaChannelPartner: true,
        history: [{ at: daysAgo(7), action: 'note' }],
      },
    });
  });

  const statusPlan = (over = {}) => ({
    module: 'leads',
    logic: 'AND',
    filters: [{ field: 'status', op: 'is', value: 'New' }],
    sort: null,
    limit: 50,
    nlSource: null,
    ...over,
  });

  it('Fix 1: daysSinceLastCPFollowUp is a number even when not referenced by the filter', async () => {
    const { rows } = await runQueryPlan(statusPlan(), ownerViewer(ORG_A));
    // All rows with status=New in ORG_A (includes the original seed leads too).
    // Filter to just the two seeded by this describe block (they have assignedTo set).
    const myRows = rows.filter((r) => r.assignedTo?.toString() === seededUser._id.toString());
    expect(myRows.length).toBeGreaterThanOrEqual(1);
    myRows.forEach((r) => {
      expect(typeof r.daysSinceLastCPFollowUp).toBe('number');
    });
  });

  it('Fix 2: assignedTo_label resolves to the user\'s full name', async () => {
    const { rows } = await runQueryPlan(statusPlan(), ownerViewer(ORG_A));
    const myRows = rows.filter((r) => r.assignedTo?.toString() === seededUser._id.toString());
    expect(myRows.length).toBeGreaterThanOrEqual(1);
    myRows.forEach((r) => {
      expect(r.assignedTo_label).toBe('Rohan Marwah');
    });
  });

  it('Fix 2: __assignedTo_doc lookup temp is stripped from returned rows', async () => {
    const { rows } = await runQueryPlan(statusPlan(), ownerViewer(ORG_A));
    rows.forEach((r) => {
      expect(r.__assignedTo_doc).toBeUndefined();
    });
  });

  it('total is correct (count pipeline unaffected by display stages)', async () => {
    // Two leads seeded here plus the original ORG_A/PROJ_A1 seed with status=New
    // (the fresh CP lead also has status=New). So total for ORG_A with status=New
    // should be at least 3 (original fresh + 2 new). We just verify it's a number
    // and matches the actual row count returned.
    const { rows, total } = await runQueryPlan(statusPlan(), ownerViewer(ORG_A));
    expect(typeof total).toBe('number');
    expect(total).toBe(rows.length);
  });
});

describe('runQueryPlan — channel-partner array-ref labels + CP-only staleness', () => {
  let CP_A; let CP_B; let CP_AGENT;
  beforeAll(async () => {
    CP_AGENT = await User.create({
      organization: ORG_A, firstName: 'Cee', lastName: 'Pee', email: `cpagent-${Date.now()}@x.com`,
    });
    CP_A = await ChannelPartner.create({ organization: ORG_A, firmName: 'Acme Realty' });
    CP_B = await ChannelPartner.create({ organization: ORG_A, firmName: 'BlueKey' });

    // Stale CP lead, 2 partners, last CP touch 25 days ago, one partner has an agentUser.
    await Lead.create({
      firstName: 'CPLead', phone: '9111111111', organization: ORG_A, project: PROJ_A1,
      source: 'Channel Partner', status: 'New',
      channelPartnerAttribution: {
        viaChannelPartner: true, status: 'approved',
        partners: [
          { channelPartner: CP_A._id, agentUser: CP_AGENT._id },
          { channelPartner: CP_B._id },
        ],
        history: [{ at: daysAgo(40), action: 'tagged' }, { at: daysAgo(25), action: 'note' }],
      },
    });
    // Non-CP lead: no partners, no CP history.
    await Lead.create({
      firstName: 'DirectLead', phone: '9222222222', organization: ORG_A, project: PROJ_A1,
      source: 'Direct', status: 'New',
    });
  });

  const cpStalePlan = {
    module: 'leads', logic: 'AND',
    filters: [
      { field: 'channelPartner', op: 'isNotEmpty', value: null },
      { field: 'daysSinceLastCPFollowUp', op: 'gte', value: 20 },
    ],
    sort: { field: 'daysSinceLastCPFollowUp', dir: 'desc' }, limit: 50, nlSource: null,
  };

  it('resolves multiple CP firms into a joined channelPartner_label', async () => {
    const { rows } = await runQueryPlan(cpStalePlan, ownerViewer(ORG_A));
    const row = rows.find((r) => r.firstName === 'CPLead');
    expect(row).toBeTruthy();
    expect(row.channelPartner_label).toBe('Acme Realty, BlueKey');
    expect(row.cpAgent_label).toBe('Cee Pee');
    expect(row.daysSinceLastCPFollowUp).toBeGreaterThanOrEqual(20);
    // internal temp lookup arrays are stripped
    expect(row.__channelPartner_docs).toBeUndefined();
    expect(row.__cpAgent_docs).toBeUndefined();
  });

  it('excludes non-CP leads (channelPartner isNotEmpty) and CP-only stale is null for them', async () => {
    const { rows } = await runQueryPlan(cpStalePlan, ownerViewer(ORG_A));
    expect(rows.some((r) => r.firstName === 'DirectLead')).toBe(false);
  });

  it('channelPartner isEmpty matches the non-CP lead', async () => {
    const plan = { ...cpStalePlan, filters: [{ field: 'channelPartner', op: 'isEmpty', value: null }], sort: null };
    const { rows } = await runQueryPlan(plan, ownerViewer(ORG_A));
    expect(rows.some((r) => r.firstName === 'DirectLead')).toBe(true);
    expect(rows.some((r) => r.firstName === 'CPLead')).toBe(false);
  });
});

// ---- Theme D1: Projects catalog engine integration --------------------------
describe('runQueryPlan — projects module', () => {
  // Required Project fields: organization, name, type, status,
  // location.city, location.area, totalUnits, priceRange.min/max, targetRevenue.
  const seedProject = (over) =>
    Project.create({
      organization: ORG_A,
      name: 'Default Project',
      type: 'apartment',
      status: 'launched',
      location: { city: 'Mumbai', area: 'Andheri' },
      totalUnits: 100,
      priceRange: { min: 5000000, max: 10000000 },
      targetRevenue: 500000000,
      ...over,
    });

  let PROJ_DOC_A1;
  let PROJ_DOC_A2;

  beforeAll(async () => {
    PROJ_DOC_A1 = await seedProject({
      name: 'Sunrise Heights',
      type: 'apartment',
      status: 'launched',
      location: { city: 'Mumbai', area: 'Bandra' },
      totalUnits: 120,
      targetRevenue: 600000000,
    });
    PROJ_DOC_A2 = await seedProject({
      name: 'Green Villas',
      type: 'villa',
      status: 'planning',
      location: { city: 'Pune', area: 'Wakad' },
      totalUnits: 50,
      targetRevenue: 250000000,
    });
    // Seed an Org B project — must never appear in ORG_A queries.
    await seedProject({
      organization: ORG_B,
      name: 'Other Org Project',
      type: 'plot',
      status: 'completed',
      location: { city: 'Delhi', area: 'Noida' },
    });
  });

  const projectsPlan = (filterOverride) => ({
    module: 'projects',
    logic: 'AND',
    filters: filterOverride || [{ field: 'status', op: 'is', value: 'launched' }],
    sort: null,
    limit: 50,
    nlSource: null,
  });

  it('org owner sees only ORG_A projects (cross-org isolation)', async () => {
    // Use a no-filter plan via a status in both values
    const plan = projectsPlan([{ field: 'status', op: 'in', value: ['launched', 'planning', 'completed', 'on-hold', 'pre-launch', 'under-construction'] }]);
    const { rows } = await runQueryPlan(plan, ownerViewer(ORG_A));
    // List rows carry only the catalog's columns, so check the tenant in the database.
    const orgs = await Project.find({ _id: { $in: rows.map((r) => r._id) } }).distinct('organization');
    expect(orgs.map(String)).toEqual([ORG_A.toString()]);
  });

  it('status filter returns only matching rows (launched)', async () => {
    const { rows, total } = await runQueryPlan(projectsPlan(), ownerViewer(ORG_A));
    expect(total).toBeGreaterThanOrEqual(1);
    rows.forEach((r) => expect(r.status).toBe('launched'));
    expect(rows.some((r) => r.name === 'Sunrise Heights')).toBe(true);
    expect(rows.some((r) => r.name === 'Green Villas')).toBe(false);
  });

  it('city is lifted onto rows as a top-level field (derived display)', async () => {
    const { rows } = await runQueryPlan(projectsPlan(), ownerViewer(ORG_A));
    const proj = rows.find((r) => r.name === 'Sunrise Heights');
    expect(proj).toBeDefined();
    // The city derived field should have been materialised by buildDisplayStages.
    expect(proj.city).toBe('Mumbai');
  });

  it('non-owner scoped to PROJ_DOC_A1 only sees that project', async () => {
    const ctx = scopedViewer(ORG_A, [PROJ_DOC_A1._id.toString()]);
    const plan = projectsPlan([{ field: 'status', op: 'in', value: ['launched', 'planning', 'completed', 'on-hold', 'pre-launch', 'under-construction'] }]);
    const { rows, total } = await runQueryPlan(plan, ctx);
    expect(total).toBe(1);
    expect(rows[0]._id.toString()).toBe(PROJ_DOC_A1._id.toString());
  });

  it('non-owner with empty accessibleProjectIds gets no rows', async () => {
    const ctx = scopedViewer(ORG_A, []);
    const { rows, total } = await runQueryPlan(projectsPlan(), ctx);
    expect(total).toBe(0);
    expect(rows).toEqual([]);
  });

  it('type in filter works', async () => {
    const plan = projectsPlan([{ field: 'type', op: 'in', value: ['villa'] }]);
    const { rows, total } = await runQueryPlan(plan, ownerViewer(ORG_A));
    expect(total).toBeGreaterThanOrEqual(1);
    rows.forEach((r) => expect(r.type).toBe('villa'));
    expect(rows.some((r) => r.name === 'Green Villas')).toBe(true);
  });

  it('metric count mode returns the correct project count', async () => {
    const plan = projectsPlan([{ field: 'status', op: 'in', value: ['launched', 'planning', 'completed', 'on-hold', 'pre-launch', 'under-construction'] }]);
    const { value } = await runQueryPlan(plan, ownerViewer(ORG_A), {
      renderMode: 'metric',
      metricConfig: { agg: 'count', field: null },
    });
    // ORG_A has at least PROJ_DOC_A1 + PROJ_DOC_A2
    expect(value).toBeGreaterThanOrEqual(2);
  });
});

// ---- Support Tickets catalog engine integration -----------------------------
describe('runQueryPlan — supportTickets module', () => {
  let TICKET_USER;
  const daysAgoDate = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

  beforeAll(async () => {
    TICKET_USER = await User.create({
      organization: ORG_A,
      firstName: 'Tara',
      lastName: 'Singh',
      email: `tara.singh-${Date.now()}@test-workspace.example.com`,
    });

    // Org A — an in_progress ticket assigned to TICKET_USER, opened 10 days ago.
    await SupportTicket.create({
      organization: ORG_A,
      displayId: 'TKT-000001',
      ticketNumber: 1,
      subject: 'Refund request on booking',
      category: 'finance',
      status: 'in_progress',
      priority: 'High',
      client: { email: 'buyer@acme.com', name: 'Buyer One' },
      assignee: TICKET_USER._id,
      createdAt: daysAgoDate(10),
    });
    // Org A — a resolved ticket, unassigned.
    await SupportTicket.create({
      organization: ORG_A,
      displayId: 'TKT-000002',
      ticketNumber: 2,
      subject: 'Document query',
      category: 'legal',
      status: 'resolved',
      priority: 'Low',
      client: { email: 'client2@acme.com', name: 'Client Two' },
      createdAt: daysAgoDate(3),
    });
    // Org B — different tenant, must never leak into Org A queries.
    await SupportTicket.create({
      organization: ORG_B,
      displayId: 'TKT-B0001',
      ticketNumber: 1,
      subject: 'Other org ticket',
      category: 'sales',
      status: 'in_progress',
      priority: 'Critical',
      client: { email: 'other@b.com' },
    });
  });

  const ticketsPlan = (filterOverride) => ({
    module: 'supportTickets',
    logic: 'AND',
    filters: filterOverride || [{ field: 'status', op: 'is', value: 'in_progress' }],
    sort: null,
    limit: 50,
    nlSource: null,
  });

  it('cross-org isolation: an Org A owner never sees Org B tickets', async () => {
    const { rows } = await runQueryPlan(ticketsPlan(), ownerViewer(ORG_A));
    // List rows carry only the catalog's columns, so check the tenant in the database.
    const orgs = await SupportTicket.find({ _id: { $in: rows.map((r) => r._id) } }).distinct('organization');
    expect(orgs.map(String)).toEqual([ORG_A.toString()]);
    expect(rows.some((r) => r.displayId === 'TKT-B0001')).toBe(false);
  });

  it('status filter returns only matching org-scoped rows', async () => {
    const { rows, total } = await runQueryPlan(ticketsPlan(), ownerViewer(ORG_A));
    expect(total).toBe(1);
    expect(rows[0].displayId).toBe('TKT-000001');
    rows.forEach((r) => expect(r.status).toBe('in_progress'));
  });

  it('resolves assignee_label via $lookup on the User ref', async () => {
    const { rows } = await runQueryPlan(ticketsPlan(), ownerViewer(ORG_A));
    const ticket = rows.find((r) => r.displayId === 'TKT-000001');
    expect(ticket.assignee_label).toBe('Tara Singh');
    expect(ticket.__assignee_doc).toBeUndefined();
  });

  it('lifts clientEmail and daysOpen as displayable derived columns', async () => {
    const { rows } = await runQueryPlan(ticketsPlan(), ownerViewer(ORG_A));
    const ticket = rows.find((r) => r.displayId === 'TKT-000001');
    expect(ticket.clientEmail).toBe('buyer@acme.com');
    expect(typeof ticket.daysOpen).toBe('number');
    expect(ticket.daysOpen).toBeGreaterThanOrEqual(9);
  });

  it('category in filter works org-scoped', async () => {
    const plan = ticketsPlan([{ field: 'category', op: 'in', value: ['finance', 'legal'] }]);
    const { rows, total } = await runQueryPlan(plan, ownerViewer(ORG_A));
    expect(total).toBe(2);
    rows.forEach((r) => expect(['finance', 'legal']).toContain(r.category));
  });

  it('daysOpen derived filter (gte) returns the right tickets', async () => {
    const plan = ticketsPlan([{ field: 'daysOpen', op: 'gte', value: 7 }]);
    const { rows, total } = await runQueryPlan(plan, ownerViewer(ORG_A));
    expect(total).toBe(1);
    expect(rows[0].displayId).toBe('TKT-000001');
  });

  it('clientEmail contains filter targets the nested client.email path', async () => {
    const plan = ticketsPlan([{ field: 'clientEmail', op: 'contains', value: 'client2' }]);
    const { rows, total } = await runQueryPlan(plan, ownerViewer(ORG_A));
    expect(total).toBe(1);
    expect(rows[0].displayId).toBe('TKT-000002');
  });

  it('metric count mode honours org scope', async () => {
    const plan = ticketsPlan([{ field: 'status', op: 'in', value: ['new', 'assigned', 'in_progress', 'waiting_on_client', 'resolved', 'closed'] }]);
    const { value } = await runQueryPlan(plan, ownerViewer(ORG_A), {
      renderMode: 'metric',
      metricConfig: { agg: 'count', field: null },
    });
    expect(value).toBe(2); // only the two Org A tickets
  });
});

// ─── List rows carry only the catalog's columns ───────────────────────────────
describe('runQueryPlan — list rows hold only catalog columns', () => {
  const ORG_P = new mongoose.Types.ObjectId();
  beforeAll(async () => {
    // Raw insert: the stored document as Mongo holds it (PAN already encrypted).
    await Lead.collection.insertOne({
      organization: ORG_P, project: new mongoose.Types.ObjectId(), firstName: 'Kyc', lastName: 'Buyer',
      phone: '9111111111', email: 'kyc@example.com', status: 'New', source: 'Website', score: 10,
      notes: 'private note', address: '12 Hill Road',
      kyc: { pan: 'enc:v1:abcdef', aadhaarLast4: '1234', status: 'complete' },
      coApplicants: [{ name: 'Co', pan: 'enc:v1:zzzz', aadhaarLast4: '9999' }],
      requirements: { unitType: '2BHK', timeline: 'immediate' },
      budget: { min: 1, max: 2, budgetSource: 'bank_loan' },
      createdAt: new Date(), updatedAt: new Date(),
    });
  });

  it('a lead row has its columns, name and _id — and no KYC, co-applicants, notes or tenant fields', async () => {
    const { rows, total } = await runQueryPlan(
      { module: 'leads', filters: [{ field: 'status', op: 'is', value: 'New' }], limit: 10 },
      ownerViewer(ORG_P),
    );
    expect(total).toBe(1);
    const row = rows[0];
    expect(row._id).toBeTruthy();
    expect(row).toMatchObject({ firstName: 'Kyc', lastName: 'Buyer', phone: '9111111111', status: 'New', source: 'Website', score: 10 });
    expect(row.requirements).toEqual({ unitType: '2BHK' });
    expect(row.budget).toEqual({ min: 1, max: 2 });
    for (const hidden of ['kyc', 'coApplicants', 'notes', 'address', 'email', 'organization', 'channelPartnerAttribution', 'updatedAt']) {
      expect(row).not.toHaveProperty(hidden);
    }
    expect(JSON.stringify(row)).not.toMatch(/enc:v1|aadhaar|pan"/i);
  });
});

// ─── Tasks are limited to what the viewer may see ─────────────────────────────
describe('runQueryPlan — tasks follow the task list rule (own / team / all)', () => {
  const ORG_T = new mongoose.Types.ObjectId();
  const ME = new mongoose.Types.ObjectId();
  const JUNIOR = new mongoose.Types.ObjectId();
  const PEER = new mongoose.Types.ObjectId();
  const plan = { module: 'tasks', filters: [{ field: 'status', op: 'is', value: 'Open' }], limit: 50 };
  const viewer = (permissions, extra = {}) => ({
    organization: ORG_T, userId: ME, accessibleProjectIds: [], isOwner: false, permissions, roleLevel: 3, ...extra,
  });
  const titles = (rows) => rows.map((r) => r.title).sort();

  beforeAll(async () => {
    const task = (title, over) => ({ organization: ORG_T, title, status: 'Open', priority: 'Medium', category: 'General', watchers: [], ...over });
    await mongoose.connection.collection('tasks').insertMany([
      task('mine', { assignedTo: ME, createdBy: PEER }),
      task('i-created', { assignedTo: PEER, createdBy: ME }),
      task('i-watch', { assignedTo: PEER, createdBy: PEER, watchers: [ME] }),
      task('juniors', { assignedTo: JUNIOR, createdBy: PEER }),
      task('peers', { assignedTo: PEER, createdBy: PEER }),
      task('other-org', { organization: new mongoose.Types.ObjectId(), assignedTo: ME, createdBy: ME }),
    ]);
  });

  it('tasks:view only → own tasks (assigned, created or watching), never the whole organisation', async () => {
    const { rows, total } = await runQueryPlan(plan, viewer(['tasks:view']));
    expect(titles(rows)).toEqual(['i-created', 'i-watch', 'mine']);
    expect(total).toBe(3);
  });

  it('tasks:view_team → own tasks plus tasks assigned to the team', async () => {
    const { rows } = await runQueryPlan(plan, viewer(['tasks:view', 'tasks:view_team'], { teamUserIds: [JUNIOR] }));
    expect(titles(rows)).toEqual(['i-created', 'i-watch', 'juniors', 'mine']);
  });

  it('tasks:view_all and owners → every task in the organisation, and only that organisation', async () => {
    const all = ['i-created', 'i-watch', 'juniors', 'mine', 'peers'];
    expect(titles((await runQueryPlan(plan, viewer(['tasks:view', 'tasks:view_all']))).rows)).toEqual(all);
    expect(titles((await runQueryPlan(plan, viewer([], { isOwner: true }))).rows)).toEqual(all);
  });

  it('the count on a number card follows the same rule', async () => {
    const { value } = await runQueryPlan(plan, viewer(['tasks:view']), { renderMode: 'metric', metricConfig: { agg: 'count', field: null } });
    expect(value).toBe(3);
  });
});
