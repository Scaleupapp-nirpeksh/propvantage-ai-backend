// File: services/commissionInvoiceService.js
// Description: SP5+ — business logic for CommissionInvoice.
//   • Validates cross-org refs at every transition.
//   • CP Agent narrowing (same shape as services/prospectService.js).
//   • Fires the 5 commission_invoice_* notifications at the right moments.
//
//   Two read scopes, four mutating verbs:
//     CP side : createDraft, update, submit, cancel
//     Dev side: decide (approve/reject), recordPayment
//     Both    : list, get
//
//   What goes out is shaped per side in utils/commissionInvoiceView.js:
//     • a channel partner gets the allow-list view (cpInvoiceView) — never the
//       developer's copy of the lead, the booking's other fields, or who on
//       the developer's staff approved or paid
//     • a developer user gets the invoice with the channel partner's bank
//       account number and PAN hidden unless they pay commission
//       (opts.fullPayoutDetails, from canSeeFullPayoutDetails(req))
//
//   All mutations append a history entry for audit.

import mongoose from 'mongoose';
import CommissionInvoice from '../models/commissionInvoiceModel.js';
import Prospect from '../models/prospectModel.js';
import Lead from '../models/leadModel.js';
import Sale from '../models/salesModel.js';
import Partnership from '../models/partnershipModel.js';
import Organization from '../models/organizationModel.js';
import ChannelPartner from '../models/channelPartnerModel.js';
import CommissionRecord from '../models/commissionRecordModel.js';
import User from '../models/userModel.js';
import { createNotification, notifyUsersWithPermission } from './notificationService.js';
import {
  rupees,
  normalisePayment,
  invoicePaymentFigures,
  saveWithFreshInvoiceNumber,
  MONEY_EPSILON,
  roundMoney,
} from '../utils/commissionMoney.js';
import { cpInvoiceView, developerInvoiceView } from '../utils/commissionInvoiceView.js';
import { inr } from '../utils/inr.js';
import {
  findRecordForInvoice,
  assertInvoicePaymentFitsRecord,
  settleInvoicePaymentOnRecord,
} from './commissionPaymentService.js';

// ─── Helpers ───────────────────────────────────────────────────────────

/**
 * Where the developer approves and pays channel partner invoices on the
 * website: Commission → "Invoices" tab (there is no page per invoice).
 */
export const DEVELOPER_COMMISSION_INVOICES_URL = '/channel-partners/commission-records?tab=bills';

/** The "New commission invoice" notification for the developer's approvers. Pure. */
export const buildInvoiceSubmittedNotification = (inv) => ({
  type: 'commission_invoice_submitted',
  title: `New commission invoice ${inv.invoiceNumber}`,
  message: `A channel partner sent an invoice for ${inr(inv.netPayable)} (the amount to pay, after TDS).`,
  actionUrl: DEVELOPER_COMMISSION_INVOICES_URL,
  relatedEntity: { entityType: 'CommissionInvoice', entityId: inv._id, displayLabel: inv.invoiceNumber },
  priority: 'medium',
});

const httpError = (status, message) => {
  const err = new Error(message);
  err.statusCode = status;
  return err;
};

const isCpAgent = (user) =>
  user?.roleRef?.name === 'CP Agent' || user?.roleRef?.slug === 'cp-agent';

const toObjectId = (id) =>
  mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : id;

const appendHistory = (doc, action, user, note = '') => {
  doc.history.push({
    at: new Date(),
    by: user?._id || null,
    byOrg: user?.organization || null,
    action,
    note,
  });
};

// The CP-side user to tell about an invoice: the agent of THIS invoice's
// channel partner on the lead (a booking can be shared between CPs).
async function resolveCpUsers(lead, inv = null) {
  const partners = lead?.channelPartnerAttribution?.partners || [];
  if (inv?.cpOrg && partners.length > 1) {
    const shadows = await ChannelPartner.find({
      _id: { $in: partners.map((p) => p.channelPartner).filter(Boolean) },
      channelPartnerOrg: inv.cpOrg?._id || inv.cpOrg,
    }).select('_id').lean();
    const own = partners.find((p) => shadows.some((s) => String(s._id) === String(p.channelPartner)));
    return { agentUserId: own?.agentUser || null };
  }
  return { agentUserId: partners[0]?.agentUser || null };
}

