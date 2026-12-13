// File: services/leadcapture/leadMaker.js
// Makes a lead from an outside source the way POST /api/leads (createLead in
// controllers/leadController.js) does — same starting status and history,
// same scoring fields, priority from the timeline, the background score job,
// and the voice agent's "call new leads" check — and spots duplicates the way
// it does: the same phone number already on a lead in the company, however the
// number was typed (utils/phoneMatch.js).
//
// The controller cannot be called directly (it is an Express handler tied to a
// signed-in person), so its steps are repeated here; keep the two in step.

import Lead from '../../models/leadModel.js';
import Interaction from '../../models/interactionModel.js';
import { derivePriorityFromTimeline } from '../../utils/leadPriority.js';
import { phoneMatchPattern, samePhone } from '../../utils/phoneMatch.js';
import { stripServerOwnedLeadFields } from '../../utils/leadInput.js';

// Loaded when first needed, as leadController does: both start timers when imported.
async function afterCreate(leadId) {
  try {
    const { addLeadScoreUpdateJob } = await import('../backgroundJobService.js');
    addLeadScoreUpdateJob(leadId, { delay: 2000 });
  } catch { /* scoring is best-effort */ }
  setImmediate(async () => {
    try {
      const { maybeAutoCallNewLead } = await import('../voice/callService.js');
      await maybeAutoCallNewLead(leadId);
    } catch { /* the voice agent is optional */ }
  });
}

/** An existing lead in the company with this phone number, or null. */
export async function findLeadByPhone(organization, phone) {
  const pattern = phoneMatchPattern(phone);
  if (!pattern) return null;
  const candidates = await Lead.find({ organization, phone: { $regex: pattern } })
    .select('firstName lastName phone status assignedTo project')
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();
  return candidates.find((c) => samePhone(c.phone, phone)) || null;
}

/**
 * Create the lead.
 * @param {object} p
 * @returns {Promise<object>} the saved lead
 */
export async function createCapturedLead({
  organization, project, assignedTo, firstName, lastName, email, phone,
  requirements, budget, notes, sourceDetailText, attribution, actorUserId = null, channel = '',
}) {
  const body = stripServerOwnedLeadFields({
    project, assignedTo, firstName, lastName, email, phone, requirements, notes,
    source: 'Marketing',
    sourceDetail: { text: sourceDetailText || '' },
    attribution,
  });
  const lead = new Lead({
    ...body,
    organization,
    status: 'New',
    statusHistory: [{ status: 'New', changedAt: new Date(), changedBy: actorUserId, note: channel ? `Came in from ${channel}` : '' }],
    score: 0,
    scoreGrade: 'D',
    priority: derivePriorityFromTimeline(requirements?.timeline),
    lastScoreUpdate: new Date(),
    engagementMetrics: { totalInteractions: 0, responseRate: 0 },
    ...(budget && { budget: { ...budget, isValidated: false, budgetSource: 'self_funded' } }),
  });
  lead.enrichment.status = 'idle';
  const saved = await lead.save();

  await afterCreate(saved._id);
  return saved;
}

/**
 * The buyer enquired again: add a note to the lead they already are, so the
 * salesperson sees it. Best-effort.
 */
export async function noteEnquiredAgain(existing, { channel, details, organization }) {
  try {
    const userId = existing.assignedTo;
    if (!userId) return;
    const bits = [`Enquired again through ${channel}.`];
    if (details.projectText) bits.push(`Asked about: ${details.projectText}.`);
    if (details.message) bits.push(`Message: ${details.message}`);
    if (details.campaign || details.utmCampaign) bits.push(`Campaign: ${details.campaign || details.utmCampaign}.`);
    await Interaction.create({
      lead: existing._id,
      user: userId,
      organization,
      type: 'Note',
      direction: 'Inbound',
      content: bits.join(' ').slice(0, 2000),
      occurredAt: new Date(),
    });
  } catch (err) {
    console.warn('[leadcapture] could not add the "enquired again" note:', err.message);
  }
}
