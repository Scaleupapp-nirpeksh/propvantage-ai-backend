// File: controllers/leadCaptureController.js
// Settings → Lead sources (website + iPhone app). Everything is scoped to the
// signed-in person's company; permissions are checked in routes/leadCaptureRoutes.js.

import asyncHandler from 'express-async-handler';
import mongoose from 'mongoose';
import User from '../models/userModel.js';
import Project from '../models/projectModel.js';
import LeadCaptureAdEvent from '../models/leadCaptureAdEventModel.js';
import LeadCaptureAdSettings, { AD_STAGES } from '../models/leadCaptureAdSettingsModel.js';
import LeadCaptureSource, { SOURCE_KINDS } from '../models/leadCaptureSourceModel.js';
import {
  listSources, saveSource, newAddress, websiteSnippets, getAdSettings, saveGoogle, newGoogleFileAddress,
  saveMeta, forgetMetaKey, adSettingsWithKey, adSettingsView, httpError,
} from '../services/leadcapture/sourceService.js';
import { listItems, getItem, dismissItem, takeInFile, itemView } from '../services/leadcapture/activityService.js';
import { makeLeadFromItem, takeIn } from '../services/leadcapture/intake.js';
import { sendMetaTest, retryEventNow } from '../services/leadcapture/adReporting/metaConversions.js';
import { sampleFor } from '../services/leadcapture/samples.js';

const org = (req) => req.user.organization;

/** @route GET /api/lead-capture/sources  @access lead_sources:view */
export const getSources = asyncHandler(async (req, res) => {
  const data = await listSources(org(req));
  res.json({ success: true, data });
});

/** @route GET /api/lead-capture/choices  @access lead_sources:view — projects and people for the pickers */
export const getChoices = asyncHandler(async (req, res) => {
  const [projects, people] = await Promise.all([
    Project.find({ organization: org(req) }).select('name').sort({ name: 1 }).lean(),
    User.find({ organization: org(req), isActive: true })
      .select('firstName lastName roleRef')
      .populate('roleRef', 'name')
      .sort({ firstName: 1 })
      .lean(),
  ]);
  res.json({
    success: true,
    data: {
      projects: projects.map((p) => ({ id: String(p._id), name: p.name })),
      people: people.map((u) => ({
        id: String(u._id),
        name: [u.firstName, u.lastName].filter(Boolean).join(' ') || 'Team member',
        role: u.roleRef?.name || '',
      })),
    },
  });
});

/** @route PUT /api/lead-capture/sources/:kind  @access lead_sources:manage — set up or change a source */
export const putSource = asyncHandler(async (req, res) => {
  const data = await saveSource(org(req), req.params.kind, req.user, req.body || {});
  res.json({ success: true, data, message: 'Saved.' });
});

/** @route POST /api/lead-capture/sources/:kind/new-address  @access lead_sources:manage */
export const postNewAddress = asyncHandler(async (req, res) => {
  const data = await newAddress(org(req), req.params.kind, req.user);
  res.json({ success: true, data, message: 'New address made. The old one no longer works.' });
});

/** @route GET /api/lead-capture/sources/website/snippet  @access lead_sources:view */
export const getSnippet = asyncHandler(async (req, res) => {
  const data = await websiteSnippets(org(req));
  res.json({ success: true, data });
});

/** @route POST /api/lead-capture/sources/:kind/test  @access lead_sources:manage — send a sample through, recorded as a test */
export const postTest = asyncHandler(async (req, res) => {
  const kind = req.params.kind;
  if (!SOURCE_KINDS.includes(kind)) throw httpError(404, 'That lead source does not exist.');
  const source = await LeadCaptureSource.findOne({ organization: org(req), kind }).lean();
  if (!source) throw httpError(400, 'Set this lead source up first.');
  const sample = sampleFor(kind);
  const result = await takeIn({
    organization: org(req),
    source,
    kind,
    channelHint: sample.channelHint,
    fields: sample.fields,
    extras: sample.extras,
    raw: sample.raw,
    email: sample.email,
    isTest: true,
    notify: false,
  });
  res.status(201).json({
    success: true,
    data: itemView(result.item.toObject ? result.item.toObject() : result.item),
    message: 'A test was sent through. It is in the list below and was not added to your leads.',
  });
});

/** @route GET /api/lead-capture/activity  @access lead_sources:view */
export const getActivity = asyncHandler(async (req, res) => {
  const data = await listItems(org(req), req.query || {});
  res.json({ success: true, data });
});

/** @route GET /api/lead-capture/activity/:id  @access lead_sources:view */
export const getActivityItem = asyncHandler(async (req, res) => {
  const data = await getItem(org(req), req.params.id);
  res.json({ success: true, data });
});

