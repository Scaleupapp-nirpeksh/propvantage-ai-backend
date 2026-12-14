// File: data/backfillApprovalPolicyCreatedBy.js
// One-time repair: approval rules seeded for demo companies were stored
// without "createdBy" (it is required), so every later change to a rule failed
// with "Path `createdBy` is required." This fills in the missing createdBy with
// the company's owner. Saving a rule also fills the gap now
// (controllers/approvalController.js updateApprovalPolicy); this script repairs
// the stored rules in one go.
//
// DRY RUN BY DEFAULT — it only counts. To write:
//   node data/backfillApprovalPolicyCreatedBy.js --apply
// Safe to run again: only rules with no createdBy are touched, and a rule that
// already has one is never changed. Uses MONGO_URI from the environment (.env).
// Prints counts only — no names of people or companies.
import { pathToFileURL } from 'url';
import mongoose from 'mongoose';

// A rule with no createdBy ({ createdBy: null } also matches a missing field).
export const MISSING_CREATED_BY = { createdBy: null };

/**
 * The owner of each company: the earliest person whose role is the owner role.
 * Returns Map<organizationId string, userId>.
 */
export async function findOwners({ Role, User, organizationIds }) {
  const ownerRoles = await Role.find({ organization: { $in: organizationIds }, isOwnerRole: true })
    .select('_id organization')
    .lean();
  const owners = new Map();
  for (const role of ownerRoles) {
    const orgKey = String(role.organization);
    if (owners.has(orgKey)) continue;
    const owner = await User.findOne({ organization: role.organization, roleRef: role._id })
      .sort({ createdAt: 1 })
      .select('_id')
      .lean();
    if (owner) owners.set(orgKey, owner._id);
  }
  return owners;
}

/**
 * apply: false (default) only counts; true writes.
 * Returns { apply, missing, companies, fixed, noOwner } — counts only.
 *   missing:   rules with no createdBy
 *   companies: companies those rules belong to
 *   fixed:     rules that would get (dry run) or got (apply) the owner
 *   noOwner:   companies left alone because no owner was found
 */
export async function runApprovalCreatedByBackfill({ ApprovalPolicy, Role, User, apply = false } = {}) {
  const missing = await ApprovalPolicy.countDocuments(MISSING_CREATED_BY);
  const organizationIds = await ApprovalPolicy.distinct('organization', MISSING_CREATED_BY);
  const owners = organizationIds.length
    ? await findOwners({ Role, User, organizationIds })
    : new Map();

  let fixed = 0;
  let noOwner = 0;
  for (const orgId of organizationIds) {
    const ownerId = owners.get(String(orgId));
    if (!ownerId) { noOwner += 1; continue; }
    const filter = { ...MISSING_CREATED_BY, organization: orgId };
    if (apply) {
      const res = await ApprovalPolicy.updateMany(filter, { $set: { createdBy: ownerId } });
      fixed += res?.modifiedCount ?? 0;
    } else {
      fixed += await ApprovalPolicy.countDocuments(filter);
    }
  }
  return { apply, missing, companies: organizationIds.length, fixed, noOwner };
}

export function summaryLines({ apply, missing, companies, fixed, noOwner }) {
  const lines = [apply ? 'DONE — the approval rules below were repaired.' : 'DRY RUN — nothing was written. Run again with --apply to write.', ''];
  lines.push(`Approval rules with no "created by": ${missing}, in ${companies} compan${companies === 1 ? 'y' : 'ies'}.`);
  lines.push(`Rules ${apply ? 'given' : 'that would be given'} the company owner: ${fixed}.`);
  if (noOwner > 0) lines.push(`Companies left alone because no owner was found: ${noOwner}.`);
  if (missing === 0) lines.push('Nothing to do: every approval rule already has "created by".');
  return lines;
}

// Run only when started directly (the tests import the functions above).
const startedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (startedDirectly) {
  (async () => {
    const apply = process.argv.includes('--apply');
    // Loaded here, not at the top, so the tests that import this file never read .env.
    await import('dotenv/config');
    const { default: connectDB } = await import('../config/db.js');
    const { default: ApprovalPolicy } = await import('../models/approvalPolicyModel.js');
    const { default: Role } = await import('../models/roleModel.js');
    const { default: User } = await import('../models/userModel.js');
    try {
      await connectDB();
      const result = await runApprovalCreatedByBackfill({ ApprovalPolicy, Role, User, apply });
      summaryLines(result).forEach((line) => console.log(line));
    } finally {
      await mongoose.disconnect();
    }
  })().catch(async (err) => {
    console.error('Backfill failed:', err.message);
    try { await mongoose.disconnect(); } catch { /* ignore */ }
    process.exit(1);
  });
}