// Indian financial year (April to March), e.g. May 2026 → '2026-27'.
const financialYearOf = (date) => {
  const d = date ? new Date(date) : new Date();
  const startY = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return `${startY}-${String((startY + 1) % 100).padStart(2, '0')}`;
};

/** Default amount on an automatic draft: this CP's commission record first, then the CP's own expectation. */
export const pickDraftBaseAmount = ({ recordGross, prospectExpected }) =>
  Number(recordGross) || Number(prospectExpected) || 0;

/** Add what is paid and what is outstanding to an invoice going out to a screen. */
export function presentInvoice(inv) {
  if (!inv) return inv;
  const { paid, outstanding, paymentStatus } = invoicePaymentFigures(inv);
  return { ...inv, amountPaid: paid, outstandingAmount: outstanding, paymentStatus };
}

// ─── CP-side scope ─────────────────────────────────────────────────────

/**
 * Returns the Mongo filter that restricts the result-set to invoices the
 * caller's CP org may see, narrowed to assignedAgent for CP Agents.
 */
function cpScopeFilter(user) {
  const filter = { cpOrg: toObjectId(user.organization) };
  // CP Agent narrowing happens on the Prospect.assignedAgent — only invoices
  // whose Prospect.assignedAgent === user._id (resolved at query time below).
  return filter;
}

/**
 * For CP Agents: load the prospect, ensure it's assigned to this agent.
 * Throws 403 otherwise. Owner / Manager get a pass.
 */
async function assertCpAgentAccessToProspect(prospectId, user) {
  if (!isCpAgent(user)) return;
  const p = await Prospect.findById(prospectId).select('assignedAgent organization').lean();
  if (!p) throw httpError(404, 'We could not find that client.');
  if (String(p.organization) !== String(user.organization)) {
    throw httpError(404, 'We could not find that client.');
  }
  if (String(p.assignedAgent) !== String(user._id)) {
    throw httpError(403, 'You can work on invoices only for your own clients.');
  }
}

// ─── Public surface ───────────────────────────────────────────────────

/**
 * CP creates a draft invoice from a (prospect OR lead). We need both refs
 * because:
 *   • Prospect is the CP-side concept (carries assignedAgent for narrowing)
 *   • Lead/Sale are the dev-side concepts (carry the booking)
 *
 * Resolves: lead + sale + partnership from the prospect.
 */
