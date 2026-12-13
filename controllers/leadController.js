// File: controllers/leadController.js
// Description: Fixed Lead Controller with proper exports
// Version: 1.5 - FIXED export list to include all functions
// Location: controllers/leadController.js

import asyncHandler from 'express-async-handler';
import Lead from '../models/leadModel.js';
import Interaction from '../models/interactionModel.js';
import Project from '../models/projectModel.js';
import Organization from '../models/organizationModel.js';
import ChannelPartner from '../models/channelPartnerModel.js';
import User from '../models/userModel.js';
import mongoose from 'mongoose';
import {
  verifyProjectAccess,
  projectAccessFilter,
} from '../utils/projectAccessHelper.js';
import { runLeadEnrichment, hasEnrichmentSources } from '../services/leadEnrichmentService.js';
import { maybeAutoCallNewLead } from '../services/voice/callService.js';
import { createNotification, notifyUsersWithPermission } from '../services/notificationService.js';
import { partnerAccessScope } from '../utils/partnerAccessHelper.js';
import { assertTransition } from '../utils/leadStatusMachine.js';
import { derivePriorityFromTimeline } from '../utils/leadPriority.js';
import { phoneMatchPattern, samePhone } from '../utils/phoneMatch.js';
import { stripServerOwnedLeadFields, buildChannelPartnerAttributionUpdate } from '../utils/leadInput.js';
import {
  cpLeadListOptions, cpNotifyTargets, proposalNotifyTargets, CP_LEAD_SELECT, REGISTRATION_DECISION_ACTIONS,
} from '../utils/cpLeadView.js';
import { buildCpLeadViews } from '../services/cpLeadViewService.js';
import { cpProjectWarnings } from '../services/cpProjectWarningService.js';

// CP_LEAD_SELECT (utils/cpLeadView.js) lists the only lead fields read from
// the database for a channel partner caller. Name and phone are shown only
// when the channel partner has no prospect of its own for the lead (the
// developer tagged it).

// ─── Cross-org status sync helper ─────────────────────────────────────────
// When a developer updates a CP-attributed Lead.status (via proposal accept,
// registration accept, or direct PUT), the source Prospect on the CP side
// must mirror that change. Without this sync the CP sees a stale status
// indefinitely (the SP4 design intends both sides to stay in lockstep).
//
// Lead.status enum is a strict superset of Prospect.status — we only sync
// when the new value is in Prospect's enum. 'pending' is dev-only and
// never propagates back.
// Lead.status values that also exist on the CP-side Prospect enum and are safe
// to mirror. 'Revived' is intentionally excluded (no Prospect equivalent).
const PROSPECT_STATUS_VALUES = new Set([
  'New', 'Qualified', 'Site Visit Completed', 'Negotiating', 'Booked', 'Lost',
]);

async function syncProspectStatusFromLead(lead, newStatus, devUser) {
  if (!lead?.sourceProspect || !newStatus) return;
  if (!PROSPECT_STATUS_VALUES.has(newStatus)) return;
  try {
    const { default: Prospect } = await import('../models/prospectModel.js');
    const prospect = await Prospect.findById(lead.sourceProspect);
    if (!prospect) return;
    if (prospect.status === newStatus) return; // nothing to do
    const oldStatus = prospect.status;
    prospect.status = newStatus;
    prospect.activities.push({
      type: 'status_change',
      note: `${oldStatus} → ${newStatus} (synced from developer side)`,
      at: new Date(),
      by: devUser?._id || null,
    });
    await prospect.save();
  } catch (err) {
    // Non-fatal — never block the dev's action because the CP-side sync hit a snag.
    console.warn('[syncProspectStatusFromLead] failed (non-fatal):', err.message);
  }
}

// The channel partner organisations attributed on a lead, each with its own
// agents. A lead can be shared between channel partners; all of them are told.
async function attributedCpTargets(lead) {
  const partners = lead?.channelPartnerAttribution?.partners || [];
  const recordIds = partners.map((p) => p?.channelPartner?._id || p?.channelPartner).filter(Boolean);
  if (recordIds.length === 0) return [];
  const cpRecords = await ChannelPartner.find({ _id: { $in: recordIds } })
    .select('_id channelPartnerOrg')
    .lean();
  return cpNotifyTargets(partners, cpRecords);
}

// Send one notice to every attributed channel partner: its agent(s) on the
// lead directly, and the rest of that firm's managers once each. One firm
// failing does not stop the others.
async function notifyAttributedCps(targets, props) {
  for (const { cpOrgId, agentUserIds } of targets) {
    try {
      for (const agentUserId of agentUserIds) {
        await createNotification({ ...props, organization: cpOrgId, recipient: agentUserId });
      }
      await notifyUsersWithPermission({
        ...props,
        organizationId: cpOrgId,
        permission: 'cp_org:manage',
        excludeUserIds: agentUserIds,
      });
    } catch (err) {
      console.error('[notifyAttributedCps] notification failed (non-fatal):', err?.message);
    }
  }
}

// Side-effects when a developer changes a CP-attributed lead's status: keep the
// source Prospect in lockstep AND notify the CP agent + CP managers. Best-effort
// and never throws — shared by updateLead and changeLeadStatus so the quick
// status-change path stays consistent with the full update path.
async function handleLeadStatusChangeSideEffects(lead, previousStatus, newStatus, devUser) {
  if (!lead || !newStatus || !previousStatus || newStatus === previousStatus) return;

  // Sync prospect even when not viaCp — covers the edge case where attribution
  // is set differently but sourceProspect still points back to a CP prospect.
  await syncProspectStatusFromLead(lead, newStatus, devUser);

  try {
    const viaCp = lead.channelPartnerAttribution?.viaChannelPartner;
    if (!viaCp) return;
    // Every channel partner on the lead is told, not only the first one.
    const targets = await attributedCpTargets(lead);
    if (targets.length === 0) return;

    const title = `Lead status updated: ${previousStatus} → ${newStatus}`;
    const message = `${lead.firstName} ${lead.lastName || ''}`.trim();
    await notifyAttributedCps(targets, {
      type: 'cp_lead_status_changed',
      title,
      message,
      actionUrl: '/partner/prospects',
      relatedEntity: { entityType: 'Lead', entityId: lead._id, displayLabel: lead.firstName },
      actor: devUser._id,
    });
  } catch (notifyErr) {
    console.error('[handleLeadStatusChangeSideEffects] cp_lead_status_changed notification failed:', notifyErr?.message);
  }
}

