// File: services/mobileHome/queries.js
// Description: Every database read the phone's home makes. Lean, small limits,
//   only the fields the home shows. Each one is limited the same way the
//   matching list endpoint limits it for this person (organisation, the
//   projects they may see, and own / team / everyone). The section builders in
//   ./sections.js receive these functions, so they can be tested with fakes.

import mongoose from 'mongoose';
import Lead from '../../models/leadModel.js';
import Sale from '../../models/salesModel.js';
import Installment from '../../models/installmentModel.js';
import PaymentTransaction from '../../models/paymentTransactionModel.js';
import ApprovalRequest from '../../models/approvalRequestModel.js';
import Task from '../../models/taskModel.js';
import CommissionInvoice from '../../models/commissionInvoiceModel.js';
import ConstructionMilestone from '../../models/constructionMilestoneModel.js';
import Prospect from '../../models/prospectModel.js';
import CommissionRecovery from '../../models/commissionRecoveryModel.js';
import { PERMISSIONS } from '../../config/permissions.js';
import { projectScope } from './access.js';

const toObjectId = (id) => (id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(String(id)));

// Leads that are finished with, or still waiting in the registrations queue.
const CLOSED_LEAD_STATUSES = ['Booked', 'Lost', 'pending'];

const LEAD_FIELDS =
  'firstName lastName phone status createdAt doNotCall assignedTo project ' +
  'followUpSchedule.nextFollowUpDate followUpSchedule.followUpType followUpSchedule.notes ' +
  'requirements.unitType budget.min budget.max ' +
  'engagementMetrics.totalInteractions engagementMetrics.lastInteractionDate';

const orgAndProjects = (viewer) => ({ organization: toObjectId(viewer.organizationId), ...projectScope(viewer) });

// ─── Leads ────────────────────────────────────────────────────────────────────

// Follow-ups due by the end of today on the person's own leads. A lead spoken
// to after its follow-up time counts as done (the website's Today page rule).
export const followUpsDue = (viewer, { endOfToday, limit = 12 }) =>
  Lead.find({
    ...orgAndProjects(viewer),
    assignedTo: toObjectId(viewer.userId),
    status: { $nin: CLOSED_LEAD_STATUSES },
    'followUpSchedule.nextFollowUpDate': { $ne: null, $lte: endOfToday },
    $or: [
      { 'engagementMetrics.lastInteractionDate': null },
      { $expr: { $lt: ['$engagementMetrics.lastInteractionDate', '$followUpSchedule.nextFollowUpDate'] } },
    ],
  })
    .select(LEAD_FIELDS)
    .sort({ 'followUpSchedule.nextFollowUpDate': 1 })
    .limit(limit)
    .lean();

// Leads in New that nobody has contacted yet: the person's own, and — for
// someone who gives leads out — also the ones not yet given to anyone.
export const newLeads = (viewer, { limit = 8 }) => {
  const mine = { assignedTo: toObjectId(viewer.userId) };
  const seesUnassigned = viewer.can(PERMISSIONS.LEADS.ASSIGN) && !viewer.ownLeadsOnly;
  const owner = seesUnassigned ? { $or: [mine, { assignedTo: null }] } : mine;
  return Lead.find({
    ...orgAndProjects(viewer),
    status: 'New',
    'engagementMetrics.lastInteractionDate': null,
    'engagementMetrics.totalInteractions': { $not: { $gt: 0 } },
    ...owner,
  })
    .select(LEAD_FIELDS)
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
};

// Site visits planned for today. `own` keeps it to the person's own leads.
export const siteVisitsToday = (viewer, { startOfToday, endOfToday, own }) =>
  Lead.countDocuments({
    ...orgAndProjects(viewer),
    ...(own ? { assignedTo: toObjectId(viewer.userId) } : {}),
    status: { $nin: CLOSED_LEAD_STATUSES },
    'followUpSchedule.followUpType': 'site_visit',
    'followUpSchedule.nextFollowUpDate': { $gte: startOfToday, $lte: endOfToday },
  });

// Channel partner client registrations waiting for the developer's decision —
// the queue behind GET /api/leads/registrations. Longest wait first.
export const registrationsWaiting = (viewer, { limit = 5 }) =>
  Lead.find({
    ...orgAndProjects(viewer),
    status: 'pending',
    sourceProspect: { $ne: null },
  })
    .select('firstName lastName project createdAt channelPartnerAttribution.partners.channelPartner')
    .populate('project', 'name')
    .populate('channelPartnerAttribution.partners.channelPartner', 'firmName')
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean();

// ─── Bookings ─────────────────────────────────────────────────────────────────

export const bookingsCount = (viewer, { from, own = false }) =>
  Sale.countDocuments({
    ...orgAndProjects(viewer),
    ...(own ? { salesPerson: toObjectId(viewer.userId) } : {}),
    status: { $ne: 'Cancelled' },
    bookingDate: { $gte: from },
  });

// ─── Payments ─────────────────────────────────────────────────────────────────
// A person with payments:reports sees instalments across the projects they may
// see (as GET /api/payments/reports/overdue does). A person with only
// payments:view sees the instalments on their own bookings.

