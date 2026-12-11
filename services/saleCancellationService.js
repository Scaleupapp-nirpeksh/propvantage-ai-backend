// File: services/saleCancellationService.js
// Description: What happens AFTER a booking is cancelled, shared by the two ways
// a booking gets cancelled:
//   - straight away          (controllers/salesController.js cancelSale)
//   - once an approver agrees (services/approvalService.js SALE_CANCELLATION)
// Both must leave the buyer and the channel partner's commission in the same state.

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
  invoice.status = 'cancelled';
  invoice.history.push({
    at,
    by: actorId,
    byOrg: actorOrgId,
    action: 'cancelled',
    note: 'Cancelled because the underlying sale was cancelled.',
  });
  return invoice;
};

/**
 * Pure: apply a booking cancellation to one commission record (mutates it).
 * A record with a payout already paid is left as it is and flagged for a
 * person to reconcile; any other record is cancelled.
 * @returns {'flagged'|'cancelled'|'unchanged'}
 */
export const applySaleCancellationToCommissionRecord = (record, { actorId } = {}) => {
  const hasPaid = (record.payouts || []).some((p) => p.status === 'paid');
  if (hasPaid) {
    record.history.push({
      by: actorId,
      action: 'sale_cancelled_paid_payout_warning',
      note: 'Underlying sale was cancelled but a payout was already paid — needs manual reconciliation.',
    });
    return 'flagged';
  }
  if (record.status !== 'cancelled') {
    record.status = 'cancelled';
    record.history.push({
      by: actorId,
      action: 'cancelled',
      note: 'Underlying sale was cancelled.',
    });
    return 'cancelled';
  }
  return 'unchanged';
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
  ] = await Promise.all([
    import('../models/commissionInvoiceModel.js'),
    import('../models/commissionRecordModel.js'),
    import('../models/channelPartnerModel.js'),
    import('./notificationService.js'),
  ]);
  return { CommissionInvoice, CommissionRecord, ChannelPartner, createNotification, notifyUsersWithPermission };
};

/**
 * Commission clean-up for a cancelled booking that came through a channel
 * partner. Does nothing for a direct booking. Best effort: each step is on its
 * own, and a failure is logged and never undoes the cancellation.
 *   (a) cancel the booking's open commission invoices (draft/submitted/approved)
 *   (b) cancel its commission records, unless a payout was already paid
 *   (c) tell the channel partner's side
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
 * @returns {Promise<{ invoicesCancelled: number, recordsCancelled: number, recordsFlagged: number, notified: boolean }>}
 */
export const cleanUpCommissionAfterSaleCancellation = async (
  { sale, wasCpAttributed, cpPartners = [], actorId, actorOrgId, reason, logTag = '[cancelSale]' },
  deps = null
) => {
  const outcome = { invoicesCancelled: 0, recordsCancelled: 0, recordsFlagged: 0, notified: false };
  if (!wasCpAttributed) return outcome;

  const { CommissionInvoice, CommissionRecord, ChannelPartner, createNotification, notifyUsersWithPermission } =
    deps || (await loadDefaultDeps());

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

  // (b) Cancel any CommissionRecord(s) for this sale with no paid payouts.
  //     If any payout is paid, leave the record alone (manual reconciliation
  //     needed) but append a history entry flagging it.
  try {
    const records = await CommissionRecord.find({ sale: sale._id });
    for (const rec of records) {
      const result = applySaleCancellationToCommissionRecord(rec, { actorId });
      await rec.save();
      if (result === 'cancelled') outcome.recordsCancelled += 1;
      if (result === 'flagged') outcome.recordsFlagged += 1;
    }
  } catch (err) {
    console.warn(`${logTag} CommissionRecord cleanup failed (non-fatal):`, err.message);
  }

  // (c) Notify CP side that the deal was cancelled.
  try {
    const cpRecordId = cpPartners[0]?.channelPartner;
    const cpShadow = cpRecordId
      ? await ChannelPartner.findById(cpRecordId).select('channelPartnerOrg firmName').lean()
      : null;
    const cpOrgId = cpShadow?.channelPartnerOrg;
    const agentUserId = cpPartners[0]?.agentUser;
    if (cpOrgId) {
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