// Import background job service if it exists, otherwise provide fallback
let addLeadScoreUpdateJob, addEngagementMetricsUpdateJob;
try {
  const jobService = await import('../services/backgroundJobService.js');
  addLeadScoreUpdateJob = jobService.addLeadScoreUpdateJob || (() => console.log('Background job service not available'));
  addEngagementMetricsUpdateJob = jobService.addEngagementMetricsUpdateJob || (() => console.log('Background job service not available'));
} catch (error) {
  console.log('Background job service not found, using fallback');
  addLeadScoreUpdateJob = () => console.log('Score update job triggered (fallback)');
  addEngagementMetricsUpdateJob = () => console.log('Engagement update job triggered (fallback)');
}

// Import lead scoring service if available
let updateLeadScore;
try {
  const scoringService = await import('../services/leadScoringService.js');
  updateLeadScore = scoringService.updateLeadScore;
} catch (error) {
  console.log('Lead scoring service not found');
  updateLeadScore = () => Promise.resolve({ message: 'Scoring service not available' });
}

/**
 * @desc    Create a new lead
 * @route   POST /api/leads
 * @access  Private (Requires authentication and role check)
 */
const createLead = asyncHandler(async (req, res) => {
  const { project, firstName, lastName, email, phone, source, status, assignedTo, budget, requirements } = req.body;

  // Basic validation
  if (!project || !firstName || !phone) {
    res.status(400);
    throw new Error('Project, first name, and phone are required fields.');
  }

  // 2026-06 refactor (#20): every lead must be assigned to a sales agent/manager.
  if (!assignedTo) {
    res.status(400);
    throw new Error('A sales manager/agent must be assigned to every lead.');
  }

  // Verify the project exists and belongs to the user's organization
  const projectExists = await Project.findOne({
    _id: project,
    organization: req.user.organization,
  });

  if (!projectExists) {
    res.status(404);
    throw new Error('Project not found or you do not have permission to access it.');
  }

  verifyProjectAccess(req, res, project);

  // Duplicate phone check (this interactive endpoint only — the Excel importer,
  // CP prospect push and voice agent create leads through other paths). The
  // same number typed differently ("+91 98765 43210" / "9876543210") counts as
  // the same. The client can go ahead anyway by sending allowDuplicate: true.
  const allowDuplicate = req.body.allowDuplicate === true || req.body.allowDuplicate === 'true';
  const phonePattern = allowDuplicate ? null : phoneMatchPattern(phone);
  if (phonePattern) {
    const candidates = await Lead.find({
      organization: req.user.organization,
      phone: { $regex: phonePattern },
    }).select('firstName lastName phone').limit(20).lean();
    const existingLead = candidates.find((c) => samePhone(c.phone, phone));
    if (existingLead) {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_PHONE',
        message: 'A lead with this phone number already exists.',
        existingLead: {
          _id: existingLead._id,
          firstName: existingLead.firstName,
          lastName: existingLead.lastName,
        },
      });
    }
  }

  // Create the lead with enhanced fields
  // Fields only the server writes (import keys, scores, CP push links, status
  // history, attribution approval…) are never taken from the request.
  const lead = new Lead({
    ...stripServerOwnedLeadFields(req.body, { mode: 'create' }),
    organization: req.user.organization, // Set organization from logged-in user
    // 2026-06 refactor (#12): direct creation is always status 'New' — there is
    // no client-chosen "initial status". (CP-pushed 'pending' leads are created
    // by prospectService, not this endpoint.)
    status: 'New',
    statusHistory: [{ status: 'New', changedAt: new Date(), changedBy: req.user._id }],
    // Initialize scoring fields. Priority is derived from the occupancy timeline.
    score: 0,
    scoreGrade: 'D',
    priority: derivePriorityFromTimeline(requirements?.timeline),
    lastScoreUpdate: new Date(),
    engagementMetrics: {
      totalInteractions: 0,
      responseRate: 0
    },
    // Initialize budget validation if budget provided. Respect a client-supplied
    // budgetSource (self_funded | bank_loan); default to self_funded.
    ...(budget && {
      budget: {
        ...budget,
        isValidated: budget.isValidated ?? false,
        budgetSource: budget.budgetSource || 'self_funded'
      }
    })
  });

  const createdLead = await lead.save();

  // Trigger initial score calculation in background with delay
  addLeadScoreUpdateJob(createdLead._id, { delay: 2000 }); // 2 second delay

  // Kick off AI enrichment in the background if research source URLs were provided.
  // Status is set deterministically here — never trusted from the request body.
  const hasSources = hasEnrichmentSources(createdLead.enrichment);
  createdLead.enrichment.summary = '';
  createdLead.enrichment.signals = [];
  createdLead.enrichment.sourcesUsed = [];
  createdLead.enrichment.error = '';
  createdLead.enrichment.status = hasSources ? 'pending' : 'idle';
  await createdLead.save();

  if (hasSources) {
    setImmediate(() => runLeadEnrichment(createdLead._id, req.user._id));
  }

  // AI voice agent: auto-call the new lead if the org has it switched on (fire-and-forget).
  setImmediate(() => maybeAutoCallNewLead(createdLead._id).catch(() => {}));

  // Tagging a channel partner outside its approved projects is allowed — the
  // lead is saved and the user is told.
  const cpTag = createdLead.channelPartnerAttribution;
  const warnings = cpTag?.viaChannelPartner
    ? await cpProjectWarnings({
        organizationId: req.user.organization,
        projectId: createdLead.project,
        partners: cpTag.partners,
        subject: 'lead',
      })
    : [];

  res.status(201).json({
    success: true,
    data: createdLead,
    ...(warnings.length > 0 ? { warnings } : {}),
    message: hasSources
      ? 'Lead created successfully. AI enrichment in progress.'
      : 'Lead created successfully. Score calculation in progress.'
  });
});

