// File: controllers/channelPartnerController.js
// Description: Channel Partner module controller — registry (firms + agents)
//   and commission rules. All handlers are organization-scoped.

import asyncHandler from 'express-async-handler';
import ChannelPartner from '../models/channelPartnerModel.js';
import ChannelPartnerAgent from '../models/channelPartnerAgentModel.js';
import CommissionRule from '../models/commissionRuleModel.js';
import Project from '../models/projectModel.js';
import CommissionRecord from '../models/commissionRecordModel.js';
import Sale from '../models/salesModel.js';
import Lead from '../models/leadModel.js';
import { syncCommissionForSale } from '../services/commissionService.js';
import { checkAndFireTrigger } from '../services/commissionInvoiceTriggerService.js';
import {
  canSeeFullPayoutDetails,
  channelPartnerForViewer,
  pickChannelPartnerInput,
  dropMaskedEchoes,
  nestPaths,
  withholdPayoutChanges,
  PAYOUT_DETAILS_NOT_CHANGED_MESSAGE,
} from '../utils/channelPartnerView.js';
import { cpProjectWarnings } from '../services/cpProjectWarningService.js';

// ─── Helpers ─────────────────────────────────────────────────

// Keep only the project IDs from `ids` that belong to the organization —
// prevents a caller persisting foreign-org project references.
const filterOrgProjectIds = async (ids, organizationId) => {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const found = await Project.find({
    _id: { $in: ids },
    organization: organizationId,
  }).select('_id');
  return found.map((p) => p._id);
};

// ─── Channel Partner firms ───────────────────────────────────

/**
 * @desc    Create a channel partner firm
 * @route   POST /api/channel-partners
 * @access  Private (channel_partners:create)
 */
const createChannelPartner = asyncHandler(async (req, res) => {
  const { firmName } = req.body;
  if (!firmName || !firmName.trim()) {
    res.status(400);
    throw new Error('Firm name is required');
  }

  const VALID_CATEGORIES = ['broker_firm', 'individual_agent', 'corporate', 'digital_aggregator'];
  if (req.body.category !== undefined && !VALID_CATEGORIES.includes(req.body.category)) {
    res.status(400);
    throw new Error('Choose a channel partner category from the list.');
  }

  // Only the listed fields are taken from the request — links to another
  // organisation and the invite are set by the server alone. Whoever adds a
  // firm may set its bank details, PAN and GSTIN here; changing them later
  // needs the commission payment permission (see updateChannelPartner).
  const input = nestPaths(pickChannelPartnerInput(req.body));
  const partner = await ChannelPartner.create({
    ...input,
    approvedProjects: await filterOrgProjectIds(req.body.approvedProjects, req.user.organization),
    organization: req.user.organization,
    onboardedBy: req.user._id,
  });

  res.status(201).json({
    success: true,
    data: channelPartnerForViewer(partner, { full: canSeeFullPayoutDetails(req) }),
  });
});

/**
 * @desc    List channel partner firms
 * @route   GET /api/channel-partners
 * @access  Private (channel_partners:view)
 */
const getChannelPartners = asyncHandler(async (req, res) => {
  const { status, search } = req.query;
  const query = { organization: req.user.organization };
  if (status) query.status = status;
  if (search) query.firmName = { $regex: search, $options: 'i' };

  const partners = await ChannelPartner.find(query)
    .populate('approvedProjects', 'name')
    .sort({ firmName: 1 });

  // Bank account, PAN and GSTIN in full only for people who pay commission.
  const full = canSeeFullPayoutDetails(req);
  res.json({
    success: true,
    count: partners.length,
    data: partners.map((p) => channelPartnerForViewer(p, { full })),
  });
});

/**
 * @desc    Get one channel partner firm with its agents
 * @route   GET /api/channel-partners/:id
 * @access  Private (channel_partners:view)
 */
const getChannelPartnerById = asyncHandler(async (req, res) => {
  const partner = await ChannelPartner.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  }).populate('approvedProjects', 'name');

  if (!partner) {
    res.status(404);
    throw new Error('Channel partner not found');
  }

  const agents = await ChannelPartnerAgent.find({
    channelPartner: partner._id,
    organization: req.user.organization,
  }).sort({ name: 1 });

  res.json({
    success: true,
    data: {
      ...channelPartnerForViewer(partner, { full: canSeeFullPayoutDetails(req) }),
      agents,
    },
  });
});

