// tests/unit/cpPrivacyGaps.test.js
// DB-free tests for the channel partner privacy gaps:
//   P1 / P4  a channel partner may only pick projects its partnership covers
//   P2       a channel partner sees a short, chosen view of a developer's lead
//   P3       a developer's portfolio is open only to the right people
//   P5       the invite link expires, works once, and only for the invited person
//   P6       bank account, PAN and GSTIN are hidden from people who do not pay commission
//   P7       only listed fields can be written on a channel partner record
//
// Each block has (a) tests of the pure rule and (b) a check that the endpoint
// actually uses the rule — the second kind fails on the code as it stood.
import { describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

import {
  partnershipCoversProject,
  projectChoiceDecision,
  hideForeignProjectDetails,
  portfolioAccessLevel,
  portfolioForViewer,
  PROJECT_CHOICE_MESSAGES,
  PORTFOLIO_REFUSAL,
} from '../../utils/cpProjectAccess.js';
import {
  cpLeadView,
  CP_LEAD_VIEW_FIELDS,
  cpLeadListOptions,
  cpCommissionRecordView,
} from '../../utils/cpLeadView.js';
import { buildCpLeadViews } from '../../services/cpLeadViewService.js';
import {
  INVITE_VALID_DAYS,
  INVITE_MESSAGES,
  inviteState,
  inviteExpiresAt,
  inviteLookupDecision,
  inviteClaimDecision,
  inviteMatchesAccount,
} from '../../utils/cpInvite.js';
import {
  maskAccountNumber,
  maskPan,
  maskGstin,
  canSeeFullPayoutDetails,
  channelPartnerForViewer,
  pickChannelPartnerInput,
  dropMaskedEchoes,
  nestPaths,
  CHANNEL_PARTNER_WRITABLE_PATHS,
} from '../../utils/channelPartnerView.js';
import Lead from '../../models/leadModel.js';

const oid = () => new mongoose.Types.ObjectId();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// The body of one function in a source file, from its declaration to the next
// top-level declaration.
const fnBody = (src, startMarker) => {
  const start = src.indexOf(startMarker);
  if (start === -1) throw new Error(`not found in source: ${startMarker}`);
  const rest = src.slice(start + startMarker.length);
  const next = rest.search(/\n(export (async )?function |export const |const \w+ = asyncHandler)/);
  return next === -1 ? rest : rest.slice(0, next);
};

// Words a person should never have to read in a refusal.
const ENGINEERING_WORDS = /\b(actor|payload|invalid|validation|ObjectId|IDs?|record|array|unauthorized|forbidden|token)\b/i;

// ─── P1 / P4. Picking a project ───────────────────────────────────────────────
describe('P1/P4: a channel partner may only pick projects its partnership covers', () => {
  const devOrg = oid();
  const otherDev = oid();
  const cpOrg = oid();
  const published = { _id: oid(), organization: devOrg, portfolio: { isPublished: true } };
  const unpublished = { _id: oid(), organization: devOrg, portfolio: { isPublished: false } };
  const foreign = { _id: oid(), organization: otherDev, portfolio: { isPublished: true } };
  const open = { developerOrg: devOrg, channelPartnerOrg: cpOrg, status: 'active', projects: [] };

  test('a published project of the partner developer is allowed', () => {
    expect(projectChoiceDecision({ partnership: open, project: published, cpOrgId: cpOrg })).toEqual({ ok: true });
  });

  test('another developer\'s project is refused', () => {
    const d = projectChoiceDecision({ partnership: open, project: foreign, cpOrgId: cpOrg });
    expect(d.ok).toBe(false);
    expect(d.status).toBe(403);
  });

  test('a project that is not published is refused when the partnership has no project list', () => {
    expect(projectChoiceDecision({ partnership: open, project: unpublished, cpOrgId: cpOrg }).ok).toBe(false);
  });

  test('a project that does not exist gets the same answer as one the channel partner may not see', () => {
    const missing = projectChoiceDecision({ partnership: open, project: null, cpOrgId: cpOrg });
    const hidden = projectChoiceDecision({ partnership: open, project: foreign, cpOrgId: cpOrg });
    expect(missing).toEqual(hidden);
  });

  test('"only these projects": a project outside the list is refused, one inside is allowed', () => {
    const inList = { _id: oid(), organization: devOrg, portfolio: { isPublished: true } };
    const limited = { ...open, projects: [inList._id] };
    expect(projectChoiceDecision({ partnership: limited, project: inList, cpOrgId: cpOrg }).ok).toBe(true);
    expect(projectChoiceDecision({ partnership: limited, project: published, cpOrgId: cpOrg }).ok).toBe(false);
    // ids given as text or as filled-in objects work the same
    const asText = { ...open, projects: [String(inList._id)] };
    const asObjects = { ...open, projects: [{ _id: inList._id, name: 'x' }] };
    expect(partnershipCoversProject(asText, inList)).toBe(true);
    expect(partnershipCoversProject(asObjects, inList)).toBe(true);
    expect(partnershipCoversProject(asObjects, published)).toBe(false);
  });

  test('a listed project of ANOTHER developer is still refused', () => {
    const limited = { ...open, projects: [foreign._id] };
    expect(projectChoiceDecision({ partnership: limited, project: foreign, cpOrgId: cpOrg }).ok).toBe(false);
  });

  test.each(['pending', 'suspended', 'terminated', 'rejected'])('a %s partnership cannot be used', (status) => {
    const d = projectChoiceDecision({ partnership: { ...open, status }, project: published, cpOrgId: cpOrg });
    expect(d.ok).toBe(false);
    expect(d.status).toBe(409);
  });

  test('another firm\'s partnership, or none, is refused', () => {
    expect(projectChoiceDecision({ partnership: open, project: published, cpOrgId: oid() }).status).toBe(403);
    expect(projectChoiceDecision({ partnership: null, project: published, cpOrgId: cpOrg }).status).toBe(400);
  });

  test('refusals are in plain words', () => {
    for (const m of Object.values(PROJECT_CHOICE_MESSAGES)) expect(m).not.toMatch(ENGINEERING_WORDS);
  });

  test('project details are shown on a prospect only for the developer it is with', () => {
    const base = {
      _id: oid(),
      firstName: 'Asha',
      developerContext: { type: 'platform', partnership: { _id: oid(), developerOrg: { _id: devOrg, name: 'Dev' } } },
    };
    const mine = hideForeignProjectDetails({
      ...base,
      project: { platform: { _id: published._id, name: 'Sky Towers', location: { city: 'Pune' }, type: 'apartment', organization: devOrg } },
    });
    expect(mine.project.platform).toEqual({ _id: published._id, name: 'Sky Towers', location: { city: 'Pune' }, type: 'apartment' });

    const notMine = hideForeignProjectDetails({
      ...base,
      project: { platform: { _id: foreign._id, name: 'Secret Launch', location: { city: 'Goa' }, type: 'villa', organization: otherDev } },
    });
    expect(notMine.project.platform).toEqual(foreign._id);
    expect(JSON.stringify(notMine)).not.toMatch(/Secret Launch|Goa|villa/);
  });

  test('project details are hidden when the prospect has no partnership to judge by', () => {
    const p = hideForeignProjectDetails({
      developerContext: { type: 'external' },
      project: { platform: { _id: foreign._id, name: 'Secret Launch', organization: otherDev } },
    });
    expect(JSON.stringify(p)).not.toMatch(/Secret Launch/);
  });

  test('the prospect service checks the project on create, update and on registering with the developer', () => {
    const src = read('services/prospectService.js');
    for (const marker of [
      'export async function createProspect',
      'export async function updateProspect',
      'export async function pushProspectToDeveloper',
    ]) {
      expect(fnBody(src, marker)).toMatch(/assertProjectAllowed\(/);
    }
    // every prospect that leaves the service passes through the project filter
    expect(src).toMatch(/hideForeignProjectDetails/);
    expect(src).not.toMatch(/return p\.toObject\(\)|return fresh \|\| p\.toObject\(\)|prospect: p\.toObject\(\)/);
  });
});

// ─── P2. What a channel partner sees of a lead ────────────────────────────────
describe('P2: a channel partner gets a short, chosen view of a developer\'s lead', () => {
  const fullLead = () => ({
    _id: oid(),
    organization: oid(),
    project: { _id: oid(), name: 'Sky Towers', targetRevenue: 5e9, location: { city: 'Pune' } },
    assignedTo: { _id: oid(), firstName: 'Sales', lastName: 'Person', email: 'sales@dev.example' },
    firstName: 'Edited-by-developer',
    lastName: 'Name',
    email: 'buyer@example.com',
    phone: '9000000000',
    notes: 'Developer private note: will pay 5% more',
    score: 87,
    scoreGrade: 'A',
    scoreBreakdown: { budget: 20 },
    priority: 'High',
    budget: { min: 1, max: 2 },
    requirements: { unitType: '3BHK' },
    followUpSchedule: { nextFollowUpDate: new Date() },
    engagementMetrics: { totalInteractions: 9 },
    enrichment: { summary: 'Works at a bank, owns two flats' },
    kyc: { pan: 'ABCDE1234F' },
    attribution: { campaign: 'x' },
    status: 'Site Visit Completed',
    statusChangedAt: new Date('2026-11-02'),
    statusHistory: [
      { status: 'New', changedAt: new Date('2026-10-01'), changedBy: oid(), note: 'developer note on change' },
      { status: 'Site Visit Completed', changedAt: new Date('2026-11-02'), changedBy: oid(), note: 'came with family' },
    ],
    proposedStatusChange: { status: 'Negotiating', proposedBy: oid(), proposedAt: new Date('2026-11-05'), note: 'client is keen' },
    channelPartnerAttribution: {
      viaChannelPartner: true,
      status: 'approved',
      partners: [{ channelPartner: oid(), agentUser: oid(), sharePct: 60 }, { channelPartner: oid(), sharePct: 40 }],
      history: [{ action: 'retagged', note: 'internal' }],
    },
    createdAt: new Date('2026-10-01'),
  });
  const prospect = { _id: oid(), firstName: 'Asha', lastName: 'Rao', phone: '9812345678' };

  test('only the chosen fields are sent', () => {
    const view = cpLeadView(fullLead(), { prospect });
    expect(Object.keys(view).sort()).toEqual([...CP_LEAD_VIEW_FIELDS].sort());
  });

  test('a field added to the lead later does not leak (allow-list, not deny-list)', () => {
    const lead = { ...fullLead(), someNewPrivateField: 'leak-me', internal: { deep: 'leak-me-too' } };
    expect(JSON.stringify(cpLeadView(lead, { prospect }))).not.toMatch(/leak-me/);
  });

  test('developer-only details never appear', () => {
    const text = JSON.stringify(cpLeadView(fullLead(), { prospect }));
    for (const secret of [
      'private note', 'sales@dev.example', 'Sales', '"score"', 'scoreGrade', 'Works at a bank',
      'ABCDE1234F', 'buyer@example.com', 'followUp', 'budget', 'targetRevenue', 'sharePct',
      'developer note on change', 'came with family', 'internal', 'changedBy', 'proposedBy', 'assignedTo',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  test('name and phone are the channel partner\'s own, not the developer\'s edited copy', () => {
    const view = cpLeadView(fullLead(), { prospect });
    expect(view.firstName).toBe('Asha');
    expect(view.lastName).toBe('Rao');
    expect(view.phone).toBe('9812345678');
    expect(JSON.stringify(view)).not.toMatch(/Edited-by-developer|9000000000/);
  });

  // Owner decision: a lead the developer tagged to the channel partner shows
  // the developer's copy of the name and phone (see cpPrivacyDecisions.test.js).
  test('with no prospect of its own, the channel partner gets the developer\'s name and phone and nothing more', () => {
    const view = cpLeadView(fullLead());
    expect(view.firstName).toBe('Edited-by-developer');
    expect(view.lastName).toBe('Name');
    expect(view.phone).toBe('9000000000');
    expect(view.prospect).toBeNull();
    expect(Object.keys(view).sort()).toEqual([...CP_LEAD_VIEW_FIELDS].sort());
  });

  test('status, status dates, site visits, booking and its own request are there', () => {
    const view = cpLeadView(fullLead(), {
      prospect,
      siteVisits: [
        { occurredAt: new Date('2026-11-01'), content: 'liked the east tower', user: oid() },
        { scheduledAt: new Date('2026-11-09') },
      ],
      sale: { status: 'Booked', bookingDate: new Date('2026-11-20'), salePrice: 9_000_000, unit: oid() },
    });
    expect(view.status).toBe('Site Visit Completed');
    expect(view.registrationStatus).toBe('approved');
    expect(view.project).toEqual({ _id: expect.anything(), name: 'Sky Towers' });
    expect(view.statusHistory).toEqual([
      { status: 'New', changedAt: new Date('2026-10-01') },
      { status: 'Site Visit Completed', changedAt: new Date('2026-11-02') },
    ]);
    expect(view.siteVisits).toEqual([{ date: new Date('2026-11-01') }, { date: new Date('2026-11-09') }]);
    expect(view.booking).toEqual({ status: 'Booked', bookedOn: new Date('2026-11-20') });
    expect(view.proposedStatusChange).toEqual({ status: 'Negotiating', proposedAt: new Date('2026-11-05'), note: 'client is keen' });
    expect(JSON.stringify(view)).not.toMatch(/east tower|9000000|salePrice/);
  });

  test('works on a real Lead document as well as a plain object', () => {
    const doc = new Lead({
      organization: oid(), project: oid(), firstName: 'Dev', phone: '9000000001',
      notes: 'private', score: 55, status: 'New',
    });
    const view = cpLeadView(doc, { prospect });
    expect(Object.keys(view).sort()).toEqual([...CP_LEAD_VIEW_FIELDS].sort());
    expect(view.status).toBe('New');
    expect(JSON.stringify(view)).not.toMatch(/private|"score"/);
    expect(view.proposedStatusChange).toBeNull();
  });

  test('a channel partner cannot filter or sort the list by the developer\'s own fields', () => {
    const opts = cpLeadListOptions({
      status: 'Booked', project: String(oid()), minScore: '80', maxScore: '90', priority: 'High',
      assignedTo: String(oid()), qualificationStatus: 'Qualified', search: 'buyer@example.com',
      source: 'Website', sortBy: 'score', sortOrder: 'asc',
    });
    expect(Object.keys(opts.filters).sort()).toEqual(['project', 'status']);
    expect(opts.sortBy).toBe('createdAt');
    expect(opts.sortOrder).toBe('asc');
    expect(cpLeadListOptions({ sortBy: 'statusChangedAt' }).sortBy).toBe('statusChangedAt');
    // odd values are dropped, not passed to the database
    expect(cpLeadListOptions({ status: { $ne: 'x' }, project: { $gt: '' } }).filters).toEqual({});
    expect(cpLeadListOptions().sortOrder).toBe('desc');
  });

  test('no leads, no database work', async () => {
    await expect(buildCpLeadViews([], oid())).resolves.toEqual([]);
    await expect(buildCpLeadViews(null, oid())).resolves.toEqual([]);
  });

  test('the developer\'s commission entry is cut down to amounts and dates', () => {
    const view = cpCommissionRecordView({
      _id: oid(), organization: oid(), sale: oid(), channelPartner: oid(), commissionRule: oid(),
      sharePct: 100, grossAmount: 200000, tdsAmount: 10000, netAmount: 190000, status: 'partially_paid',
      payouts: [{ label: 'On booking', amount: 95000, trigger: 'on_booking', status: 'paid', dueOn: null, paidOn: new Date('2026-11-25'), paidBy: oid() }],
      history: [{ at: new Date(), by: oid(), action: 'recalculated', note: 'internal: rate cut after dispute' }],
      createdAt: new Date('2026-11-20'),
    });
    expect(Object.keys(view).sort()).toEqual(
      ['_id', 'createdAt', 'grossAmount', 'netAmount', 'payouts', 'rateSource', 'rateUsed', 'sharePct', 'status', 'tdsAmount'].sort()
    );
    // rate and part payments were added on purpose (tests/unit/cpStage1Tidy.test.js)
    expect(Object.keys(view.payouts[0]).sort()).toEqual(['amount', 'dueOn', 'label', 'paidAmount', 'paidOn', 'status', 'trigger']);
    expect(JSON.stringify(view)).not.toMatch(/internal|paidBy|history|commissionRule|"sale"/);
    expect(read('services/analytics/commissionReconciliationService.js')).not.toMatch(/devRecords: crossOrg\.records,/);
  });

  test('the lead endpoints send channel partners the chosen view, never the whole lead', () => {
    const ctrl = read('controllers/leadController.js');
    const one = fnBody(ctrl, 'const getLeadById = asyncHandler');
    expect(one).toMatch(/buildCpLeadViews?\(/);
    const list = fnBody(ctrl, 'const getLeads = asyncHandler');
    expect(list).toMatch(/buildCpLeadViews?\(/);

    const svc = read('services/prospectService.js');
    expect(svc).not.toMatch(/lead: lead\.toObject\(\)/);
    expect(fnBody(svc, 'export async function proposeStatusChange')).toMatch(/cpLeadView\(/);
    expect(fnBody(svc, 'export async function withdrawProposedStatusChange')).toMatch(/cpLeadView\(/);
  });
});

// ─── P3. Developer portfolio ──────────────────────────────────────────────────
describe('P3: a developer\'s portfolio is open only to the right people', () => {
  const devOrg = oid();
  const cpOrg = oid();
  const p1 = oid();
  const p2 = oid();
  const portfolio = {
    profile: { name: 'Dev Realty', logoUrl: 'l.png', about: 'About', city: 'Pune', contact: { phone: '020-1', website: 'w', address: 'a' } },
    projects: [
      {
        id: p1, name: 'Sky Towers', type: 'apartment', status: 'under-construction',
        location: { city: 'Pune', area: 'Baner' }, description: 'desc', amenities: ['pool'],
        reraNumber: 'R1', expectedCompletionDate: null, totalUnits: 240, coverImageUrl: 'c.png',
        priceRange: { min: 50, max: 90 },
        configurationSummary: [
          { type: '2BHK', availableCount: 12, sizeRange: { min: 900, max: 1000 }, priceRange: { min: 50, max: 60 } },
          { type: '3BHK', availableCount: 3, sizeRange: { min: 1300, max: 1500 }, priceRange: { min: 80, max: 90 } },
        ],
      },
      { id: p2, name: 'Green Villas', type: 'villa', status: 'planning', location: { city: 'Pune', area: 'Wakad' }, totalUnits: 40 },
    ],
  };
  const active = { developerOrg: devOrg, channelPartnerOrg: cpOrg, status: 'active', projects: [] };

  test('who gets what', () => {
    const level = (over) => portfolioAccessLevel({ callerOrgId: cpOrg, callerOrgType: 'channel_partner', developerOrgId: devOrg, partnership: active, ...over });
    expect(portfolioAccessLevel({ callerOrgId: devOrg, callerOrgType: 'builder', developerOrgId: devOrg })).toBe('full');
    expect(portfolioAccessLevel({ callerOrgId: oid(), callerOrgType: 'builder', developerOrgId: devOrg })).toBe('none');
    expect(level()).toBe('partner');
    expect(level({ partnership: null })).toBe('summary');
    for (const status of ['pending', 'suspended', 'terminated', 'rejected']) {
      expect(level({ partnership: { ...active, status } })).toBe('summary');
    }
    // a partnership with some other developer does not open this one
    expect(level({ partnership: { ...active, developerOrg: oid() } })).toBe('summary');
    expect(level({ partnership: { ...active, channelPartnerOrg: oid() } })).toBe('summary');
    expect(portfolioAccessLevel({ callerOrgId: oid(), callerOrgType: undefined, developerOrgId: devOrg })).toBe('none');
  });

  test('a rival developer gets nothing', () => {
    expect(portfolioForViewer(portfolio, 'none')).toBeNull();
    expect(PORTFOLIO_REFUSAL).not.toMatch(ENGINEERING_WORDS);
  });

  test('the developer\'s own team gets everything', () => {
    const v = portfolioForViewer(portfolio, 'full');
    expect(v.projects).toEqual(portfolio.projects);
    expect(v.profile).toEqual(portfolio.profile);
  });

  test('a partner sees every published project when there is no project list', () => {
    expect(portfolioForViewer(portfolio, 'partner', active).projects).toHaveLength(2);
  });

  test('a partner limited to some projects sees only those', () => {
    const v = portfolioForViewer(portfolio, 'partner', { ...active, projects: [p2] });
    expect(v.projects.map((p) => p.name)).toEqual(['Green Villas']);
    expect(JSON.stringify(v)).not.toMatch(/Sky Towers/);
  });

  test('a channel partner with no partnership gets a short summary with no unit counts', () => {
    const v = portfolioForViewer(portfolio, 'summary');
    expect(v.access).toBe('summary');
    expect(v.projects[0]).toEqual({
      id: p1, name: 'Sky Towers', type: 'apartment',
      location: { city: 'Pune', area: 'Baner' },
      configurations: ['2BHK', '3BHK'],
      priceRange: { min: 50, max: 90 },
    });
    expect(Object.keys(v.projects[1]).sort()).toEqual(['id', 'location', 'name', 'type']);
    const text = JSON.stringify(v);
    expect(text).not.toMatch(/availableCount|totalUnits|sizeRange|reraNumber|amenities|description|coverImageUrl|contact|020-1/);
    expect(Object.keys(v.profile).sort()).toEqual(['about', 'city', 'logoUrl', 'name']);
  });

  test('the portfolio endpoint decides who is asking before it answers', () => {
    const body = fnBody(read('controllers/portfolioController.js'), 'export const getPortfolioView = asyncHandler');
    expect(body).toMatch(/portfolioAccessLevel\(/);
    expect(body).toMatch(/portfolioForViewer\(/);
    expect(body).not.toMatch(/data: portfolio\b/);
  });
});

// ─── P5. The invite link ──────────────────────────────────────────────────────
describe('P5: the invite link expires, works once, and only for the invited person', () => {
  const now = new Date('2026-12-12T10:00:00Z');
  const daysAgo = (n) => new Date(now.getTime() - n * 24 * 60 * 60 * 1000);
  const invite = (over = {}) => ({ status: 'pending', token: 't', email: 'owner@broker.example', invitedAt: daysAgo(1), ...over });

  test('an invite works for 14 days', () => {
    expect(INVITE_VALID_DAYS).toBe(14);
    expect(inviteState(invite({ invitedAt: daysAgo(13.9) }), now)).toBe('open');
    expect(inviteState(invite({ invitedAt: daysAgo(14.1) }), now)).toBe('expired');
    expect(inviteExpiresAt(invite({ invitedAt: daysAgo(0) })).getTime()).toBe(now.getTime() + 14 * 24 * 60 * 60 * 1000);
  });

  test('an invite with no start date cannot be used', () => {
    expect(inviteState(invite({ invitedAt: null }), now)).toBe('expired');
  });

  test('a used invite cannot be used again', () => {
    const d = inviteClaimDecision({ invite: invite({ status: 'accepted' }), account: { email: 'owner@broker.example' }, now });
    expect(d).toMatchObject({ ok: false, reason: 'used', status: 409 });
  });

  test('an expired invite is refused, whether or not it was marked expired yet', () => {
    const account = { email: 'owner@broker.example' };
    expect(inviteClaimDecision({ invite: invite({ invitedAt: daysAgo(20) }), account, now })).toMatchObject({ ok: false, reason: 'expired', status: 410 });
    expect(inviteClaimDecision({ invite: invite({ status: 'expired' }), account, now })).toMatchObject({ ok: false, reason: 'expired' });
  });

  test('no invite, or a record that never had one', () => {
    expect(inviteLookupDecision(null, now)).toMatchObject({ ok: false, reason: 'notFound', status: 404 });
    expect(inviteLookupDecision({}, now)).toMatchObject({ ok: false, reason: 'notFound' });
  });

  test('the invited email can accept — capital letters and spaces do not matter', () => {
    expect(inviteClaimDecision({ invite: invite(), account: { email: '  Owner@Broker.Example ' }, now })).toEqual({ ok: true });
  });

  test('someone else holding the link cannot accept', () => {
    const d = inviteClaimDecision({ invite: invite(), account: { email: 'someone@else.example', phone: '9811111111' }, now });
    expect(d).toMatchObject({ ok: false, reason: 'wrongAccount', status: 403 });
    expect(inviteClaimDecision({ invite: invite(), account: {}, now }).ok).toBe(false);
  });

  test('the invited phone can accept, however it was typed', () => {
    const d = inviteClaimDecision({
      invite: invite(), invitedPhone: '+91 98123 45678',
      account: { email: 'different@mail.example', phone: '09812345678' }, now,
    });
    expect(d).toEqual({ ok: true });
  });

  test('an empty email or phone on both sides is not a match', () => {
    expect(inviteMatchesAccount({ invitedEmail: '', invitedPhone: '', accountEmail: '', accountPhone: '' })).toBe(false);
    expect(inviteClaimDecision({ invite: invite({ email: '' }), account: { email: '' }, now }).ok).toBe(false);
  });

  test('messages are in plain words', () => {
    for (const m of Object.values(INVITE_MESSAGES)) expect(m).not.toMatch(ENGINEERING_WORDS);
  });

  test('the invite endpoints use these rules and take the invite in one step', () => {
    const ctrl = read('controllers/partnershipController.js');
    const claim = fnBody(ctrl, 'export const claimInvite = asyncHandler');
    expect(claim).toMatch(/inviteClaimDecision\(/);
    // single use: the invite is flipped from pending in one database step
    expect(claim).toMatch(/findOneAndUpdate\(/);
    expect(claim).toMatch(/'platformInvite\.status': 'pending'/);
    expect(fnBody(ctrl, 'export const getOffPlatformInvite = asyncHandler')).toMatch(/inviteLookupDecision\(/);
  });
});

// ─── P6. Bank, PAN, GSTIN ─────────────────────────────────────────────────────
describe('P6: payout details are hidden from people who do not pay commission', () => {
  const record = () => ({
    _id: oid(),
    firmName: 'Rao Realty',
    pan: 'ABCDE1234F',
    gstin: '27ABCDE1234F1Z5',
    bankDetails: { accountName: 'Rao Realty', accountNumber: '123456789012', ifsc: 'HDFC0001234', bankName: 'HDFC' },
    platformInvite: { status: 'pending', token: 'secret-link-part', email: 'o@b.example', invitedAt: new Date(), invitedBy: oid(), commissionTerms: { type: 'percentage', value: 2 } },
  });

  test('masking', () => {
    expect(maskAccountNumber('123456789012')).toBe('XXXXXXXX9012');
    expect(maskAccountNumber('123')).toBe('XXX');
    expect(maskAccountNumber('')).toBe('');
    expect(maskAccountNumber(undefined)).toBe('');
    expect(maskPan('ABCDE1234F')).toBe('XXXXXX234F');
    expect(maskGstin('27ABCDE1234F1Z5')).toBe('27XXXXXXXXXX1Z5');
    expect(maskGstin('27ABCDE1234F1Z5')).not.toContain('ABCDE1234F');
  });

  test('who sees the full details', () => {
    expect(canSeeFullPayoutDetails({ isOwner: true })).toBe(true);
    expect(canSeeFullPayoutDetails({ userPermissions: ['channel_partners:manage_commissions'] })).toBe(true);
    expect(canSeeFullPayoutDetails({ userPermissions: ['commission_invoices:pay'] })).toBe(true);
    expect(canSeeFullPayoutDetails({ userPermissions: ['channel_partners:view', 'channel_partners:update'] })).toBe(false);
    expect(canSeeFullPayoutDetails({})).toBe(false);
  });

  test('someone who only views channel partners gets masked values', () => {
    const v = channelPartnerForViewer(record());
    expect(v.bankDetails.accountNumber).toBe('XXXXXXXX9012');
    expect(v.pan).toBe('XXXXXX234F');
    expect(v.gstin).toBe('27XXXXXXXXXX1Z5');
    expect(v.payoutDetailsHidden).toBe(true);
    expect(v.firmName).toBe('Rao Realty');
    expect(JSON.stringify(v)).not.toMatch(/123456789012|ABCDE1234F/);
  });

  test('someone who pays commission gets the real values', () => {
    const v = channelPartnerForViewer(record(), { full: true });
    expect(v.bankDetails.accountNumber).toBe('123456789012');
    expect(v.pan).toBe('ABCDE1234F');
    expect(v.payoutDetailsHidden).toBe(false);
  });

  test('the invite link\'s secret is never sent, to anyone', () => {
    for (const full of [true, false]) {
      const v = channelPartnerForViewer(record(), { full });
      expect(JSON.stringify(v)).not.toMatch(/secret-link-part/);
      expect(Object.keys(v.platformInvite).sort()).toEqual(['acceptedAt', 'email', 'expiresAt', 'invitedAt', 'status']);
    }
  });

  test('an invite past its 14 days reads as expired', () => {
    const r = record();
    r.platformInvite.invitedAt = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
    expect(channelPartnerForViewer(r).platformInvite.status).toBe('expired');
  });

  test('the input is not changed', () => {
    const r = record();
    channelPartnerForViewer(r);
    expect(r.bankDetails.accountNumber).toBe('123456789012');
    expect(r.platformInvite.token).toBe('secret-link-part');
  });

  test('saving an edit screen that shows masked values does not wipe the real ones', () => {
    const stored = record();
    const fromScreen = pickChannelPartnerInput({
      firmName: 'Rao Realty LLP', pan: 'XXXXXX234F', gstin: '27XXXXXXXXXX1Z5',
      bankDetails: { accountName: 'Rao Realty', accountNumber: 'XXXXXXXX9012', ifsc: 'HDFC0001234', bankName: 'HDFC' },
    });
    const safe = dropMaskedEchoes(fromScreen, stored);
    expect(safe).not.toHaveProperty('pan');
    expect(safe).not.toHaveProperty('gstin');
    expect(safe).not.toHaveProperty(['bankDetails.accountNumber']);
    expect(safe.firmName).toBe('Rao Realty LLP');
    // a real new number is kept
    const changed = dropMaskedEchoes(pickChannelPartnerInput({ bankDetails: { accountNumber: '999900001111' } }), stored);
    expect(changed['bankDetails.accountNumber']).toBe('999900001111');
  });

  test('every place that sends a channel partner record goes through the viewer', () => {
    const ctrl = read('controllers/channelPartnerController.js');
    for (const marker of [
      'const createChannelPartner = asyncHandler',
      'const getChannelPartners = asyncHandler',
      'const getChannelPartnerById = asyncHandler',
      'const updateChannelPartner = asyncHandler',
    ]) {
      expect(fnBody(ctrl, marker)).toMatch(/channelPartnerForViewer\(/);
    }
  });
});

// ─── P7. Writable fields ──────────────────────────────────────────────────────
describe('P7: only listed fields can be written on a channel partner record', () => {
  test('server-owned fields in a request are left behind', () => {
    const picked = pickChannelPartnerInput({
      firmName: 'Rao Realty',
      channelPartnerOrg: String(oid()),
      organization: String(oid()),
      onboardedBy: String(oid()),
      platformInvite: { status: 'accepted', token: 'x' },
      importKey: 'k',
      approvedProjects: [String(oid())],
      _id: String(oid()),
      primaryContact: { name: 'A', phone: '98', role: 'x', $set: { a: 1 } },
      bankDetails: { accountNumber: '1', swift: 'x' },
    });
    expect(Object.keys(picked).sort()).toEqual([
      'bankDetails.accountNumber', 'firmName', 'primaryContact.name', 'primaryContact.phone',
    ]);
    for (const p of Object.keys(picked)) expect(CHANNEL_PARTNER_WRITABLE_PATHS).toContain(p);
  });

  test('odd shapes are ignored rather than saved', () => {
    expect(pickChannelPartnerInput(null)).toEqual({});
    expect(pickChannelPartnerInput({ firmName: { $ne: null }, primaryContact: 'x', bankDetails: { ifsc: { a: 1 } } })).toEqual({});
  });

  test('picked fields nest back into a record shape', () => {
    expect(nestPaths({ firmName: 'A', 'bankDetails.ifsc': 'X', 'bankDetails.bankName': 'Y' }))
      .toEqual({ firmName: 'A', bankDetails: { ifsc: 'X', bankName: 'Y' } });
  });

  test('create and update no longer copy the whole request onto the record', () => {
    const ctrl = read('controllers/channelPartnerController.js');
    const create = fnBody(ctrl, 'const createChannelPartner = asyncHandler');
    const update = fnBody(ctrl, 'const updateChannelPartner = asyncHandler');
    expect(create).toMatch(/pickChannelPartnerInput\(/);
    expect(update).toMatch(/pickChannelPartnerInput\(/);
    expect(create).not.toMatch(/\.\.\.body/);
    expect(update).not.toMatch(/Object\.assign\(partner, updatable\)/);
  });
});
