// File: services/commissionInvoiceTriggerService.js
// Description: SP5+ — fires the `commission_invoice_ready` notification
//   when a customer's cumulative paid amount on a Sale crosses the
//   developer org's invoicePolicy.commissionInvoiceTriggerPct threshold
//   (default 0.20).
//
//   Idempotency:
//     • Sets Sale.commissionInvoiceTriggered = { at, paidPct } the first
//       time the threshold is crossed for a (Sale, ChannelPartner) pair.
//     • Subsequent payments do NOT re-fire the notification.
//     • Configurable via Organization.invoicePolicy.commissionInvoiceTriggerPct.
//
//   Called from services/paymentService.js after every successful
//   processPayment. Errors are caught and logged; they never bubble up
//   to fail the actual payment processing.

import mongoose from 'mongoose';
import PaymentPlan from '../models/paymentPlanModel.js';
import Sale from '../models/salesModel.js';
import Installment from '../models/installmentModel.js';
import Lead from '../models/leadModel.js';
import Organization from '../models/organizationModel.js';
import ChannelPartner from '../models/channelPartnerModel.js';
import Partnership from '../models/partnershipModel.js';
import Prospect from '../models/prospectModel.js';
import { createNotification, notifyUsersWithPermission } from './notificationService.js';
import { autoCreateDraftForSale } from './commissionInvoiceService.js';

const DEFAULT_TRIGGER_PCT = 0.20;

/**
 * Compute cumulative paid amount for a Sale from its installments.
 * Returns 0 if no installments / paidAmount fields.
 */
async function cumulativePaidForSale(saleId) {
  const agg = await Installment.aggregate([
    { $match: { sale: new mongoose.Types.ObjectId(String(saleId)) } },
    { $group: { _id: null, paid: { $sum: { $ifNull: ['$paidAmount', 0] } } } },
  ]);
  return agg[0]?.paid || 0;
}

/**
 * Pure: every channel partner attributed on a booking, each once, with its
 * share and the CP's own user (agentUser lives on the lead's attribution; the
 * booking keeps only the partner and the share).
 * The booking's attribution is the authority — it is what commission records
 * are made from and it can be edited after booking; the lead's is the fallback.
 * @returns {Array<{ channelPartner: *, sharePct: number, agentUser: * }>}
 */
export function attributedPartners(sale, lead) {
  const saleAttr = sale?.channelPartnerAttribution;
  const leadPartners = lead?.channelPartnerAttribution?.partners || [];
  const source =
    saleAttr?.viaChannelPartner && (saleAttr.partners || []).some((p) => p.channelPartner)
      ? saleAttr.partners
      : leadPartners;
  const seen = new Set();
  const out = [];
  for (const p of source || []) {
    if (!p?.channelPartner) continue;
    const key = String(p.channelPartner);
    if (seen.has(key)) continue;
    seen.add(key);
    const onLead = leadPartners.find((l) => String(l.channelPartner) === key);
    out.push({
      channelPartner: p.channelPartner,
      sharePct: Number(p.sharePct) || 0,
      agentUser: p.agentUser || onLead?.agentUser || null,
    });
  }
  return out;
}

/** Pure: the "your invoice is ready" notification for one channel partner. */
export function buildInvoiceReadyNotification({ cpOrgId, developerName, triggerPct, draftInvoiceId, saleId, actorUserId }) {
  const pct = Math.round(triggerPct * 100);
  return {
    organization: cpOrgId,
    type: 'commission_invoice_ready',
    title: draftInvoiceId
      ? 'Your commission invoice draft is ready'
      : 'You can now generate your commission invoice',
    message: draftInvoiceId
      ? `Your customer's payments on the booking with ${developerName} have crossed ${pct}%. ` +
        'A draft invoice has been created for your share. Review it and send it when ready.'
      : `Your customer's payments on the booking with ${developerName} have crossed ${pct}%. ` +
        'You can now generate a commission invoice.',
    actionUrl: '/partner/commission',
    relatedEntity: draftInvoiceId
      ? { entityType: 'CommissionInvoice', entityId: draftInvoiceId }
      : { entityType: 'Sale', entityId: saleId },
    priority: 'high',
    actor: actorUserId || undefined,
  };
}