/**
 * @desc    Update a channel partner firm
 * @route   PUT /api/channel-partners/:id
 * @access  Private (channel_partners:update)
 */
const updateChannelPartner = asyncHandler(async (req, res) => {
  const partner = await ChannelPartner.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });
  if (!partner) {
    res.status(404);
    throw new Error('Channel partner not found');
  }

  const VALID_CATEGORIES = ['broker_firm', 'individual_agent', 'corporate', 'digital_aggregator'];
  if (req.body.category !== undefined && !VALID_CATEGORIES.includes(req.body.category)) {
    res.status(400);
    throw new Error('Choose a channel partner category from the list.');
  }

  // Only the listed fields are taken from the request. A hidden value the
  // edit screen was given ("XXXXXXXX9012") coming straight back is ignored, so
  // saving the screen never wipes the real bank account, PAN or GSTIN.
  //
  // Bank details, PAN and GSTIN can be changed only by someone who may see
  // them in full. For anyone else those fields stay as saved, the rest of the
  // edit goes through, and the answer says so.
  const { approvedProjects } = req.body;
  const stored = partner.toObject();
  const { input, payoutDetailsNotChanged } = withholdPayoutChanges(
    dropMaskedEchoes(pickChannelPartnerInput(req.body), stored),
    stored,
    { allowed: canSeeFullPayoutDetails(req) }
  );
  for (const [fieldPath, value] of Object.entries(input)) partner.set(fieldPath, value);
  if (approvedProjects !== undefined) {
    partner.approvedProjects = await filterOrgProjectIds(
      approvedProjects,
      req.user.organization
    );
  }
  await partner.save();

  res.json({
    success: true,
    data: channelPartnerForViewer(partner, { full: canSeeFullPayoutDetails(req) }),
    ...(payoutDetailsNotChanged
      ? { payoutDetailsNotChanged: true, message: PAYOUT_DETAILS_NOT_CHANGED_MESSAGE }
      : {}),
  });
});

// ─── Channel Partner agents ──────────────────────────────────

/**
 * @desc    Add an agent to a channel partner firm
 * @route   POST /api/channel-partners/:id/agents
 * @access  Private (channel_partners:update)
 */
const createAgent = asyncHandler(async (req, res) => {
  const partner = await ChannelPartner.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });
  if (!partner) {
    res.status(404);
    throw new Error('Channel partner not found');
  }
  if (!req.body.name || !req.body.name.trim()) {
    res.status(400);
    throw new Error('Agent name is required');
  }

  const agent = await ChannelPartnerAgent.create({
    name: req.body.name,
    email: req.body.email,
    phone: req.body.phone,
    reraAgentNumber: req.body.reraAgentNumber,
    status: req.body.status,
    channelPartner: partner._id,
    organization: req.user.organization,
  });

  res.status(201).json({ success: true, data: agent });
});

/**
 * @desc    List agents of a channel partner firm
 * @route   GET /api/channel-partners/:id/agents
 * @access  Private (channel_partners:view)
 */
const getAgents = asyncHandler(async (req, res) => {
  const partner = await ChannelPartner.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });
  if (!partner) {
    res.status(404);
    throw new Error('Channel partner not found');
  }

  const agents = await ChannelPartnerAgent.find({
    channelPartner: partner._id,
    organization: req.user.organization,
  }).sort({ name: 1 });

  res.json({ success: true, count: agents.length, data: agents });
});

/**
 * @desc    Update an agent
 * @route   PUT /api/channel-partners/agents/:agentId
 * @access  Private (channel_partners:update)
 */
const updateAgent = asyncHandler(async (req, res) => {
  const agent = await ChannelPartnerAgent.findOne({
    _id: req.params.agentId,
    organization: req.user.organization,
  });
  if (!agent) {
    res.status(404);
    throw new Error('Agent not found');
  }

  const { organization, channelPartner, ...updatable } = req.body;
  Object.assign(agent, updatable);
  await agent.save();

  res.json({ success: true, data: agent });
});

// ─── Commission rules ────────────────────────────────────────

/**
 * @desc    Create a commission rule
 * @route   POST /api/channel-partners/commission-rules
 * @access  Private (channel_partners:manage_commission_rules)
 */
