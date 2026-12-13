// File: controllers/tallyController.js
// Tally by files: the names the company uses in Tally, making a file for a
// period, the history of files, and comparing a file exported from Tally.
// Every route needs `accounting:tally` (routes/tallyRoutes.js).

import asyncHandler from 'express-async-handler';
import Project from '../models/projectModel.js';
import { logAuditEvent } from '../utils/auditLogger.js';
import {
  getSettings, saveSettings, planExport, makeExport, takeBack, listExports, getExport, exportFile,
  presentExport, listAttention, markAttentionDone, sentStatus, compareWithTally, projectScope,
} from '../services/tally/tallyService.js';
import { TALLY_KINDS } from '../models/tallySentItemModel.js';

const orgOf = (req) => req.user.organization;
/** null = every project (owner); otherwise the projects this person may open. */
const accessOf = (req) => (req.hasFullProjectAccess || req.isOwner ? null : req.accessibleProjectIds || []);

const fail = (res, err) => {
  if (err?.statusCode) res.status(err.statusCode);
  throw err;
};

const audit = (req, action, message) =>
  logAuditEvent({
    action,
    severity: 'info',
    message,
    actor: { userId: req.user._id, email: req.user.email },
    organization: orgOf(req),
    req,
  });

const ITEM_LIMIT = 300;
const previewItems = (plan) =>
  [...plan.masters, ...plan.vouchers].slice(0, ITEM_LIMIT).map((e) => ({
    kind: e.kind, key: e.key, label: e.label, date: e.date, amountPaise: e.amountPaise ?? null, state: e.state, sentBefore: e.sentBefore || null,
  }));

const readBody = (req) => ({
  from: req.body?.from,
  to: req.body?.to,
  project: req.body?.project || null,
  everything: req.body?.everything === true,
});

// @route GET /api/tally/settings
export const getTallySettings = asyncHandler(async (req, res) => {
  const [data, projects] = await Promise.all([
    getSettings(orgOf(req)),
    Project.find({ organization: orgOf(req), ...projectScopeForList(req) }).select('name').sort({ name: 1 }).lean(),
  ]);
  res.json({ success: true, data: { ...data, projects: projects.map((p) => ({ id: String(p._id), name: p.name })) } });
});

const projectScopeForList = (req) => {
  const scope = projectScope(null, accessOf(req));
  return scope.project ? { _id: scope.project } : {};
};

// @route PUT /api/tally/settings
export const saveTallySettings = asyncHandler(async (req, res) => {
  try {
    const data = await saveSettings(orgOf(req), req.body?.settings ?? req.body, req.user._id);
    audit(req, 'TALLY_SETTINGS_SAVED', 'Tally names saved');
    res.json({ success: true, data, message: 'Your Tally names are saved.' });
  } catch (err) { fail(res, err); }
});

// @route POST /api/tally/preview
export const previewTallyExport = asyncHandler(async (req, res) => {
  try {
    const plan = await planExport({ organization: orgOf(req), ...readBody(req), accessibleProjectIds: accessOf(req) });
    res.json({
      success: true,
      data: {
        period: plan.period,
        everything: plan.everything,
        problems: plan.problems,
        counts: plan.counts,
        items: previewItems(plan),
        moreItems: Math.max(0, plan.masters.length + plan.vouchers.length - ITEM_LIMIT),
        heldBack: plan.heldBack.slice(0, ITEM_LIMIT),
        attention: plan.attention,
        limitedToYourProjects: accessOf(req) != null,
      },
    });
  } catch (err) { fail(res, err); }
});

// @route POST /api/tally/exports
export const createTallyExport = asyncHandler(async (req, res) => {
  try {
    const exp = await makeExport({ organization: orgOf(req), user: req.user, ...readBody(req), accessibleProjectIds: accessOf(req) });
    audit(req, 'TALLY_FILE_MADE', `Tally file made for ${exp.from} to ${exp.to}: ${exp.masters.length} ledgers, ${exp.vouchers.length} entries`);
    res.status(201).json({ success: true, data: presentExport(exp), message: 'Your Tally file is ready.' });
  } catch (err) { fail(res, err); }
});

// @route GET /api/tally/exports
export const listTallyExports = asyncHandler(async (req, res) => {
  const data = await listExports(orgOf(req), { limit: Number(req.query.limit) || 30 });
  res.json({ success: true, data });
});

// @route GET /api/tally/exports/:id
export const getTallyExport = asyncHandler(async (req, res) => {
  try {
    const exp = await getExport(orgOf(req), req.params.id);
    res.json({ success: true, data: presentExport(exp) });
  } catch (err) { fail(res, err); }
});

// @route GET /api/tally/exports/:id/file?part=masters|vouchers|excel|csv
export const downloadTallyFile = asyncHandler(async (req, res) => {
  try {
    const exp = await getExport(orgOf(req), req.params.id);
    const file = await exportFile(exp, String(req.query.part || ''));
    audit(req, 'TALLY_FILE_DOWNLOADED', `Tally file ${file.fileName} downloaded`);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(file.buffer);
  } catch (err) { fail(res, err); }
});

// @route POST /api/tally/exports/:id/send-again
export const takeBackTallyExport = asyncHandler(async (req, res) => {
  try {
    const { exp, restored, removed } = await takeBack({ organization: orgOf(req), exportId: req.params.id, user: req.user });
    audit(req, 'TALLY_FILE_TAKEN_BACK', `Tally file ${exp.from} to ${exp.to} put back (${restored + removed} entries)`);
    res.json({
      success: true,
      data: presentExport(exp),
      message: `${restored + removed} item${restored + removed === 1 ? '' : 's'} will come again in your next Tally file.`,
    });
  } catch (err) { fail(res, err); }
});

// @route GET /api/tally/attention
export const getTallyAttention = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await listAttention(orgOf(req)) });
});

// @route POST /api/tally/attention/:id/done
export const doneTallyAttention = asyncHandler(async (req, res) => {
  try {
    const data = await markAttentionDone(orgOf(req), req.params.id, req.user._id);
    res.json({ success: true, data, message: 'Marked as fixed in Tally.' });
  } catch (err) { fail(res, err); }
});

// @route GET /api/tally/sent?kind=receipt&keys=a,b
export const getTallySentStatus = asyncHandler(async (req, res) => {
  const kind = String(req.query.kind || '');
  if (!TALLY_KINDS.includes(kind)) {
    res.status(400);
    throw new Error('Choose what to look up.');
  }
  const keys = String(req.query.keys || '').split(',').map((k) => k.trim()).filter(Boolean);
  res.json({ success: true, data: await sentStatus(orgOf(req), kind, keys) });
});

// @route POST /api/tally/compare  (multipart: file; optional from, to, project)
export const compareTallyFile = asyncHandler(async (req, res) => {
  if (!req.file) {
    res.status(400);
    throw new Error('Choose a file exported from Tally.');
  }
  try {
    const data = await compareWithTally({
      organization: orgOf(req),
      buffer: req.file.buffer,
      fileName: req.file.originalname,
      from: req.body?.from || null,
      to: req.body?.to || null,
      project: req.body?.project || null,
      accessibleProjectIds: accessOf(req),
    });
    audit(req, 'TALLY_COMPARED', `Compared a Tally file (${data.file.receipts} receipts) for ${data.period.from} to ${data.period.to}`);
    res.json({ success: true, data });
  } catch (err) { fail(res, err); }
});
