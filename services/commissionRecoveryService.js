// File: services/commissionRecoveryService.js
// Description: Commission "to recover" entries — list them for the developer
//   and for the channel partner, and let the developer mark one recovered or
//   written off. Entries are created by services/saleCancellationService.js
//   when a booking with paid commission is cancelled, and when a channel
//   partner is removed from a booking after being paid
//   (services/commissionService.js).

import mongoose from 'mongoose';
import CommissionRecovery from '../models/commissionRecoveryModel.js';
import Prospect from '../models/prospectModel.js';
import { notifyUsersWithPermission } from './notificationService.js';
import { httpError } from '../utils/commissionMoney.js';
import {
  RECOVERY_STATUSES,
  applyRecovery,
  applyWriteOff,
  presentRecovery,
  buildRecoveryNotification,
} from '../utils/commissionRecovery.js';

const isCpAgent = (user) =>
  user?.roleRef?.name === 'CP Agent' || user?.roleRef?.slug === 'cp-agent';

const BOOKING_POPULATE = {
  path: 'sale',
  select: 'salePrice bookingDate cancelledAt project unit lead',
  populate: [
    { path: 'project', select: 'name' },
    { path: 'unit', select: 'unitNumber' },
    // The customer's name, for the developer's own list only. The channel
    // partner's list below does not use this — it shows the name the channel
    // partner itself entered for its client.
    { path: 'lead', select: 'firstName lastName' },
  ],
};

const statusFilter = (status) => {
  if (!status) return null;
  const list = (Array.isArray(status) ? status : String(status).split(',')).filter((s) => RECOVERY_STATUSES.includes(s));
  return list.length ? { $in: list } : null;
};

const summarise = (entries) => {
  const open = entries.filter((e) => e.status === 'to_recover');
  return {
    count: entries.length,
    toRecoverCount: open.length,
    toRecoverAmount: Math.round(open.reduce((s, e) => s + e.outstandingAmount, 0) * 100) / 100,
  };
};

/** Developer: entries in the caller's organisation. */
export async function listForDeveloper(query, user) {
  const filter = { organization: user.organization };
  const status = statusFilter(query?.status);
  if (status) filter.status = status;
  if (query?.channelPartner && mongoose.isValidObjectId(query.channelPartner)) {
    filter.channelPartner = query.channelPartner;
  }
  const docs = await CommissionRecovery.find(filter)
    .populate('channelPartner', 'firmName')
    .populate(BOOKING_POPULATE)
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(query?.limit) || 200, 500))
    .lean();
  const data = docs.map(presentRecovery);
  return { data, summary: summarise(data) };
}

/**
 * Channel partner: entries against the caller's organisation. A CP Agent sees
 * only entries for their own clients. The developer's notes on who recorded
 * what are not sent — amounts, dates, references, reason and status are.
 */
export async function listForChannelPartner(query, user) {
  const filter = { cpOrg: user.organization };
  const status = statusFilter(query?.status);
  if (status) filter.status = status;
  if (query?.prospectId && mongoose.isValidObjectId(query.prospectId)) filter.prospect = query.prospectId;
  if (isCpAgent(user)) {
    const mine = await Prospect.find({ organization: user.organization, assignedAgent: user._id }).select('_id').lean();
    const ids = mine.map((p) => p._id);
    filter.prospect = filter.prospect
      ? { $in: ids.filter((id) => String(id) === String(filter.prospect)) }
      : { $in: ids };
  }
  const docs = await CommissionRecovery.find(filter)
    .populate('organization', 'name')
    .populate({ path: 'sale', select: 'salePrice bookingDate cancelledAt project', populate: { path: 'project', select: 'name' } })
    .populate('prospect', 'firstName lastName')
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(query?.limit) || 200, 500))
    .lean();
  const data = docs.map((doc) => {
    const e = presentRecovery(doc);
    return {
      _id: e._id,
      developer: e.organization,
      sale: e.sale,
      prospect: e.prospect,
      amount: e.amount,
      amountRecovered: e.amountRecovered,
      outstandingAmount: e.outstandingAmount,
      currency: e.currency,
      cause: e.cause || 'booking_cancelled',
      reason: e.reason,
      bookingCancelledAt: e.bookingCancelledAt,
      status: e.status,
      recoveries: (e.recoveries || []).map((r) => ({
        amount: r.amount, recoveredOn: r.recoveredOn, method: r.method, reference: r.reference,
      })),
      writeOff: e.status === 'written_off' ? { reason: e.writeOff?.reason || '', amount: e.writeOff?.amount ?? null, at: e.writeOff?.at || null } : null,
      createdAt: e.createdAt,
      closedAt: e.closedAt,
    };
  });
  return { data, summary: summarise(data) };
}

const loadForDeveloper = async (id, user) => {
  if (!mongoose.isValidObjectId(id)) throw httpError(404, 'This entry was not found.');
  const entry = await CommissionRecovery.findOne({ _id: id, organization: user.organization });
  if (!entry) throw httpError(404, 'This entry was not found.');
  return entry;
};

const saveGuarded = async (entry) => {
  try {
    entry.increment(); // refuse to save over a change made in between
    await entry.save();
  } catch (err) {
    if (err?.name === 'VersionError') {
      throw httpError(409, 'This entry was changed by someone else just now. Open it again and retry.');
    }
    throw err;
  }
};

const tellChannelPartner = async (entry, event, user) => {
  if (!entry.cpOrg) return;
  try {
    await notifyUsersWithPermission({
      organizationId: entry.cpOrg,
      permission: 'cp_commission_invoices:view',
      ...buildRecoveryNotification({ entry, forCp: true, event, actorId: user._id }),
    });
  } catch (err) {
    console.warn('[commissionRecovery] notify failed (non-fatal):', err.message);
  }
};

/** Developer records money recovered: amount, date, mode and reference. Part recovery allowed. */
export async function markRecovered(id, body, user) {
  const entry = await loadForDeveloper(id, user);
  applyRecovery(entry, body, { userId: user._id });
  await saveGuarded(entry);
  await tellChannelPartner(entry, 'recovered', user);
  return presentRecovery(entry);
}

/** Developer writes off what is still outstanding. A reason is required. */
export async function writeOff(id, body, user) {
  const entry = await loadForDeveloper(id, user);
  applyWriteOff(entry, body, { userId: user._id });
  await saveGuarded(entry);
  await tellChannelPartner(entry, 'written_off', user);
  return presentRecovery(entry);
}

export default { listForDeveloper, listForChannelPartner, markRecovered, writeOff };