/**
 * @desc    Get all leads for the user's organization with enhanced filtering
 * @route   GET /api/leads
 * @access  Private
 */
const getLeads = asyncHandler(async (req, res) => {
  const {
    page = 1,
    limit = 10,
    status,
    source,
    assignedTo,
    project,
    minScore,
    maxScore,
    priority,
    qualificationStatus,
    sortBy = 'score',
    sortOrder = 'desc',
    search,
    channelPartner
  } = req.query;

  // --- SP4: caller-type-aware base scoping ---
  // CP callers don't OWN leads (leads live in developer orgs). Instead we
  // scope them via partnerAccessScope — leads attributed to their CP's
  // ChannelPartner shadow records in any active-partnership developer org,
  // narrowed to their own attribution if the caller is a CP Agent.
  // Non-CP callers keep the existing organization + projectAccessFilter
  // path and additionally exclude 'pending' from default lists (those only
  // surface via GET /api/leads/registrations unless explicitly requested).
  const scope = await partnerAccessScope(req);
  const isCp = scope !== null;

  // A channel partner gets the short, chosen view of each lead (see
  // utils/cpLeadView.js) and may filter and sort only by what it can see.
  if (isCp) {
    const opts = cpLeadListOptions(req.query);
    const cpQuery = { ...scope, ...opts.filters };
    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 100);
    const cpLeads = await Lead.find(cpQuery)
      .select(CP_LEAD_SELECT)
      .populate('project', 'name')
      .sort({ [opts.sortBy]: opts.sortOrder === 'asc' ? 1 : -1 })
      .skip((pageNum - 1) * pageSize)
      .limit(pageSize)
      .lean();
    const cpTotal = await Lead.countDocuments(cpQuery);
    const totalPages = Math.ceil(cpTotal / pageSize);
    return res.json({
      success: true,
      data: {
        leads: await buildCpLeadViews(cpLeads, req.user.organization),
        pagination: {
          totalPages,
          currentPage: pageNum,
          total: cpTotal,
          hasNextPage: pageNum < totalPages,
          hasPrevPage: pageNum > 1,
          limit: pageSize,
        },
      },
    });
  }

  let query;
  if (isCp) {
    query = { ...scope };
  } else {
    query = { organization: req.user.organization, ...projectAccessFilter(req) };
    // Hide 'pending' from default non-CP lead lists; explicit ?status=pending overrides.
    if (!status) query.status = { $ne: 'pending' };
  }

  // Apply filters (a status filter from the client overrides the
  // pending-exclusion default above).
  if (status) query.status = status;
  if (source) query.source = source;
  if (assignedTo) query.assignedTo = assignedTo;
  if (project) query.project = project;
  if (channelPartner && mongoose.isValidObjectId(channelPartner)) {
    query['channelPartnerAttribution.partners.channelPartner'] = channelPartner;
  }
  if (priority) query.priority = priority;
  if (qualificationStatus) query.qualificationStatus = qualificationStatus;

  // Score range filter
  if (minScore || maxScore) {
    query.score = {};
    if (minScore) query.score.$gte = parseInt(minScore);
    if (maxScore) query.score.$lte = parseInt(maxScore);
  }

  // Search functionality
  if (search) {
    query.$or = [
      { firstName: { $regex: search, $options: 'i' } },
      { lastName: { $regex: search, $options: 'i' } },
      { email: { $regex: search, $options: 'i' } },
      { phone: { $regex: search, $options: 'i' } }
    ];
  }

  // If the user is a developer-side Sales Executive, only their own leads.
  // (CP Agent narrowing already lives inside partnerAccessScope — skip here
  // for CP callers to avoid double-scoping.)
  if (!isCp && req.user.role === 'Sales Executive') {
    query.assignedTo = req.user._id;
  }
  
  // Note: For a Sales Manager, a more advanced query would find all users on their team.
  // For V1.1, managers and heads can see all leads within the organization.

  // Build sort object
  const sort = {};
  sort[sortBy] = sortOrder === 'desc' ? -1 : 1;

  // If sorting by score, add secondary sort by update date
  if (sortBy === 'score') {
    sort.lastScoreUpdate = -1;
  }

  const leads = await Lead.find(query)
    .populate('project', 'name location')
    .populate('assignedTo', 'firstName lastName')
    .populate('channelPartnerAttribution.partners.channelPartner', 'firmName')
    .sort(sort)
    .limit(limit * 1)
    .skip((page - 1) * limit)
    .select('firstName lastName phone email score scoreGrade priority confidence qualificationStatus status source createdAt lastScoreUpdate assignedTo project engagementMetrics followUpSchedule channelPartnerAttribution sourceDetail attribution.source attribution.campaign');

  const total = await Lead.countDocuments(query);

  res.json({
    success: true,
    data: {
      leads,
      pagination: {
        totalPages: Math.ceil(total / limit),
        currentPage: parseInt(page),
        total,
        hasNextPage: page < Math.ceil(total / limit),
        hasPrevPage: page > 1,
        limit: parseInt(limit)
      }
    }
  });
});

/**
 * @desc    Get a single lead by ID with complete details
 * @route   GET /api/leads/:id
 * @access  Private
 */
