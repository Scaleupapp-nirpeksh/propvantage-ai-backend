// File: services/mobileHome/sections.js
// Description: The parts of the phone's home. Each section is small and works
//   the same way:
//
//     allowed(viewer)        may this person see this part at all? (permissions)
//     load(viewer, ctx)      ask ./queries.js for the rows (ctx.queries, ctx.now)
//                            and turn them into home items
//
//   The `…Item` functions are pure (row in, item out) so the wording can be
//   tested without a database. Items carry two private fields, `_rank` and
//   `_at`, used only to put the most urgent first; they are removed before the
//   response goes out.

import { PERMISSIONS, CP_PERMISSIONS } from '../../config/permissions.js';
import { phoneFor } from './access.js';
import {
  agoWords,
  dayDifferenceIst,
  endOfDayIst,
  fullName,
  joinParts,
  lateWords,
  plural,
  rupeesShort,
  shorten,
  startOfDayIst,
  whenText,
} from './format.js';

const P = PERMISSIONS;
const CP = CP_PERMISSIONS;

const ACTIONS = Object.freeze({
  call: { id: 'call', label: 'Call' },
  whatsapp: { id: 'whatsapp', label: 'WhatsApp' },
  open: { id: 'open', label: 'Open' },
  approve: { id: 'approve', label: 'Approve' },
  reject: { id: 'reject', label: 'Reject' },
  done: { id: 'done', label: 'Done' },
});

// Smaller comes first on the home.
const RANK = Object.freeze({
  approval: 10,
  followUpLate: 20,
  newLead: 25,
  followUpToday: 30,
  registration: 35,
  taskLate: 40,
  taskToday: 45,
  paymentOverdue: 50,
  paymentDue: 55,
  brokerageDue: 58,
  commissionToPay: 60,
  milestoneLate: 70,
});

// The most payment items shown one by one; the totals go in the numbers.
export const MAX_PAYMENT_ITEMS = 8;

const idOf = (value) => String(value?._id || value || '');
const time = (value) => {
  const t = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(t) ? 0 : t;
};
const isPast = (date, now) => dayDifferenceIst(date, now) < 0;

// ─── Leads: follow-ups ────────────────────────────────────────────────────────

const FOLLOW_UP_TITLES = {
  call: (name) => `Call ${name} back`,
  email: (name) => `Email ${name}`,
  text: (name) => `Message ${name}`,
  whatsapp: (name) => `Message ${name}`,
  meeting: (name) => `Meet ${name}`,
  site_visit: (name) => `Site visit with ${name}`,
};
const FOLLOW_UP_PLANS = {
  call: 'You planned to call',
  email: 'You planned to email',
  text: 'You planned to message',
  whatsapp: 'You planned to message',
  meeting: 'You planned to meet',
  site_visit: 'Site visit planned for',
};

// Call and WhatsApp are offered only when there is a number this person may
// see; a lead who asked not to be called is never offered a call.
const contactActions = (phone, { doNotCall = false, whatsapp = true } = {}) => [
  ...(phone && !doNotCall ? [ACTIONS.call] : []),
  ...(phone && whatsapp ? [ACTIONS.whatsapp] : []),
  ACTIONS.open,
];

export const followUpItem = (lead, viewer, now) => {
  const schedule = lead.followUpSchedule || {};
  const due = schedule.nextFollowUpDate;
  const late = isPast(due, now);
  const name = fullName(lead) || 'this lead';
  const title = (FOLLOW_UP_TITLES[schedule.followUpType] || ((n) => `Follow up with ${n}`))(name);
  const plan = `${FOLLOW_UP_PLANS[schedule.followUpType] || 'Follow-up was due'} ${agoWords(due, now)}`;
  const phone = phoneFor(viewer, P.LEADS.VIEW, lead.phone);
  return {
    id: `follow_up:${idOf(lead)}`,
    kind: 'follow_up',
    title,
    subtitle: joinParts(schedule.notes ? shorten(schedule.notes) : plan, lead.doNotCall ? 'Asked not to be called' : null),
    when: whenText(due, now),
    tone: late ? 'warn' : 'neutral',
    phone,
    target: { type: 'lead', id: idOf(lead) },
    actions: contactActions(phone, { doNotCall: lead.doNotCall === true }),
    _rank: late ? RANK.followUpLate : RANK.followUpToday,
    _at: time(due),
  };
};

