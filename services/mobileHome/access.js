// File: services/mobileHome/access.js
// Description: Who is looking at the phone's home, and what they may open.
//   Pure — no database.
//
//   Nothing here goes by the NAME of a role. Everything is worked out from the
//   permissions the person's role holds (the organisation owner role holds
//   everything), so the nine built-in roles, a role a company has edited and a
//   role a company made up itself are all handled the same way.
//
//   A channel partner organisation (organization.type === 'channel_partner',
//   the same test the website uses) gets the channel partner areas instead.

import mongoose from 'mongoose';
import { PERMISSIONS, CP_PERMISSIONS } from '../../config/permissions.js';
import { isCpAgent } from '../analytics/_shared.js';
import { dialablePhone } from './format.js';

export const CHANNEL_PARTNER_ORG_TYPE = 'channel_partner';

const P = PERMISSIONS;
const CP = CP_PERMISSIONS;

/**
 * The signed-in person, reduced to what the home needs.
 * @param {object} args
 * @param {object} args.user                  req.user (roleRef populated)
 * @param {object} args.organization          { _id, name, type }
 * @param {string[]|null} [args.accessibleProjectIds]  req.accessibleProjectIds
 * @param {boolean} [args.hasFullProjectAccess]        req.hasFullProjectAccess
 */
export const buildViewer = ({ user, organization, accessibleProjectIds = [], hasFullProjectAccess = false } = {}) => {
  const role = user?.roleRef || null;
  const isOwner = role?.isOwnerRole === true;
  const permissions = new Set(Array.isArray(role?.permissions) ? role.permissions : []);
  const can = (permission) => isOwner || permissions.has(permission);
  return {
    userId: user?._id,
    organizationId: user?.organization?._id || user?.organization,
    firstName: String(user?.firstName || '').trim(),
    roleName: role?.name || user?.role || '',
    roleLevel: Number.isFinite(role?.level) ? role.level : 100,
    // The lead list keeps a person to their own leads when this older field on
    // the user says Sales Executive (controllers/leadController.js getLeads).
    // The home follows the same rule wherever it would otherwise look wider.
    ownLeadsOnly: user?.role === 'Sales Executive',
    organizationName: organization?.name || '',
    isChannelPartner: organization?.type === CHANNEL_PARTNER_ORG_TYPE,
    isCpAgent: isCpAgent(user),
    isOwner,
    permissions,
    allProjects: isOwner || hasFullProjectAccess === true,
    accessibleProjectIds: Array.isArray(accessibleProjectIds) ? accessibleProjectIds.map(String) : [],
    can,
    canAny: (...list) => list.some(can),
    canAll: (...list) => list.every(can),
  };
};

/**
 * The Mongo condition that keeps a query to the projects this person may see.
 * Same rule as utils/projectAccessHelper.js projectAccessFilter: everything for
 * full access, otherwise only the listed projects (an empty list = nothing).
 */
export const projectScope = (viewer) => {
  if (viewer.allProjects) return {};
  return {
    project: {
      $in: viewer.accessibleProjectIds
        .filter((id) => mongoose.isValidObjectId(id))
        .map((id) => new mongoose.Types.ObjectId(id)),
    },
  };
};

/**
 * A phone number, only when this person may see it.
 * @param {object} viewer
 * @param {string} permission  the permission that lets someone read this number
 * @param {string} raw         the stored number
 */
export const phoneFor = (viewer, permission, raw) => {
  if (!permission || !viewer?.can?.(permission)) return null;
  return dialablePhone(raw);
};

