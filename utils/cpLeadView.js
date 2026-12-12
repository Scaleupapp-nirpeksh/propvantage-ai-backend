// File: utils/cpLeadView.js
// Description: What a channel partner may see of a developer's lead. Pure — no
//   database access.
//
//   This is an ALLOW-LIST. The view is built field by field from the short
//   list below; a new field on the Lead model never reaches a channel partner
//   unless someone adds it here on purpose. Never replace this with "the lead
//   minus some private fields".
//
//   A channel partner sees:
//     - the client's name and phone as the channel partner itself gave them
//       (read from its own prospect). When the developer tagged the lead to
//       the channel partner and the channel partner has no prospect of its
//       own for it, the developer's copy of the name and phone is shown
//       instead — name and phone only, nothing else from the lead.
//     - the project name
//     - the current lead status, and whether the developer has accepted the
//       registration
//     - the dates the status changed
//     - site visit dates
//     - booking status and booking date
//     - its own pending "please change the status" request
//     - the developer's decision on its registration: accepted or not, when,
//       and — when it was not accepted — the reason the developer wrote for
//       the channel partner
//
//   It never sees the developer's notes, score, buyer research, budget,
//   assigned sales person, follow-ups or anything else on the lead.

const idOf = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object' && v._id !== undefined && v._id !== null) return v._id;
  return v;
};

const dateOrNull = (v) => (v ? v : null);

/**
 * The lead fields a channel partner's view is built from. Every query that
 * loads a lead for a channel partner selects exactly these.
 * `channelPartnerAttribution.history` is read for one thing only: the
 * developer's decision on the registration (see registrationDecisionFor).
 */
export const CP_LEAD_SELECT =
  'firstName lastName phone project status statusChangedAt statusHistory proposedStatusChange channelPartnerAttribution.status channelPartnerAttribution.history createdAt';

// The two history entries that record the developer's decision on a
// registration. Their note is written for the channel partner (it is also
// sent in the notification). No other history entry is ever read here.
export const REGISTRATION_DECISION_ACTIONS = Object.freeze({
  approved: 'registration_accepted',
  rejected: 'registration_rejected',
});

/**
 * The developer's decision on a channel partner's registration.
 * `{ status: 'approved' | 'rejected', at, reason }` — the reason is sent only
 * when the registration was not accepted. Null while it is still waiting or
 * was only tagged by the developer. `at` is null where the date was not kept.
 *
 * @param {object} lead
 * @param {string} [fallbackReason] the reason kept the old way (a note on the
 *   lead), for registrations decided before the reason was kept on the lead
 * @param {*}      [fallbackAt]
 */
export const registrationDecisionFor = (lead, fallbackReason = '', fallbackAt = null) => {
  const status = lead?.channelPartnerAttribution?.status;
  if (status !== 'approved' && status !== 'rejected') return null;
  const wanted = REGISTRATION_DECISION_ACTIONS[status];
  const history = Array.isArray(lead.channelPartnerAttribution.history)
    ? lead.channelPartnerAttribution.history
    : [];
  let entry = null;
  for (const h of history) if (h?.action === wanted) entry = h; // the latest one
  const reason = status === 'rejected' ? String(entry?.note || fallbackReason || '').trim() : '';
  return { status, at: dateOrNull(entry?.at || (status === 'rejected' ? fallbackAt : null)), reason };
};

// The client's name and phone. The channel partner's own prospect wins; with
// no prospect of its own (the developer tagged the lead to it), the
// developer's copy is used. Only these three fields are ever read here.
export const cpClientFor = (lead, prospect) => {
  const from = prospect || lead || {};
  return {
    firstName: from.firstName || '',
    lastName: from.lastName || '',
    phone: from.phone || '',
  };
};

/**
 * Build the channel partner's view of one lead.
 *
 * @param {object} lead       the developer's lead (plain object or document)
 * @param {object} [extras]
 * @param {object} [extras.prospect]   the channel partner's OWN prospect this lead came from
 * @param {Array}  [extras.siteVisits] site-visit entries: [{ occurredAt, scheduledAt, createdAt }]
 * @param {object} [extras.sale]       the booking for this lead: { status, bookingDate }
 * @param {object} [extras.registrationNote] the reason for a registration that was
 *   not accepted, where it was kept only as a note: { reason, at }
 */