const getLeadById = asyncHandler(async (req, res) => {
  // SP4: for CP callers, scope via partnerAccessScope instead of the
  // developer-org filter (cross-org leads live in the developer's org).
  const scope = await partnerAccessScope(req);

  // A channel partner never receives the developer's lead as stored — only the
  // short, chosen view built in utils/cpLeadView.js.
  if (scope !== null) {
    const cpLead = mongoose.isValidObjectId(req.params.id)
      ? await Lead.findOne({ _id: req.params.id, ...scope })
          .select(CP_LEAD_SELECT)
          .populate('project', 'name')
          .lean()
      : null;
    if (!cpLead) {
      res.status(404);
      throw new Error('Lead not found');
    }
    const [view] = await buildCpLeadViews([cpLead], req.user.organization);
    return res.json({ success: true, data: view });
  }

  const findFilter = { _id: req.params.id, organization: req.user.organization };

  const lead = await Lead.findOne(findFilter)
    .populate('project', 'name targetRevenue location')
    .populate('assignedTo', 'firstName lastName email')
    .populate('channelPartnerAttribution.partners.channelPartner', 'firmName')
    .populate('channelPartnerAttribution.partners.agent', 'name')
    // SP4+ — CP push uses `agentUser` (User ref). Populate so the dev UI can
    // render the agent's name on LeadDetail instead of "Agent: —".
    .populate('channelPartnerAttribution.partners.agentUser', 'firstName lastName email');

  if (!lead) {
    res.status(404);
    throw new Error('Lead not found');
  }

  verifyProjectAccess(req, res, lead.project?._id || lead.project);

  // Add logic here to ensure a Sales Executive can only view their own lead details
  if (
    req.user.role === 'Sales Executive' &&
    lead.assignedTo && 
    lead.assignedTo._id.toString() !== req.user._id.toString()
  ) {
    res.status(403);
    throw new Error('You can only open leads that are assigned to you.');
  }

  // Get recent interactions count
  const recentInteractionsCount = await Interaction.countDocuments({
    lead: lead._id,
    createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } // Last 7 days
  });

  res.json({
    success: true,
    data: {
      ...lead.toObject(),
      recentInteractionsCount,
      virtualFields: {
        fullName: lead.fullName,
        scoreStatus: lead.scoreStatus,
        followUpUrgency: lead.followUpUrgency,
        engagementLevel: lead.engagementLevel
      }
    }
  });
});

/**
 * @desc    Re-run AI enrichment for a lead
 * @route   POST /api/leads/:id/enrich
 * @access  Private
 */
const enrichLead = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });

  if (!lead) {
    res.status(404);
    throw new Error('Lead not found');
  }

  verifyProjectAccess(req, res, lead.project);

  // Optionally update the research source URLs before re-running
  const { sources } = req.body;
  if (sources && typeof sources === 'object') {
    if (typeof sources.linkedinUrl === 'string') {
      lead.enrichment.sources.linkedinUrl = sources.linkedinUrl.trim();
    }
    if (typeof sources.companyWebsite === 'string') {
      lead.enrichment.sources.companyWebsite = sources.companyWebsite.trim();
    }
    if (Array.isArray(sources.articleUrls)) {
      lead.enrichment.sources.articleUrls = sources.articleUrls
        .filter((u) => typeof u === 'string' && u.trim())
        .map((u) => u.trim());
    }
  }

  if (!hasEnrichmentSources(lead.enrichment)) {
    res.status(400);
    throw new Error(
      'At least one research source URL (LinkedIn, company website, or article) is required.'
    );
  }

  lead.enrichment.status = 'pending';
  lead.enrichment.error = '';
  await lead.save();

  setImmediate(() => runLeadEnrichment(lead._id, req.user._id));

  res.status(202).json({
    success: true,
    status: 'pending',
    message: 'Lead enrichment started. Poll the lead detail endpoint for results.',
  });
});

/**
 * @desc    Update a lead
 * @route   PUT /api/leads/:id
 * @access  Private
 */
const updateLead = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });

  if (!lead) {
    res.status(404);
    throw new Error('Lead not found');
  }

  verifyProjectAccess(req, res, lead.project);

  // Add logic here to ensure a Sales Executive can only update their own lead
  if (
    req.user.role === 'Sales Executive' &&
    lead.assignedTo && 
    lead.assignedTo.toString() !== req.user._id.toString()
  ) {
    res.status(403);
    throw new Error('You can only change leads that are assigned to you.');
  }

  // The enrichment sub-document is AI-owned: it is managed only by createLead
  // and the /enrich endpoint. Drop any client-supplied enrichment payload so its
  // status/summary/signals cannot be forged through a plain lead update.
  // The same goes for every other server-owned field (organization, scores,
  // import keys, CP push links, status history…) and for Mongo operators.
  // Channel partner details are merged into what is saved, never written over
  // it: approval status, who tagged the lead, the history and each partner's
  // own-user link stay, and a real change adds one history entry.
  const cpAttributionUpdate = buildChannelPartnerAttributionUpdate(
    lead.channelPartnerAttribution,
    req.body?.channelPartnerAttribution,
    { userId: req.user._id },
  );
  req.body = stripServerOwnedLeadFields(req.body, { mode: 'update' });
  delete req.body.channelPartnerAttribution;

  // Moving a lead to another project: the project must belong to this
  // organization and the user must have access to it (same checks as create).
  const projectChanging = Boolean(req.body.project) && String(req.body.project) !== String(lead.project);
  if (projectChanging) {
    const newProject = await Project.findOne({
      _id: req.body.project,
      organization: req.user.organization,
    }).select('_id');
    if (!newProject) {
      res.status(404);
      throw new Error('Project not found or you do not have permission to access it.');
    }
    verifyProjectAccess(req, res, req.body.project);
  }

  // SP4 — remember the prior status so we can detect a developer-driven
  // status change on a CP-attributed lead (fires cp_lead_status_changed).
  const previousStatus = lead.status;

  // 2026-06 refactor: validate any status change against the state machine
  // BEFORE persisting, so an illegal move (e.g. New → Booked) is rejected whole.
  const statusChanging = req.body.status && req.body.status !== previousStatus;
  if (statusChanging) {
    try {
      assertTransition(previousStatus, req.body.status);
    } catch (e) {
      res.status(400);
      throw new Error(e.message);
    }
    req.body.statusChangedAt = new Date();
  }

  // 2026-06 refactor: priority is timeline-derived. Never trust a client-sent
  // priority; recompute it whenever the timeline is part of the update.
  delete req.body.priority;
  if (req.body.requirements && Object.prototype.hasOwnProperty.call(req.body.requirements, 'timeline')) {
    req.body.priority = derivePriorityFromTimeline(req.body.requirements.timeline);
  }

  // Track what fields are being updated
  const updatedFields = Object.keys(req.body);
  const scoreAffectingFields = ['budget', 'requirements', 'status', 'qualificationStatus'];
  const shouldRecalculateScore = updatedFields.some(field => scoreAffectingFields.includes(field));

  // Update the lead
  const leadUpdate = cpAttributionUpdate
    ? {
        $set: { ...req.body, ...cpAttributionUpdate.set },
        $push: { 'channelPartnerAttribution.history': cpAttributionUpdate.historyEntry },
      }
    : req.body;
  const updatedLead = await Lead.findByIdAndUpdate(req.params.id, leadUpdate, {
    new: true,
    runValidators: true,
  }).populate('project', 'name location').populate('assignedTo', 'firstName lastName');

  // 2026-06 refactor: record the status change in history (findByIdAndUpdate
  // bypasses the pre-save hook, so we append explicitly). Increment revivedCount
  // when entering 'Revived'.
  if (statusChanging) {
    const histEntry = { status: updatedLead.status, changedAt: req.body.statusChangedAt, changedBy: req.user._id };
    const update = { $push: { statusHistory: histEntry } };
    if (updatedLead.status === 'Revived') update.$inc = { revivedCount: 1 };
    try {
      await Lead.updateOne({ _id: updatedLead._id }, update);
      updatedLead.statusHistory.push(histEntry);
      if (updatedLead.status === 'Revived') updatedLead.revivedCount = (updatedLead.revivedCount || 0) + 1;
    } catch (histErr) {
      // The status change itself already succeeded; do not fail the request.
      console.error('[updateLead] statusHistory write failed (transition committed):', histErr?.message);
    }
  }

  // If score-affecting fields were updated, trigger recalculation
  if (shouldRecalculateScore) {
    addLeadScoreUpdateJob(updatedLead._id, { delay: 1000 });
  }

  // Keep the CP side (prospect + notifications) in lockstep on a status change.
  await handleLeadStatusChangeSideEffects(updatedLead, previousStatus, updatedLead.status, req.user);

  // A channel partner tagged outside its approved projects is allowed, with a
  // warning — asked only when this save changed the channel partner or the project.
  const cpTag = updatedLead.channelPartnerAttribution;
  const warnings = (cpAttributionUpdate || projectChanging) && cpTag?.viaChannelPartner
    ? await cpProjectWarnings({
        organizationId: req.user.organization,
        projectId: updatedLead.project,
        partners: cpTag.partners,
        subject: 'lead',
      })
    : [];

  res.json({
    success: true,
    data: updatedLead,
    ...(warnings.length > 0 ? { warnings } : {}),
    message: shouldRecalculateScore ?
      'Lead updated successfully. Score recalculation in progress.' :
      'Lead updated successfully.'
  });
});