const createCommissionRule = asyncHandler(async (req, res) => {
  if (!req.body.name || !req.body.name.trim()) {
    res.status(400);
    throw new Error('Rule name is required');
  }
  const { organization, appliesToProject, ...body } = req.body;
  if (appliesToProject) {
    const valid = await filterOrgProjectIds([appliesToProject], req.user.organization);
    if (valid.length === 0) {
      res.status(400);
      throw new Error('appliesToProject must be a project in your organization');
    }
  }
  try {
    const rule = await CommissionRule.create({
      ...body,
      appliesToProject: appliesToProject || null,
      organization: req.user.organization,
    });
    res.status(201).json({ success: true, data: rule });
  } catch (err) {
    // Surface the tranche-sum / schema validation message as a 400
    res.status(400);
    throw new Error(err.message);
  }
});

/**
 * @desc    List commission rules
 * @route   GET /api/channel-partners/commission-rules
 * @access  Private (channel_partners:view)
 */
const getCommissionRules = asyncHandler(async (req, res) => {
  const { status } = req.query;
  const query = { organization: req.user.organization };
  if (status) query.status = status;

  const rules = await CommissionRule.find(query)
    .populate('appliesToProject', 'name')
    .sort({ createdAt: -1 });

  res.json({ success: true, count: rules.length, data: rules });
});

/**
 * @desc    Get one commission rule
 * @route   GET /api/channel-partners/commission-rules/:id
 * @access  Private (channel_partners:view)
 */
const getCommissionRuleById = asyncHandler(async (req, res) => {
  const rule = await CommissionRule.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  }).populate('appliesToProject', 'name');

  if (!rule) {
    res.status(404);
    throw new Error('Commission rule not found');
  }
  res.json({ success: true, data: rule });
});

/**
 * @desc    Update a commission rule
 * @route   PUT /api/channel-partners/commission-rules/:id
 * @access  Private (channel_partners:manage_commission_rules)
 */
const updateCommissionRule = asyncHandler(async (req, res) => {
  const rule = await CommissionRule.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });
  if (!rule) {
    res.status(404);
    throw new Error('Commission rule not found');
  }

  const { organization, appliesToProject, ...updatable } = req.body;
  Object.assign(rule, updatable);
  if (appliesToProject !== undefined) {
    if (appliesToProject) {
      const valid = await filterOrgProjectIds([appliesToProject], req.user.organization);
      if (valid.length === 0) {
        res.status(400);
        throw new Error('appliesToProject must be a project in your organization');
      }
    }
    rule.appliesToProject = appliesToProject || null;
  }
  try {
    await rule.save();
  } catch (err) {
    res.status(400);
    throw new Error(err.message);
  }
  res.json({ success: true, data: rule });
});

// ─── Commission records ──────────────────────────────────────

/**
 * @desc    List commission records
 * @route   GET /api/channel-partners/commission-records
 * @access  Private (channel_partners:view)
 */
const getCommissionRecords = asyncHandler(async (req, res) => {
  const { status, channelPartner } = req.query;
  const query = { organization: req.user.organization };
  if (status) query.status = status;
  if (channelPartner) query.channelPartner = channelPartner;

  const records = await CommissionRecord.find(query)
    .populate('channelPartner', 'firmName')
    .populate('agent', 'name')
    .populate({ path: 'sale', select: 'salePrice bookingDate project', populate: { path: 'project', select: 'name' } })
    .sort({ createdAt: -1 });

  res.json({ success: true, count: records.length, data: records });
});

// Paying one part of a commission lives in controllers/commissionPaymentController.js
// (payPayout): it needs mode and reference, allows part payment and guards against
// paying the same commission twice.

/**
 * @desc    Edit the channel-partner attribution on an existing booking
 * @route   PUT /api/channel-partners/sales/:saleId/attribution
 * @access  Private (channel_partners:edit_booking_attribution)
 */