export const cpLeadView = (
  lead,
  { prospect = null, siteVisits = [], sale = null, registrationNote = null } = {}
) => {
  if (!lead) return null;
  const project = lead.project;
  const proposal = lead.proposedStatusChange;
  const client = cpClientFor(lead, prospect);

  return {
    _id: lead._id,
    prospect: prospect ? prospect._id : null,
    firstName: client.firstName,
    lastName: client.lastName,
    phone: client.phone,
    project: project
      ? { _id: idOf(project), name: typeof project === 'object' ? project.name ?? null : null }
      : null,
    status: lead.status ?? null,
    registrationStatus: lead.channelPartnerAttribution?.status ?? null,
    registrationDecision: registrationDecisionFor(lead, registrationNote?.reason, registrationNote?.at),
    statusChangedAt: dateOrNull(lead.statusChangedAt),
    statusHistory: (Array.isArray(lead.statusHistory) ? lead.statusHistory : []).map((h) => ({
      status: h?.status ?? null,
      changedAt: dateOrNull(h?.changedAt),
    })),
    siteVisits: (Array.isArray(siteVisits) ? siteVisits : [])
      .map((v) => v?.occurredAt || v?.scheduledAt || v?.createdAt || null)
      .filter(Boolean)
      .map((date) => ({ date })),
    booking: sale
      ? { status: sale.status ?? null, bookedOn: dateOrNull(sale.bookingDate) }
      : null,
    proposedStatusChange: proposal && proposal.status
      ? {
          status: proposal.status,
          proposedAt: dateOrNull(proposal.proposedAt),
          note: proposal.note || '',
        }
      : null,
    createdAt: dateOrNull(lead.createdAt),
  };
};

/** Every top-level key cpLeadView can return. Tests pin this list. */
export const CP_LEAD_VIEW_FIELDS = Object.freeze([
  '_id', 'prospect', 'firstName', 'lastName', 'phone', 'project', 'status',
  'registrationStatus', 'registrationDecision', 'statusChangedAt', 'statusHistory', 'siteVisits',
  'booking', 'proposedStatusChange', 'createdAt',
]);

// ─── Listing ─────────────────────────────────────────────────────────────────

const CP_SORT_FIELDS = new Set(['createdAt', 'updatedAt', 'statusChangedAt', 'status']);

/**
 * The filters and sort order a channel partner may use on the lead list.
 * Filtering or sorting by the developer's own fields (score, priority,
 * assigned sales person, email…) would let a channel partner work those
 * values out one question at a time, so only status and project are honoured
 * and only plain date/status sorting.
 */
export const cpLeadListOptions = (query = {}) => {
  const out = {
    filters: {},
    sortBy: CP_SORT_FIELDS.has(query.sortBy) ? query.sortBy : 'createdAt',
    sortOrder: query.sortOrder === 'asc' ? 'asc' : 'desc',
  };
  if (typeof query.status === 'string' && query.status) out.filters.status = query.status;
  if (typeof query.project === 'string' && /^[a-f0-9]{24}$/i.test(query.project)) {
    out.filters.project = query.project;
  }
  return out;
};

// ─── Who to tell ─────────────────────────────────────────────────────────────

/**
 * Every channel partner organisation attributed on a lead (or booking), each
 * with its own agents, so a notice goes to all of them and not only the first.
 * One entry per organisation; a firm that is not on the platform has no
 * organisation and is left out.
 *
 * @param {Array} partners   channelPartnerAttribution.partners: [{ channelPartner, agentUser }]
 * @param {Array} cpRecords  the developer's channel partner records: [{ _id, channelPartnerOrg }]
 * @returns {Array<{ cpOrgId: *, agentUserIds: Array }>}
 */