/** @route POST /api/lead-capture/activity/:id/make-lead  @access lead_sources:view + leads:create */
export const postMakeLead = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'We could not find that item.');
  const result = await makeLeadFromItem({ organization: org(req), itemId: req.params.id, user: req.user, edits: req.body || {} });
  if (!result.ok) {
    return res.status(result.status).json({
      success: false,
      message: result.message,
      ...(result.code ? { code: result.code } : {}),
      ...(result.existingLead ? { existingLead: result.existingLead } : {}),
    });
  }
  return res.status(201).json({
    success: true,
    data: { leadId: String(result.lead._id), item: await getItem(org(req), req.params.id) },
    message: 'Made into a lead.',
  });
});

/** @route POST /api/lead-capture/activity/:id/dismiss  @access lead_sources:view + leads:create */
export const postDismiss = asyncHandler(async (req, res) => {
  const data = await dismissItem(org(req), req.params.id, req.user);
  res.json({ success: true, data, message: 'Set aside.' });
});

/** @route POST /api/lead-capture/upload  @access lead_sources:manage — a lead file (Meta CSV, portal export) */
export const postUpload = asyncHandler(async (req, res) => {
  if (!req.file) throw httpError(400, 'Choose a lead file to upload.');
  const dryRun = req.body?.dryRun === true || req.body?.dryRun === 'true';
  const data = await takeInFile({
    organization: org(req),
    user: req.user,
    buffer: req.file.buffer,
    fileName: req.file.originalname,
    portal: req.body?.portal,
    projectId: req.body?.project || null,
    assignTo: req.body?.assignTo || null,
    dryRun,
  });
  res.status(dryRun ? 200 : 201).json({ success: true, data });
});

// ─── Telling the ads ──────────────────────────────────────────────────────

/** @route GET /api/lead-capture/ad-reporting  @access lead_sources:manage */
export const getAdReporting = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await getAdSettings(org(req)) });
});

/** @route PUT /api/lead-capture/ad-reporting/google  @access lead_sources:manage */
export const putGoogle = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await saveGoogle(org(req), req.user, req.body || {}), message: 'Saved.' });
});

/** @route POST /api/lead-capture/ad-reporting/google/new-address  @access lead_sources:manage */
export const postGoogleNewAddress = asyncHandler(async (req, res) => {
  res.json({
    success: true,
    data: await newGoogleFileAddress(org(req), req.user),
    message: 'New link made. Paste it into the schedule in Google Ads; the old link no longer works.',
  });
});

/** @route PUT /api/lead-capture/ad-reporting/meta  @access lead_sources:manage */
export const putMeta = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await saveMeta(org(req), req.user, req.body || {}), message: 'Saved.' });
});

/** @route DELETE /api/lead-capture/ad-reporting/meta/key  @access lead_sources:manage */
export const deleteMetaKey = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await forgetMetaKey(org(req), req.user), message: 'The key was removed and reporting to Meta is off.' });
});

/** @route POST /api/lead-capture/ad-reporting/meta/test  @access lead_sources:manage */
export const postMetaTest = asyncHandler(async (req, res) => {
  const settings = await adSettingsWithKey(org(req));
  const result = await sendMetaTest(settings?.toObject ? settings.toObject() : settings);
  await LeadCaptureAdSettings.updateOne(
    { organization: org(req) },
    { $set: { 'meta.lastTest': { at: new Date(), ok: result.ok, message: result.message } } }
  );
  const fresh = await LeadCaptureAdSettings.findOne({ organization: org(req) }).select('+google.fileTokenEnc').lean();
  res.status(result.ok ? 200 : 400).json({ success: result.ok, message: result.message, data: adSettingsView(fresh) });
});

const EVENT_STATUS = { waiting: 'Waiting to send', sent: 'Sent', failed: 'Will try again', given_up: 'Not sent' };

/** @route GET /api/lead-capture/ad-reporting/events  @access lead_sources:manage — what was told to Meta */
export const getAdEvents = asyncHandler(async (req, res) => {
  const events = await LeadCaptureAdEvent.find({ organization: org(req) })
    .sort({ createdAt: -1 })
    .limit(Math.min(parseInt(req.query.limit, 10) || 50, 200))
    .populate('lead', 'firstName lastName')
    .lean();
  res.json({
    success: true,
    data: events.map((e) => ({
      id: String(e._id),
      platform: e.platform,
      leadId: e.lead?._id ? String(e.lead._id) : null,
      leadName: [e.lead?.firstName, e.lead?.lastName].filter(Boolean).join(' '),
      stage: e.stage,
      stageLabel: AD_STAGES[e.stage] || e.stage,
      eventName: e.eventName,
      status: e.status,
      statusLabel: EVENT_STATUS[e.status] || e.status,
      reachedAt: e.eventTime,
      sentAt: e.sentAt,
      attempts: e.attempts,
      problem: e.lastError || '',
      canRetry: e.status === 'failed' || e.status === 'given_up',
    })),
  });
});

/** @route POST /api/lead-capture/ad-reporting/events/:id/retry  @access lead_sources:manage */
export const postRetryEvent = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'We could not find that.');
  const ev = await retryEventNow(org(req), req.params.id);
  if (!ev) throw httpError(404, 'We could not find that.');
  res.json({ success: true, message: 'It will be sent again within 15 minutes.' });
});
