// tests/unit/mobileHome.test.js
// The phone's home (GET /api/mobile/home), without a database: the queries are
// replaced by fakes. Covers the menu, tabs, sections and numbers each kind of
// person gets from their permissions, the wording, phone numbers being held
// back, and one failing part not breaking the rest.
import { jest, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_ROLES } from '../../data/defaultRoles.js';
import { ALL_CP_PERMISSIONS, CP_PERMISSIONS } from '../../config/permissions.js';
import {
  buildViewer,
  menuFor,
  tabsFor,
  focusOf,
  phoneFor,
  projectScope,
  DEVELOPER_AREAS,
  CHANNEL_PARTNER_ORG_TYPE,
} from '../../services/mobileHome/access.js';
import {
  rupeesShort,
  summarySentence,
  whenText,
  clockIst,
  startOfDayIst,
  startOfWeekIst,
  startOfMonthIst,
  startOfYearIst,
  agoWords,
  lateWords,
  dialablePhone,
} from '../../services/mobileHome/format.js';
import {
  SECTIONS,
  followUpItem,
  newLeadItem,
  paymentItem,
  pickPaymentItems,
  approvalItem,
  taskItem,
  registrationItem,
  clientFollowUpItem,
  brokerageDueItem,
  MAX_PAYMENT_ITEMS,
} from '../../services/mobileHome/sections.js';
import { numberPlanFor } from '../../services/mobileHome/numbers.js';
import { buildMobileHome, MAX_ITEMS } from '../../services/mobileHome/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Sunday 13 December 2026, 12:00 noon in India.
const NOW = new Date('2026-12-13T06:30:00.000Z');
const ist = (text) => new Date(`${text}+05:30`);

const BUILDER = { _id: 'org1', name: 'Skyline Developers', type: 'builder' };
const CP_FIRM = { _id: 'cp1', name: 'Keystone Realty', type: 'channel_partner' };

const builtIn = (name) => DEFAULT_ROLES.find((role) => role.name === name);

const viewerFor = (role, { organization = BUILDER, user = {}, ...access } = {}) =>
  buildViewer({
    user: { _id: '64b000000000000000000001', firstName: 'Rohan', organization: organization._id, roleRef: role, ...user },
    organization,
    ...access,
  });

const customRole = (permissions, extra = {}) => ({ name: 'Site Clerk', slug: 'site-clerk', level: 6, isOwnerRole: false, permissions, ...extra });

const salesExecutive = () => viewerFor(builtIn('Sales Executive'), { user: { role: 'Sales Executive' } });
const salesManager = () => viewerFor(builtIn('Sales Manager'));
const financeManager = () => viewerFor(builtIn('Finance Manager'));
const owner = () => viewerFor(builtIn('Organization Owner'));
const tasksAndDocuments = () =>
  viewerFor(customRole(['tasks:view', 'tasks:update', 'documents:view', 'documents:upload']));
const cpOwner = () =>
  viewerFor({ name: 'CP Owner', slug: 'cp-owner', level: 0, isOwnerRole: true, permissions: ALL_CP_PERMISSIONS }, { organization: CP_FIRM });
const cpAgent = () =>
  viewerFor(
    {
      name: 'CP Agent', slug: 'cp-agent', level: 2, isOwnerRole: false,
      permissions: [
        CP_PERMISSIONS.ORG.VIEW, CP_PERMISSIONS.DASHBOARD.VIEW, CP_PERMISSIONS.PARTNERSHIPS.VIEW,
        CP_PERMISSIONS.PROSPECTS.VIEW, CP_PERMISSIONS.PROSPECTS.MANAGE, CP_PERMISSIONS.ANALYTICS.VIEW,
        CP_PERMISSIONS.COMMISSION_INVOICES.VIEW, CP_PERMISSIONS.COMMISSION_INVOICES.MANAGE,
      ],
    },
    { organization: CP_FIRM },
  );

const ids = (list) => list.map((entry) => entry.id);
const sectionIds = (viewer) => SECTIONS.filter((section) => section.allowed(viewer)).map((section) => section.id);

// Every query answers with nothing unless a test says otherwise.
const emptyQueries = (overrides = {}) => ({
  followUpsDue: jest.fn().mockResolvedValue([]),
  newLeads: jest.fn().mockResolvedValue([]),
  siteVisitsToday: jest.fn().mockResolvedValue(0),
  registrationsWaiting: jest.fn().mockResolvedValue([]),
  bookingsCount: jest.fn().mockResolvedValue(0),
  installmentsDueToday: jest.fn().mockResolvedValue([]),
  installmentsOverdue: jest.fn().mockResolvedValue([]),
  dueTodayTotals: jest.fn().mockResolvedValue({ amount: 0, count: 0 }),
  overdueTotals: jest.fn().mockResolvedValue({ amount: 0, count: 0 }),
  moneyInToday: jest.fn().mockResolvedValue({ amount: 0, count: 0 }),
  approvalsWaiting: jest.fn().mockResolvedValue([]),
  myTasksDue: jest.fn().mockResolvedValue([]),
  commissionInvoicesToPay: jest.fn().mockResolvedValue([]),
  lateMilestones: jest.fn().mockResolvedValue([]),
  clientFollowUpsDue: jest.fn().mockResolvedValue([]),
  clientsWithBrokerageDue: jest.fn().mockResolvedValue([]),
  brokerageTotals: jest.fn().mockResolvedValue({ due: 0, dueClients: 0, paidThisYear: 0 }),
  ...overrides,
});