export async function createDraft(input, user) {
  const cpOrgId = toObjectId(user.organization);
  const prospectId = input?.prospectId;
  if (!prospectId || !mongoose.isValidObjectId(prospectId)) {
    throw httpError(400, 'Choose the client this invoice is for.');
  }

  const prospect = await Prospect.findOne({ _id: prospectId, organization: cpOrgId }).lean();
  if (!prospect) throw httpError(404, 'We could not find that client.');
  await assertCpAgentAccessToProspect(prospectId, user);

  if (!prospect.pushedToLead) {
    throw httpError(409, 'This client is not registered with a developer yet, so there is nothing to invoice.');
  }
  if (prospect.developerContext?.type !== 'platform' || !prospect.developerContext?.partnership) {
    throw httpError(409, 'An invoice can be raised here only for a client with a developer on PropVantage.');
  }

  const lead = await Lead.findById(prospect.pushedToLead).select('_id organization status sourceProspect').lean();
  if (!lead) throw httpError(404, 'The developer no longer has this client on their list.');

  // Find the Sale for this Lead. If there's no Sale yet, the dev hasn't
  // booked — invoice generation is premature.
  const sale = await Sale.findOne({ lead: lead._id }).select('_id organization salePrice').lean();
  if (!sale) {
    throw httpError(409, 'This client has no booking yet. An invoice can be raised after the booking.');
  }

  const partnership = await Partnership.findById(prospect.developerContext.partnership)
    .select('_id developerOrg channelPartnerOrg status')
    .lean();
  if (!partnership || partnership.status !== 'active') {
    throw httpError(409, 'Your partnership with this developer is not active.');
  }

  // Block if there's already an open invoice (draft / submitted / approved)
  // for the same (sale, cpOrg) — the unique partial index guards this on the
  // DB side, but a clean 409 is friendlier than E11000.
  const existing = await CommissionInvoice.findOne({
    sale: sale._id,
    cpOrg: cpOrgId,
    status: { $in: ['draft', 'submitted', 'approved'] },
  }).select('_id status').lean();
  if (existing) {
    throw httpError(409, `There is already an invoice for this booking (${existing.status}).`);
  }

  // Default baseAmount from the CP-side commission ledger if present.
  const defaultBase = prospect.commission?.expectedAmount || 0;

  // 2026-05-24 lifecycle-repair (B6): populate the commissionRecord FK so
  // reconciliation can fast-join invoice ↔ CommissionRecord and so the
  // Phase-4 invoice-paid → record-paid cascade has its anchor.
  //
  // The match is (sale, channelPartner-shadow-for-this-cp). We look up the
  // shadow ChannelPartner by (sale.organization, channelPartnerOrg=cpOrgId).
  let commissionRecordId = null;
  try {
    const shadow = await ChannelPartner.findOne({
      organization: sale.organization,
      channelPartnerOrg: cpOrgId,
    }).select('_id').lean();
    if (shadow) {
      const record = await CommissionRecord.findOne({
        sale: sale._id,
        channelPartner: shadow._id,
      }).select('_id').lean();
      if (record) commissionRecordId = record._id;
    }
  } catch (lookupErr) {
    // Non-fatal — the invoice can still be created without the FK.
    // Reconciliation will fall back to matching by (sale, cpOrg).
    console.warn('[createDraft] commissionRecord lookup failed (non-fatal):', lookupErr.message);
  }

  const doc = await CommissionInvoice.create({
    cpOrg: cpOrgId,
    developerOrg: partnership.developerOrg,
    partnership: partnership._id,
    prospect: prospect._id,
    lead: lead._id,
    sale: sale._id,
    commissionRecord: commissionRecordId,
    baseAmount: Number(input.baseAmount) || defaultBase,
    gstPct: input.gstPct ?? 18,
    tdsPct: input.tdsPct ?? 5,
    currency: input.currency || prospect.commissionAgreement?.currency || 'INR',
    cpParty: input.cpParty || {},
    notes: input.notes || '',
    status: 'draft',
    createdBy: user._id,
    history: [{
      at: new Date(),
      by: user._id,
      byOrg: cpOrgId,
      action: 'created',
      note: input.autoGenerated
        ? 'Draft invoice auto-created on 20% trigger.'
        : 'Draft invoice created',
    }],
  });
  return forChannelPartner(doc, user);
}

/**
 * 2026-05-24 lifecycle-repair (Phase 3): auto-create a draft CommissionInvoice
 * when the 20% trigger fires. Invoked by services/commissionInvoiceTriggerService
 * — bypasses the assignedAgent narrowing check because this is a system action,
 * not a CP-user action.
 *
 * Returns the created draft, or returns the existing open invoice if one
 * already exists for (sale, cpOrg). Never throws into the caller's path —
 * the trigger service still fires the notification regardless.
 *
 * The draft's createdBy is set to the prospect's assignedAgent (the CP-side
 * User who owns the prospect). The CP can then edit + submit the draft.
 *
 * @param {object} args
 * @param {ObjectId|string} args.saleId
 * @param {ObjectId|string} args.cpOrgId — the channel-partner Organization
 * @returns {Promise<{invoice: object, created: boolean}>}
 */
