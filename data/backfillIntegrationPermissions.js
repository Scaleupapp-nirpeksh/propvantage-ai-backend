// File: data/backfillIntegrationPermissions.js
// One-time, for going live with the integrations: give the new integration
// permissions to the roles of companies that existed before them, in one go.
// New companies get them from data/defaultRoles.js and
// data/defaultChannelPartnerRoles.js. Owner roles need nothing: they pass
// every permission check.
//
// It does the same as these seven scripts, in this order (each one can still
// be run on its own):
//   1. Calendar        data/backfillCalendarPermission.js
//   2. Identity checks data/backfillKycPermissions.js
//   3. WhatsApp        data/backfillWhatsAppTemplatePermission.js
//   4. Lead sources    data/backfillLeadSourcesPermissions.js
//   5. Tally           data/backfillTallyPermission.js
//   6. Bank statements data/backfillBankStatementPermission.js
//   7. Signing         data/backfillEsignPermissions.js
//
// DRY RUN BY DEFAULT — it only counts the roles that would change. To write:
//   node data/backfillIntegrationPermissions.js --apply
// Safe to run again: a permission a role already has is never added twice,
// and nothing is ever taken away. Uses MONGO_URI from the environment (.env).
// Prints counts only — no names of people or companies.
import { pathToFileURL } from 'url';
import mongoose from 'mongoose';

const FINANCE_AND_BUSINESS_HEADS = [
  { slug: 'finance-head', name: 'Finance Head' },
  { slug: 'finance-manager', name: 'Finance Manager' },
  { slug: 'business-head', name: 'Business Head' },
];
const bySlugOrName = (roles) => ({
  $or: [{ slug: { $in: roles.map((r) => r.slug) } }, { name: { $in: roles.map((r) => r.name) } }],
});

// Each grant: which roles (a Role filter, or a function of the models that
// returns one), which permissions they get, and who that is in plain words.
export const INTEGRATION_BACKFILLS = [
  {
    key: 'calendar',
    title: 'Calendar',
    grants: [
      {
        permissions: ['calendar:feed'],
        who: 'every role of a developer company (channel partner firms are left alone)',
        filter: async ({ Organization }) => ({
          organization: { $nin: await Organization.distinct('_id', { type: 'channel_partner' }) },
        }),
      },
    ],
  },
  {
    key: 'kyc',
    title: 'Identity checks (PAN, Aadhaar, GST)',
    grants: [
      {
        permissions: ['kyc:check'],
        who: 'built-in Business Head, Sales Head, Sales Manager, Finance Head and Finance Manager roles',
        filter: { slug: { $in: ['business-head', 'sales-head', 'sales-manager', 'finance-head', 'finance-manager'] }, isDefault: true },
      },
      {
        permissions: ['cp_kyc:check'],
        who: 'channel partner firm owners',
        filter: { slug: 'cp-owner' },
      },
    ],
  },
  {
    key: 'whatsapp',
    title: 'WhatsApp messages',
    grants: [
      {
        permissions: ['messages:manage_templates'],
        who: 'built-in Business Head, Sales Head and Marketing Head roles',
        filter: { isDefault: true, slug: { $in: ['business-head', 'sales-head', 'marketing-head'] } },
      },
    ],
  },
  {
    key: 'lead-sources',
    title: 'Lead sources',
    grants: [
      {
        permissions: ['lead_sources:view', 'lead_sources:manage'],
        who: 'Business Head, Project Director, Sales Head and Marketing Head roles',
        filter: { name: { $in: ['Business Head', 'Project Director', 'Sales Head', 'Marketing Head'] } },
      },
      {
        permissions: ['lead_sources:view'],
        who: 'Sales Manager roles',
        filter: { name: 'Sales Manager' },
      },
    ],
  },
  {
    key: 'tally',
    title: 'Tally files',
    grants: [
      {
        permissions: ['accounting:tally'],
        who: 'Finance Head, Finance Manager and Business Head roles',
        filter: bySlugOrName(FINANCE_AND_BUSINESS_HEADS),
      },
    ],
  },
  {
    key: 'bank-statement',
    title: 'Bank statements',
    grants: [
      {
        permissions: ['payments:bank_statement'],
        who: 'Finance Head, Finance Manager and Business Head roles',
        filter: bySlugOrName(FINANCE_AND_BUSINESS_HEADS),
      },
    ],
  },
  {
    key: 'esign',
    title: 'Signing documents',
    grants: [
      {
        permissions: ['esign:send'],
        who: 'built-in Business Head, Sales Head, Sales Manager, Finance Head, Finance Manager and channel partner owner roles',
        filter: { isDefault: true, slug: { $in: ['business-head', 'sales-head', 'sales-manager', 'finance-head', 'finance-manager', 'cp-owner'] } },
      },
    ],
  },
];