/**
 * @desc    Delete a lead
 * @route   DELETE /api/leads/:id
 * @access  Private (Management roles only)
 */
const deleteLead = asyncHandler(async (req, res) => {
  const lead = await Lead.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });

  if (!lead) {
    res.status(404);
    throw new Error('Lead not found');
  }

  verifyProjectAccess(req, res, lead.project);

  // Only allow deletion if lead is not booked
  if (lead.status === 'Booked') {
    res.status(400);
    throw new Error('Cannot delete a booked lead. Please change status first.');
  }

  // Delete associated interactions first
  await Interaction.deleteMany({ lead: req.params.id });

  // Delete the lead
  await lead.deleteOne();

  res.json({
    success: true,
    message: 'Lead and associated interactions deleted successfully'
  });
});

/**
 * @desc    Add an interaction to a lead
 * @route   POST /api/leads/:id/interactions
 * @access  Private
 */
const addInteractionToLead = asyncHandler(async (req, res) => {
  const { type, content, outcome, direction, nextAction, scheduledAt } = req.body;
  const leadId = req.params.id;

  // Validate required fields
  if (!type || !content) {
    res.status(400);
    throw new Error('Interaction type and content are required');
  }

  const lead = await Lead.findOne({
    _id: leadId,
    organization: req.user.organization,
  });

  if (!lead) {
    res.status(404);
    throw new Error('Lead not found');
  }

  verifyProjectAccess(req, res, lead.project);

  // Check if Sales Executive can add interactions to this lead
  if (
    req.user.role === 'Sales Executive' &&
    lead.assignedTo && 
    lead.assignedTo.toString() !== req.user._id.toString()
  ) {
    res.status(403);
    throw new Error('You can only add interactions to your assigned leads');
  }

  const interaction = new Interaction({
    ...req.body,
    lead: leadId,
    user: req.user._id, // Logged-in user
    organization: req.user.organization,
  });

  const createdInteraction = await interaction.save();

  // Update follow-up schedule if nextAction is provided
  if (nextAction && scheduledAt) {
    lead.followUpSchedule = {
      nextFollowUpDate: new Date(scheduledAt),
      followUpType: type,
      notes: nextAction,
      isOverdue: false
    };
    await lead.save();
  }

  // Update engagement metrics
  lead.engagementMetrics.totalInteractions += 1;
  lead.engagementMetrics.lastInteractionDate = new Date();
  lead.engagementMetrics.lastInteractionType = type;
  
  // Update activity summary if the method exists
  if (typeof lead.updateActivitySummary === 'function') {
    lead.updateActivitySummary(type.toLowerCase().replace(' ', '_'));
  }
  
  await lead.save();

  // Trigger score recalculation in background
  addLeadScoreUpdateJob(leadId, { delay: 2000 });

  res.status(201).json({
    success: true,
    data: createdInteraction,
    message: 'Interaction added successfully'
  });
});

/**
 * @desc    Get all interactions for a lead
 * @route   GET /api/leads/:id/interactions
 * @access  Private
 */