export async function autoCreateDraftForSale({ saleId, cpOrgId, agentUserId = null }) {
  const cpOrgObjId = toObjectId(cpOrgId);

  // 1. Resolve sale + lead + partnership, and the CP's own prospect if the
  //    booking came from one. On a booking shared between CPs only one of
  //    them has the source prospect; the others still get their draft.
  const sale = await Sale.findById(saleId).select('_id organization lead salePrice').lean();
  if (!sale) throw httpError(404, 'Sale not found');
  if (!sale.lead) throw httpError(409, 'Sale has no lead reference');

  const lead = await Lead.findById(sale.lead).select('_id sourceProspect channelPartnerAttribution').lean();
  if (!lead) throw httpError(409, 'Lead not found — cannot auto-create invoice');

  const prospect = lead.sourceProspect
    ? await Prospect.findOne({ _id: lead.sourceProspect, organization: cpOrgObjId }).lean()
    : null;

  const partnership = prospect?.developerContext?.type === 'platform' && prospect.developerContext.partnership
    ? await Partnership.findById(prospect.developerContext.partnership)
        .select('_id developerOrg channelPartnerOrg status')
        .lean()
    : await Partnership.findOne({ developerOrg: sale.organization, channelPartnerOrg: cpOrgObjId })
        .select('_id developerOrg channelPartnerOrg status')
        .lean();
  if (!partnership || partnership.status !== 'active') {
    throw httpError(409, 'Your partnership with this developer is not active.');
  }
  if (String(partnership.developerOrg) !== String(sale.organization) ||
      String(partnership.channelPartnerOrg) !== String(cpOrgObjId)) {
    throw httpError(409, 'Partnership does not match this booking');
  }

  // Who the draft belongs to on the CP side: the prospect's agent, else the
  // CP's agent named on the booking, else the firm's first active user.
  let creatorId = prospect?.assignedAgent || agentUserId || null;
  if (!creatorId) {
    const firstUser = await User.findOne({ organization: cpOrgObjId, isActive: true })
      .sort({ createdAt: 1 })
      .select('_id')
      .lean();
    creatorId = firstUser?._id || null;
  }
  if (!creatorId) {
    throw httpError(409, 'No user found in the channel partner organisation to own the invoice');
  }

  // 2. If an open invoice already exists, return it (idempotency for retries).
  const existing = await CommissionInvoice.findOne({
    sale: sale._id,
    cpOrg: cpOrgObjId,
    status: { $in: ['draft', 'submitted', 'approved'] },
  }).lean();
  if (existing) return { invoice: existing, created: false };

  // 3. Resolve the CommissionRecord FK + the default baseAmount.
  let commissionRecordId = null;
  let recordGross = 0;
  try {
    const shadow = await ChannelPartner.findOne({
      organization: sale.organization,
      channelPartnerOrg: cpOrgObjId,
    }).select('_id').lean();
    if (shadow) {
      const record = await CommissionRecord.findOne({
        sale: sale._id,
        channelPartner: shadow._id,
        status: { $ne: 'cancelled' },
      }).select('_id netAmount grossAmount').lean();
      if (record) {
        commissionRecordId = record._id;
        recordGross = Number(record.grossAmount || 0);
      }
    }
  } catch (lookupErr) {
    console.warn('[autoCreateDraftForSale] commissionRecord lookup failed (non-fatal):', lookupErr.message);
  }

  // The developer's commission record for THIS CP (its share of the booking)
  // is the figure both sides see, so it comes first; the CP's own expected
  // amount is the fallback. Zero means the CP must fill it in before sending.
  const defaultBase = pickDraftBaseAmount({
    recordGross,
    prospectExpected: prospect?.commission?.expectedAmount,
  });

  // 4. Create the draft.
  const doc = await CommissionInvoice.create({
    cpOrg: cpOrgObjId,
    developerOrg: partnership.developerOrg,
    partnership: partnership._id,
    prospect: prospect?._id || null,
    lead: lead._id,
    sale: sale._id,
    commissionRecord: commissionRecordId,
    baseAmount: defaultBase,
    gstPct: 18,
    tdsPct: 5,
    currency: prospect?.commissionAgreement?.currency || 'INR',
    cpParty: {},
    notes: '',
    status: 'draft',
    createdBy: creatorId,
    history: [{
      at: new Date(),
      by: creatorId,
      byOrg: cpOrgObjId,
      action: 'created',
      note: 'Draft invoice auto-created on 20% trigger.',
    }],
  });
  return { invoice: doc.toObject(), created: true };
}

/**
 * CP updates a draft invoice's editable fields.
 */
export async function update(invoiceId, patch, user) {
  const inv = await CommissionInvoice.findById(invoiceId);
  if (!inv) throw httpError(404, 'We could not find that invoice.');
  if (String(inv.cpOrg) !== String(user.organization)) {
    throw httpError(404, 'We could not find that invoice.');
  }
  if (inv.status !== 'draft' && inv.status !== 'rejected') {
    throw httpError(409, `This invoice is ${inv.status} and can no longer be changed.`);
  }
  if (inv.prospect) await assertCpAgentAccessToProspect(inv.prospect, user);

  const editable = ['baseAmount', 'gstPct', 'tdsPct', 'currency', 'cpParty', 'notes'];
  let dirty = false;
  for (const key of editable) {
    if (patch[key] !== undefined) {
      inv[key] = patch[key];
      dirty = true;
    }
  }
  // Re-rejected → bump back to draft so the CP can re-submit.
  if (inv.status === 'rejected') {
    inv.status = 'draft';
    inv.decisionNote = '';
    inv.decidedAt = null;
    inv.decidedBy = null;
  }
  if (dirty) appendHistory(inv, 'edited', user);
  await inv.save();
  return forChannelPartner(inv, user);
}

