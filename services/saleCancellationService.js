// File: services/saleCancellationService.js
// Description: What happens AFTER a booking is cancelled, shared by the two ways
// a booking gets cancelled:
//   - straight away          (controllers/salesController.js cancelSale)
//   - once an approver agrees (services/approvalService.js SALE_CANCELLATION)
// Both must leave the buyer and the channel partner's commission in the same state.

import { recordPaymentFigures, invoicePaymentFigures, rupees } from '../utils/commissionMoney.js';
import { buildRecoveryEntry, buildRecoveryNotification } from '../utils/commissionRecovery.js';

/** Lead status a buyer goes back to when their booking is cancelled. */
export const LEAD_STATUS_AFTER_CANCELLATION = 'Negotiating';

const OPEN_COMMISSION_INVOICE_STATUSES = ['draft', 'submitted', 'approved'];

/**
 * Put the buyer back in the working pipeline. Uses .save() so the status is
 * validated ('Active' was once written here and is not a Lead status).
 *
 * @param {object} Lead      the Lead model
 * @param {*} leadId
 * @param {object} [session] mongoose session, when inside a transaction
 * @returns {Promise<object|null>} the saved lead, or null when there is none
 */
export const reopenLeadAfterSaleCancellation = async (Lead, leadId, session = null) => {
  if (!leadId) return null;
  const query = Lead.findById(leadId);
  const lead = await (session ? query.session(session) : query);
  if (!lead) return null;
  lead.status = LEAD_STATUS_AFTER_CANCELLATION;
  await lead.save(session ? { session } : undefined);
  return lead;
};

/**
 * Pure: the channel-partner attribution on a booking, copied so it can be read
 * after the booking itself has been changed.
 */
export const readCpAttribution = (sale) => ({
  wasCpAttributed: sale?.channelPartnerAttribution?.viaChannelPartner === true,
  cpPartners: (sale?.channelPartnerAttribution?.partners || []).slice(),
});

/** Pure: mark one open commission invoice as cancelled (mutates it). */
export const markCommissionInvoiceCancelled = (invoice, { actorId, actorOrgId, at = new Date() } = {}) => {
  const { paid } = invoicePaymentFigures(invoice);
  invoice.status = 'cancelled';
  invoice.history.push({
    at,
    by: actorId,
    byOrg: actorOrgId,
    action: 'cancelled',
    note: paid > 0
      ? `Cancelled because the underlying sale was cancelled. ${rupees(paid)} was already paid and is listed to recover.`
      : 'Cancelled because the underlying sale was cancelled.',
  });
  return invoice;
};

/**
 * Pure: apply a booking cancellation to one commission record (mutates it).
 * Whatever is unpaid is cancelled. If money was already paid (in full or in
 * part), the record is still closed and the paid amount is flagged: the caller
 * creates a "to recover" entry for it (see buildRecoveryEntry).
 * @returns {'flagged'|'cancelled'|'unchanged'}  'flagged' = paid commission to recover
 */
export const applySaleCancellationToCommissionRecord = (record, { actorId } = {}) => {
  const hasPaid =
    (record.payouts || []).some((p) => p.status === 'paid') || recordPaymentFigures(record).paid > 0;
  if (record.status === 'cancelled') return 'unchanged';
  if (hasPaid) {
    const { paid } = recordPaymentFigures(record);
    record.status = 'cancelled';
    record.history.push({
      by: actorId,
      action: 'sale_cancelled_paid_commission_to_recover',
      note: `Underlying sale was cancelled after ${rupees(paid)} of commission was paid. ` +
        'The unpaid part is cancelled and the paid amount is listed to recover.',
    });
    return 'flagged';
  }
  record.status = 'cancelled';
  record.history.push({
    by: actorId,
    action: 'cancelled',
    note: 'Underlying sale was cancelled.',
  });
  return 'cancelled';
};

/**
 * Pure: a channel partner was taken off a booking (the booking itself stands).
 * Mutates the commission record the same way a cancelled booking does:
 * whatever is unpaid is cancelled, and when money was already paid the record
 * is closed and flagged so the caller lists the paid amount to recover.
 * @returns {'flagged'|'cancelled'|'unchanged'}  'flagged' = paid commission to recover
 */
export const applyAttributionRemovalToCommissionRecord = (record, { actorId } = {}) => {
  if (record.status === 'cancelled') return 'unchanged';
  const { paid } = recordPaymentFigures(record);
  const hasPaid = (record.payouts || []).some((p) => p.status === 'paid') || paid > 0;
  record.status = 'cancelled';
  if (hasPaid) {
    record.history.push({
      by: actorId,
      action: 'attribution_removed',
      note: `Channel partner removed from the booking after ${rupees(paid)} of commission was paid. ` +
        'The unpaid part is cancelled and the paid amount is listed to recover.',
    });
    return 'flagged';
  }
  record.history.push({
    by: actorId,
    action: 'cancelled',
    note: 'CP removed from the booking attribution.',
  });
  return 'cancelled';
};