// ─── Areas ────────────────────────────────────────────────────────────────────
// The 15 areas and their labels are the website's (propvantage-ai-frontend
// src/components/roles/roleAccess.js AREA_DEFINITIONS), in the same order.
// `opens` lists the permissions that let a person open the area: holding any
// one of them is enough. `short` is the label used on a tab, where there is
// little room.
export const DEVELOPER_AREAS = Object.freeze([
  { id: 'leads', label: 'Leads', short: 'Leads', opens: [P.LEADS.VIEW] },
  { id: 'bookings', label: 'Bookings and cost sheets', short: 'Bookings', opens: [P.SALES.VIEW, P.PRICING.COST_SHEET] },
  { id: 'payments', label: 'Payments and collections', short: 'Payments', opens: [P.PAYMENTS.VIEW, P.INVOICES.VIEW] },
  { id: 'projects', label: 'Projects and towers', short: 'Projects', opens: [P.PROJECTS.VIEW, P.TOWERS.VIEW] },
  { id: 'units', label: 'Units', short: 'Units', opens: [P.UNITS.VIEW] },
  {
    id: 'channel_partners',
    label: 'Channel partners',
    short: 'Channel partners',
    opens: [P.CHANNEL_PARTNERS.VIEW, P.COMMISSION_INVOICES.VIEW],
  },
  { id: 'commission', label: 'Commission', short: 'Commission', opens: [P.COMMISSIONS.VIEW] },
  { id: 'construction', label: 'Construction', short: 'Construction', opens: [P.CONSTRUCTION.VIEW, P.CONTRACTORS.VIEW] },
  { id: 'documents', label: 'Documents', short: 'Documents', opens: [P.DOCUMENTS.VIEW] },
  {
    id: 'reports',
    label: 'Reports and analytics',
    short: 'Reports',
    opens: [
      P.ANALYTICS.BASIC, P.ANALYTICS.ADVANCED, P.ANALYTICS.REPORTS, P.DASHBOARD.LEADERSHIP,
      P.REPORTS.VIEW, P.BUDGETS.VIEW, P.COMPETITIVE_ANALYSIS.VIEW,
    ],
  },
  { id: 'tasks', label: 'Tasks and approvals', short: 'Tasks', opens: [P.TASKS.VIEW, P.APPROVALS.VIEW] },
  { id: 'chat', label: 'Chat', short: 'Chat', opens: [P.CHAT.VIEW] },
  { id: 'assistant', label: 'Assistant', short: 'Assistant', opens: [P.AI.COPILOT] },
  { id: 'team', label: 'Team and roles', short: 'Team', opens: [P.USERS.VIEW, P.ROLES.VIEW] },
  {
    id: 'setup',
    label: 'Company set-up',
    short: 'Set-up',
    opens: [P.PORTFOLIO.MANAGE, P.DATA.IMPORT, P.VOICE.MANAGE_PLAYBOOKS, P.INTEGRATIONS.MANAGE, P.SUPPORT.CONFIGURE],
  },
]);

// The channel partner portal's areas, in the order of the website's portal menu
// (src/components/cp-portal/cpAccess.js CP_NAV_SECTIONS), each with the
// permission its page needs. On this side the words are "client" and
// "brokerage".
export const CHANNEL_PARTNER_AREAS = Object.freeze([
  { id: 'clients', label: 'Clients', short: 'Clients', opens: [CP.PROSPECTS.VIEW] },
  { id: 'summaries', label: 'Summaries', short: 'Summaries', opens: [CP.ANALYTICS.VIEW] },
  { id: 'developer_performance', label: 'Developer performance', short: 'Developers', opens: [CP.ANALYTICS.VIEW] },
  { id: 'brokerage', label: 'Brokerage', short: 'Brokerage', opens: [CP.ANALYTICS.VIEW, CP.COMMISSION_INVOICES.VIEW] },
  { id: 'marketplace', label: 'Marketplace', short: 'Marketplace', opens: [CP.PARTNERSHIPS.VIEW] },
  { id: 'partnerships', label: 'Partnerships', short: 'Partnerships', opens: [CP.PARTNERSHIPS.VIEW] },
  { id: 'other_developers', label: 'Other developers', short: 'Other developers', opens: [CP.EXTERNAL_DEVELOPERS.MANAGE] },
  { id: 'assistant', label: 'Assistant', short: 'Assistant', opens: [CP.ANALYTICS.VIEW] },
  { id: 'my_team', label: 'My team', short: 'My team', opens: [CP.TEAM.VIEW] },
  { id: 'firm_profile', label: 'Firm profile', short: 'Firm profile', opens: [CP.ORG.VIEW] },
]);