const getLeadInteractions = asyncHandler(async (req, res) => {
  const { page = 1, limit = 10, type, startDate, endDate } = req.query;
  
  const lead = await Lead.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });

  if (!lead) {
    res.status(404);
    throw new Error('Lead not found');
  }

  verifyProjectAccess(req, res, lead.project);

  // Check if Sales Executive can view interactions for this lead
  if (
    req.user.role === 'Sales Executive' &&
    lead.assignedTo && 
    lead.assignedTo.toString() !== req.user._id.toString()
  ) {
    res.status(403);
    throw new Error('You can only view interactions for your assigned leads');
  }

  const query = { lead: req.params.id };
  
  // Apply filters
  if (type) query.type = type;
  if (startDate && endDate) {
    query.createdAt = {
      $gte: new Date(startDate),
      $lte: new Date(endDate)
    };
  }

  const interactions = await Interaction.find(query)
    .populate('user', 'firstName lastName')
    .sort({ createdAt: -1 }) // Show most recent first
    .limit(limit * 1)
    .skip((page - 1) * limit);

  const total = await Interaction.countDocuments(query);

  res.json({
    success: true,
    data: {
      interactions,
      pagination: {
        totalPages: Math.ceil(total / limit),
        currentPage: parseInt(page),
        total,
        hasNextPage: page < Math.ceil(total / limit),
        hasPrevPage: page > 1
      }
    }
  });
});

/**
 * @desc    Assign lead to sales executive
 * @route   PUT /api/leads/:id/assign
 * @access  Private (Management roles)
 */
const assignLead = asyncHandler(async (req, res) => {
  const { assignedTo } = req.body;
  
  if (!assignedTo) {
    res.status(400);
    throw new Error('Choose who to assign the lead to.');
  }

  const lead = await Lead.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });

  if (!lead) {
    res.status(404);
    throw new Error('Lead not found');
  }

  verifyProjectAccess(req, res, lead.project);

  // Update the assignment
  lead.assignedTo = assignedTo;
  await lead.save();

  // Trigger score recalculation since assignment affects prioritization
  addLeadScoreUpdateJob(lead._id, { delay: 1000 });

  const updatedLead = await Lead.findById(lead._id)
    .populate('assignedTo', 'firstName lastName email')
    .populate('project', 'name');

  res.json({
    success: true,
    data: updatedLead,
    message: 'Lead assigned successfully'
  });
});

/**
 * @desc    Quick status change (detail-page three-dots) — enforces the state machine
 * @route   PATCH /api/leads/:id/status
 * @access  Private (LEADS.UPDATE)
 */
const changeLeadStatus = asyncHandler(async (req, res) => {
  const { status, note } = req.body;
  if (!status) {
    res.status(400);
    throw new Error('A target status is required.');
  }

  const lead = await Lead.findOne({ _id: req.params.id, organization: req.user.organization });
  if (!lead) {
    res.status(404);
    throw new Error('Lead not found');
  }

  verifyProjectAccess(req, res, lead.project);

  if (
    req.user.role === 'Sales Executive' &&
    lead.assignedTo &&
    lead.assignedTo.toString() !== req.user._id.toString()
  ) {
    res.status(403);
    throw new Error('You can only change leads that are assigned to you.');
  }

  const previousStatus = lead.status;
  try {
    assertTransition(previousStatus, status);
  } catch (e) {
    res.status(400);
    throw new Error(e.message);
  }

  lead.status = status;
  lead.statusHistory.push({ status, changedAt: new Date(), changedBy: req.user._id, note: note || '' });
  if (status === 'Revived') lead.revivedCount = (lead.revivedCount || 0) + 1;
  await lead.save(); // pre-save stamps statusChangedAt and keeps priority in sync

  // Keep the CP side (prospect + notifications) in lockstep on a status change.
  await handleLeadStatusChangeSideEffects(lead, previousStatus, status, req.user);

  res.json({ success: true, data: lead, message: `Status updated to ${status}.` });
});

/**
 * @desc    Bulk update leads
 * @route   PUT /api/leads/bulk-update
 * @access  Private (Management roles)
 */
const bulkUpdateLeads = asyncHandler(async (req, res) => {
  const { leadIds } = req.body;
  // Server-owned fields cannot be set in bulk either.
  const updateData = stripServerOwnedLeadFields(req.body.updateData, { mode: 'update' });
  // Channel partner details are changed one lead at a time (PUT /api/leads/:id),
  // where they are merged into each lead's saved details and history. Writing
  // one object over many leads here would erase that history.
  delete updateData.channelPartnerAttribution;

  if (!leadIds || !Array.isArray(leadIds) || leadIds.length === 0) {
    res.status(400);
    throw new Error('Choose at least one lead.');
  }

  if (!updateData || Object.keys(updateData).length === 0) {
    res.status(400);
    throw new Error('Choose what to change on these leads.');
  }

  // Ensure leads belong to user's organization and accessible projects
  const leads = await Lead.find({
    _id: { $in: leadIds },
    organization: req.user.organization,
    ...projectAccessFilter(req),
  });

  if (leads.length !== leadIds.length) {
    res.status(400);
    throw new Error('Some of these leads could not be found, or you are not allowed to change them.');
  }

  // Perform bulk update
  const result = await Lead.updateMany(
    { 
      _id: { $in: leadIds },
      organization: req.user.organization 
    },
    { 
      ...updateData,
      lastScoreUpdate: new Date() // Update score timestamp
    }
  );

  // Check if score-affecting fields were updated
  const scoreAffectingFields = ['budget', 'requirements', 'status', 'qualificationStatus'];
  const shouldRecalculateScores = Object.keys(updateData).some(field => 
    scoreAffectingFields.includes(field)
  );

  // Trigger score recalculation for all updated leads if needed
  if (shouldRecalculateScores) {
    leadIds.forEach(leadId => {
      addLeadScoreUpdateJob(leadId, { delay: Math.random() * 5000 }); // Random delay 0-5 seconds
    });
  }

  res.json({
    success: true,
    message: `${result.modifiedCount} leads updated successfully`,
    data: {
      matchedCount: result.matchedCount,
      modifiedCount: result.modifiedCount,
      scoreRecalculationTriggered: shouldRecalculateScores
    }
  });
});

/**
 * @desc    Get lead statistics for dashboard
 * @route   GET /api/leads/stats
 * @access  Private (Management roles)
 */
