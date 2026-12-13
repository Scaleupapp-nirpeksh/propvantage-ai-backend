// File: services/leadcapture/assignment.js
// Who a new lead from a lead source goes to: the person the company chose for
// that source, or each chosen person in turn. If nobody chosen can take leads
// any more (switched off, left the company), the lead goes to the owner, so no
// lead is ever left without someone to call it.

import mongoose from 'mongoose';
import User from '../../models/userModel.js';
import Role from '../../models/roleModel.js';
import LeadCaptureSource from '../../models/leadCaptureSourceModel.js';

/** Pick from an ordered list of people who can take leads. Pure. */
export function pickFrom(ordered, mode, counter) {
  if (!ordered.length) return null;
  if (mode !== 'turns' || ordered.length === 1) return ordered[0];
  const n = Number.isFinite(counter) && counter >= 0 ? counter : 0;
  return ordered[n % ordered.length];
}

/** The organisation's owner (oldest active owner account), or null. */
export async function ownerOf(organization) {
  const roles = await Role.find({ organization, isOwnerRole: true }).select('_id').lean();
  if (!roles.length) return null;
  const owner = await User.findOne({ organization, isActive: true, roleRef: { $in: roles.map((r) => r._id) } })
    .sort({ createdAt: 1 })
    .select('_id')
    .lean();
  return owner?._id || null;
}

/** Of these ids, the ones that are active people in this organisation, in the same order. */
export async function activePeople(organization, ids) {
  const valid = (ids || []).map(String).filter((id) => mongoose.isValidObjectId(id));
  if (!valid.length) return [];
  const users = await User.find({ _id: { $in: valid }, organization, isActive: true }).select('_id').lean();
  const ok = new Set(users.map((u) => String(u._id)));
  return valid.filter((id, i) => ok.has(id) && valid.indexOf(id) === i);
}

/**
 * The person a new lead from `source` goes to.
 * @param {object|null} source  a LeadCaptureSource (or null for uploads without one)
 * @param {{ organization, preferred?: string }} opts  preferred: a person picked by hand
 * @returns {Promise<string|null>}
 */
export async function chooseAssignee(source, { organization, preferred } = {}) {
  if (preferred) {
    const [ok] = await activePeople(organization, [preferred]);
    if (ok) return ok;
  }
  const chosen = await activePeople(organization, source?.assignment?.users || []);
  if (chosen.length) {
    let counter = 0;
    if (source?.assignment?.mode === 'turns' && chosen.length > 1 && source._id) {
      const before = await LeadCaptureSource.findOneAndUpdate(
        { _id: source._id },
        { $inc: { 'assignment.nextIndex': 1 } },
        { new: false, projection: { 'assignment.nextIndex': 1 } }
      ).lean();
      counter = before?.assignment?.nextIndex || 0;
    }
    return pickFrom(chosen, source.assignment.mode, counter);
  }
  const owner = await ownerOf(organization);
  return owner ? String(owner) : null;
}