/**
 * CP submits the draft. Allocates the invoice number, fires the
 * `commission_invoice_submitted` notification to the developer side.
 */
export async function submit(invoiceId, user) {
  const inv = await CommissionInvoice.findById(invoiceId);
  if (!inv) throw httpError(404, 'We could not find that invoice.');
  if (String(inv.cpOrg) !== String(user.organization)) {
    throw httpError(404, 'We could not find that invoice.');
  }
  if (inv.status !== 'draft') {
    throw httpError(409, `Only a draft invoice can be sent. This one is ${inv.status}.`);
  }
  if (inv.prospect) await assertCpAgentAccessToProspect(inv.prospect, user);
  if (!(inv.baseAmount > 0)) {
    throw httpError(400, 'Enter the commission amount before sending the invoice.');
  }

  inv.status = 'submitted';
  inv.submittedAt = new Date();
  inv.submittedBy = user._id;
  appendHistory(inv, 'submitted', user);

  // Allocate the per-(developer, financial year) number on first submission.
  // If another invoice took the same number at the same moment, the unique
  // index refuses the save and we take the next number.
  if (inv.invoiceNumber) {
    await inv.save();
  } else {
    await saveWithFreshInvoiceNumber({
      allocate: () => CommissionInvoice.allocateInvoiceNumber(
        inv.developerOrg, inv.financialYear || financialYearOf(inv.createdAt), inv.invoicePrefix
      ),
      save: async (number) => {
        inv.invoiceNumber = number;
        if (!inv.financialYear) inv.financialYear = financialYearOf(inv.createdAt);
        return inv.save();
      },
    });
  }

  // Notify the developer-side users (commissions:approve OR commission_invoices:approve).
  try {
    await notifyUsersWithPermission({
      organizationId: inv.developerOrg,
      permission: 'commission_invoices:approve',
      ...buildInvoiceSubmittedNotification(inv),
      actor: user._id,
    });
  } catch (err) {
    console.warn('[commissionInvoice.submit] notify failed (non-fatal):', err.message);
  }

  return forChannelPartner(inv, user);
}

/**
 * CP cancels a draft or submitted invoice.
 */
export async function cancel(invoiceId, user) {
  const inv = await CommissionInvoice.findById(invoiceId);
  if (!inv) throw httpError(404, 'We could not find that invoice.');
  if (String(inv.cpOrg) !== String(user.organization)) {
    throw httpError(404, 'We could not find that invoice.');
  }
  if (!['draft', 'submitted'].includes(inv.status)) {
    throw httpError(409, `This invoice is ${inv.status} and can no longer be cancelled.`);
  }
  if (inv.prospect) await assertCpAgentAccessToProspect(inv.prospect, user);

  inv.status = 'cancelled';
  appendHistory(inv, 'cancelled', user);
  await inv.save();
  return forChannelPartner(inv, user);
}

/**
 * Developer approves or rejects a submitted invoice.
 *   action: 'approve' | 'reject'
 */