// Roles that match the grant and are missing at least one of its permissions.
export const missingFilter = (filter, permissions) => ({
  $and: [filter, { $or: permissions.map((p) => ({ permissions: { $ne: p } })) }],
});

/**
 * Runs the integration backfills in order.
 *   apply: false (default) only counts; true writes.
 *   only:  optional list of step keys (e.g. ['tally']) to run just those.
 * Returns { apply, steps: [{ key, title, grants: [{ permissions, who, roles }] }], total }
 * where `roles` is how many roles would get (dry run) or got (apply) the grant.
 */
export async function runIntegrationBackfills({ Role, Organization, apply = false, only = null } = {}) {
  const wanted = only ? INTEGRATION_BACKFILLS.filter((s) => only.includes(s.key)) : INTEGRATION_BACKFILLS;
  if (only && wanted.length !== only.length) {
    const known = INTEGRATION_BACKFILLS.map((s) => s.key);
    throw new Error(`Unknown step: ${only.filter((k) => !known.includes(k)).join(', ')}. Known steps: ${known.join(', ')}.`);
  }
  const steps = [];
  let total = 0;
  for (const step of wanted) {
    const grants = [];
    for (const grant of step.grants) {
      const base = typeof grant.filter === 'function' ? await grant.filter({ Role, Organization }) : grant.filter;
      const target = missingFilter(base, grant.permissions);
      let roles;
      if (apply) {
        const res = await Role.updateMany(target, { $addToSet: { permissions: { $each: grant.permissions } } });
        roles = res?.modifiedCount ?? 0;
      } else {
        roles = await Role.countDocuments(target);
      }
      total += roles;
      grants.push({ permissions: grant.permissions, who: grant.who, roles });
    }
    steps.push({ key: step.key, title: step.title, grants });
  }
  return { apply, steps, total };
}

// The plain summary printed at the end.
export function summaryLines({ apply, steps, total }) {
  const lines = [apply ? 'DONE — the permissions below were added.' : 'DRY RUN — nothing was written. Run again with --apply to write.', ''];
  steps.forEach((step, i) => {
    lines.push(`${i + 1}. ${step.title}`);
    step.grants.forEach((g) => {
      const n = `${g.roles} role${g.roles === 1 ? '' : 's'}`;
      lines.push(`   ${g.permissions.join(' + ')} → ${g.who}: ${n} ${apply ? 'updated' : 'would be updated'}`);
    });
  });
  lines.push('');
  if (total === 0) lines.push('Nothing to do: every role already has what it needs.');
  else lines.push(`In all: ${total} role update${total === 1 ? '' : 's'} ${apply ? 'made' : 'would be made'}.`);
  return lines;
}

// Shared by this script and the single-integration scripts that use it.
export async function runFromCommandLine({ only = null } = {}) {
  const apply = process.argv.includes('--apply');
  // Loaded here, not at the top, so the tests that import this file never read .env.
  await import('dotenv/config');
  const { default: connectDB } = await import('../config/db.js');
  const { default: Role } = await import('../models/roleModel.js');
  const { default: Organization } = await import('../models/organizationModel.js');
  try {
    await connectDB();
    const result = await runIntegrationBackfills({ Role, Organization, apply, only });
    summaryLines(result).forEach((line) => console.log(line));
  } finally {
    await mongoose.disconnect();
  }
}

// Run only when started directly (the tests import the functions above).
const startedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (startedDirectly) {
  runFromCommandLine().catch(async (err) => {
    console.error('Backfill failed:', err.message);
    try { await mongoose.disconnect(); } catch { /* ignore */ }
    process.exit(1);
  });
}
