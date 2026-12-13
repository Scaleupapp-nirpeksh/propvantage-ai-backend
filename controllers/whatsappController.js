// File: controllers/whatsappController.js
// Description: WhatsApp click-to-chat for the website and the phone app:
//   message texts per company (English + Hindi), settings, putting a message
//   together for a record, noting it as "prepared" on the timeline, document
//   share links, activity, PDFs for the phone's share sheet, and the
//   one-by-one reminder list. Sending follows the record's own view
//   permission (checked in services/whatsapp/context.js); editing texts and
//   settings needs messages:manage_templates (checked in the routes).

import asyncHandler from 'express-async-handler';
import mongoose from 'mongoose';
import Organization from '../models/organizationModel.js';
import Project from '../models/projectModel.js';
import { PERMISSIONS } from '../config/permissions.js';
import { projectIdAccessFilter } from '../utils/projectAccessHelper.js';
import {
  PLACEHOLDERS, CONTEXTS, SAMPLE_VALUES,
} from '../services/whatsapp/defaultTemplates.js';
import {
  listTemplates, saveTemplate, resetTemplate, createCustomTemplate, deleteCustomTemplate,
  getSettings, saveSettings,
} from '../services/whatsapp/templateStore.js';
import {
  getOptions, compose, logPrepared, listLinks, getActivity, getReminderQueue,
  createLinkFor, findLinkForChange,
} from '../services/whatsapp/messages.js';
import { switchOff, renew, linkView } from '../services/whatsapp/shareLinks.js';
import {
  can, fail, requirePermission, requireProjectAccess, DOCUMENT_PERMISSION,
} from '../services/whatsapp/context.js';
import {
  PDF_KINDS, renderDocument, loadSaleForDocs, loadTransactionForDocs, loadInvoiceForDocs,
} from '../services/whatsapp/documents.js';
import { suggestedMapLink } from '../services/whatsapp/text.js';

const MANAGE = PERMISSIONS.MESSAGES.MANAGE_TEMPLATES;
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });

// ─── Message texts ───────────────────────────────────────────────────────────

/** @route GET /api/whatsapp/templates — anyone signed in */
export const getTemplates = asyncHandler(async (req, res) => {
  const [templates, org] = await Promise.all([
    listTemplates(req.user.organization),
    Organization.findById(req.user.organization).select('name').lean(),
  ]);
  ok(res, {
    canManage: can(req, MANAGE),
    placeholders: PLACEHOLDERS,
    contexts: CONTEXTS,
    sampleValues: { ...SAMPLE_VALUES, company: org?.name || SAMPLE_VALUES.company },
    templates,
  });
});

/** @route PUT /api/whatsapp/templates/:key — messages:manage_templates */
export const updateTemplate = asyncHandler(async (req, res) => {
  ok(res, await saveTemplate(req.user.organization, req.params.key, req.body || {}, req.user._id));
});

/** @route POST /api/whatsapp/templates/:key/reset — messages:manage_templates */
export const resetTemplateText = asyncHandler(async (req, res) => {
  ok(res, await resetTemplate(req.user.organization, req.params.key, req.body?.language));
});

/** @route POST /api/whatsapp/templates — messages:manage_templates */
export const addTemplate = asyncHandler(async (req, res) => {
  ok(res, await createCustomTemplate(req.user.organization, req.body || {}, req.user._id), 201);
});

/** @route DELETE /api/whatsapp/templates/:key — messages:manage_templates */
export const removeTemplate = asyncHandler(async (req, res) => {
  await deleteCustomTemplate(req.user.organization, req.params.key);
  ok(res, { removed: true });
});

// ─── Settings ────────────────────────────────────────────────────────────────

const settingsView = async (req) => {
  const [settings, projects] = await Promise.all([
    getSettings(req.user.organization),
    Project.find({ organization: req.user.organization, ...projectIdAccessFilter(req) })
      .select('name location')
      .sort({ name: 1 })
      .lean(),
  ]);
  const byId = new Map(projects.map((p) => [String(p._id), p]));
  return {
    linkValidityDays: settings.linkValidityDays,
    defaultLanguage: settings.defaultLanguage,
    projectLocations: settings.projectLocations
      .filter((p) => byId.has(String(p.project)))
      .map((p) => ({ project: { _id: String(p.project), name: byId.get(String(p.project)).name }, link: p.link })),
    projects: projects.map((p) => ({ _id: String(p._id), name: p.name, suggestedLink: suggestedMapLink(p) })),
    canManage: can(req, MANAGE),
  };
};

/** @route GET /api/whatsapp/settings — anyone signed in */
export const getWhatsAppSettings = asyncHandler(async (req, res) => {
  ok(res, await settingsView(req));
});