export async function decide(invoiceId, action, decisionNote, user, opts = {}) {
  if (!['approve', 'reject'].includes(action)) {
    throw httpError(400, 'Choose to approve or reject the invoice.');
  }
  const inv = await CommissionInvoice.findById(invoiceId);
  if (!inv) throw httpError(404, 'We could not find that invoice.');
  if (String(inv.developerOrg) !== String(user.organization)) {
    throw httpError(404, 'We could not find that invoice.');
  }
  if (inv.status !== 'submitted') {
    throw httpError(409, `Only an invoice waiting for approval can be approved or rejected. This one is ${inv.status}.`);
  }
  if (action === 'reject' && !String(decisionNote || '').trim()) {
    throw httpError(400, 'Give a reason for rejecting the invoice.');
  }

  inv.status = action === 'approve' ? 'approved' : 'rejected';
  inv.decidedAt = new Date();
  inv.decidedBy = user._id;
  inv.decisionNote = String(decisionNote || '').trim();
  appendHistory(inv, action === 'approve' ? 'approved' : 'rejected', user, inv.decisionNote);
  await inv.save();

  // Notify the submitting CP user (and CP Manager/Owner as broadcast).
  try {
    const lead = await Lead.findById(inv.lead).select('channelPartnerAttribution').lean();
    const { agentUserId } = await resolveCpUsers(lead, inv);
    const baseProps = {
      organization: inv.cpOrg,
      type: action === 'approve' ? 'commission_invoice_approved' : 'commission_invoice_rejected',
      title: `Invoice ${inv.invoiceNumber} ${action === 'approve' ? 'approved' : 'rejected'}`,
      message: action === 'approve'
        ? `Your invoice for ${inr(inv.netPayable)} was approved.`
        : `Your invoice was rejected: ${inv.decisionNote || 'no reason given'}.`,
      actionUrl: inv.prospect ? `/partner/prospects/${inv.prospect}` : '/partner/commission',
      relatedEntity: { entityType: 'CommissionInvoice', entityId: inv._id, displayLabel: inv.invoiceNumber },
      priority: action === 'reject' ? 'high' : 'medium',
      actor: user._id,
    };
    if (agentUserId) {
      await createNotification({ ...baseProps, recipient: agentUserId });
    }
    await notifyUsersWithPermission({
      organizationId: inv.cpOrg,
      permission: 'cp_commission_invoices:manage',
      excludeUserIds: agentUserId ? [agentUserId] : [],
      ...baseProps,
    });
  } catch (err) {
    console.warn('[commissionInvoice.decide] notify failed (non-fatal):', err.message);
  }

  return developerInvoiceView(presentInvoice(inv.toObject()), { full: opts?.fullPayoutDetails === true });
}

/**
 * Developer records a payment against an approved invoice.
 *
 * Needs: amount, payment date, mode, and the bank reference (UTR / cheque
 * number). For screens that do not send them yet, a missing amount means "all
 * that is outstanding", a missing date means today and a missing mode means
 * bank transfer; the reference is always required.
 *
 * Part payment: the invoice stays 'approved' with paymentStatus 'partly_paid'
 * until nothing is outstanding, then it becomes 'paid'. Paying more than is
 * outstanding is refused. Each payment settles exactly what this invoice
 * covers on the commission record and on the channel partner's ledger.
 */