// The same test as the query, kept here so a row that slips through is dropped.
const followUpStillOpen = (lead) => {
  const due = time(lead.followUpSchedule?.nextFollowUpDate);
  const lastTouch = time(lead.engagementMetrics?.lastInteractionDate);
  return due > 0 && (lastTouch === 0 || lastTouch < due);
};

export const followUpSection = {
  id: 'follow_up',
  allowed: (viewer) => !viewer.isChannelPartner && viewer.can(P.LEADS.VIEW),
  load: async (viewer, { queries, now }) => {
    const leads = await queries.followUpsDue(viewer, { endOfToday: endOfDayIst(now) });
    return leads.filter(followUpStillOpen).map((lead) => followUpItem(lead, viewer, now));
  },
};

// ─── Leads: new and not yet contacted ─────────────────────────────────────────

export const newLeadItem = (lead, viewer, now) => {
  const name = fullName(lead) || 'New lead';
  const phone = phoneFor(viewer, P.LEADS.VIEW, lead.phone);
  const canCall = phone && lead.doNotCall !== true;
  const unassigned = !lead.assignedTo;
  const budget = lead.budget?.max || lead.budget?.min;
  return {
    id: `new_lead:${idOf(lead)}`,
    kind: 'new_lead',
    title: canCall && !unassigned ? `Call ${name}` : `New lead: ${name}`,
    subtitle: joinParts(
      unassigned ? 'Not given to anyone yet' : null,
      lead.requirements?.unitType ? `Looking for ${lead.requirements.unitType}` : null,
      budget > 0 ? `Budget ${rupeesShort(budget)}` : null,
      lead.createdAt ? `Came ${agoWords(lead.createdAt, now)}` : null,
      lead.doNotCall ? 'Asked not to be called' : null,
    ),
    when: null,
    tone: 'neutral',
    phone,
    target: { type: 'lead', id: idOf(lead) },
    actions: contactActions(phone, { doNotCall: lead.doNotCall === true }),
    _rank: RANK.newLead,
    _at: -time(lead.createdAt), // newest first
  };
};

export const newLeadSection = {
  id: 'new_lead',
  // "People who work leads": may see leads and may also add or change them.
  allowed: (viewer) =>
    !viewer.isChannelPartner && viewer.can(P.LEADS.VIEW) && viewer.canAny(P.LEADS.UPDATE, P.LEADS.CREATE),
  load: async (viewer, { queries, now }) => {
    const leads = await queries.newLeads(viewer, {});
    return leads.map((lead) => newLeadItem(lead, viewer, now));
  },
};

// ─── Payments: due today and overdue ──────────────────────────────────────────

// One item per booking, however many of its instalments are waiting.
const groupByBooking = (installments) => {
  const groups = new Map();
  for (const inst of installments) {
    const key = idOf(inst.sale) || idOf(inst);
    const group = groups.get(key) || {
      saleId: key, customer: inst.customer, project: inst.project, total: 0, rows: [], oldest: inst.currentDueDate,
    };
    group.total += Number(inst.pendingAmount) || 0;
    group.rows.push(inst);
    if (time(inst.currentDueDate) < time(group.oldest)) group.oldest = inst.currentDueDate;
    groups.set(key, group);
  }
  return [...groups.values()];
};