const paymentScope = async (viewer) => {
  const base = orgAndProjects(viewer);
  if (viewer.can(PERMISSIONS.PAYMENTS.REPORTS)) return base;
  const mySales = await Sale.find({
    ...orgAndProjects(viewer),
    salesPerson: toObjectId(viewer.userId),
    status: { $ne: 'Cancelled' },
  })
    .select('_id')
    .limit(500)
    .lean();
  return { ...base, sale: { $in: mySales.map((s) => s._id) } };
};

// Same conditions as Installment.getDueInstallments / getOverdueInstallments.
const dueTodayMatch = ({ startOfToday, endOfToday }) => ({
  status: { $in: ['due', 'pending'] },
  currentDueDate: { $gte: startOfToday, $lte: endOfToday },
});
const overdueMatch = ({ now }) => ({
  status: 'overdue',
  $or: [
    { gracePeriodEndDate: { $lt: now } },
    { gracePeriodEndDate: { $exists: false }, currentDueDate: { $lt: now } },
  ],
});

const INSTALLMENT_FIELDS = 'sale customer project pendingAmount currentDueDate description installmentNumber';

const installmentRows = async (viewer, match, limit) =>
  Installment.find({ ...(await paymentScope(viewer)), ...match })
    .select(INSTALLMENT_FIELDS)
    .populate('customer', 'firstName lastName phone')
    .populate('project', 'name')
    .sort({ currentDueDate: 1 })
    .limit(limit)
    .lean();

const installmentTotals = async (viewer, match) => {
  const [row] = await Installment.aggregate([
    { $match: { ...(await paymentScope(viewer)), ...match } },
    { $group: { _id: null, amount: { $sum: '$pendingAmount' }, count: { $sum: 1 } } },
  ]);
  return { amount: row?.amount || 0, count: row?.count || 0 };
};

export const installmentsDueToday = (viewer, range, { limit = 60 } = {}) =>
  installmentRows(viewer, dueTodayMatch(range), limit);
export const installmentsOverdue = (viewer, range, { limit = 60 } = {}) =>
  installmentRows(viewer, overdueMatch(range), limit);
export const dueTodayTotals = (viewer, range) => installmentTotals(viewer, dueTodayMatch(range));
export const overdueTotals = (viewer, range) => installmentTotals(viewer, overdueMatch(range));

// Money received today — the same payments GET /api/payments/reports/statistics counts.
export const moneyInToday = async (viewer, { startOfToday }) => {
  const [row] = await PaymentTransaction.aggregate([
    {
      $match: {
        ...orgAndProjects(viewer),
        status: { $in: ['completed', 'cleared'] },
        paymentDate: { $gte: startOfToday },
      },
    },
    { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } },
  ]);
  return { amount: row?.amount || 0, count: row?.count || 0 };
};

// ─── Approvals ────────────────────────────────────────────────────────────────

// Pending requests still waiting for THIS person's answer. (GET
// /api/approvals/pending also lists requests the person has already answered;
// those are left out here, as the website's Today page does.)
export const approvalsWaiting = (viewer, { limit = 8 }) =>
  ApprovalRequest.find({
    organization: toObjectId(viewer.organizationId),
    status: 'pending',
    approverActions: { $elemMatch: { approver: toObjectId(viewer.userId), action: 'pending' } },
  })
    .select('approvalType title requestData requestedBy project priority createdAt slaDeadline')
    .populate('requestedBy', 'firstName lastName')
    .populate('project', 'name')
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean();

// ─── Tasks ────────────────────────────────────────────────────────────────────

// The person's own open tasks due today or earlier (GET /api/tasks/my).
export const myTasksDue = (viewer, { endOfToday, limit = 8 }) =>
  Task.find({
    organization: toObjectId(viewer.organizationId),
    assignedTo: toObjectId(viewer.userId),
    dueDate: { $ne: null, $lte: endOfToday },
    status: { $nin: ['Completed', 'Cancelled'] },
  })
    .select('title status priority category dueDate')
    .sort({ dueDate: 1 })
    .limit(limit)
    .lean();

// ─── Commission (developer side) ──────────────────────────────────────────────

// Approved channel partner invoices not yet paid in full (GET /api/commission-invoices?status=approved).
export const commissionInvoicesToPay = (viewer, { limit = 5 }) =>
  CommissionInvoice.find({
    developerOrg: toObjectId(viewer.organizationId),
    status: 'approved',
  })
    .select('invoiceNumber netPayable amountPaid cpParty.legalName decidedAt')
    .sort({ decidedAt: 1 })
    .limit(limit)
    .lean();

// ─── Construction ─────────────────────────────────────────────────────────────

// Same conditions as ConstructionMilestone.getOverdueMilestones, kept to the
// projects the person may see.
export const lateMilestones = (viewer, { now, limit = 5 }) =>
  ConstructionMilestone.find({
    ...orgAndProjects(viewer),
    status: { $nin: ['Completed', 'Cancelled'] },
    plannedEndDate: { $lt: now },
  })
    .select('name project plannedEndDate status')
    .populate('project', 'name')
    .sort({ plannedEndDate: 1 })
    .limit(limit)
    .lean();