/**
 * List the commission already paid on one record as "to recover", and tell the
 * developer's commission team and the channel partner. Used when a booking is
 * cancelled and when a channel partner is removed from a booking after being
 * paid. One entry per commission record: when it is already listed, nothing is
 * created and nobody is told again. Best effort — a failure is logged and
 * never undoes the cancellation or the change of channel partner.
 *
 * @param {object} args
 * @param {object} args.record   the commission record (paid in full or in part)
 * @param {object} args.sale     the booking
 * @param {string} [args.cause]  'booking_cancelled' (default) | 'attribution_removed'
 * @param {object} [deps]        for tests
 * @returns {Promise<object|null>} the entry created, or null when nothing was created
 */
export const listPaidCommissionToRecover = async (
  { record, sale, reason = '', cause = 'booking_cancelled', actorId = null, actorOrgId = null, logTag = '[commissionRecovery]' },
  deps = null
) => {
  try {
    const { ChannelPartner, CommissionRecovery, Lead = null, Prospect = null, notifyUsersWithPermission } =
      deps || (await loadDefaultDeps());
    if (!CommissionRecovery) return null;

    const cpShadow = await ChannelPartner.findById(record.channelPartner).select('channelPartnerOrg firmName').lean();
    const cpOrgId = cpShadow?.channelPartnerOrg || null;
    let prospectId = null;
    if (cpOrgId && sale?.lead && Lead && Prospect) {
      const lead = await Lead.findById(sale.lead).select('sourceProspect').lean();
      if (lead?.sourceProspect) {
        const prospect = await Prospect.findOne({ _id: lead.sourceProspect, organization: cpOrgId }).select('_id').lean();
        prospectId = prospect?._id || null;
      }
    }
    const entry = buildRecoveryEntry({ record, sale, cpOrgId, prospectId, reason, actorId, cause });
    if (!entry) return null;
    entry.organization = entry.organization || actorOrgId;
    let created;
    try {
      created = await CommissionRecovery.create(entry);
    } catch (dupErr) {
      if (dupErr?.code === 11000) return null; // already listed
      throw dupErr;
    }

    // Tell the developer's commission team and the channel partner.
    try {
      await notifyUsersWithPermission({
        organizationId: entry.organization,
        permission: 'channel_partners:manage_commissions',
        ...buildRecoveryNotification({ entry: created, forCp: false, event: 'created', actorId }),
      });
      if (cpOrgId) {
        await notifyUsersWithPermission({
          organizationId: cpOrgId,
          permission: 'cp_commission_invoices:view',
          ...buildRecoveryNotification({ entry: created, forCp: true, event: 'created', actorId }),
        });
      }
    } catch (notifyErr) {
      console.warn(`${logTag} commission recovery notify failed (non-fatal):`, notifyErr.message);
    }
    return created;
  } catch (err) {
    console.warn(`${logTag} commission recovery entry failed (non-fatal):`, err.message);
    return null;
  }
};

/** Pure: the notification sent to the channel partner's side. */
export const buildSaleCancelledNotification = ({ sale, cpOrgId, reason, actorId }) => ({
  organization: cpOrgId,
  type: 'sale_cancelled',
  title: 'Booking cancelled',
  message: `A CP-attributed sale of ₹${Number(sale.salePrice).toLocaleString('en-IN')} ` +
           `was cancelled by the developer. ${reason ? `Reason: ${reason}.` : ''} ` +
           `Any open commission invoices have been cancelled.`,
  actionUrl: '/partner/prospects',
  relatedEntity: { type: 'Sale', id: sale._id },
  priority: 'high',
  actor: actorId,
});

const loadDefaultDeps = async () => {
  const [
    { default: CommissionInvoice },
    { default: CommissionRecord },
    { default: ChannelPartner },
    { createNotification, notifyUsersWithPermission },
    { default: CommissionRecovery },
    { default: Lead },
    { default: Prospect },
  ] = await Promise.all([
    import('../models/commissionInvoiceModel.js'),
    import('../models/commissionRecordModel.js'),
    import('../models/channelPartnerModel.js'),
    import('./notificationService.js'),
    import('../models/commissionRecoveryModel.js'),
    import('../models/leadModel.js'),
    import('../models/prospectModel.js'),
  ]);
  return {
    CommissionInvoice, CommissionRecord, ChannelPartner, createNotification, notifyUsersWithPermission,
    CommissionRecovery, Lead, Prospect,
  };
};