export const paymentItem = (group, kind, viewer, now) => {
  const overdue = kind === 'payment_overdue';
  const name = fullName(group.customer) || 'A customer';
  const phone = phoneFor(viewer, P.PAYMENTS.VIEW, group.customer?.phone);
  const count = group.rows.length;
  return {
    id: `${kind}:${group.saleId}`,
    kind,
    title: `${name}: ${rupeesShort(group.total)} ${overdue ? 'overdue' : 'due today'}`,
    subtitle: joinParts(
      group.project?.name,
      count > 1 ? plural(count, 'instalment') : shorten(group.rows[0]?.description, 40),
      overdue ? lateWords(group.oldest, now) : null,
    ),
    when: overdue ? 'Overdue' : 'Today',
    tone: overdue ? 'warn' : 'neutral',
    phone,
    // `id` is the booking: its payment schedule is GET /api/payments/plans/:saleId.
    target: { type: 'payment', id: group.saleId },
    actions: contactActions(phone, { whatsapp: false }),
    _rank: overdue ? RANK.paymentOverdue : RANK.paymentDue,
    _at: -group.total, // biggest first
  };
};

/** At most MAX_PAYMENT_ITEMS between the two kinds, without one crowding out the other. */
export const pickPaymentItems = (overdueItems, dueItems, max = MAX_PAYMENT_ITEMS) => {
  const bySize = (a, b) => a._at - b._at;
  const overdue = [...overdueItems].sort(bySize);
  const due = [...dueItems].sort(bySize);
  const half = Math.ceil(max / 2);
  const overdueTake = Math.min(overdue.length, Math.max(half, max - due.length));
  const dueTake = Math.min(due.length, max - overdueTake);
  return [...overdue.slice(0, overdueTake), ...due.slice(0, dueTake)];
};

export const paymentSection = {
  id: 'payments',
  allowed: (viewer) => !viewer.isChannelPartner && viewer.can(P.PAYMENTS.VIEW),
  load: async (viewer, { queries, now }) => {
    const range = { now, startOfToday: startOfDayIst(now), endOfToday: endOfDayIst(now) };
    const [overdue, due] = await Promise.all([
      queries.installmentsOverdue(viewer, range),
      queries.installmentsDueToday(viewer, range),
    ]);
    return pickPaymentItems(
      groupByBooking(overdue).map((group) => paymentItem(group, 'payment_overdue', viewer, now)),
      groupByBooking(due).map((group) => paymentItem(group, 'payment_due', viewer, now)),
    );
  },
};

// ─── Approvals waiting for this person ────────────────────────────────────────

const positive = (n) => Number(n) > 0;

// The unit number is only in the request's own title ("Discount 5.0% on A-101").
const unitFromTitle = (approval) => {
  if (!['DISCOUNT_APPROVAL', 'PRICE_OVERRIDE'].includes(approval.approvalType)) return null;
  const match = /\son\s+(\S.*)$/.exec(approval.title || '');
  return match ? match[1].trim() : null;
};

const approvalTitle = (approval) => {
  const d = approval.requestData || {};
  const withAmount = (words, amount) => (positive(amount) ? `${words}: ${rupeesShort(amount)}` : words);
  switch (approval.approvalType) {
    case 'DISCOUNT_APPROVAL':
      if (positive(d.discountAmount)) return `Discount: ${rupeesShort(d.discountAmount)}`;
      if (positive(d.discountPercentage)) return `Discount: ${Number(Number(d.discountPercentage).toFixed(1))}%`;
      return 'Discount';
    case 'SALE_CANCELLATION':
      return withAmount('Cancel a booking', d.salePriceAtCancellation);
    case 'PRICE_OVERRIDE': {
      const unit = unitFromTitle(approval);
      return unit ? `Price change: unit ${unit}` : 'Price change';
    }
    case 'REFUND_APPROVAL':
      return withAmount('Refund', d.refundAmount);
    case 'INSTALLMENT_MODIFICATION':
      return 'Change to a payment schedule';
    case 'COMMISSION_PAYOUT':
      return withAmount('Channel partner commission', d.commissionAmount);
    case 'INVOICE_APPROVAL':
      return withAmount('Invoice to send', d.invoiceAmount);
    default:
      return approval.title || 'Request';
  }
};