const quiet = { error: jest.fn() };
const home = (viewer, queries = emptyQueries(), logger = quiet) => buildMobileHome(viewer, { queries, now: NOW, logger });

const lead = (extra = {}) => ({
  _id: 'lead1', firstName: 'Priya', lastName: 'Iyer', phone: '98200 00000', status: 'Qualified',
  assignedTo: '64b000000000000000000001', createdAt: ist('2026-12-10T10:00:00'),
  followUpSchedule: { nextFollowUpDate: ist('2026-12-12T16:00:00'), followUpType: 'call', notes: 'She asked for the cost sheet' },
  engagementMetrics: { totalInteractions: 2, lastInteractionDate: ist('2026-12-11T10:00:00') },
  ...extra,
});

// ─── Money, dates and the summary line ───────────────────────────────────────
describe('wording helpers', () => {
  test('money in short Indian form', () => {
    expect(rupeesShort(24800000)).toBe('₹2.48 Cr');
    expect(rupeesShort(2480000)).toBe('₹24.8 L');
    expect(rupeesShort(45000)).toBe('₹45,000');
    expect(rupeesShort(30000000)).toBe('₹3 Cr');
    expect(rupeesShort(100000)).toBe('₹1 L');
    expect(rupeesShort(99999)).toBe('₹99,999');
    expect(rupeesShort(125000)).toBe('₹1.3 L');
    expect(rupeesShort(9999999)).toBe('₹1 Cr'); // never "₹100 L"
    expect(rupeesShort(0)).toBe('₹0');
    expect(rupeesShort(undefined)).toBe('₹0');
    expect(rupeesShort('abc')).toBe('₹0');
  });

  test('the summary line is singular, plural or done', () => {
    expect(summarySentence(0)).toBe('All done for now');
    expect(summarySentence(1)).toBe('1 thing needs you');
    expect(summarySentence(2)).toBe('2 things need you');
    expect(summarySentence(undefined)).toBe('All done for now');
  });

  test('"when" is short and on the Indian clock', () => {
    expect(whenText(ist('2026-12-12T16:00:00'), NOW)).toBe('Overdue');
    expect(whenText(ist('2026-12-13T16:00:00'), NOW)).toBe('4:00 pm');
    expect(whenText(ist('2026-12-13T09:05:00'), NOW)).toBe('9:05 am');
    expect(whenText(ist('2026-12-13T00:00:00'), NOW)).toBe('Today');
    expect(whenText(ist('2026-12-14T10:00:00'), NOW)).toBe('Tomorrow');
    expect(whenText(ist('2026-12-25T10:00:00'), NOW)).toBe('12 days left');
    expect(whenText(null, NOW)).toBeNull();
    expect(whenText('not a date', NOW)).toBeNull();
    expect(clockIst(ist('2026-12-13T12:30:00'))).toBe('12:30 pm');
    expect(clockIst(ist('2026-12-13T00:15:00'))).toBe('12:15 am');
  });

  test('a day starts at midnight in India, whatever clock the server keeps', () => {
    // 1:00 am IST on the 13th is still the 12th in UTC.
    const early = ist('2026-12-13T01:00:00');
    expect(startOfDayIst(early).toISOString()).toBe('2026-12-12T18:30:00.000Z');
    expect(whenText(ist('2026-12-12T23:30:00'), early)).toBe('Overdue');
    expect(startOfWeekIst(NOW).toISOString()).toBe('2026-12-06T18:30:00.000Z'); // Monday 7 December
    expect(startOfMonthIst(NOW).toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(startOfYearIst(NOW).toISOString()).toBe('2025-12-31T18:30:00.000Z');
  });

  test('how long ago and how late', () => {
    expect(agoWords(ist('2026-12-13T08:00:00'), NOW)).toBe('today');
    expect(agoWords(ist('2026-12-12T08:00:00'), NOW)).toBe('yesterday');
    expect(agoWords(ist('2026-12-10T08:00:00'), NOW)).toBe('3 days ago');
    expect(lateWords(ist('2026-12-12T08:00:00'), NOW)).toBe('1 day late');
    expect(lateWords(ist('2026-12-01T08:00:00'), NOW)).toBe('12 days late');
    expect(lateWords(ist('2026-12-13T08:00:00'), NOW)).toBeNull();
  });

  test('phone numbers come out ready to dial', () => {
    expect(dialablePhone('98200 00000')).toBe('+919820000000');
    expect(dialablePhone('+91 98200-00000')).toBe('+919820000000');
    expect(dialablePhone('09820000000')).toBe('+919820000000');
    expect(dialablePhone('')).toBeNull();
    expect(dialablePhone(null)).toBeNull();
    expect(dialablePhone('n/a')).toBeNull();
  });
});

// ─── Menu and tabs from permissions ──────────────────────────────────────────
describe('menu and tabs come from permissions, not role names', () => {
  test('the areas and labels are the website\'s fifteen, in its order', () => {
    expect(DEVELOPER_AREAS.map((a) => [a.id, a.label])).toEqual([
      ['leads', 'Leads'],
      ['bookings', 'Bookings and cost sheets'],
      ['payments', 'Payments and collections'],
      ['projects', 'Projects and towers'],
      ['units', 'Units'],
      ['channel_partners', 'Channel partners'],
      ['commission', 'Commission'],
      ['construction', 'Construction'],
      ['documents', 'Documents'],
      ['reports', 'Reports and analytics'],
      ['tasks', 'Tasks and approvals'],
      ['chat', 'Chat'],
      ['assistant', 'Assistant'],
      ['team', 'Team and roles'],
      ['setup', 'Company set-up'],
    ]);
  });

  test('Organization Owner: every area, with no permission list needed', () => {
    const bare = viewerFor({ name: 'Organization Owner', isOwnerRole: true, level: 0, permissions: [] });
    expect(ids(menuFor(bare))).toEqual(DEVELOPER_AREAS.map((a) => a.id));
    expect(tabsFor(bare)).toEqual([{ id: 'bookings', label: 'Bookings' }, { id: 'payments', label: 'Payments' }]);
    expect(focusOf(owner())).toBe('leadership');
  });

  test('Sales Executive', () => {
    const viewer = salesExecutive();
    expect(ids(menuFor(viewer))).toEqual([
      'leads', 'bookings', 'payments', 'projects', 'units', 'channel_partners', 'commission',
      'construction', 'documents', 'reports', 'tasks', 'chat', 'assistant', 'team',
    ]);
    expect(tabsFor(viewer)).toEqual([{ id: 'leads', label: 'Leads' }, { id: 'units', label: 'Units' }]);
    expect(sectionIds(viewer)).toEqual(['approval', 'follow_up', 'new_lead', 'registration', 'task', 'payments']);
    expect(numberPlanFor(viewer)).toEqual(['my_bookings_month', 'site_visits_today']);
  });

  test('Sales Manager', () => {
    const viewer = salesManager();
    expect(ids(menuFor(viewer))).not.toContain('setup');
    expect(ids(tabsFor(viewer))).toEqual(['leads', 'bookings']);
    expect(sectionIds(viewer)).toEqual([
      'approval', 'follow_up', 'new_lead', 'registration', 'task', 'payments', 'milestone_late',
    ]);
    expect(numberPlanFor(viewer)).toEqual(['bookings_today', 'bookings_month', 'site_visits_today']);
  });

  test('Finance Manager', () => {
    const viewer = financeManager();
    expect(ids(menuFor(viewer))).toEqual([
      'leads', 'bookings', 'payments', 'projects', 'units', 'commission', 'documents', 'reports',
      'tasks', 'chat', 'assistant', 'team',
    ]);
    expect(ids(tabsFor(viewer))).toEqual(['payments', 'bookings']);
    // Sees leads but does not work them: no new leads, no registrations to decide.
    expect(sectionIds(viewer)).toEqual(['approval', 'follow_up', 'task', 'payments']);
    expect(numberPlanFor(viewer)).toEqual(['money_due_today', 'money_overdue', 'money_in_today']);
  });

  test('Organization Owner sections and numbers', () => {
    const viewer = owner();
    expect(sectionIds(viewer)).toEqual([
      'approval', 'follow_up', 'new_lead', 'registration', 'task', 'payments', 'commission_to_pay', 'milestone_late',
    ]);
    expect(numberPlanFor(viewer)).toEqual(['bookings_today', 'money_in_today', 'money_overdue']);
  });

  test('a made-up role with only tasks and documents gets just those', () => {
    const viewer = tasksAndDocuments();
    expect(menuFor(viewer)).toEqual([
      { id: 'documents', label: 'Documents' },
      { id: 'tasks', label: 'Tasks and approvals' },
    ]);
    expect(tabsFor(viewer)).toEqual([{ id: 'tasks', label: 'Tasks' }, { id: 'documents', label: 'Documents' }]);
    expect(sectionIds(viewer)).toEqual(['task']);
    expect(numberPlanFor(viewer)).toEqual([]);
    expect(focusOf(viewer)).toBe('general');
  });

  test('a role with no permissions at all gets an empty, working home', async () => {
    const viewer = viewerFor(customRole([]));
    expect(menuFor(viewer)).toEqual([]);
    expect(tabsFor(viewer)).toEqual([]);
    const queries = emptyQueries();
    const data = await home(viewer, queries);
    expect(data.items).toEqual([]);
    expect(data.numbers).toEqual([]);
    expect(data.summary).toBe('All done for now');
    Object.values(queries).forEach((query) => expect(query).not.toHaveBeenCalled());
  });

  test('renaming a built-in role changes nothing: same permissions, same home', () => {
    const renamed = viewerFor({ ...builtIn('Sales Manager'), name: 'Team Captain', slug: 'team-captain' });
    expect(menuFor(renamed)).toEqual(menuFor(salesManager()));
    expect(tabsFor(renamed)).toEqual(tabsFor(salesManager()));
    expect(sectionIds(renamed)).toEqual(sectionIds(salesManager()));
    expect(numberPlanFor(renamed)).toEqual(numberPlanFor(salesManager()));
  });

  test('taking a permission away from a role removes that part', () => {
    const trimmed = builtIn('Sales Executive').permissions.filter((p) => !p.startsWith('payments:') && p !== 'tasks:view');
    const viewer = viewerFor(customRole(trimmed, { name: 'Sales Executive' }));
    expect(sectionIds(viewer)).toEqual(['approval', 'follow_up', 'new_lead', 'registration']);
    expect(ids(menuFor(viewer))).not.toContain('payments');
  });

  test('channel partner organisation: the channel partner areas instead', () => {
    expect(CHANNEL_PARTNER_ORG_TYPE).toBe('channel_partner');
    const boss = cpOwner();
    expect(boss.isChannelPartner).toBe(true);
    expect(menuFor(boss)).toEqual([
      { id: 'clients', label: 'Clients' },
      { id: 'summaries', label: 'Summaries' },
      { id: 'developer_performance', label: 'Developer performance' },
      { id: 'brokerage', label: 'Brokerage' },
      { id: 'marketplace', label: 'Marketplace' },
      { id: 'partnerships', label: 'Partnerships' },
      { id: 'other_developers', label: 'Other developers' },
      { id: 'assistant', label: 'Assistant' },
      { id: 'my_team', label: 'My team' },
      { id: 'firm_profile', label: 'Firm profile' },
    ]);
    expect(tabsFor(boss)).toEqual([{ id: 'clients', label: 'Clients' }, { id: 'brokerage', label: 'Brokerage' }]);
    // The owner role passes every check, yet gets no developer-side sections.
    expect(sectionIds(boss)).toEqual(['client_follow_up', 'brokerage_due']);
    expect(numberPlanFor(boss)).toEqual(['brokerage_due', 'brokerage_paid_year']);

    const agent = cpAgent();
    expect(agent.isCpAgent).toBe(true);
    expect(ids(menuFor(agent))).not.toContain('other_developers');
    expect(ids(menuFor(agent))).not.toContain('my_team');
    expect(sectionIds(agent)).toEqual(['client_follow_up', 'brokerage_due']);
  });

  test('project access follows the list endpoints: everything, the listed projects, or nothing', () => {
    expect(projectScope(owner())).toEqual({});
    expect(projectScope(viewerFor(builtIn('Sales Manager'), { hasFullProjectAccess: true }))).toEqual({});
    const some = projectScope(viewerFor(builtIn('Sales Manager'), { accessibleProjectIds: ['64b0000000000000000000aa'] }));
    expect(some.project.$in.map(String)).toEqual(['64b0000000000000000000aa']);
    expect(projectScope(salesManager())).toEqual({ project: { $in: [] } });
  });
});

// ─── Items ────────────────────────────────────────────────────────────────────
describe('home items', () => {
  test('follow-up: the contract shape, overdue first words', () => {
    const item = followUpItem(lead(), salesExecutive(), NOW);
    const { _rank, _at, ...shown } = item;
    expect(shown).toEqual({
      id: 'follow_up:lead1',
      kind: 'follow_up',
      title: 'Call Priya Iyer back',
      subtitle: 'She asked for the cost sheet',
      when: 'Overdue',
      tone: 'warn',
      phone: '+919820000000',
      target: { type: 'lead', id: 'lead1' },
      actions: [{ id: 'call', label: 'Call' }, { id: 'whatsapp', label: 'WhatsApp' }, { id: 'open', label: 'Open' }],
    });
  });

  test('follow-up today shows the time; a site visit reads as one', () => {
    const today = followUpItem(
      lead({ followUpSchedule: { nextFollowUpDate: ist('2026-12-13T16:00:00'), followUpType: 'site_visit' } }),
      salesExecutive(), NOW,
    );
    expect(today.title).toBe('Site visit with Priya Iyer');
    expect(today.subtitle).toBe('Site visit planned for today');
    expect(today.when).toBe('4:00 pm');
    expect(today.tone).toBe('neutral');
  });

  test('a lead who asked not to be called is never offered a call', () => {
    const item = followUpItem(lead({ doNotCall: true }), salesExecutive(), NOW);
    expect(ids(item.actions)).toEqual(['whatsapp', 'open']);
    expect(item.subtitle).toContain('Asked not to be called');
  });

  test('phone numbers are held back when the permission is missing', () => {
    const noLeads = tasksAndDocuments();
    const item = followUpItem(lead(), noLeads, NOW);
    expect(item.phone).toBeNull();
    expect(ids(item.actions)).toEqual(['open']);

    const fresh = newLeadItem(lead({ status: 'New' }), noLeads, NOW);
    expect(fresh.phone).toBeNull();
    expect(fresh.title).toBe('New lead: Priya Iyer');
    expect(ids(fresh.actions)).toEqual(['open']);

    const group = { saleId: 'sale1', customer: { firstName: 'Anil', lastName: 'Shah', phone: '9820011111' }, total: 420000, rows: [{}], oldest: ist('2026-12-01T00:00:00') };
    expect(paymentItem(group, 'payment_overdue', noLeads, NOW).phone).toBeNull();
    expect(paymentItem(group, 'payment_overdue', financeManager(), NOW).phone).toBe('+919820011111');

    const client = { _id: 'p1', firstName: 'Meera', phone: '9820022222', followUp: { nextDate: ist('2026-12-13T10:00:00'), type: 'call' } };
    const cpNoClients = viewerFor(customRole([CP_PERMISSIONS.ORG.VIEW]), { organization: CP_FIRM });
    expect(clientFollowUpItem(client, cpNoClients, NOW).phone).toBeNull();
    expect(clientFollowUpItem(client, cpAgent(), NOW).phone).toBe('+919820022222');

    expect(phoneFor(salesExecutive(), 'leads:view', '9820000000')).toBe('+919820000000');
    expect(phoneFor(salesExecutive(), undefined, '9820000000')).toBeNull();
    expect(phoneFor(noLeads, 'leads:view', '9820000000')).toBeNull();
  });

  test('new lead: what they want, and when they came', () => {
    const item = newLeadItem(
      lead({ status: 'New', requirements: { unitType: '3BHK' }, budget: { max: 24800000 }, createdAt: ist('2026-12-12T09:00:00') }),
      salesExecutive(), NOW,
    );
    expect(item.title).toBe('Call Priya Iyer');
    expect(item.subtitle).toBe('Looking for 3BHK · Budget ₹2.48 Cr · Came yesterday');
    expect(ids(item.actions)).toEqual(['call', 'whatsapp', 'open']);

    const unassigned = newLeadItem(lead({ status: 'New', assignedTo: null }), salesManager(), NOW);
    expect(unassigned.title).toBe('New lead: Priya Iyer');
    expect(unassigned.subtitle).toContain('Not given to anyone yet');
  });

  test('payments: one item per booking, call and open only', () => {
    const group = {
      saleId: 'sale1', customer: { firstName: 'Anil', lastName: 'Shah', phone: '9820011111' },
      project: { name: 'Skyline Heights' }, total: 420000, rows: [{}, {}], oldest: ist('2026-12-01T00:00:00'),
    };
    const { _rank, _at, ...item } = paymentItem(group, 'payment_overdue', financeManager(), NOW);
    expect(item).toEqual({
      id: 'payment_overdue:sale1',
      kind: 'payment_overdue',
      title: 'Anil Shah: ₹4.2 L overdue',
      subtitle: 'Skyline Heights · 2 instalments · 12 days late',
      when: 'Overdue',
      tone: 'warn',
      phone: '+919820011111',
      target: { type: 'payment', id: 'sale1' },
      actions: [{ id: 'call', label: 'Call' }, { id: 'open', label: 'Open' }],
    });
    const due = paymentItem({ ...group, rows: [{ description: 'On completion of plinth' }] }, 'payment_due', financeManager(), NOW);
    expect(due.title).toBe('Anil Shah: ₹4.2 L due today');
    expect(due.subtitle).toBe('Skyline Heights · On completion of plinth');
    expect(due.when).toBe('Today');
    expect(due.tone).toBe('neutral');
  });

  test('never more than eight payment items, and neither kind crowds out the other', () => {
    const make = (kind, n) => Array.from({ length: n }, (_, i) => ({ id: `${kind}:${i}`, kind, _at: -i }));
    expect(MAX_PAYMENT_ITEMS).toBe(8);
    const both = pickPaymentItems(make('payment_overdue', 20), make('payment_due', 20));
    expect(both).toHaveLength(8);
    expect(both.filter((i) => i.kind === 'payment_overdue')).toHaveLength(4);
    expect(pickPaymentItems(make('payment_overdue', 20), make('payment_due', 1))).toHaveLength(8);
    expect(pickPaymentItems(make('payment_overdue', 2), make('payment_due', 20))).toHaveLength(8);
    expect(pickPaymentItems(make('payment_overdue', 2), make('payment_due', 3))).toHaveLength(5);
    // Biggest amount first within a kind.
    expect(both[0].id).toBe('payment_overdue:19');
  });

  test('approval: approve and reject only for people allowed to decide', () => {
    const approval = {
      _id: 'ap1', approvalType: 'DISCOUNT_APPROVAL', title: 'Discount 5.0% on A-101',
      requestData: { discountAmount: 250000 }, requestedBy: { firstName: 'Neha', lastName: 'Rao' },
      project: { name: 'Skyline Heights' }, createdAt: ist('2026-12-12T10:00:00'),
    };
    const decider = approvalItem(approval, salesManager(), NOW);
    expect(decider.title).toBe('Discount: ₹2.5 L');
    expect(decider.subtitle).toBe('Unit A-101 · Skyline Heights · Asked by Neha Rao');
    expect(decider.target).toEqual({ type: 'approval', id: 'ap1' });
    expect(decider.actions).toEqual([
      { id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject' }, { id: 'open', label: 'Open' },
    ]);
    expect(decider.when).toBeNull();
    // A Sales Executive can see approvals but not decide them.
    expect(ids(approvalItem(approval, salesExecutive(), NOW).actions)).toEqual(['open']);
    expect(approvalItem({ ...approval, slaDeadline: ist('2026-12-11T10:00:00') }, salesManager(), NOW))
      .toMatchObject({ when: 'Overdue', tone: 'warn' });
  });

  test('task: "Done" says which steps the server needs, and only with permission', () => {
    const task = { _id: 't1', title: 'Send agreement draft', status: 'Open', priority: 'High', category: 'Document & Compliance', dueDate: ist('2026-12-11T18:00:00') };
    const item = taskItem(task, salesExecutive(), NOW);
    expect(item).toMatchObject({
      id: 'task:t1', kind: 'task', title: 'Send agreement draft',
      subtitle: 'High priority · Document & Compliance · 2 days late',
      when: 'Overdue', tone: 'warn', phone: null, target: { type: 'task', id: 't1' },
    });
    expect(item.actions).toEqual([
      { id: 'done', label: 'Done', statusSteps: ['In Progress', 'Completed'] },
      { id: 'open', label: 'Open' },
    ]);
    expect(taskItem({ ...task, status: 'In Progress' }, salesExecutive(), NOW).actions[0].statusSteps).toEqual(['Completed']);
    const viewOnly = viewerFor(customRole(['tasks:view']));
    expect(ids(taskItem(task, viewOnly, NOW).actions)).toEqual(['open']);
  });

  test('the "Done" steps match what the task model allows', async () => {
    const { STATUS_TRANSITIONS } = await import('../../models/taskModel.js');
    expect(STATUS_TRANSITIONS.Open).not.toContain('Completed');
    expect(STATUS_TRANSITIONS.Open).toContain('In Progress');
    expect(STATUS_TRANSITIONS['On Hold']).toContain('In Progress');
    expect(STATUS_TRANSITIONS['In Progress']).toContain('Completed');
    expect(STATUS_TRANSITIONS['Under Review']).toContain('Completed');
  });

  test('registration: named by the channel partner firm, no phone before it is accepted', () => {
    const item = registrationItem(
      {
        _id: 'lead9', firstName: 'Kavita', lastName: 'Menon', phone: '9820033333', project: { name: 'Skyline Heights' },
        createdAt: ist('2026-12-10T10:00:00'),
        channelPartnerAttribution: { partners: [{ channelPartner: { firmName: 'Keystone Realty' } }] },
      },
      salesManager(), NOW,
    );
    expect(item).toMatchObject({
      id: 'registration:lead9', kind: 'registration',
      title: 'Keystone Realty registered Kavita Menon',
      subtitle: 'Skyline Heights · Waiting 3 days',
      tone: 'warn', phone: null, target: { type: 'lead', id: 'lead9' },
    });
    expect(ids(item.actions)).toEqual(['approve', 'reject', 'open']);
  });

  test('channel partner side: client next step and brokerage due', () => {
    const next = clientFollowUpItem(
      { _id: 'p1', firstName: 'Meera', lastName: 'Nair', phone: '9820022222', followUp: { nextDate: ist('2026-12-13T15:30:00'), type: 'site_visit', note: '' } },
      cpAgent(), NOW,
    );
    expect(next).toMatchObject({
      id: 'client_follow_up:p1', kind: 'client_follow_up', title: 'Site visit with Meera Nair',
      subtitle: 'Next step was planned for today', when: '3:30 pm', tone: 'neutral',
      phone: '+919820022222', target: { type: 'prospect', id: 'p1' },
    });
    expect(ids(next.actions)).toEqual(['call', 'whatsapp', 'open']);

    const due = brokerageDueItem({
      _id: 'p2', firstName: 'Arjun', lastName: 'Das', booking: { unitInfo: '3BHK Tower A 1204' },
      commission: { expectedAmount: 300000, payments: [{ amount: 100000 }] },
    });
    expect(due).toMatchObject({
      id: 'brokerage_due:p2', kind: 'brokerage_due', title: 'Arjun Das: ₹2 L brokerage due',
      subtitle: '3BHK Tower A 1204 · ₹1 L received so far', phone: null, target: { type: 'prospect', id: 'p2' },
    });
    expect(ids(due.actions)).toEqual(['open']);
    expect(brokerageDueItem({ _id: 'p3', commission: { expectedAmount: 100, payments: [{ amount: 100 }] } })).toBeNull();
  });
});

// ─── The whole response ──────────────────────────────────────────────────────
describe('buildMobileHome', () => {
  test('the response has exactly the agreed fields', async () => {
    const queries = emptyQueries({
      followUpsDue: jest.fn().mockResolvedValue([lead()]),
      bookingsCount: jest.fn().mockResolvedValue(4),
      siteVisitsToday: jest.fn().mockResolvedValue(1),
    });
    const data = await home(salesExecutive(), queries);
    expect(Object.keys(data)).toEqual([
      'greetingName', 'roleName', 'organizationName', 'isChannelPartner', 'summary', 'numbers', 'items', 'tabs', 'menu',
    ]);
    expect(data).toMatchObject({
      greetingName: 'Rohan', roleName: 'Sales Executive', organizationName: 'Skyline Developers',
      isChannelPartner: false, summary: '1 thing needs you',
    });
    expect(Object.keys(data.items[0])).toEqual(['id', 'kind', 'title', 'subtitle', 'when', 'tone', 'phone', 'target', 'actions']);
    expect(data.numbers).toEqual([
      { id: 'my_bookings_month', label: 'Your bookings this month', value: '4', note: null, tone: 'good' },
      { id: 'site_visits_today', label: 'Your site visits today', value: '1', note: null, tone: 'neutral' },
    ]);
    expect(data.tabs).toHaveLength(2);
    // A person who sells counts only their own bookings and visits.
    expect(queries.bookingsCount).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ own: true }));
    expect(queries.siteVisitsToday).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ own: true }));
  });

  test('only the parts a person is allowed are even asked for', async () => {
    const queries = emptyQueries();
    await home(tasksAndDocuments(), queries);
    expect(queries.myTasksDue).toHaveBeenCalledTimes(1);
    const others = Object.entries(queries).filter(([name]) => name !== 'myTasksDue');
    others.forEach(([, query]) => expect(query).not.toHaveBeenCalled());

    const cpQueries = emptyQueries();
    await home(cpOwner(), cpQueries);
    expect(cpQueries.clientFollowUpsDue).toHaveBeenCalledTimes(1);
    expect(cpQueries.clientsWithBrokerageDue).toHaveBeenCalledTimes(1);
    expect(cpQueries.brokerageTotals).toHaveBeenCalledTimes(1); // shared by both numbers
    ['followUpsDue', 'newLeads', 'approvalsWaiting', 'myTasksDue', 'installmentsOverdue', 'lateMilestones', 'bookingsCount']
      .forEach((name) => expect(cpQueries[name]).not.toHaveBeenCalled());
  });

  test('most urgent first, each lead once, private fields removed', async () => {
    const queries = emptyQueries({
      followUpsDue: jest.fn().mockResolvedValue([
        lead({ _id: 'today', followUpSchedule: { nextFollowUpDate: ist('2026-12-13T17:00:00'), followUpType: 'call' } }),
        lead({ _id: 'late' }),
      ]),
      newLeads: jest.fn().mockResolvedValue([lead({ _id: 'late', status: 'New' }), lead({ _id: 'fresh', status: 'New' })]),
      approvalsWaiting: jest.fn().mockResolvedValue([{ _id: 'ap1', approvalType: 'REFUND_APPROVAL', requestData: { refundAmount: 45000 } }]),
      myTasksDue: jest.fn().mockResolvedValue([{ _id: 't1', title: 'File papers', status: 'Open', dueDate: ist('2026-12-13T00:00:00') }]),
      lateMilestones: jest.fn().mockResolvedValue([{ _id: 'm1', name: 'Slab 4', project: { name: 'Skyline Heights' }, plannedEndDate: ist('2026-12-03T00:00:00') }]),
    });
    const data = await home(salesManager(), queries);
    expect(ids(data.items)).toEqual([
      'approval:ap1', 'follow_up:late', 'new_lead:fresh', 'follow_up:today', 'task:t1', 'milestone_late:m1',
    ]);
    expect(data.summary).toBe('6 things need you');
    expect(data.items[0].title).toBe('Refund: ₹45,000');
    expect(data.items[5]).toMatchObject({ title: 'Skyline Heights: Slab 4', subtitle: '10 days late', when: 'Overdue' });
    data.items.forEach((item) => {
      expect(item).not.toHaveProperty('_rank');
      expect(item).not.toHaveProperty('_at');
    });
    expect(new Set(ids(data.items)).size).toBe(data.items.length);
  });

  test('a follow-up already dealt with is not shown', async () => {
    const done = lead({ engagementMetrics: { lastInteractionDate: ist('2026-12-12T18:00:00') } });
    const data = await home(salesExecutive(), emptyQueries({ followUpsDue: jest.fn().mockResolvedValue([done]) }));
    expect(data.items).toEqual([]);
  });

  test('never more than thirty items', async () => {
    const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
    const queries = emptyQueries({
      followUpsDue: jest.fn().mockResolvedValue(many(25, (i) => lead({ _id: `f${i}` }))),
      newLeads: jest.fn().mockResolvedValue(many(25, (i) => lead({ _id: `n${i}`, status: 'New' }))),
    });
    const data = await home(salesExecutive(), queries);
    expect(MAX_ITEMS).toBe(30);
    expect(data.items).toHaveLength(30);
    expect(data.summary).toBe('30 things need you');
  });

  test('finance: totals go in the numbers, with overdue as a warning', async () => {
    const inst = (sale, amount, due) => ({
      _id: `i-${sale}-${amount}`, sale, pendingAmount: amount, currentDueDate: due, description: 'Instalment',
      customer: { firstName: 'Anil', lastName: 'Shah', phone: '9820011111' }, project: { name: 'Skyline Heights' },
    });
    const queries = emptyQueries({
      installmentsOverdue: jest.fn().mockResolvedValue([
        inst('s1', 200000, ist('2026-12-01T00:00:00')), inst('s1', 220000, ist('2026-11-20T00:00:00')),
      ]),
      installmentsDueToday: jest.fn().mockResolvedValue([inst('s2', 45000, ist('2026-12-13T00:00:00'))]),
      dueTodayTotals: jest.fn().mockResolvedValue({ amount: 2480000, count: 3 }),
      overdueTotals: jest.fn().mockResolvedValue({ amount: 24800000, count: 1 }),
      moneyInToday: jest.fn().mockResolvedValue({ amount: 0, count: 0 }),
    });
    const data = await home(financeManager(), queries);
    expect(data.numbers).toEqual([
      { id: 'money_due_today', label: 'Due today', value: '₹24.8 L', note: '3 payments', tone: 'neutral' },
      { id: 'money_overdue', label: 'Overdue', value: '₹2.48 Cr', note: '1 payment', tone: 'warn' },
      { id: 'money_in_today', label: 'Money in today', value: '₹0', note: '0 payments', tone: 'neutral' },
    ]);
    expect(data.items.map((i) => [i.id, i.title])).toEqual([
      ['payment_overdue:s1', 'Anil Shah: ₹4.2 L overdue'],
      ['payment_due:s2', 'Anil Shah: ₹45,000 due today'],
    ]);
    expect(data.items[0].subtitle).toBe('Skyline Heights · 2 instalments · 23 days late');
  });

  test('owner: bookings today, money in today, money overdue', async () => {
    const queries = emptyQueries({
      bookingsCount: jest.fn().mockResolvedValueOnce(3).mockResolvedValueOnce(11),
      moneyInToday: jest.fn().mockResolvedValue({ amount: 1250000, count: 2 }),
      overdueTotals: jest.fn().mockResolvedValue({ amount: 0, count: 0 }),
    });
    const data = await home(owner(), queries);
    expect(data.numbers).toEqual([
      { id: 'bookings_today', label: 'Bookings today', value: '3', note: '11 this week', tone: 'good' },
      { id: 'money_in_today', label: 'Money in today', value: '₹12.5 L', note: '2 payments', tone: 'good' },
      { id: 'money_overdue', label: 'Overdue', value: '₹0', note: '0 payments', tone: 'good' },
    ]);
    expect(queries.bookingsCount).toHaveBeenCalledWith(expect.anything(), { from: startOfDayIst(NOW) });
    expect(queries.bookingsCount).toHaveBeenCalledWith(expect.anything(), { from: startOfWeekIst(NOW) });
  });

  test('channel partner: "Due to you" and "Paid this year"', async () => {
    const queries = emptyQueries({
      brokerageTotals: jest.fn().mockResolvedValue({ due: 480000, dueClients: 2, paidThisYear: 12500000 }),
      clientsWithBrokerageDue: jest.fn().mockResolvedValue([
        { _id: 'p2', firstName: 'Arjun', lastName: 'Das', commission: { expectedAmount: 300000, payments: [] } },
      ]),
    });
    const data = await home(cpOwner(), queries);
    expect(data).toMatchObject({ isChannelPartner: true, organizationName: 'Keystone Realty', roleName: 'CP Owner' });
    expect(data.numbers).toEqual([
      { id: 'brokerage_due', label: 'Due to you', value: '₹4.8 L', note: '2 clients', tone: 'neutral' },
      { id: 'brokerage_paid_year', label: 'Paid this year', value: '₹1.25 Cr', note: null, tone: 'good' },
    ]);
    expect(ids(data.items)).toEqual(['brokerage_due:p2']);
    expect(queries.brokerageTotals).toHaveBeenCalledWith(expect.anything(), { startOfYear: startOfYearIst(NOW) });
  });

  test('a part that fails is logged and left out; the rest still comes back', async () => {
    const logger = { error: jest.fn() };
    const queries = emptyQueries({
      followUpsDue: jest.fn().mockRejectedValue(new Error('leads are away')),
      overdueTotals: jest.fn().mockRejectedValue(new Error('totals are away')),
      myTasksDue: jest.fn().mockResolvedValue([{ _id: 't1', title: 'File papers', status: 'Open', dueDate: ist('2026-12-13T00:00:00') }]),
      bookingsCount: jest.fn().mockResolvedValue(2),
      moneyInToday: jest.fn().mockResolvedValue({ amount: 45000, count: 1 }),
    });

    const data = await home(owner(), queries, logger);

    expect(ids(data.items)).toEqual(['task:t1']);
    expect(ids(data.numbers)).toEqual(['bookings_today', 'money_in_today']);
    expect(data.summary).toBe('1 thing needs you');
    expect(data.menu).toHaveLength(15);
    expect(logger.error).toHaveBeenCalledTimes(2);
    const logged = logger.error.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('section "follow_up"');
    expect(logged).toContain('number "money_overdue"');
  });

  test('a part that throws straight away is handled the same', async () => {
    const queries = emptyQueries({ approvalsWaiting: () => { throw new Error('boom'); } });
    const data = await home(salesManager(), queries, { error: jest.fn() });
    expect(data.items).toEqual([]);
    expect(data.summary).toBe('All done for now');
  });
});