export async function recordPayment(invoiceId, paymentData, user, opts = {}) {
  const inv = await CommissionInvoice.findById(invoiceId);
  if (!inv) throw httpError(404, 'We could not find that invoice.');
  if (String(inv.developerOrg) !== String(user.organization)) {
    throw httpError(404, 'We could not find that invoice.');
  }
  if (inv.status === 'paid') {
    throw httpError(409, 'This invoice is already paid in full.');
  }
  if (inv.status !== 'approved') {
    throw httpError(409, `A payment can be recorded only on an approved invoice. This one is ${inv.status}.`);
  }

  const before = invoicePaymentFigures(inv);
  const payment = normalisePayment(paymentData, { outstanding: before.outstanding, defaultMethod: 'bank_transfer' });
  if ((inv.payments || []).some((p) => String(p.reference || '').trim() === payment.reference)) {
    throw httpError(409, 'A payment with this reference is already recorded on this invoice.');
  }

  const amountPaid = roundMoney(before.paid + payment.amount);
  const paidInFull = before.total - amountPaid <= MONEY_EPSILON;

  // Never pay more commission than is still unpaid on the commission record
  // (part of it may have been paid directly, without an invoice).
  const record = await findRecordForInvoice(inv);
  assertInvoicePaymentFitsRecord(record, inv, amountPaid);

  // Save only if nobody recorded another payment in between: the update
  // matches only while the invoice still has the number of payments we read.
  const paymentsSeen = (inv.payments || []).length;
  const updated = await CommissionInvoice.findOneAndUpdate(
    { _id: inv._id, status: 'approved', [`payments.${paymentsSeen}`]: { $exists: false } },
    {
      $set: {
        amountPaid,
        paymentStatus: paidInFull ? 'paid' : 'partly_paid',
        paidAt: payment.paidAt,
        paidBy: user._id,
        paymentReference: payment.reference,
        paymentMethod: payment.method,
        ...(paidInFull ? { status: 'paid' } : {}),
      },
      $push: {
        payments: {
          amount: payment.amount,
          paidAt: payment.paidAt,
          method: payment.method,
          reference: payment.reference,
          note: payment.note,
          recordedBy: user._id,
          recordedAt: new Date(),
        },
        history: {
          at: new Date(),
          by: user._id,
          byOrg: user.organization || null,
          action: paidInFull ? 'paid' : 'part_paid',
          note: `${rupees(payment.amount)} paid, ref ${payment.reference}` +
            (paidInFull ? '' : `; ${rupees(before.total - amountPaid)} outstanding`),
        },
      },
    },
    { new: true }
  );
  if (!updated) {
    throw httpError(409, 'This invoice was changed by someone else just now. Open it again and retry.');
  }

  // Settle exactly what this invoice covers on the commission record and the
  // channel partner's ledger (services/commissionPaymentService.js).
  await settleInvoicePaymentOnRecord(updated, payment, user);

  // Notify CP.
  try {
    const lead = await Lead.findById(updated.lead).select('channelPartnerAttribution').lean();
    const { agentUserId } = await resolveCpUsers(lead, updated);
    const outstanding = roundMoney(before.total - amountPaid);
    const baseProps = {
      organization: updated.cpOrg,
      type: 'commission_invoice_paid',
      title: paidInFull ? `Invoice ${updated.invoiceNumber} paid` : `Part payment on invoice ${updated.invoiceNumber}`,
      message: `Developer recorded a payment of ${rupees(payment.amount)} against your invoice. Reference: ${payment.reference}.` +
        (paidInFull ? '' : ` ${rupees(outstanding)} is still outstanding.`),
      actionUrl: updated.prospect ? `/partner/prospects/${updated.prospect}` : '/partner/commission',
      relatedEntity: { entityType: 'CommissionInvoice', entityId: updated._id, displayLabel: updated.invoiceNumber },
      priority: 'high',
      actor: user._id,
    };
    if (agentUserId) {
      await createNotification({ ...baseProps, recipient: agentUserId });
    }
    await notifyUsersWithPermission({
      organizationId: updated.cpOrg,
      permission: 'cp_commission_invoices:manage',
      excludeUserIds: agentUserId ? [agentUserId] : [],
      ...baseProps,
    });
  } catch (err) {
    console.warn('[commissionInvoice.recordPayment] notify failed (non-fatal):', err.message);
  }

  return developerInvoiceView(presentInvoice(updated.toObject()), { full: opts?.fullPayoutDetails === true });
}

// ─── Reads ────────────────────────────────────────────────────────────

// What a developer user is sent.
const POPULATE_DETAIL = [
  { path: 'partnership', select: 'developerOrg channelPartnerOrg status' },
  { path: 'developerOrg', select: 'name type city' },
  { path: 'cpOrg', select: 'name type city' },
  { path: 'prospect', select: 'firstName lastName phone email assignedAgent' },
  { path: 'lead', select: 'firstName lastName phone email status project' },
  { path: 'sale', select: 'salePrice bookingDate' },
  { path: 'createdBy', select: 'firstName lastName' },
  { path: 'submittedBy', select: 'firstName lastName' },
  { path: 'decidedBy', select: 'firstName lastName' },
  { path: 'paidBy', select: 'firstName lastName' },
  // The developer's figure for this commission and where its rate came from,
  // so both sides are shown the same number. Amounts and rate only.
  { path: 'commissionRecord', select: 'grossAmount tdsAmount netAmount sharePct status rateSource rateUsed' },
];

// What is loaded for a channel partner. Only what cpInvoiceView needs: the
// developer's lead gives the client's name and phone and nothing else, the
// booking gives its date, price, project name and unit number, and nobody
// from the developer's staff is loaded at all.
const POPULATE_FOR_CP = [
  { path: 'developerOrg', select: 'name type city' },
  { path: 'cpOrg', select: 'name type city' },
  { path: 'prospect', select: 'firstName lastName phone email assignedAgent commissionAgreement.type' },
  { path: 'lead', select: 'firstName lastName phone' },
  {
    path: 'sale',
    select: 'salePrice bookingDate project unit',
    populate: [
      { path: 'project', select: 'name' },
      { path: 'unit', select: 'unitNumber' },
    ],
  },
  { path: 'createdBy', select: 'firstName lastName' },
  { path: 'submittedBy', select: 'firstName lastName' },
  { path: 'commissionRecord', select: 'grossAmount tdsAmount netAmount sharePct status rateSource rateUsed payouts createdAt' },
];