const approvalSubtitle = (approval) => {
  const d = approval.requestData || {};
  const unit = unitFromTitle(approval);
  const asker = fullName(approval.requestedBy);
  return joinParts(
    unit && approval.approvalType !== 'PRICE_OVERRIDE' ? `Unit ${unit}` : null,
    approval.approvalType === 'PRICE_OVERRIDE' && positive(d.currentPrice) && positive(d.proposedPrice)
      ? `${rupeesShort(d.currentPrice)} to ${rupeesShort(d.proposedPrice)}`
      : null,
    approval.approvalType === 'COMMISSION_PAYOUT' ? d.partnerName : null,
    approval.project?.name,
    asker ? `Asked by ${asker}` : null,
  );
};

export const approvalItem = (approval, viewer, now) => {
  const late = approval.slaDeadline ? isPast(approval.slaDeadline, now) : false;
  return {
    id: `approval:${idOf(approval)}`,
    kind: 'approval',
    title: approvalTitle(approval),
    subtitle: approvalSubtitle(approval),
    when: approval.slaDeadline ? whenText(approval.slaDeadline, now) : null,
    tone: late ? 'warn' : 'neutral',
    phone: null,
    target: { type: 'approval', id: idOf(approval) },
    actions: [
      ...(viewer.can(P.APPROVALS.APPROVE) ? [ACTIONS.approve] : []),
      ...(viewer.can(P.APPROVALS.REJECT) ? [ACTIONS.reject] : []),
      ACTIONS.open,
    ],
    _rank: RANK.approval,
    _at: time(approval.createdAt),
  };
};

export const approvalSection = {
  id: 'approval',
  allowed: (viewer) => !viewer.isChannelPartner && viewer.can(P.APPROVALS.VIEW),
  load: async (viewer, { queries, now }) => {
    const approvals = await queries.approvalsWaiting(viewer, {});
    return approvals.map((approval) => approvalItem(approval, viewer, now));
  },
};

// ─── Tasks ────────────────────────────────────────────────────────────────────

// A task is finished by moving it to Completed (PUT /api/tasks/:id/status). The
// server only allows that from In Progress or Under Review, so a task that has
// not been started is moved to In Progress first. `statusSteps` lists the
// statuses to send, in order.
const STEPS_TO_DONE = {
  Open: ['In Progress', 'Completed'],
  'On Hold': ['In Progress', 'Completed'],
  'In Progress': ['Completed'],
  'Under Review': ['Completed'],
};

export const taskItem = (task, viewer, now) => {
  const late = isPast(task.dueDate, now);
  const steps = STEPS_TO_DONE[task.status];
  const urgent = ['Critical', 'High'].includes(task.priority);
  return {
    id: `task:${idOf(task)}`,
    kind: 'task',
    title: shorten(task.title, 90) || 'Task',
    subtitle: joinParts(urgent ? `${task.priority} priority` : null, task.category, late ? lateWords(task.dueDate, now) : null),
    when: whenText(task.dueDate, now),
    tone: late ? 'warn' : 'neutral',
    phone: null,
    target: { type: 'task', id: idOf(task) },
    actions: [
      ...(viewer.can(P.TASKS.UPDATE) && steps ? [{ ...ACTIONS.done, statusSteps: steps }] : []),
      ACTIONS.open,
    ],
    _rank: late ? RANK.taskLate : RANK.taskToday,
    _at: time(task.dueDate),
  };
};