const areasFor = (viewer) => (viewer.isChannelPartner ? CHANNEL_PARTNER_AREAS : DEVELOPER_AREAS);

const allowedAreas = (viewer) => areasFor(viewer).filter((area) => viewer.canAny(...area.opens));

/** Every area this person may open, in the website's order. */
export const menuFor = (viewer) => allowedAreas(viewer).map(({ id, label }) => ({ id, label }));

// ─── What kind of work the person mostly does ────────────────────────────────
// Read from permissions only. It decides nothing about what a person MAY see —
// every section and number still checks its own permission — only which of the
// allowed things come first.
export const FOCUS = Object.freeze({
  CHANNEL_PARTNER: 'channel_partner',
  LEADERSHIP: 'leadership',   // sees the whole business: sales, money and the team
  FINANCE: 'finance',         // works money, does not work leads
  SALES_TEAM: 'sales_team',   // gives leads out to a team
  SELLER: 'seller',           // works leads
  SITE: 'site',               // runs construction work
  GENERAL: 'general',
});

export const focusOf = (viewer) => {
  if (viewer.isChannelPartner) return FOCUS.CHANNEL_PARTNER;
  if (viewer.can(P.PAYMENTS.REPORTS) && !viewer.can(P.LEADS.UPDATE)) return FOCUS.FINANCE;
  if (viewer.canAll(P.DASHBOARD.LEADERSHIP, P.PAYMENTS.REPORTS, P.LEADS.ASSIGN)) return FOCUS.LEADERSHIP;
  if (viewer.canAll(P.LEADS.VIEW, P.LEADS.ASSIGN)) return FOCUS.SALES_TEAM;
  if (viewer.can(P.LEADS.VIEW) && viewer.canAny(P.LEADS.UPDATE, P.LEADS.CREATE)) return FOCUS.SELLER;
  if (viewer.canAll(P.CONSTRUCTION.VIEW, P.CONSTRUCTION.UPDATE)) return FOCUS.SITE;
  return FOCUS.GENERAL;
};

// Area ids in the order they are tried for the two tabs. The first two the
// person is allowed to open win; the general order fills any gap.
const GENERAL_TAB_ORDER = [
  'leads', 'bookings', 'payments', 'tasks', 'projects', 'units', 'construction', 'documents',
  'channel_partners', 'commission', 'reports', 'team', 'chat', 'assistant', 'setup',
];
const CHANNEL_PARTNER_TAB_ORDER = [
  'clients', 'brokerage', 'partnerships', 'marketplace', 'summaries', 'developer_performance',
  'other_developers', 'my_team', 'firm_profile', 'assistant',
];

const tabOrderFor = (viewer) => {
  switch (focusOf(viewer)) {
    case FOCUS.CHANNEL_PARTNER: return CHANNEL_PARTNER_TAB_ORDER;
    case FOCUS.LEADERSHIP: return ['bookings', 'payments', 'projects', ...GENERAL_TAB_ORDER];
    case FOCUS.FINANCE: return ['payments', 'bookings', ...GENERAL_TAB_ORDER];
    case FOCUS.SALES_TEAM: return ['leads', 'bookings', ...GENERAL_TAB_ORDER];
    case FOCUS.SELLER:
      return viewer.can(P.SALES.CREATE)
        ? ['leads', 'units', 'bookings', ...GENERAL_TAB_ORDER]
        : ['leads', 'channel_partners', 'reports', ...GENERAL_TAB_ORDER];
    case FOCUS.SITE: return ['projects', 'construction', ...GENERAL_TAB_ORDER];
    default: return GENERAL_TAB_ORDER;
  }
};

/**
 * The two areas this person uses most, out of the areas they may open.
 * Two entries whenever the person may open two or more areas; fewer only when
 * their role opens fewer than two.
 */
export const tabsFor = (viewer) => {
  const allowed = new Map(allowedAreas(viewer).map((area) => [area.id, area]));
  const picked = [];
  for (const id of tabOrderFor(viewer)) {
    if (picked.length === 2) break;
    const area = allowed.get(id);
    if (area && !picked.includes(area)) picked.push(area);
  }
  return picked.map(({ id, short }) => ({ id, label: short }));
};