// ─── Channel partner side ─────────────────────────────────────────────────────
// Same rule as services/prospectService.js: the firm's clients, and for a
// CP Agent only their own.

const clientScope = (viewer) => ({
  organization: toObjectId(viewer.organizationId),
  ...(viewer.isCpAgent ? { assignedAgent: toObjectId(viewer.userId) } : {}),
});

export const clientFollowUpsDue = (viewer, { endOfToday, limit = 12 }) =>
  Prospect.find({
    ...clientScope(viewer),
    status: { $nin: ['Booked', 'Lost', 'Unqualified'] },
    'followUp.nextDate': { $ne: null, $lte: endOfToday },
  })
    .select('firstName lastName phone status followUp')
    .sort({ 'followUp.nextDate': 1 })
    .limit(limit)
    .lean();

// Brokerage is counted in rupees only; an agreement in another currency is left out.
const RUPEE_BROKERAGE = { 'commissionAgreement.currency': { $in: [null, 'INR'] } };
const BROKERAGE_OPEN = { 'commission.expectedAmount': { $gt: 0 }, 'commission.status': { $in: ['pending', 'partially_paid'] } };

/**
 * "Due to you" is brokerage EARNED on a booking that still stands and NOT YET PAID —
 * whether or not an invoice has been sent (the Brokerage page's "Invoiced, not paid" is
 * the part already invoiced). Left out, because nothing more is due on them:
 *   - clients no longer at Booked;
 *   - clients whose booking the developer cancelled (every developer booking for the
 *     client is cancelled);
 *   - clients with brokerage being taken back (a "to return" entry, made when a paid
 *     booking falls through or the firm is removed from it).
 * Brokerage written off or already paid is not open, so it is left out as well.
 */
async function brokerageNotDueIds(viewer) {
  const scope = clientScope(viewer);
  const [recovering, pushed] = await Promise.all([
    CommissionRecovery.distinct('prospect', { cpOrg: scope.organization, prospect: { $ne: null } }),
    Prospect.find({ ...scope, status: 'Booked', pushedToLead: { $ne: null }, ...BROKERAGE_OPEN }).select('pushedToLead').lean(),
  ]);
  const leads = pushed.map((p) => p.pushedToLead);
  const cancelled = new Set();
  if (leads.length) {
    const sales = await Sale.find({ lead: { $in: leads } }).select('lead status').lean();
    const byLead = new Map();
    for (const s of sales) { const k = String(s.lead); byLead.set(k, [...(byLead.get(k) || []), s.status]); }
    for (const [lead, statuses] of byLead) if (statuses.every((st) => st === 'Cancelled')) cancelled.add(lead);
  }
  return [...recovering, ...pushed.filter((p) => cancelled.has(String(p.pushedToLead))).map((p) => p._id)];
}

const brokerageDueMatch = async (viewer) => ({
  ...clientScope(viewer), ...RUPEE_BROKERAGE, ...BROKERAGE_OPEN, status: 'Booked', _id: { $nin: await brokerageNotDueIds(viewer) },
});

export const clientsWithBrokerageDue = async (viewer, { limit = 8 }) =>
  Prospect.find(await brokerageDueMatch(viewer))
    .select('firstName lastName booking.bookedAt booking.unitInfo commission.expectedAmount commission.payments.amount')
    .sort({ 'booking.bookedAt': 1 })
    .limit(limit)
    .lean();

export const brokerageTotals = async (viewer, { startOfYear }) => {
  const paidSum = (input) => ({ $sum: { $map: { input, as: 'p', in: '$$p.amount' } } });
  const payments = { $ifNull: ['$commission.payments', []] };
  const dueIds = (await Prospect.find(await brokerageDueMatch(viewer)).select('_id').lean()).map((p) => p._id);
  const [row] = await Prospect.aggregate([
    { $match: { ...clientScope(viewer), ...RUPEE_BROKERAGE } },
    {
      $project: {
        open: { $in: ['$_id', dueIds] },
        expected: { $ifNull: ['$commission.expectedAmount', 0] },
        paid: paidSum(payments),
        paidThisYear: paidSum({
          $filter: { input: payments, as: 'p', cond: { $gte: ['$$p.receivedAt', startOfYear] } },
        }),
      },
    },
    { $project: { paidThisYear: 1, due: { $cond: ['$open', { $max: [0, { $subtract: ['$expected', '$paid'] }] }, 0] } } },
    {
      $group: {
        _id: null,
        due: { $sum: '$due' },
        dueClients: { $sum: { $cond: [{ $gt: ['$due', 0] }, 1, 0] } },
        paidThisYear: { $sum: '$paidThisYear' },
      },
    },
  ]);
  return { due: row?.due || 0, dueClients: row?.dueClients || 0, paidThisYear: row?.paidThisYear || 0 };
};