export const taskSection = {
  id: 'task',
  allowed: (viewer) => !viewer.isChannelPartner && viewer.can(P.TASKS.VIEW),
  load: async (viewer, { queries, now }) => {
    const tasks = await queries.myTasksDue(viewer, { endOfToday: endOfDayIst(now) });
    return tasks.map((task) => taskItem(task, viewer, now));
  },
};

// ─── Channel partner client registrations (developer side) ───────────────────

export const registrationItem = (lead, viewer, now) => {
  const firm = lead.channelPartnerAttribution?.partners?.[0]?.channelPartner?.firmName;
  const name = fullName(lead) || 'a client';
  const waited = -dayDifferenceIst(lead.createdAt, now);
  return {
    id: `registration:${idOf(lead)}`,
    kind: 'registration',
    title: `${firm || 'A channel partner'} registered ${name}`,
    subtitle: joinParts(lead.project?.name, waited > 0 ? `Waiting ${plural(waited, 'day')}` : 'Came today'),
    when: null,
    tone: waited >= 2 ? 'warn' : 'neutral',
    // The client is not this developer's lead until the registration is accepted.
    phone: null,
    target: { type: 'lead', id: idOf(lead) },
    actions: [ACTIONS.approve, ACTIONS.reject, ACTIONS.open],
    _rank: RANK.registration,
    _at: time(lead.createdAt),
  };
};

export const registrationSection = {
  id: 'registration',
  // Seeing the queue needs leads:view; deciding a registration needs leads:update
  // (PATCH /api/leads/:id/registration). Only people who can decide get these.
  allowed: (viewer) => !viewer.isChannelPartner && viewer.canAll(P.LEADS.VIEW, P.LEADS.UPDATE),
  load: async (viewer, { queries, now }) => {
    const leads = await queries.registrationsWaiting(viewer, {});
    return leads.map((lead) => registrationItem(lead, viewer, now));
  },
};

// ─── Commission invoices waiting to be paid (developer side) ─────────────────

export const commissionToPayItem = (invoice, viewer, now) => {
  const paid = Number(invoice.amountPaid) || 0;
  const left = Math.max(0, (Number(invoice.netPayable) || 0) - paid);
  return {
    id: `commission_to_pay:${idOf(invoice)}`,
    kind: 'commission_to_pay',
    title: `Pay ${invoice.cpParty?.legalName || 'channel partner'}: ${rupeesShort(left)}`,
    subtitle: joinParts(
      invoice.invoiceNumber ? `Invoice ${invoice.invoiceNumber}` : null,
      paid > 0 ? `${rupeesShort(paid)} already paid` : null,
      invoice.decidedAt ? `Approved ${agoWords(invoice.decidedAt, now)}` : null,
    ),
    when: null,
    tone: 'neutral',
    phone: null,
    target: { type: 'commission_invoice', id: idOf(invoice) },
    actions: [ACTIONS.open],
    _rank: RANK.commissionToPay,
    _at: time(invoice.decidedAt),
  };
};

export const commissionToPaySection = {
  id: 'commission_to_pay',
  allowed: (viewer) =>
    !viewer.isChannelPartner && viewer.canAll(P.COMMISSION_INVOICES.VIEW, P.COMMISSION_INVOICES.PAY),
  load: async (viewer, { queries, now }) => {
    const invoices = await queries.commissionInvoicesToPay(viewer, {});
    return invoices.map((invoice) => commissionToPayItem(invoice, viewer, now));
  },
};

// ─── Construction milestones running late ─────────────────────────────────────

export const milestoneItem = (milestone, viewer, now) => ({
  id: `milestone_late:${idOf(milestone)}`,
  kind: 'milestone_late',
  title: milestone.project?.name ? `${milestone.project.name}: ${milestone.name}` : milestone.name || 'Milestone',
  subtitle: lateWords(milestone.plannedEndDate, now),
  when: 'Overdue',
  tone: 'warn',
  phone: null,
  target: { type: 'milestone', id: idOf(milestone) },
  actions: [ACTIONS.open],
  _rank: RANK.milestoneLate,
  _at: time(milestone.plannedEndDate),
});