const getLeadStats = asyncHandler(async (req, res) => {
  const { period = 30 } = req.query;
  
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - parseInt(period));
  
  const query = {
    organization: req.user.organization,
    ...projectAccessFilter(req),
    createdAt: { $gte: startDate }
  };

  // Sales Executives can only see their own stats
  if (req.user.role === 'Sales Executive') {
    query.assignedTo = req.user._id;
  }

  const stats = await Lead.aggregate([
    { $match: query },
    {
      $group: {
        _id: null,
        totalLeads: { $sum: 1 },
        avgScore: { $avg: '$score' },
        highPriorityLeads: {
          $sum: { $cond: [{ $eq: ['$priority', 'High'] }, 1, 0] }
        },
        criticalPriorityLeads: {
          $sum: { $cond: [{ $eq: ['$priority', 'High'] }, 1, 0] }
        },
        qualifiedLeads: {
          $sum: { $cond: [{ $eq: ['$qualificationStatus', 'Qualified'] }, 1, 0] }
        },
        bookedLeads: {
          $sum: { $cond: [{ $eq: ['$status', 'Booked'] }, 1, 0] }
        },
        lostLeads: {
          $sum: { $cond: [{ $eq: ['$status', 'Lost'] }, 1, 0] }
        }
      }
    }
  ]);

  const result = stats[0] || {
    totalLeads: 0,
    avgScore: 0,
    highPriorityLeads: 0,
    criticalPriorityLeads: 0,
    qualifiedLeads: 0,
    bookedLeads: 0,
    lostLeads: 0
  };

  // Calculate conversion rate
  result.conversionRate = result.totalLeads > 0 ? 
    ((result.bookedLeads / result.totalLeads) * 100).toFixed(2) : 0;

  res.json({
    success: true,
    data: {
      period: `${period} days`,
      stats: result
    }
  });
});

// ====================================================================
// SP4 — CROSS-ORG LEAD REGISTRATIONS QUEUE (developer-side)
// ====================================================================

/**
 * @desc    Developer's queue of CP-pushed leads awaiting accept/reject.
 *          Returns each lead enriched with CP org name, agent (User) info,
 *          and a single best duplicate-match by recency (same project,
 *          same email OR phone, status != 'pending', within 60 days).
 * @route   GET /api/leads/registrations
 * @access  Private — leads:view
 */
const getLeadRegistrations = asyncHandler(async (req, res) => {
  const orgId = req.user.organization;
  const baseFilter = {
    organization: orgId,
    status: 'pending',
    sourceProspect: { $ne: null },
    ...projectAccessFilter(req),
  };

  const leads = await Lead.find(baseFilter)
    .populate('project', 'name')
    .populate('sourceProspect', 'notes firstName lastName phone')
    .populate('channelPartnerAttribution.partners.channelPartner', 'firmName channelPartnerOrg')
    .populate('channelPartnerAttribution.partners.agentUser', 'firstName lastName email')
    .sort({ createdAt: -1 })
    .lean();

  const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  const enriched = await Promise.all(
    leads.map(async (lead) => {
      // CP org display name via partners[0].channelPartner.channelPartnerOrg.
      let cpOrgName = null;
      const cpRecord = lead.channelPartnerAttribution?.partners?.[0]?.channelPartner;
      if (cpRecord?.channelPartnerOrg) {
        const cpOrg = await Organization.findById(cpRecord.channelPartnerOrg)
          .select('name')
          .lean();
        cpOrgName = cpOrg?.name || null;
      }

      // Single best duplicate-match by recency (SP4 plan Decision 3).
      const dupOr = [];
      if (lead.email) dupOr.push({ email: lead.email });
      if (lead.phone) dupOr.push({ phone: lead.phone });
      let duplicateMatch = null;
      if (dupOr.length > 0 && (lead.project?._id || lead.project)) {
        const dup = await Lead.findOne({
          organization: orgId,
          project: lead.project?._id || lead.project,
          status: { $ne: 'pending' },
          createdAt: { $gte: sixtyDaysAgo },
          _id: { $ne: lead._id },
          $or: dupOr,
        })
          .select('_id firstName lastName createdAt')
          .sort({ createdAt: -1 })
          .lean();
        if (dup) {
          const daysAgo = Math.round(
            (Date.now() - new Date(dup.createdAt).getTime()) / (24 * 60 * 60 * 1000)
          );
          duplicateMatch = {
            _id: dup._id,
            name: `${dup.firstName} ${dup.lastName || ''}`.trim(),
            lastContactedDaysAgo: daysAgo,
          };
        }
      }

      return { ...lead, cpOrgName, duplicateMatch };
    })
  );

  res.json({ success: true, data: enriched });
});

/**
 * @desc    Accept or reject a CP-submitted (pending) lead. Accept moves the
 *          lead to status 'New' and approves attribution. Reject moves it to
 *          'Lost', rejects attribution, and appends an Interaction note as
 *          the audit trail.
 * @route   PATCH /api/leads/:id/registration
 * @access  Private — leads:update
 */
