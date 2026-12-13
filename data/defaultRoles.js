// File: data/defaultRoles.js
// Description: Seeds default roles with permission mappings for new organizations.
// Permission mappings are derived from the current route-level access patterns.

import Role from '../models/roleModel.js';
import { ALL_PERMISSIONS } from '../config/permissions.js';

const DEFAULT_ROLES = [
  {
    name: 'Organization Owner',
    slug: 'organization-owner',
    description: 'Full access owner role. Cannot be deleted or modified.',
    level: 0,
    isOwnerRole: true,
    permissions: ALL_PERMISSIONS,
  },
  {
    name: 'Business Head',
    slug: 'business-head',
    description: 'Top-level management with near-complete access.',
    level: 1,
    // Connecting the paid identity-check service stays with the owner.
    // Connecting the company's own e-sign provider account is for the owner only.
    // Everything except deleting roles and connecting the company's own paid providers (owner only).
    permissions: ALL_PERMISSIONS.filter((p) => !['roles:delete', 'kyc:manage_provider', 'esign:manage_provider'].includes(p)),
  },
  {
    name: 'Project Director',
    slug: 'project-director',
    description: 'Oversees projects, construction, and cross-functional operations.',
    level: 2,
    permissions: [
      // Projects — full
      'projects:view', 'projects:create', 'projects:update', 'projects:delete',
      // Towers — full
      'towers:view', 'towers:create', 'towers:update', 'towers:delete',
      'towers:analytics', 'towers:bulk_create_units',
      // Units — full
      'units:view', 'units:create', 'units:update', 'units:delete', 'units:statistics',
      // Leads — full
      'leads:view', 'leads:create', 'leads:update', 'leads:delete',
      'leads:assign', 'leads:scoring_view', 'leads:scoring_config', 'leads:bulk_operations',
      // Sales — full
      'sales:view', 'sales:create', 'sales:update', 'sales:cancel',
      'sales:analytics', 'sales:pipeline', 'sales:documents',
      // Payments — full
      'payments:view', 'payments:create_plan', 'payments:update_plan',
      'payments:record', 'payments:update_transaction', 'payments:verify',
      'payments:waive', 'payments:reports',
      // Project Payments — full
      'project_payments:view_config', 'project_payments:update_config',
      'project_payments:view_templates', 'project_payments:manage_templates',
      'project_payments:manage_bank', 'project_payments:calculate',
      // Invoices — full
      'invoices:view', 'invoices:create', 'invoices:update', 'invoices:cancel',
      'invoices:record_payment', 'invoices:statistics', 'invoices:export',
      // Commissions — full
      'commissions:view', 'commissions:create', 'commissions:manage_structures',
      'commissions:approve', 'commissions:reject', 'commissions:hold',
      'commissions:record_payment', 'commissions:reports', 'commissions:recalculate',
      // SP5+ — CP commission invoices (Project Director)
      'commission_invoices:view', 'commission_invoices:approve', 'commission_invoices:pay',
      // Documents — full
      'documents:view', 'documents:upload', 'documents:update', 'documents:delete',
      'documents:manage_categories', 'documents:approve',
      'documents:version_control', 'documents:share', 'documents:analytics',
      // Construction — full
      'construction:view', 'construction:create', 'construction:update',
      'construction:progress', 'construction:quality_control', 'construction:issues',
      'construction:upload_photos', 'construction:timeline', 'construction:analytics',
      // Contractors — full
      'contractors:view', 'contractors:create', 'contractors:update',
      'contractors:manage', 'contractors:documents', 'contractors:reviews',
      'contractors:analytics',
      // Pricing — full
      'pricing:cost_sheet', 'pricing:dynamic_pricing',
      // Budgets — full
      'budgets:view', 'budgets:update_target', 'budgets:variance_view', 'budgets:dashboard',
      // Analytics — full
      'analytics:basic', 'analytics:advanced', 'analytics:reports',
      'analytics:predictive', 'analytics:budget_vs_actual', 'analytics:marketing_roi',
      // Reports (Leadership Report Builder)
      'reports:view', 'reports:manage', 'reports:approve',
      // Users — full
      'users:view', 'users:update', 'users:delete', 'users:invite',
      // Roles — manage (no delete)
      'roles:view', 'roles:create', 'roles:update', 'roles:assign',
      // Files
      'files:upload', 'files:view',
      // AI
      'ai:insights', 'ai:conversation', 'ai:copilot',
      // Tasks — full (except delete, bulk)
      'tasks:view', 'tasks:view_team', 'tasks:view_all', 'tasks:create',
      'tasks:update', 'tasks:assign', 'tasks:manage_templates', 'tasks:analytics',
      // Chat — full
      'chat:view', 'chat:send', 'chat:create_group', 'chat:delete_any', 'chat:manage_groups',
      // Dashboard
      'dashboard:leadership',
      // Project Access
      'project_access:view', 'project_access:manage',
      // Approvals — full (including policy management)
      'approvals:view', 'approvals:view_all', 'approvals:approve', 'approvals:reject', 'approvals:manage_policies',
      // Competitive Analysis — full
      'competitive_analysis:view', 'competitive_analysis:manage_data', 'competitive_analysis:ai_research',
      'competitive_analysis:ai_recommendations', 'competitive_analysis:manage_providers',
      // Channel Partners — full
      'channel_partners:view', 'channel_partners:create', 'channel_partners:update',
      'channel_partners:manage_commission_rules', 'channel_partners:attribute',
      'channel_partners:edit_booking_attribution', 'channel_partners:manage_commissions',
      // Portfolio
      'portfolio:manage',
      // Calendar — own private calendar link
      'calendar:feed',
      // Lead sources (website form, ads, portals)
      'lead_sources:view', 'lead_sources:manage',
    ],
  },
  {
    name: 'Sales Head',
    slug: 'sales-head',
    description: 'Leads the sales department with full sales and team access.',
    level: 3,
    permissions: [
      'projects:view',
      'towers:view',
      'units:view', 'units:create', 'units:update', 'units:delete', 'units:statistics',
      'leads:view', 'leads:create', 'leads:update', 'leads:delete',
      'leads:assign', 'leads:scoring_view', 'leads:bulk_operations',
      'sales:view', 'sales:create', 'sales:update', 'sales:cancel',
      'sales:analytics', 'sales:pipeline', 'sales:documents',
      'payments:view', 'payments:create_plan', 'payments:update_plan',
      'payments:record', 'payments:reports',
      'project_payments:view_config', 'project_payments:view_templates',
      'project_payments:calculate',
      'invoices:view', 'invoices:create', 'invoices:statistics', 'invoices:export',
      'commissions:view', 'commissions:create', 'commissions:manage_structures',
      'commissions:approve', 'commissions:reject', 'commissions:hold',
      'commissions:reports', 'commissions:recalculate',
      // SP5+ — CP commission invoices (Sales Head)
      'commission_invoices:view', 'commission_invoices:approve', 'commission_invoices:pay',
      'documents:view', 'documents:upload', 'documents:update', 'documents:delete',
      'documents:manage_categories', 'documents:approve',
      'documents:version_control', 'documents:share',
      'construction:view', 'construction:create', 'construction:update',
      'construction:progress', 'construction:quality_control',
      'construction:issues', 'construction:upload_photos',
      'construction:timeline', 'construction:analytics',
      'contractors:view', 'contractors:create', 'contractors:update',
      'contractors:manage', 'contractors:documents', 'contractors:reviews',
      'pricing:cost_sheet',
      'budgets:view', 'budgets:variance_view', 'budgets:dashboard',
      'analytics:basic', 'analytics:advanced', 'analytics:reports',
      'analytics:budget_vs_actual', 'analytics:marketing_roi',
      'users:view', 'users:update', 'users:invite',
      'roles:view',
      'files:upload', 'files:view',
      'ai:insights', 'ai:conversation', 'ai:copilot',
      // Tasks
      'tasks:view', 'tasks:view_team', 'tasks:create', 'tasks:update',
      'tasks:assign', 'tasks:analytics',
      // Chat
      'chat:view', 'chat:send', 'chat:create_group',
      // Dashboard
      'dashboard:leadership',
      // Project Access
      'project_access:view', 'project_access:manage',
      // Approvals — view, approve, reject (no policy management)
      'approvals:view', 'approvals:view_all', 'approvals:approve', 'approvals:reject',
      // Competitive Analysis — view, manage data, research, recommendations
      'competitive_analysis:view', 'competitive_analysis:manage_data',
      'competitive_analysis:ai_research', 'competitive_analysis:ai_recommendations',
      // Identity checks (PAN, Aadhaar, GST)
      'kyc:check',
      // Channel Partners — full (sales leadership manages CPs and commissions)
      'channel_partners:view', 'channel_partners:create', 'channel_partners:update',
      'channel_partners:manage_commission_rules', 'channel_partners:attribute',
      'channel_partners:edit_booking_attribution', 'channel_partners:manage_commissions',
      // Reports (Leadership Report Builder)
      'reports:view', 'reports:manage', 'reports:approve',
      // Calendar — own private calendar link
      'calendar:feed',
      // WhatsApp message texts
      'messages:manage_templates',
      // Lead sources (website form, ads, portals)
      'lead_sources:view', 'lead_sources:manage',
      // Sign documents
      'esign:send',
    ],
  },
  {
    name: 'Marketing Head',
    slug: 'marketing-head',
    description: 'Leads marketing with access to leads, analytics, and campaigns.',
    level: 3,
    permissions: [
      'projects:view', 'projects:update',
      'towers:view',
      'units:view', 'units:create', 'units:update', 'units:delete', 'units:statistics',
      'leads:view', 'leads:create', 'leads:update',
      'leads:scoring_view',
      'sales:view', 'sales:analytics', 'sales:pipeline',
      'documents:view', 'documents:upload', 'documents:update', 'documents:delete',
      'documents:manage_categories', 'documents:approve',
      'documents:version_control', 'documents:share', 'documents:analytics',
      'construction:view', 'construction:timeline',
      'budgets:view', 'budgets:variance_view', 'budgets:dashboard',
      'analytics:basic', 'analytics:advanced', 'analytics:reports',
      'analytics:budget_vs_actual', 'analytics:marketing_roi',
      'users:view', 'users:update', 'users:invite',
      'roles:view',
      'files:upload', 'files:view',
      'ai:insights', 'ai:conversation', 'ai:copilot',
      // Tasks
      'tasks:view', 'tasks:view_team', 'tasks:create', 'tasks:update',
      'tasks:assign', 'tasks:analytics',
      // Chat
      'chat:view', 'chat:send', 'chat:create_group',
      // Dashboard
      'dashboard:leadership',
      // Project Access
      'project_access:view', 'project_access:manage',
      // Approvals — view, approve, reject
      'approvals:view', 'approvals:view_all', 'approvals:approve', 'approvals:reject',
      // Competitive Analysis — view, manage data, research, recommendations
      'competitive_analysis:view', 'competitive_analysis:manage_data',
      'competitive_analysis:ai_research', 'competitive_analysis:ai_recommendations',
      // Reports (Leadership Report Builder)
      'reports:view', 'reports:manage', 'reports:approve',
      // Portfolio
      'portfolio:manage',
      // Calendar — own private calendar link
      'calendar:feed',
      // WhatsApp message texts
      'messages:manage_templates',
      // Lead sources (website form, ads, portals)
      'lead_sources:view', 'lead_sources:manage',
    ],
  },
  {
    name: 'Finance Head',
    slug: 'finance-head',
    description: 'Leads finance with full access to payments, invoices, and commissions.',
    level: 3,
    permissions: [
      'projects:view',
      'towers:view',
      'units:view', 'units:create', 'units:update', 'units:delete', 'units:statistics',
      'leads:view',
      'sales:view', 'sales:analytics',
      'payments:view', 'payments:create_plan', 'payments:update_plan',
      'payments:record', 'payments:update_transaction', 'payments:verify',
      'payments:waive', 'payments:reports',
      'payments:bank_statement',
      'project_payments:view_config', 'project_payments:update_config',
      'project_payments:view_templates', 'project_payments:manage_templates',
      'project_payments:manage_bank', 'project_payments:calculate',
      'invoices:view', 'invoices:create', 'invoices:update', 'invoices:cancel',
      'invoices:record_payment', 'invoices:statistics', 'invoices:export',
      'commissions:view', 'commissions:manage_structures',
      'commissions:approve', 'commissions:reject', 'commissions:hold',
      'commissions:record_payment', 'commissions:reports', 'commissions:recalculate',
      'documents:view', 'documents:upload', 'documents:update', 'documents:delete',
      'documents:manage_categories', 'documents:approve',
      'documents:version_control', 'documents:share', 'documents:analytics',
      'pricing:dynamic_pricing',
      'budgets:view', 'budgets:update_target', 'budgets:variance_view', 'budgets:dashboard',
      'analytics:basic', 'analytics:advanced', 'analytics:reports',
      'analytics:budget_vs_actual',
      'users:view', 'users:update', 'users:invite',
      'roles:view',
      'files:upload', 'files:view',
      'ai:copilot',
      // Tasks
      'tasks:view', 'tasks:view_team', 'tasks:create', 'tasks:update',
      'tasks:assign', 'tasks:analytics',
      // Chat
      'chat:view', 'chat:send', 'chat:create_group',
      // Dashboard
      'dashboard:leadership',
      // Project Access
      'project_access:view', 'project_access:manage',
      // Approvals — view, approve, reject
      'approvals:view', 'approvals:view_all', 'approvals:approve', 'approvals:reject',
      // Identity checks (PAN, Aadhaar, GST)
      'kyc:check',
      // Competitive Analysis — view, research, recommendations (no manage_data)
      'competitive_analysis:view', 'competitive_analysis:ai_research',
      'competitive_analysis:ai_recommendations',
      // Reports (Leadership Report Builder)
      'reports:view', 'reports:manage', 'reports:approve',
      // Calendar — own private calendar link
      'calendar:feed',
      // Tally files (make, compare, set Tally names)
      'accounting:tally',
      // Sign documents
      'esign:send',
    ],
  },
  {
    name: 'Sales Manager',
    slug: 'sales-manager',
    description: 'Manages sales team, leads, and day-to-day sales operations.',
    level: 4,
    permissions: [
      'projects:view',
      'towers:view', 'towers:create', 'towers:update', 'towers:analytics',
      'units:view', 'units:create', 'units:update', 'units:statistics',
      'leads:view', 'leads:create', 'leads:update',
      'leads:assign', 'leads:scoring_view', 'leads:bulk_operations',
      'sales:view', 'sales:create', 'sales:update',
      'sales:analytics', 'sales:pipeline', 'sales:documents',
      'payments:view', 'payments:create_plan', 'payments:update_plan',
      'payments:record', 'payments:reports',
      'project_payments:view_config', 'project_payments:update_config',
      'project_payments:view_templates', 'project_payments:manage_templates',
      'project_payments:calculate',
      'invoices:view', 'invoices:create', 'invoices:statistics', 'invoices:export',
      'commissions:view', 'commissions:create', 'commissions:manage_structures',
      'commissions:approve', 'commissions:reject', 'commissions:hold',
      'commissions:reports', 'commissions:recalculate',
      'documents:view', 'documents:upload', 'documents:update',
      'documents:manage_categories', 'documents:approve',
      'documents:version_control', 'documents:share',
      'construction:view', 'construction:create', 'construction:update',
      'construction:progress', 'construction:quality_control',
      'construction:issues', 'construction:upload_photos',
      'construction:timeline', 'construction:analytics',
      'contractors:view', 'contractors:create', 'contractors:update',
      'contractors:manage', 'contractors:documents', 'contractors:reviews',
      'pricing:cost_sheet',
      'budgets:view', 'budgets:variance_view', 'budgets:dashboard',
      'analytics:basic', 'analytics:advanced',
      'analytics:budget_vs_actual',
      'users:view', 'users:update', 'users:invite',
      'roles:view',
      'files:upload', 'files:view',
      'ai:insights', 'ai:conversation', 'ai:copilot',
      // Tasks
      'tasks:view', 'tasks:view_team', 'tasks:create', 'tasks:update', 'tasks:assign',
      // Chat
      'chat:view', 'chat:send', 'chat:create_group',
      // Project Access
      'project_access:view', 'project_access:manage',
      // Approvals — view, approve, reject
      'approvals:view', 'approvals:approve', 'approvals:reject',
      // Competitive Analysis — view, manage data
      'competitive_analysis:view', 'competitive_analysis:manage_data',
      // Channel Partners — view + attribute (can tag a lead's CP, not manage registry)
      'channel_partners:view', 'channel_partners:attribute',
      // Calendar — own private calendar link
      'calendar:feed',
      // Identity checks (PAN, Aadhaar, GST)
      'kyc:check',
      // Lead sources — see what arrived and make leads from what needs a person
      'lead_sources:view',
      // Sign documents
      'esign:send',
    ],
  },
  {
    name: 'Finance Manager',
    slug: 'finance-manager',
    description: 'Manages financial operations, payments, and invoicing.',
    level: 4,
    permissions: [
      'projects:view',
      'towers:view', 'towers:create', 'towers:update',
      'units:view', 'units:create', 'units:update', 'units:statistics',
      'leads:view',
      'sales:view', 'sales:analytics',
      'payments:view', 'payments:create_plan', 'payments:update_plan',
      'payments:record', 'payments:update_transaction', 'payments:verify',
      'payments:reports',
      'payments:bank_statement',
      'project_payments:view_config', 'project_payments:update_config',
      'project_payments:view_templates', 'project_payments:manage_templates',
      'project_payments:manage_bank', 'project_payments:calculate',
      'invoices:view', 'invoices:create', 'invoices:update',
      'invoices:record_payment', 'invoices:statistics', 'invoices:export',
      'commissions:view', 'commissions:record_payment', 'commissions:reports',
      'documents:view', 'documents:upload', 'documents:update',
      'documents:manage_categories', 'documents:approve',
      'documents:version_control', 'documents:share',
      'pricing:dynamic_pricing',
      'budgets:view', 'budgets:variance_view', 'budgets:dashboard',
      'analytics:basic', 'analytics:advanced',
      'analytics:budget_vs_actual',
      'users:view', 'users:update', 'users:invite',
      'roles:view',
      'files:upload', 'files:view',
      'ai:copilot',
      // Tasks
      'tasks:view', 'tasks:view_team', 'tasks:create', 'tasks:update', 'tasks:assign',
      // Chat
      'chat:view', 'chat:send', 'chat:create_group',
      // Project Access
      'project_access:view',
      // Approvals — view, approve, reject
      'approvals:view', 'approvals:approve', 'approvals:reject',
      // Identity checks (PAN, Aadhaar, GST)
      'kyc:check',
      // Competitive Analysis — view only
      'competitive_analysis:view',
      // Calendar — own private calendar link
      'calendar:feed',
      // Tally files (make, compare, set Tally names)
      'accounting:tally',
      // Sign documents
      'esign:send',
    ],
  },
  {
    name: 'Sales Executive',
    slug: 'sales-executive',
    description: 'Frontline sales staff handling leads and sales transactions.',
    level: 5,
    permissions: [
      'projects:view',
      'towers:view',
      'units:view', 'units:statistics',
      'leads:view', 'leads:create', 'leads:update',
      'leads:scoring_view',
      'sales:view', 'sales:create', 'sales:update',
      'sales:documents',
      'payments:view', 'payments:create_plan', 'payments:record',
      'project_payments:view_templates', 'project_payments:calculate',
      'invoices:create',
      'commissions:view', 'commissions:create',
      'documents:view', 'documents:upload', 'documents:update',
      'documents:version_control', 'documents:share',
      'construction:view', 'construction:progress',
      'construction:issues', 'construction:upload_photos',
      'construction:timeline',
      'contractors:view', 'contractors:reviews',
      'pricing:cost_sheet',
      'budgets:view',
      'users:view',
      'files:upload', 'files:view',
      'ai:insights', 'ai:conversation', 'ai:copilot',
      // Tasks
      'tasks:view', 'tasks:create', 'tasks:update',
      // Chat
      'chat:view', 'chat:send',
      // Project Access
      'project_access:view',
      // Approvals — view only
      'approvals:view',
      // Channel Partners — view + attribute (can tag a lead's CP, not manage registry)
      'channel_partners:view', 'channel_partners:attribute',
      // Calendar — own private calendar link
      'calendar:feed',
    ],
  },
];

/**
 * Seed default roles for a new organization.
 * Called during org registration.
 * @param {ObjectId} organizationId
 * @param {ObjectId} createdByUserId
 * @returns {Array} Created role documents
 */
export const seedDefaultRoles = async (organizationId, createdByUserId) => {
  const roleDocs = DEFAULT_ROLES.map((role) => ({
    ...role,
    organization: organizationId,
    isDefault: true,
    isActive: true,
    createdBy: createdByUserId,
  }));

  return await Role.insertMany(roleDocs);
};

export { DEFAULT_ROLES };