export const milestoneSection = {
  id: 'milestone_late',
  // Nearly every built-in role may LOOK at construction (a Sales Executive
  // can). Late milestones are shown to the people who can also change
  // construction work, so they reach those who can do something about them.
  allowed: (viewer) => !viewer.isChannelPartner && viewer.canAll(P.CONSTRUCTION.VIEW, P.CONSTRUCTION.UPDATE),
  load: async (viewer, { queries, now }) => {
    const milestones = await queries.lateMilestones(viewer, { now });
    return milestones.map((milestone) => milestoneItem(milestone, viewer, now));
  },
};

// ─── Channel partner side: clients with a next step due ──────────────────────

const CLIENT_STEP_TITLES = {
  call: (name) => `Call ${name}`,
  site_visit: (name) => `Site visit with ${name}`,
  meeting: (name) => `Meet ${name}`,
};

export const clientFollowUpItem = (client, viewer, now) => {
  const step = client.followUp || {};
  const late = isPast(step.nextDate, now);
  const name = fullName(client) || 'this client';
  const phone = phoneFor(viewer, CP.PROSPECTS.VIEW, client.phone);
  return {
    id: `client_follow_up:${idOf(client)}`,
    kind: 'client_follow_up',
    title: (CLIENT_STEP_TITLES[step.type] || ((n) => `Follow up with ${n}`))(name),
    subtitle: step.note ? shorten(step.note) : `Next step was planned for ${agoWords(step.nextDate, now)}`,
    when: whenText(step.nextDate, now),
    tone: late ? 'warn' : 'neutral',
    phone,
    target: { type: 'prospect', id: idOf(client) },
    actions: contactActions(phone),
    _rank: late ? RANK.followUpLate : RANK.followUpToday,
    _at: time(step.nextDate),
  };
};

export const clientFollowUpSection = {
  id: 'client_follow_up',
  allowed: (viewer) => viewer.isChannelPartner && viewer.can(CP.PROSPECTS.VIEW),
  load: async (viewer, { queries, now }) => {
    const clients = await queries.clientFollowUpsDue(viewer, { endOfToday: endOfDayIst(now) });
    return clients.map((client) => clientFollowUpItem(client, viewer, now));
  },
};

// ─── Channel partner side: brokerage not yet received ────────────────────────

export const brokerageDueItem = (client) => {
  const expected = Number(client.commission?.expectedAmount) || 0;
  const received = (client.commission?.payments || []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const due = Math.max(0, expected - received);
  if (due <= 0) return null;
  return {
    id: `brokerage_due:${idOf(client)}`,
    kind: 'brokerage_due',
    title: `${fullName(client) || 'A client'}: ${rupeesShort(due)} brokerage due`,
    subtitle: joinParts(client.booking?.unitInfo, received > 0 ? `${rupeesShort(received)} received so far` : null),
    when: null,
    tone: 'neutral',
    phone: null,
    target: { type: 'prospect', id: idOf(client) },
    actions: [ACTIONS.open],
    _rank: RANK.brokerageDue,
    _at: -due, // biggest first
  };
};

export const brokerageDueSection = {
  id: 'brokerage_due',
  allowed: (viewer) => viewer.isChannelPartner && viewer.can(CP.PROSPECTS.VIEW),
  load: async (viewer, { queries }) => {
    const clients = await queries.clientsWithBrokerageDue(viewer, {});
    return clients.map((client) => brokerageDueItem(client)).filter(Boolean);
  },
};

// Every section, developer side first. Each decides for itself who sees it.
export const SECTIONS = Object.freeze([
  approvalSection,
  followUpSection,
  newLeadSection,
  registrationSection,
  taskSection,
  paymentSection,
  commissionToPaySection,
  milestoneSection,
  clientFollowUpSection,
  brokerageDueSection,
]);