/**
 * The invoice a channel partner is sent back after it creates or changes one:
 * read again through the same allow-list as every other read. If that read
 * fails the change is still saved, so the document itself goes through the
 * allow-list instead.
 */
async function forChannelPartner(doc, user) {
  try {
    return await get(doc._id, user);
  } catch (err) {
    console.warn('[commissionInvoice] re-read after save failed (non-fatal):', err.message);
    return cpInvoiceView(presentInvoice(doc.toObject()));
  }
}

/**
 * List invoices. Scoping decided by caller's org type:
 *   - CP org → invoices where cpOrg === user.organization
 *   - Dev org → invoices where developerOrg === user.organization
 * CP Agents are narrowed to their own prospects' invoices.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.fullPayoutDetails] developer side: the reader pays
 *   commission, so the bank account number and PAN go out in full
 */
export async function list(query, user, opts = {}) {
  const userOrgId = toObjectId(user.organization);
  const org = await Organization.findById(userOrgId).select('type').lean();
  if (!org) throw httpError(404, "We could not find your firm's profile.");

  const isCpSide = org.type === 'channel_partner';
  const filter = isCpSide
    ? { cpOrg: userOrgId }
    : { developerOrg: userOrgId };

  if (query?.status) {
    filter.status = Array.isArray(query.status) ? { $in: query.status } : query.status;
  }
  if (query?.leadId && mongoose.isValidObjectId(query.leadId)) {
    filter.lead = toObjectId(query.leadId);
  }
  if (query?.prospectId && mongoose.isValidObjectId(query.prospectId)) {
    filter.prospect = toObjectId(query.prospectId);
  }

  // CP Agent narrowing — restrict to invoices whose prospect.assignedAgent === self.
  if (isCpSide && isCpAgent(user)) {
    const myProspectIds = await Prospect.find({
      organization: userOrgId,
      assignedAgent: user._id,
    }).select('_id').lean();
    filter.prospect = { $in: myProspectIds.map((p) => p._id) };
  }

  const docs = await CommissionInvoice.find(filter)
    .populate(isCpSide ? POPULATE_FOR_CP : POPULATE_DETAIL)
    .sort({ createdAt: -1 })
    .limit(Number(query?.limit) || 100)
    .lean();
  return isCpSide
    ? docs.map((doc) => cpInvoiceView(presentInvoice(doc)))
    : docs.map((doc) => developerInvoiceView(presentInvoice(doc), { full: opts?.fullPayoutDetails === true }));
}

/**
 * One invoice, for the side the caller is on.
 * @param {object} [opts] see list()
 */
export async function get(invoiceId, user, opts = {}) {
  // Which side is asking decides what is loaded, so read the two parties first.
  const parties = await CommissionInvoice.findById(invoiceId).select('cpOrg developerOrg').lean();
  if (!parties) throw httpError(404, 'We could not find that invoice.');
  const userOrgId = String(user.organization);
  const isCp = String(parties.cpOrg) === userOrgId;
  const isDev = String(parties.developerOrg) === userOrgId;
  if (!isCp && !isDev) throw httpError(404, 'We could not find that invoice.');

  const inv = await CommissionInvoice.findById(invoiceId)
    .populate(isCp ? POPULATE_FOR_CP : POPULATE_DETAIL)
    .lean();
  if (!inv) throw httpError(404, 'We could not find that invoice.');
  if (isCp) {
    if (isCpAgent(user) && inv.prospect) {
      if (String(inv.prospect.assignedAgent) !== String(user._id)) {
        throw httpError(404, 'We could not find that invoice.');
      }
    }
    return cpInvoiceView(presentInvoice(inv));
  }
  return developerInvoiceView(presentInvoice(inv), { full: opts?.fullPayoutDetails === true });
}

export default {
  createDraft, autoCreateDraftForSale, update, submit, cancel, decide, recordPayment, list, get,
};