const editSaleAttribution = asyncHandler(async (req, res) => {
  const sale = await Sale.findOne({
    _id: req.params.saleId,
    organization: req.user.organization,
  });
  if (!sale) {
    res.status(404);
    throw new Error('Booking not found');
  }

  const { viaChannelPartner, partners } = req.body;
  const list = Array.isArray(partners) ? partners.filter((p) => p && p.channelPartner) : [];

  if (viaChannelPartner && list.length > 0) {
    const sum = list.reduce((a, p) => a + (Number(p.sharePct) || 0), 0);
    if (Math.abs(sum - 100) > 0.01) {
      res.status(400);
      throw new Error(`Commission split must sum to 100% (got ${sum})`);
    }
  }

  const prev = sale.channelPartnerAttribution || {};
  // 2026-05-24 lifecycle-repair (Phase 3.5): detect whether the CP set changed
  // so we can reset commissionInvoiceTriggered and re-evaluate the 20% trigger.
  // Edge case: a Sale that was direct-then-tagged should still trigger; a Sale
  // that was tagged-then-retagged-to-a-different-CP should re-trigger for the
  // new CP.
  const prevCpIds = new Set(
    (prev.partners || []).map((p) => String(p.channelPartner || ''))
  );
  const nextCpIds = new Set(
    (Boolean(viaChannelPartner) ? list : []).map((p) => String(p.channelPartner || ''))
  );
  const cpSetChanged =
    prevCpIds.size !== nextCpIds.size ||
    [...nextCpIds].some((id) => !prevCpIds.has(id));

  sale.channelPartnerAttribution = {
    viaChannelPartner: Boolean(viaChannelPartner) && list.length > 0,
    partners: Boolean(viaChannelPartner) ? list : [],
    status: prev.status || 'tagged',
    taggedBy: prev.taggedBy || req.user._id,
    taggedAt: prev.taggedAt || new Date(),
    history: [
      ...(prev.history || []),
      { by: req.user._id, action: 'attribution_edited', note: 'Booking CP attribution edited.' },
    ],
  };

  // Phase 3.5: clear the trigger so it can re-fire for the new CP set.
  if (cpSetChanged && sale.commissionInvoiceTriggered?.at) {
    sale.commissionInvoiceTriggered = { at: null, paidPct: null, cpOrg: null };
  }

  await sale.save();

  await syncCommissionForSale(sale._id, req.user._id);

  // Phase 3.5: if the CP set changed and the sale has a payment plan, re-evaluate
  // the trigger immediately — the customer may already be past 20%.
  if (cpSetChanged && sale.paymentPlan) {
    try {
      await checkAndFireTrigger(sale.paymentPlan, req.user._id);
    } catch (triggerErr) {
      console.warn('[editSaleAttribution] re-trigger failed (non-fatal):', triggerErr.message);
    }
  }

  // A channel partner outside its approved projects is allowed, with a warning.
  const warnings = await cpProjectWarnings({
    organizationId: req.user.organization,
    projectId: sale.project,
    partners: sale.channelPartnerAttribution.viaChannelPartner ? sale.channelPartnerAttribution.partners : [],
    subject: 'booking',
  });

  res.json({
    success: true,
    data: sale.channelPartnerAttribution,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
});

// ─── Performance dashboard ───────────────────────────────────

/**
 * Aggregate stages: per channel partner, commission earned on live bookings,
 * paid in all (part payments count: a part not yet paid in full shows its
 * paidAmount, a part marked paid its full amount — the same rule as
 * utils/commissionMoney.js payoutPaidAmount) and paid on live bookings.
 */
export const commissionDashboardStages = (orgId) => [
  { $match: { organization: orgId } },
  {
    $addFields: {
      _live: { $ne: ['$status', 'cancelled'] },
      paidAmount: {
        $sum: {
          $map: {
            input: { $ifNull: ['$payouts', []] },
            as: 'p',
            in: {
              $cond: [
                { $eq: ['$$p.status', 'paid'] },
                { $ifNull: ['$$p.amount', 0] },
                { $ifNull: ['$$p.paidAmount', 0] },
              ],
            },
          },
        },
      },
    },
  },
  {
    $group: {
      _id: '$channelPartner',
      commissionNet: { $sum: { $cond: ['$_live', { $ifNull: ['$netAmount', 0] }, 0] } },
      commissionPaid: { $sum: '$paidAmount' },
      commissionPaidLive: { $sum: { $cond: ['$_live', '$paidAmount', 0] } },
    },
  },
];

/**
 * @desc    Per-channel-partner performance leaderboard + funnel
 * @route   GET /api/channel-partners/dashboard
 * @access  Private (channel_partners:view)
 */
const getChannelPartnerDashboard = asyncHandler(async (req, res) => {
  const orgId = req.user.organization;

  const partners = await ChannelPartner.find({ organization: orgId }).select('firmName status');

  // Leads tagged to each CP. The inner $group dedupes per (lead, CP) first so
  // a CP listed twice in one lead's split is still counted once.
  const leadAgg = await Lead.aggregate([
    { $match: { organization: orgId, 'channelPartnerAttribution.viaChannelPartner': true } },
    { $unwind: '$channelPartnerAttribution.partners' },
    {
      $group: {
        _id: { lead: '$_id', cp: '$channelPartnerAttribution.partners.channelPartner' },
      },
    },
    { $group: { _id: '$_id.cp', leadsTagged: { $sum: 1 } } },
  ]);

  // Bookings + booked value attributed to each CP (cancelled bookings excluded)
  const saleAgg = await Sale.aggregate([
    {
      $match: {
        organization: orgId,
        'channelPartnerAttribution.viaChannelPartner': true,
        status: { $ne: 'Cancelled' },
      },
    },
    { $unwind: '$channelPartnerAttribution.partners' },
    // Dedupe per (sale, CP) so a CP listed twice in one split is counted once.
    {
      $group: {
        _id: { sale: '$_id', cp: '$channelPartnerAttribution.partners.channelPartner' },
        salePrice: { $first: '$salePrice' },
      },
    },
    {
      $group: {
        _id: '$_id.cp',
        bookings: { $sum: 1 },
        bookingValue: { $sum: '$salePrice' },
      },
    },
  ]);

  // Commission earned / paid per CP (commissionDashboardStages above).
  //   commissionNet  — earned on live bookings (cancelled records left out);
  //   commissionPaid — everything actually paid to the firm, part payments
  //                    included, and payments on bookings cancelled since
  //                    (that money did go out; any recovery is listed apart);
  //   commissionPending — still to pay on live bookings.
  const commAgg = await CommissionRecord.aggregate(commissionDashboardStages(orgId));

  const byId = (rows) => Object.fromEntries(rows.map((r) => [String(r._id), r]));
  const leadMap = byId(leadAgg);
  const saleMap = byId(saleAgg);
  const commMap = byId(commAgg);

  const leaderboard = partners
    .map((p) => {
      const id = String(p._id);
      const lead = leadMap[id] || {};
      const sale = saleMap[id] || {};
      const comm = commMap[id] || {};
      const commissionNet = comm.commissionNet || 0;
      const commissionPaid = comm.commissionPaid || 0;
      const commissionPaidLive = comm.commissionPaidLive || 0;
      return {
        channelPartnerId: p._id,
        firmName: p.firmName,
        status: p.status,
        leadsTagged: lead.leadsTagged || 0,
        bookings: sale.bookings || 0,
        bookingValue: sale.bookingValue || 0,
        commissionNet,
        commissionPaid,
        commissionPending: Math.max(0, Math.round((commissionNet - commissionPaidLive) * 100) / 100),
        commissionPaidOnCancelledBookings: Math.round((commissionPaid - commissionPaidLive) * 100) / 100,
      };
    })
    .sort((a, b) => b.bookingValue - a.bookingValue);

  const funnel = leaderboard.reduce(
    (acc, r) => ({
      leadsTagged: acc.leadsTagged + r.leadsTagged,
      bookings: acc.bookings + r.bookings,
      bookingValue: acc.bookingValue + r.bookingValue,
      commissionNet: acc.commissionNet + r.commissionNet,
      commissionPaid: acc.commissionPaid + r.commissionPaid,
      commissionPending: acc.commissionPending + r.commissionPending,
    }),
    { leadsTagged: 0, bookings: 0, bookingValue: 0, commissionNet: 0, commissionPaid: 0, commissionPending: 0 }
  );
  funnel.conversionPct =
    funnel.leadsTagged > 0 ? Math.round((funnel.bookings / funnel.leadsTagged) * 100) : 0;

  res.json({
    success: true,
    data: { leaderboard, funnel, partnerCount: partners.length },
  });
});

export {
  createChannelPartner,
  getChannelPartners,
  getChannelPartnerById,
  updateChannelPartner,
  createAgent,
  getAgents,
  updateAgent,
  createCommissionRule,
  getCommissionRules,
  getCommissionRuleById,
  updateCommissionRule,
  getCommissionRecords,
  editSaleAttribution,
  getChannelPartnerDashboard,
};