const decideLeadRegistration = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400);
    throw new Error('We could not find that lead.');
  }
  const { action, note } = req.body || {};
  if (!['accept', 'reject'].includes(action)) {
    res.status(400);
    throw new Error('action must be "accept" or "reject"');
  }

  const lead = await Lead.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });
  if (!lead) {
    res.status(404);
    throw new Error('Lead not found');
  }
  if (lead.status !== 'pending' || !lead.sourceProspect) {
    res.status(409);
    throw new Error('This lead is not in the registrations queue');
  }

  // The decision is kept on the lead with the developer's note. The note is
  // written for the channel partner: when the registration is not accepted it
  // is the reason the channel partner is shown (utils/cpLeadView.js).
  const recordDecision = (status) => {
    if (!lead.channelPartnerAttribution) return;
    lead.channelPartnerAttribution.status = status;
    if (!Array.isArray(lead.channelPartnerAttribution.history)) lead.channelPartnerAttribution.history = [];
    lead.channelPartnerAttribution.history.push({
      at: new Date(),
      by: req.user._id,
      action: REGISTRATION_DECISION_ACTIONS[status],
      note: String(note || '').trim(),
    });
  };

  if (action === 'accept') {
    lead.status = 'New';
    recordDecision('approved');
    // SP4+ — auto-assign the lead to the developer user who accepted it.
    // They explicitly chose to take it; better than leaving 'Unassigned'.
    if (!lead.assignedTo) {
      lead.assignedTo = req.user._id;
    }
  } else {
    lead.status = 'Lost';
    recordDecision('rejected');
    await Interaction.create({
      lead: lead._id,
      organization: req.user.organization,
      type: 'Note',
      content: `Registration rejected${note ? ': ' + String(note).trim() : ''}`,
      createdBy: req.user._id,
      user: req.user._id,
    });
  }
  await lead.save();

  // Sync the source Prospect on the CP side so the CP doesn't see a stale status.
  await syncProspectStatusFromLead(lead, lead.status, req.user);

  // Kick the lead-scoring job so the dev sees a meaningful score (not 0/100)
  // shortly after acceptance. Best-effort; non-fatal.
  if (action === 'accept') {
    try { addLeadScoreUpdateJob(lead._id, { delay: 1500 }); } catch { /* fallback no-op */ }
  }

  // Notify CP side — agent (single) + CP Manager/Owner (broadcast, agent excluded).
  try {
    // Every channel partner on the lead is told, not only the first one.
    const targets = await attributedCpTargets(lead);

    const type =
      action === 'accept' ? 'lead_registration_accepted' : 'lead_registration_rejected';
    const title = action === 'accept' ? 'Registration accepted by the developer' : 'Registration not accepted by the developer';
    const message =
      `${lead.firstName} ${lead.lastName || ''}`.trim() +
      (note ? ` — ${action === 'accept' ? 'note' : 'reason'}: ${String(note).trim()}` : '');

    await notifyAttributedCps(targets, {
      type,
      title,
      message,
      actionUrl: '/partner/prospects',
      relatedEntity: { entityType: 'Lead', entityId: lead._id, displayLabel: lead.firstName },
      actor: req.user._id,
    });
  } catch (notifyErr) {
    console.error('[decideLeadRegistration] notification failed (non-fatal):', notifyErr?.message);
  }

  res.json({ success: true, data: lead.toObject() });
});

/**
 * @desc    Developer accepts or rejects a CP-proposed status change.
 * @route   PATCH /api/leads/:id/proposal
 * @access  Private — leads:update
 */
const decideLeadProposal = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400);
    throw new Error('We could not find that lead.');
  }
  const { action, note } = req.body || {};
  if (!['accept', 'reject'].includes(action)) {
    res.status(400);
    throw new Error('action must be "accept" or "reject"');
  }

  const lead = await Lead.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });
  if (!lead) {
    res.status(404);
    throw new Error('Lead not found');
  }
  if (!lead.proposedStatusChange || !lead.proposedStatusChange.status) {
    res.status(409);
    throw new Error('No status proposal is currently pending on this lead');
  }

  const proposedStatus = lead.proposedStatusChange.status;
  const proposedBy = lead.proposedStatusChange.proposedBy;
  const proposedNote = lead.proposedStatusChange.note;

  if (action === 'accept') {
    const oldStatus = lead.status;
    lead.status = proposedStatus;
    await Interaction.create({
      lead: lead._id,
      organization: req.user.organization,
      type: 'Note',
      content: `Status updated via CP proposal: ${oldStatus} → ${proposedStatus}${
        note ? ` — ${String(note).trim()}` : ''
      }${proposedNote ? ` (CP note: ${proposedNote})` : ''}`,
      createdBy: req.user._id,
      user: req.user._id,
    });
  } else {
    await Interaction.create({
      lead: lead._id,
      organization: req.user.organization,
      type: 'Note',
      content: `Status proposal rejected: ${proposedStatus}${note ? ` — ${String(note).trim()}` : ''}`,
      createdBy: req.user._id,
      user: req.user._id,
    });
  }
  lead.proposedStatusChange = null;
  await lead.save();

  // Sync the source Prospect on the CP side (only on accept; reject doesn't
  // change the lead's effective status so nothing to mirror).
  if (action === 'accept') {
    await syncProspectStatusFromLead(lead, lead.status, req.user);
  }

  // Tell the channel partner who asked for the change — the person who made
  // the request, the person looking after the client at that firm, and that
  // firm's managers. A lead shared between firms does not send it to the
  // first firm on the list.
  try {
    const type =
      action === 'accept' ? 'lead_status_proposal_accepted' : 'lead_status_proposal_rejected';
    const title =
      action === 'accept'
        ? `Status change accepted: ${proposedStatus}`
        : `Status change not accepted: ${proposedStatus}`;
    const message =
      `${lead.firstName} ${lead.lastName || ''}`.trim() +
      (note ? ` — ${String(note).trim()}` : '');
    const props = {
      type,
      title,
      message,
      actionUrl: '/partner/prospects',
      relatedEntity: { entityType: 'Lead', entityId: lead._id, displayLabel: lead.firstName },
      actor: req.user._id,
    };

    const targets = await attributedCpTargets(lead);
    const proposer = proposedBy
      ? await User.findById(proposedBy).select('organization').lean()
      : null;
    await notifyAttributedCps(proposalNotifyTargets(targets, proposedBy, proposer?.organization), props);
  } catch (notifyErr) {
    console.error('[decideLeadProposal] notification failed (non-fatal):', notifyErr?.message);
  }

  res.json({ success: true, data: lead.toObject() });
});

// ====================================================================
// FIXED EXPORTS - ALL FUNCTIONS PROPERLY EXPORTED
// ====================================================================

export {
  createLead,
  getLeads,
  getLeadById,
  enrichLead,
  updateLead,
  deleteLead,
  addInteractionToLead,      // FIXED: Now properly exported
  getLeadInteractions,       // FIXED: Now properly exported
  assignLead,
  changeLeadStatus,
  bulkUpdateLeads,
  getLeadStats,
  // SP4 — cross-org lead registrations queue
  getLeadRegistrations,
  decideLeadRegistration,
  // SP4 — status proposal decision (developer side)
  decideLeadProposal,
};