/** @route PUT /api/whatsapp/settings — messages:manage_templates */
export const updateWhatsAppSettings = asyncHandler(async (req, res) => {
  const input = { ...(req.body || {}) };
  if (Object.prototype.hasOwnProperty.call(input, 'projectLocations')) {
    // A person changes only the projects they can see; others' links are kept.
    const [visible, all, current] = await Promise.all([
      Project.find({ organization: req.user.organization, ...projectIdAccessFilter(req) }).select('_id').lean(),
      Project.find({ organization: req.user.organization }).select('_id').lean(),
      getSettings(req.user.organization),
    ]);
    const visibleIds = new Set(visible.map((p) => String(p._id)));
    const sent = Array.isArray(input.projectLocations)
      ? input.projectLocations.filter((p) => visibleIds.has(String(p?.project?._id || p?.project || '')))
      : input.projectLocations;
    const kept = current.projectLocations
      .filter((p) => !visibleIds.has(String(p.project)))
      .map((p) => ({ project: String(p.project), link: p.link }));
    input.projectLocations = Array.isArray(sent) ? [...sent, ...kept] : sent;
    await saveSettings(req.user.organization, input, req.user._id, {
      validProjectIds: new Set(all.map((p) => String(p._id))),
    });
  } else {
    await saveSettings(req.user.organization, input, req.user._id);
  }
  ok(res, await settingsView(req));
});

// ─── Messages ────────────────────────────────────────────────────────────────

/** @route GET /api/whatsapp/options?type=&id= — the record's view permission */
export const getMessageOptions = asyncHandler(async (req, res) => {
  ok(res, await getOptions(req, String(req.query.type || ''), String(req.query.id || '')));
});

/** @route POST /api/whatsapp/compose — the record's view permission (+ the document's) */
export const composeMessage = asyncHandler(async (req, res) => {
  ok(res, await compose(req, req.body || {}));
});

/** @route POST /api/whatsapp/log — the record's view permission */
export const logMessage = asyncHandler(async (req, res) => {
  ok(res, await logPrepared(req, req.body || {}), 201);
});

/** @route GET /api/whatsapp/activity?type=&id= — the record's view permission */
export const getMessageActivity = asyncHandler(async (req, res) => {
  ok(res, await getActivity(req, String(req.query.type || ''), String(req.query.id || '')));
});

/** @route GET /api/whatsapp/reminders?kind=overdue|due&project=&language= — payments:view */
export const getReminders = asyncHandler(async (req, res) => {
  ok(res, await getReminderQueue(req, req.query || {}));
});

// ─── Share links ─────────────────────────────────────────────────────────────

/** @route GET /api/whatsapp/links?type=&id= — the record's view permission */
export const getLinks = asyncHandler(async (req, res) => {
  ok(res, await listLinks(req, String(req.query.type || ''), String(req.query.id || '')));
});

/** @route POST /api/whatsapp/links — the document's permission */
export const createLink = asyncHandler(async (req, res) => {
  ok(res, await createLinkFor(req, String(req.body?.kind || ''), String(req.body?.id || '')), 201);
});

const viewWithCreator = async (link) => {
  await link.populate('createdBy', 'firstName lastName');
  return linkView(link);
};

/** @route POST /api/whatsapp/links/:linkId/off — the document's permission */
export const switchOffLink = asyncHandler(async (req, res) => {
  const link = await findLinkForChange(req, req.params.linkId);
  await switchOff(link, req.user._id);
  ok(res, await viewWithCreator(link));
});

/** @route POST /api/whatsapp/links/:linkId/renew — the document's permission */
export const renewLink = asyncHandler(async (req, res) => {
  const link = await findLinkForChange(req, req.params.linkId);
  await renew(link);
  ok(res, await viewWithCreator(link));
});

// ─── PDFs (for "Send the PDF on WhatsApp") ──────────────────────────────────

const LOADERS = {
  cost_sheet: loadSaleForDocs,
  payment_schedule: loadSaleForDocs,
  receipt: loadTransactionForDocs,
  invoice: loadInvoiceForDocs,
};

/** @route GET /api/whatsapp/documents/:kind/:id/pdf — the document's permission */
export const downloadDocumentPdf = asyncHandler(async (req, res) => {
  const { kind, id } = req.params;
  if (!PDF_KINDS.includes(kind)) throw fail('We do not know that kind of document.', 404);
  requirePermission(req, DOCUMENT_PERMISSION[kind], 'You do not have permission to download this document.');
  if (!mongoose.isValidObjectId(id)) throw fail('We could not find that document.', 404);
  const record = await LOADERS[kind](req.user.organization, id);
  if (!record) throw fail('We could not find that document.', 404);
  requireProjectAccess(req, record.project);
  const { buffer, fileName } = await renderDocument(req.user.organization, kind, id, { record });
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${fileName}"`,
    'Content-Length': buffer.length,
    'Cache-Control': 'private, no-store',
  });
  res.end(buffer);
});