/**
 * Main entry. Called from paymentService.processPayment after the plan
 * has been recalculated. paymentPlanId is what we already have at the
 * call site — we resolve the rest from it.
 *
 * @param {string|ObjectId} paymentPlanId
 * @param {string|ObjectId} actorUserId — recorded as the notification actor
 */
export async function checkAndFireTrigger(paymentPlanId, actorUserId = null) {
  try {
    if (!paymentPlanId) return;

    const plan = await PaymentPlan.findById(paymentPlanId).select('sale').lean();
    if (!plan?.sale) return;

    const sale = await Sale.findById(plan.sale)
      .select('_id organization lead salePrice commissionInvoiceTriggered channelPartnerAttribution')
      .lean();
    if (!sale) return;

    // Already triggered → don't re-fire.
    if (sale.commissionInvoiceTriggered?.at) return;

    // Sale's authoritative price field is `salePrice` (per models/salesModel.js).
    // Earlier code read `totalAmount`/`finalAmount` which don't exist on the
    // schema; that silent-zero made the trigger never fire. Fixed 2026-05-24.
    const total = Number(sale.salePrice ?? 0);
    if (total <= 0) return;

    const paid = await cumulativePaidForSale(sale._id);
    const paidPct = paid / total;

    // Pull the developer org's policy.
    const devOrg = await Organization.findById(sale.organization)
      .select('invoicePolicy type name')
      .lean();
    if (!devOrg || devOrg.type !== 'builder') return;
    const triggerPct = Number(devOrg.invoicePolicy?.commissionInvoiceTriggerPct ?? DEFAULT_TRIGGER_PCT);
    if (paidPct < triggerPct) return;

    // Every channel partner on the booking gets their own draft and
    // notification (a booking can be shared between CPs). If the booking has
    // no CP (direct sale), there is nothing to fire.
    const lead = await Lead.findById(sale.lead)
      .select('_id channelPartnerAttribution sourceProspect organization')
      .lean();
    if (!lead) return;
    const attributed = attributedPartners(sale, lead);
    if (attributed.length === 0) return; // direct sale, no CP

    // Resolve each CP record → the channel-partner organisation. A firm that
    // is not on the platform has no organisation and no one to notify.
    const shadows = await ChannelPartner.find({ _id: { $in: attributed.map((p) => p.channelPartner) } })
      .select('channelPartnerOrg organization firmName')
      .lean();
    const targets = attributed
      .map((p) => {
        const shadow = shadows.find((c) => String(c._id) === String(p.channelPartner));
        return shadow?.channelPartnerOrg
          ? { cpOrgId: shadow.channelPartnerOrg, agentUserId: p.agentUser || null, sharePct: p.sharePct }
          : null;
      })
      .filter(Boolean);
    if (targets.length === 0) return;

    // Atomically mark Sale.commissionInvoiceTriggered so concurrent payment
    // hooks don't both fire. Use findOneAndUpdate to make it race-safe.
    //
    // 2026-05-24 lifecycle-repair (live-test fix): the previous filter used
    // `{ $exists: false }` which never matched on newly-created Sales because
    // the schema defaults commissionInvoiceTriggered.at = null (so the field
    // exists with a null value). MongoDB's null-equality matches both
    // null-valued AND missing fields, so `: null` is the correct race-safe
    // predicate.
    const updated = await Sale.findOneAndUpdate(
      { _id: sale._id, 'commissionInvoiceTriggered.at': null },
      {
        $set: {
          commissionInvoiceTriggered: {
            at: new Date(),
            paidPct: Math.round(paidPct * 1000) / 1000,
            cpOrg: targets[0].cpOrgId,
          },
        },
      },
      { new: true }
    ).select('commissionInvoiceTriggered').lean();
    if (!updated || !updated.commissionInvoiceTriggered?.at) return; // lost race

    const devOrgName = devOrg.name || 'the developer';

    let firstDraftInvoiceId = null;
    let draftsCreated = 0;
    for (const target of targets) {
      const { cpOrgId, agentUserId } = target;
      // Each CP is handled on its own: one failing does not stop the others.
      try {
        // Auto-create the draft CommissionInvoice for this CP, for its share.
        let autoDraftInvoiceId = null;
        try {
          const result = await autoCreateDraftForSale({ saleId: sale._id, cpOrgId, agentUserId });
          autoDraftInvoiceId = result?.invoice?._id || null;
          if (autoDraftInvoiceId) {
            draftsCreated += 1;
            firstDraftInvoiceId = firstDraftInvoiceId || autoDraftInvoiceId;
          }
        } catch (draftErr) {
          console.warn('[commissionInvoiceTrigger] auto-draft failed (non-fatal):', draftErr.message);
        }

        // Notify this CP: its agent (direct) + CP leadership (broadcast minus agent).
        const baseCpProps = buildInvoiceReadyNotification({
          cpOrgId, developerName: devOrgName, triggerPct, draftInvoiceId: autoDraftInvoiceId,
          saleId: sale._id, actorUserId,
        });
        if (agentUserId) {
          await createNotification({ ...baseCpProps, recipient: agentUserId });
        }
        await notifyUsersWithPermission({
          organizationId: cpOrgId,
          permission: 'cp_commission_invoices:manage',
          excludeUserIds: agentUserId ? [agentUserId] : [],
          ...baseCpProps,
        });
      } catch (cpErr) {
        console.warn(`[commissionInvoiceTrigger] channel partner ${cpOrgId} failed (non-fatal):`, cpErr.message);
      }
    }
    const autoDraftInvoiceId = firstDraftInvoiceId;
    const cpOrgId = targets.map((t) => String(t.cpOrgId)).join(',');

    // Notify the developer side (heads-up, lower priority).
    // `commission_invoice_due` was added to the notification enum on
    // 2026-05-24 (Phase 1); the previous try/catch was a workaround for the
    // missing enum value. Generic try/catch retained as a safety net only.
    try {
      await notifyUsersWithPermission({
        organizationId: sale.organization,
        permission: 'commission_invoices:approve',
        type: 'commission_invoice_due',
        title: 'Commission invoice incoming',
        message: `Payments on a CP-attributed sale have crossed ${Math.round(triggerPct * 100)}%; ` +
                 (autoDraftInvoiceId
                   ? `${draftsCreated > 1 ? `${draftsCreated} draft invoices have` : 'a draft invoice has'} been auto-created on the CP side.`
                   : `expect a commission invoice from the channel partner shortly.`),
        actionUrl: `/leads/${lead._id}`,
        relatedEntity: autoDraftInvoiceId
          ? { entityType: 'CommissionInvoice', entityId: autoDraftInvoiceId }
          : { entityType: 'Sale', entityId: sale._id },
        priority: 'low',
        actor: actorUserId || undefined,
      });
    } catch (notifyErr) {
      console.warn('[commissionInvoiceTrigger] dev-side commission_invoice_due notify failed (non-fatal):', notifyErr.message);
    }

    console.log(
      `[commissionInvoiceTrigger] fired for sale=${sale._id} cpOrg=${cpOrgId} paidPct=${(paidPct * 100).toFixed(1)}%`
    );
  } catch (err) {
    // Non-fatal — never block the payment flow on a notification bug.
    console.warn('[commissionInvoiceTrigger] failed (non-fatal):', err.message);
  }
}

export default { checkAndFireTrigger };