/**
 * Commission clean-up for a cancelled booking that came through a channel
 * partner. Does nothing for a direct booking. Best effort: each step is on its
 * own, and a failure is logged and never undoes the cancellation.
 *   (a) cancel the booking's open commission invoices (draft/submitted/approved)
 *   (b) cancel its commission records; commission already paid gets a visible
 *       "to recover" entry (no automatic set-off) and both sides are told
 *   (c) tell every channel partner on the booking
 *
 * @param {object} args
 * @param {object} args.sale            the cancelled Sale document
 * @param {boolean} args.wasCpAttributed
 * @param {object[]} args.cpPartners    sale.channelPartnerAttribution.partners
 * @param {*} args.actorId              user who cancelled / approved the cancellation
 * @param {*} args.actorOrgId           that user's organisation (the developer)
 * @param {string} [args.reason]
 * @param {string} [args.logTag]
 * @param {object} [deps]               for tests
 * @returns {Promise<{ invoicesCancelled: number, recordsCancelled: number, recordsFlagged: number, recoveriesCreated: number, notified: boolean }>}
 */
export const cleanUpCommissionAfterSaleCancellation = async (
  { sale, wasCpAttributed, cpPartners = [], actorId, actorOrgId, reason, logTag = '[cancelSale]' },
  deps = null
) => {
  const outcome = { invoicesCancelled: 0, recordsCancelled: 0, recordsFlagged: 0, recoveriesCreated: 0, notified: false };
  if (!wasCpAttributed) return outcome;

  const {
    CommissionInvoice, CommissionRecord, ChannelPartner, createNotification, notifyUsersWithPermission,
    CommissionRecovery = null, Lead = null, Prospect = null,
  } = deps || (await loadDefaultDeps());

  // (a) Cancel any open CommissionInvoice for this sale. Drafts/submitted/
  //     approved invoices should not survive a cancelled sale.
  try {
    const openInvoices = await CommissionInvoice.find({
      sale: sale._id,
      status: { $in: OPEN_COMMISSION_INVOICE_STATUSES },
    });
    for (const inv of openInvoices) {
      markCommissionInvoiceCancelled(inv, { actorId, actorOrgId });
      await inv.save();
      outcome.invoicesCancelled += 1;
    }
  } catch (err) {
    console.warn(`${logTag} CommissionInvoice cleanup failed (non-fatal):`, err.message);
  }

  // (b) Cancel the CommissionRecord(s) for this sale. Whatever is unpaid is
  //     cancelled; commission already paid becomes a "to recover" entry that
  //     the developer and the channel partner both see.
  const flaggedRecords = [];
  try {
    const records = await CommissionRecord.find({ sale: sale._id });
    for (const rec of records) {
      const result = applySaleCancellationToCommissionRecord(rec, { actorId });
      if (result === 'unchanged') continue;
      await rec.save();
      if (result === 'cancelled') outcome.recordsCancelled += 1;
      if (result === 'flagged') {
        outcome.recordsFlagged += 1;
        flaggedRecords.push(rec);
      }
    }
  } catch (err) {
    console.warn(`${logTag} CommissionRecord cleanup failed (non-fatal):`, err.message);
  }

  // (b2) One "to recover" entry per record with paid commission.
  if (CommissionRecovery) {
    for (const rec of flaggedRecords) {
      const created = await listPaidCommissionToRecover(
        { record: rec, sale, reason, cause: 'booking_cancelled', actorId, actorOrgId, logTag },
        { ChannelPartner, CommissionRecovery, Lead, Prospect, notifyUsersWithPermission }
      );
      if (created) outcome.recoveriesCreated += 1;
    }
  }

  // (c) Notify every channel partner on the booking that the deal was cancelled.
  try {
    const seenOrgs = new Set();
    for (const partner of cpPartners) {
      const cpRecordId = partner?.channelPartner;
      const cpShadow = cpRecordId
        ? await ChannelPartner.findById(cpRecordId).select('channelPartnerOrg firmName').lean()
        : null;
      const cpOrgId = cpShadow?.channelPartnerOrg;
      if (!cpOrgId || seenOrgs.has(String(cpOrgId))) continue;
      seenOrgs.add(String(cpOrgId));
      const agentUserId = partner.agentUser;
      const baseProps = buildSaleCancelledNotification({ sale, cpOrgId, reason, actorId });
      if (agentUserId) {
        await createNotification({ ...baseProps, recipient: agentUserId });
      }
      await notifyUsersWithPermission({
        organizationId: cpOrgId,
        permission: 'cp_commission_invoices:manage',
        excludeUserIds: agentUserId ? [agentUserId] : [],
        ...baseProps,
      });
      outcome.notified = true;
    }
  } catch (err) {
    console.warn(`${logTag} sale_cancelled notify failed (non-fatal):`, err.message);
  }

  return outcome;
};