// ─── Plain words, and how it is wired ────────────────────────────────────────
describe('wording and wiring', () => {
  const TECHNICAL = /\b(null|undefined|IDs?|status code|entity|sync|payload|NaN|object)\b/i;

  test('nothing a person reads uses technical words', async () => {
    const queries = emptyQueries({
      followUpsDue: jest.fn().mockResolvedValue([lead(), lead({ _id: 'l2', firstName: '', lastName: '', phone: '', followUpSchedule: { nextFollowUpDate: ist('2026-12-13T00:00:00') } })]),
      newLeads: jest.fn().mockResolvedValue([lead({ _id: 'l3', status: 'New', firstName: '', lastName: '' })]),
      registrationsWaiting: jest.fn().mockResolvedValue([{ _id: 'l4', createdAt: NOW }]),
      approvalsWaiting: jest.fn().mockResolvedValue([{ _id: 'a1', approvalType: 'SOMETHING_NEW' }, { _id: 'a2', approvalType: 'PRICE_OVERRIDE', title: 'Price override on A-101' }]),
      myTasksDue: jest.fn().mockResolvedValue([{ _id: 't1', dueDate: NOW, status: 'Open' }]),
      installmentsOverdue: jest.fn().mockResolvedValue([{ _id: 'i1', sale: 's1', pendingAmount: 1000, currentDueDate: ist('2026-12-01T00:00:00') }]),
      commissionInvoicesToPay: jest.fn().mockResolvedValue([{ _id: 'c1', netPayable: 50000 }]),
      lateMilestones: jest.fn().mockResolvedValue([{ _id: 'm1', plannedEndDate: ist('2026-12-01T00:00:00') }]),
    });
    const data = await home(owner(), queries);
    expect(data.items).toHaveLength(10);
    const words = [
      data.summary,
      ...data.items.flatMap((i) => [i.title, i.subtitle, i.when, ...i.actions.map((a) => a.label)]),
      ...data.numbers.flatMap((n) => [n.label, n.value, n.note]),
      ...data.tabs.map((t) => t.label),
      ...data.menu.map((m) => m.label),
    ].filter((text) => text != null);
    words.forEach((text) => {
      expect(typeof text).toBe('string');
      expect(text).not.toMatch(TECHNICAL);
      expect(text.trim()).not.toBe('');
    });
    data.items.forEach((item) => expect(['neutral', 'good', 'warn']).toContain(item.tone));
  });

  test('the route is behind sign-in and mounted at /api/mobile', () => {
    const routes = read('routes/mobileRoutes.js');
    expect(routes).toContain('router.use(protect);');
    expect(routes).toContain("router.get('/home', getMobileHome);");
    expect(read('server.js')).toContain("app.use('/api/mobile', mobileRoutes);");
  });

  test('no part of the home decides by the name of a role', () => {
    const files = ['access.js', 'sections.js', 'numbers.js', 'index.js', 'queries.js'].map((f) => read(`services/mobileHome/${f}`));
    const roleNames = DEFAULT_ROLES.map((role) => role.name).filter((name) => name !== 'Sales Executive');
    files.forEach((source) => roleNames.forEach((name) => expect(source).not.toContain(`'${name}'`)));
    // The single exception mirrors the lead list's own-leads rule and reads the
    // older `role` field on the user, exactly as controllers/leadController.js does.
    expect(read('services/mobileHome/access.js').match(/'Sales Executive'/g)).toHaveLength(1);
    expect(read('controllers/leadController.js')).toContain("req.user.role === 'Sales Executive'");
  });
});
