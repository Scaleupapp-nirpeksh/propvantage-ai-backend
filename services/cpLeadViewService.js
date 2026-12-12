// File: services/cpLeadViewService.js
// Description: Loads the few extra facts a channel partner may see about a
//   developer's lead (its own prospect, site visit dates, booking status) and
//   hands them to the allow-list in utils/cpLeadView.js. Any endpoint that
//   sends developer lead data to a channel partner must go through here.

import Prospect from '../models/prospectModel.js';
import Interaction from '../models/interactionModel.js';
import Sale from '../models/salesModel.js';
import Lead from '../models/leadModel.js';
import { cpLeadView, CP_LEAD_SELECT, REGISTRATION_DECISION_ACTIONS } from '../utils/cpLeadView.js';
import { partnerAccessScope } from '../utils/partnerAccessHelper.js';

const key = (v) => String(v?._id ?? v ?? '');

// Before the reason was kept on the lead, a registration that was not accepted
// left only a note on the lead that begins with these words.
const OLD_REJECTION_NOTE = /^Registration rejected(?::\s*)?/;

const needsOldRejectionNote = (lead) => {
  const attr = lead?.channelPartnerAttribution;
  if (attr?.status !== 'rejected') return false;
  return !(attr.history || []).some((h) => h?.action === REGISTRATION_DECISION_ACTIONS.rejected);
};

/**
 * @param {Array}  leads   leads already limited to what this channel partner may see
 * @param {*}      cpOrgId the channel partner organisation asking
 * @returns {Promise<Array>} one cpLeadView per lead, in the same order
 */
export async function buildCpLeadViews(leads, cpOrgId) {
  const list = (leads || []).filter(Boolean);
  if (list.length === 0) return [];
  const leadIds = list.map((l) => l._id);

  const oldRejected = list.filter(needsOldRejectionNote).map((l) => l._id);

  const [prospects, visits, sales, oldNotes] = await Promise.all([
    // Only the channel partner's OWN prospects — the name and phone it typed.
    Prospect.find({ organization: cpOrgId, pushedToLead: { $in: leadIds } })
      .select('firstName lastName phone pushedToLead')
      .lean(),
    Interaction.find({ lead: { $in: leadIds }, type: 'Site Visit' })
      .select('lead occurredAt scheduledAt createdAt')
      .sort({ createdAt: 1 })
      .lean(),
    Sale.find({ lead: { $in: leadIds } })
      .select('lead status bookingDate')
      .sort({ bookingDate: -1 })
      .lean(),
    // Only the developer's "registration not accepted" note — it was written
    // for the channel partner. No other note on the lead is ever read.
    oldRejected.length
      ? Interaction.find({ lead: { $in: oldRejected }, type: 'Note', content: OLD_REJECTION_NOTE })
          .select('lead content createdAt')
          .sort({ createdAt: 1 })
          .lean()
      : [],
  ]);

  const prospectByLead = new Map(prospects.map((p) => [key(p.pushedToLead), p]));
  const visitsByLead = new Map();
  for (const v of visits) {
    const k = key(v.lead);
    if (!visitsByLead.has(k)) visitsByLead.set(k, []);
    visitsByLead.get(k).push(v);
  }
  // Newest booking first; a live booking wins over a cancelled one.
  const saleByLead = new Map();
  for (const s of sales) {
    const k = key(s.lead);
    const held = saleByLead.get(k);
    if (!held || (held.status === 'Cancelled' && s.status !== 'Cancelled')) saleByLead.set(k, s);
  }

  // The latest such note per lead.
  const noteByLead = new Map();
  for (const n of oldNotes || []) {
    const text = String(n.content || '');
    if (!OLD_REJECTION_NOTE.test(text)) continue;
    noteByLead.set(key(n.lead), { reason: text.replace(OLD_REJECTION_NOTE, '').trim(), at: n.createdAt || null });
  }

  return list.map((lead) =>
    cpLeadView(lead, {
      registrationNote: noteByLead.get(key(lead._id)) || null,
      prospect: prospectByLead.get(key(lead._id)) || null,
      siteVisits: visitsByLead.get(key(lead._id)) || [],
      sale: saleByLead.get(key(lead._id)) || null,
    })
  );
}

/**
 * The channel partner's view of the developer's lead behind one of its own
 * clients, for the client's own page. The caller has already checked that this
 * user may open the client (a CP Agent only their own). The lead must still be
 * one this channel partner may see — an active partnership, and the firm still
 * named on the lead — exactly as on the lead routes; who in the firm looks
 * after the client is decided by the client, not asked again here.
 *
 * @returns {Promise<object|null>} the view, or null when there is nothing to show
 */
export async function cpLeadViewForProspect(prospect, user) {
  const leadId = prospect?.pushedToLead?._id || prospect?.pushedToLead;
  if (!leadId || !user?.organization) return null;
  const scope = await partnerAccessScope({ user });
  if (scope === null) return null; // not a channel partner
  const { 'channelPartnerAttribution.partners.agentUser': _agent, ...firmScope } = scope;
  const lead = await Lead.findOne({ _id: leadId, ...firmScope })
    .select(CP_LEAD_SELECT)
    .populate('project', 'name')
    .lean();
  if (!lead) return null;
  const [view] = await buildCpLeadViews([lead], user.organization);
  return view || null;
}

export default { buildCpLeadViews, cpLeadViewForProspect };