export const cpNotifyTargets = (partners, cpRecords) => {
  const orgByRecord = new Map(
    (Array.isArray(cpRecords) ? cpRecords : [])
      .filter((r) => r && r.channelPartnerOrg)
      .map((r) => [String(r._id), r.channelPartnerOrg])
  );
  const byOrg = new Map();
  for (const partner of Array.isArray(partners) ? partners : []) {
    const recordId = idOf(partner?.channelPartner);
    const cpOrgId = recordId ? orgByRecord.get(String(recordId)) : null;
    if (!cpOrgId) continue;
    const key = String(cpOrgId);
    if (!byOrg.has(key)) byOrg.set(key, { cpOrgId, agentUserIds: [] });
    const agent = idOf(partner?.agentUser);
    const held = byOrg.get(key).agentUserIds;
    if (agent && !held.some((a) => String(a) === String(agent))) held.push(agent);
  }
  return [...byOrg.values()];
};

// Who hears the developer's answer to a "please change the status" request:
// the firm of the person who asked, with that person told directly. When that
// firm can no longer be found on the lead, every firm on the lead is told.
export const proposalNotifyTargets = (targets, proposedBy, proposerOrgId) => {
  const list = Array.isArray(targets) ? targets : [];
  const own = proposerOrgId
    ? list.find((t) => String(t.cpOrgId) === String(proposerOrgId))
    : null;
  if (!own) return list;
  const people = [...own.agentUserIds];
  if (proposedBy && !people.some((id) => String(id) === String(proposedBy))) people.unshift(proposedBy);
  return [{ cpOrgId: own.cpOrgId, agentUserIds: people }];
};

// ─── The developer's commission entry for a booking ──────────────────────────

/** Every key cpCommissionRecordView can return. Tests pin these lists. */
export const CP_COMMISSION_RECORD_VIEW_FIELDS = Object.freeze([
  '_id', 'status', 'sharePct', 'grossAmount', 'tdsAmount', 'netAmount',
  'rateSource', 'rateUsed', 'payouts', 'createdAt',
]);
export const CP_COMMISSION_RATE_FIELDS = Object.freeze(['method', 'value', 'basis', 'label']);
export const CP_COMMISSION_PAYOUT_FIELDS = Object.freeze([
  'label', 'amount', 'paidAmount', 'trigger', 'status', 'dueOn', 'paidOn',
]);

// What a part has been paid so far: all of it once it is marked paid (parts
// paid before part payment existed carry no paidAmount), else the part payment.
const payoutPaidSoFar = (p) =>
  p?.status === 'paid' ? Number(p.amount) || 0 : Math.round((Number(p?.paidAmount) || 0) * 100) / 100;

// The rate the figure was worked out from: how (percentage or fixed), the
// value, what a percentage is of, and one plain sentence. The price the
// percentage was applied to, the TDS rate and the rule's name are not sent.
const rateUsedView = (rate) => {
  if (!rate || (rate.method == null && rate.value == null && !rate.label)) return null;
  return {
    method: rate.method ?? null,
    value: rate.value ?? null,
    basis: rate.basis ?? null,
    label: rate.label || '',
  };
};

/**
 * What a channel partner may see of the developer's commission entry for one
 * of its bookings: the amounts, the rate they were worked out from, and each
 * part-payment's state, amount paid so far and dates.
 * Allow-list — the developer's history notes, the people who made or paid the
 * entry, the commission rule and the booking link are not sent.
 */
export const cpCommissionRecordView = (record) => {
  if (!record) return null;
  return {
    _id: record._id,
    status: record.status ?? null,
    sharePct: record.sharePct ?? null,
    grossAmount: record.grossAmount ?? 0,
    tdsAmount: record.tdsAmount ?? 0,
    netAmount: record.netAmount ?? 0,
    // Where the rate came from: 'partnership_terms' | 'commission_rule' |
    // 'prospect_agreement' | 'none'; null on entries made before it was kept.
    rateSource: record.rateSource ?? null,
    rateUsed: rateUsedView(record.rateUsed),
    payouts: (Array.isArray(record.payouts) ? record.payouts : []).map((p) => ({
      label: p?.label ?? '',
      amount: p?.amount ?? 0,
      paidAmount: payoutPaidSoFar(p),
      trigger: p?.trigger ?? null,
      status: p?.status ?? null,
      dueOn: p?.dueOn || null,
      paidOn: p?.paidOn || null,
    })),
    createdAt: record.createdAt || null,
  };
};
