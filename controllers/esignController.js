// File: controllers/esignController.js
// "Sign documents" for people inside the company (permission esign:send):
// what can be sent from a record, send, list, detail, remind, cancel, new
// link, sign in person on this phone, finish again, check with the provider,
// download the original or signed copy, and check a file.

import asyncHandler from 'express-async-handler';
import EsignRequest, { DOCUMENT_KINDS, REQUEST_STATUSES } from '../models/esignRequestModel.js';
import Organization from '../models/organizationModel.js';
import {
  SignError, LEGAL_NOTE, LEGAL_NOTE_POINTS, MAX_SIGNERS, createRequest as createSigningRequest,
  presentRequest, expireOverdue, expireIfDue, remind, cancel, renewLink, startInPerson, finishRequest,
  fileForSender, verifyFile, isValidObjectId,
} from '../services/esign/esignService.js';
import { KIND_LABELS, ROLE_LABELS } from '../services/esign/esignEvidence.js';
import { loadLinkedRecord, SourceProblem } from '../services/esign/esignDocuments.js';
import {
  loadConnection, presentConnection, startProviderRequest, refreshProviderRequest,
} from '../services/esign/esignProviderService.js';
import { getProvider } from '../services/esign/providers/index.js';
import { smsAvailable } from '../services/esign/esignSms.js';
import { DEFAULT_EXPIRY_DAYS, MIN_EXPIRY_DAYS, MAX_EXPIRY_DAYS } from '../services/esign/esignTokens.js';
import { inspectPdf, PdfProblem } from '../services/esign/esignPdf.js';
import { isOutsideServiceError, STORAGE_UNAVAILABLE_MESSAGE } from '../utils/serviceErrors.js';

/**
 * Plain-language errors go back as they are. An outside service that cannot be
 * reached (file storage, the signing provider) answers 503 in plain words.
 * Anything else is a server fault (the error handler answers in plain words).
 */
export const replyError = (res, err, unavailableMessage = SERVICE_UNAVAILABLE_MESSAGE) => {
  if (err instanceof SignError || err instanceof SourceProblem || err instanceof PdfProblem) {
    return res.status(err.status || 400).json({ success: false, message: err.message, code: err.code || '' });
  }
  if (isOutsideServiceError(err)) {
    console.error('[esign] outside service failed:', err?.stack || err?.message || err);
    return res.status(503).json({ success: false, message: unavailableMessage, code: 'SERVICE_UNAVAILABLE' });
  }
  throw err;
};
const SERVICE_UNAVAILABLE_MESSAGE = 'A service we rely on is not available right now. Please try again in a few minutes.';

const orgTypeOf = async (req) => {
  if (req.esignOrgType) return req.esignOrgType;
  const org = await Organization.findById(req.user.organization).select('type').lean();
  req.esignOrgType = org?.type === 'channel_partner' ? 'channel_partner' : 'builder';
  return req.esignOrgType;
};

const projectChecker = (req) => (projectId) => {
  if (!projectId || req.hasFullProjectAccess) return;
  if (!(req.accessibleProjectIds || []).includes(String(projectId))) {
    throw new SignError('You do not have access to this project.', 403);
  }
};

/** Loads one request of the caller's organisation they are allowed to see. */
const loadOwn = async (req, res) => {
  if (!isValidObjectId(req.params.id)) throw new SignError('We could not find this signing request.', 404);
  const r = await EsignRequest.findOne({ _id: req.params.id, organization: req.user.organization });
  if (!r) throw new SignError('We could not find this signing request.', 404);
  if (r.project) projectChecker(req)(r.project);
  if (expireIfDue(r)) await r.save();
  return r;
};

const sendPdf = (res, buffer, fileName, inline = false) => {
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${String(fileName).replace(/[^A-Za-z0-9._-]+/g, '-')}"`,
    'Content-Length': buffer.length,
    'Cache-Control': 'private, no-store',
  });
  res.end(buffer);
};

// ─── Options for the "Send for signing" form ─────────────────────────────────

/** @route GET /api/esign/options?linkedKind=&linkedId= */
export const getOptions = asyncHandler(async (req, res) => {
  try {
    const orgType = await orgTypeOf(req);
    const linkedKind = req.query.linkedKind || 'none';
    const linked = await loadLinkedRecord(
      { organization: req.user.organization, orgType, checkProject: projectChecker(req) },
      linkedKind,
      req.query.linkedId
    );
    const connection = orgType === 'builder' ? await loadConnection(req.user.organization) : null;
    const provider = connection ? getProvider(connection.provider) : null;
    res.json({
      success: true,
      data: {
        legalNote: LEGAL_NOTE,
        legalPoints: LEGAL_NOTE_POINTS,
        documentKinds: DOCUMENT_KINDS.map((id) => ({
          id,
          label: KIND_LABELS[id],
          canMake: linked.kinds.includes(id),
          needsUpload: !linked.kinds.includes(id),
          sourceOptions: linked.sourceOptions?.[id] || null,
        })),
        roles: Object.entries(ROLE_LABELS).map(([id, label]) => ({ id, label })),
        linked: linkedKind === 'none' ? null : { kind: linkedKind, id: req.query.linkedId, label: linked.label },
        suggestedSigners: linked.signers,
        provider: connection
          ? {
              connected: true,
              providerName: provider?.name || connection.provider,
              verified: Boolean(provider?.verified) || Boolean(connection.provenAt),
              signMethods: provider?.signMethods || ['aadhaar'],
              supportsStamp: Boolean(provider?.supportsStamp),
              defaults: presentConnection(connection).defaults,
            }
          : { connected: false },
        expiry: { defaultDays: DEFAULT_EXPIRY_DAYS, minDays: MIN_EXPIRY_DAYS, maxDays: MAX_EXPIRY_DAYS },
        maxSigners: MAX_SIGNERS,
        smsAvailable: smsAvailable(),
      },
    });
  } catch (err) {
    replyError(res, err);
  }
});

// ─── Send ────────────────────────────────────────────────────────────────────

/** @route POST /api/esign/requests   (multipart; optional "file" = the PDF) */
export const createRequest = asyncHandler(async (req, res) => {
  try {
    const orgType = await orgTypeOf(req);
    if (req.body?.method === 'provider' && orgType !== 'builder') {
      throw new SignError('Aadhaar e-sign through a provider is set up by the developer company.', 400);
    }
    if (req.file) await inspectPdf(req.file.buffer);
    const r = await createSigningRequest({
      user: req.user,
      orgType,
      checkProject: projectChecker(req),
      body: req.body || {},
      upload: req.file?.buffer,
      uploadName: req.file?.originalname,
      startProvider: startProviderRequest,
    });
    res.status(201).json({ success: true, data: presentRequest(r, { detail: true }) });
  } catch (err) {
    // Saving the document needs file storage: when it is unreachable, say so plainly.
    replyError(res, err, STORAGE_UNAVAILABLE_MESSAGE);
  }
});

// ─── List / detail ───────────────────────────────────────────────────────────

/** @route GET /api/esign/requests?status=&kind=&linkedKind=&linkedId=&q=&page=&limit= */
export const listRequests = asyncHandler(async (req, res) => {
  const organization = req.user.organization;
  await expireOverdue(organization);

  const filter = { organization };
  if (REQUEST_STATUSES.includes(req.query.status)) filter.status = req.query.status;
  if (DOCUMENT_KINDS.includes(req.query.kind)) filter.documentKind = req.query.kind;
  if (['sale', 'lead', 'channel_partner', 'commission_invoice', 'none'].includes(req.query.linkedKind)) filter.linkedKind = req.query.linkedKind;
  if (req.query.linkedId && isValidObjectId(req.query.linkedId)) filter.linkedId = req.query.linkedId;
  if (req.query.method === 'otp' || req.query.method === 'provider') filter.method = req.query.method;
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ title: rx }, { reference: rx }, { linkedLabel: rx }, { 'signers.name': rx }, { 'signers.email': rx }];
  }
  if (!req.hasFullProjectAccess) {
    const allowed = req.accessibleProjectIds || [];
    filter.$and = [{ $or: [{ project: null }, { project: { $in: allowed } }] }];
  }

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
  const [rows, total, counts] = await Promise.all([
    EsignRequest.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    EsignRequest.countDocuments(filter),
    EsignRequest.aggregate([
      { $match: { ...filter, status: { $exists: true } } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]).catch(() => []),
  ]);
  res.json({
    success: true,
    data: {
      items: rows.map((r) => presentRequest(r)),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      counts: Object.fromEntries((counts || []).map((c) => [c._id, c.n])),
    },
  });
});

/** @route GET /api/esign/requests/:id */
export const getRequest = asyncHandler(async (req, res) => {
  try {
    const r = await loadOwn(req, res);
    res.json({ success: true, data: presentRequest(r, { detail: true }) });
  } catch (err) {
    replyError(res, err);
  }
});

// ─── Sender actions ──────────────────────────────────────────────────────────

/** @route POST /api/esign/requests/:id/remind   { signerId? } */
export const remindSigners = asyncHandler(async (req, res) => {
  try {
    const r = await loadOwn(req, res);
    const signerId = req.body?.signerId && isValidObjectId(req.body.signerId) ? req.body.signerId : null;
    const reminded = await remind(r, req.user, signerId);
    res.json({ success: true, message: `Reminder sent to ${reminded.join(', ')}.`, data: presentRequest(r, { detail: true }) });
  } catch (err) {
    replyError(res, err);
  }
});

/** @route POST /api/esign/requests/:id/cancel   { reason } */
export const cancelRequest = asyncHandler(async (req, res) => {
  try {
    const r = await loadOwn(req, res);
    await cancel(r, req.user, req.body?.reason);
    res.json({ success: true, message: 'Withdrawn. The signing links no longer work.', data: presentRequest(r, { detail: true }) });
  } catch (err) {
    replyError(res, err);
  }
});

/** @route POST /api/esign/requests/:id/signers/:signerId/new-link */
export const newSignerLink = asyncHandler(async (req, res) => {
  try {
    const r = await loadOwn(req, res);
    if (!isValidObjectId(req.params.signerId)) throw new SignError('We could not find that signer.', 404);
    const { signer } = await renewLink(r, req.user, req.params.signerId);
    res.json({ success: true, message: `A new link was emailed to ${signer.name}. The old link no longer works.`, data: presentRequest(r, { detail: true }) });
  } catch (err) {
    replyError(res, err);
  }
});

/**
 * "Sign here on this phone". Returns the signer's private link token so the
 * app can open the same signing steps; the code still goes to the signer's email.
 * @route POST /api/esign/requests/:id/signers/:signerId/in-person
 */
export const signInPerson = asyncHandler(async (req, res) => {
  try {
    const r = await loadOwn(req, res);
    if (!isValidObjectId(req.params.signerId)) throw new SignError('We could not find that signer.', 404);
    const { token, signer } = await startInPerson(r, req.user, req.params.signerId);
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        token,
        signerName: signer.name,
        signerEmailHint: signer.email.replace(/^(.{2}).*(@.*)$/, '$1***$2'),
        note: `The code will go to ${signer.name}'s own email. Hand them the phone to read, type their name and enter the code.`,
      },
    });
  } catch (err) {
    replyError(res, err);
  }
});

/** @route POST /api/esign/requests/:id/finish — try building the signed copy again */
export const finishAgain = asyncHandler(async (req, res) => {
  try {
    const r = await loadOwn(req, res);
    if (r.status !== 'in_progress' || r.method !== 'otp' || r.signers.some((s) => s.status !== 'signed')) {
      throw new SignError('This request is not waiting to be finished.', 409);
    }
    const done = await finishRequest(r._id);
    if (!done) throw new SignError('The signed copy is already being prepared. Please check again in a minute.', 409);
    res.json({ success: true, data: presentRequest(done, { detail: true }) });
  } catch (err) {
    replyError(res, err);
  }
});

/** @route POST /api/esign/requests/:id/refresh — ask the provider for the latest */
export const refreshFromProvider = asyncHandler(async (req, res) => {
  try {
    const r = await loadOwn(req, res);
    const outcome = await refreshProviderRequest(r);
    const fresh = await EsignRequest.findById(r._id);
    res.json({ success: true, message: outcome === 'unchanged' ? 'Nothing new yet.' : 'Updated.', data: presentRequest(fresh || r, { detail: true }) });
  } catch (err) {
    replyError(res, err);
  }
});

/** @route GET /api/esign/requests/:id/file?which=original|signed */
export const downloadFile = asyncHandler(async (req, res) => {
  try {
    const r = await loadOwn(req, res);
    const which = req.query.which === 'signed' ? 'signed' : 'original';
    const { buffer, fileName } = await fileForSender(r, which);
    sendPdf(res, buffer, fileName, req.query.inline === '1');
  } catch (err) {
    replyError(res, err);
  }
});

/** @route POST /api/esign/verify   (multipart "file") — same check as the public page */
export const verifyUpload = asyncHandler(async (req, res) => {
  if (!req.file?.buffer?.length) return res.status(400).json({ success: false, message: 'Please choose the PDF to check.' });
  res.json({ success: true, data: await verifyFile(req.file.buffer) });
});

export default {
  getOptions, createRequest, listRequests, getRequest, remindSigners, cancelRequest, newSignerLink,
  signInPerson, finishAgain, refreshFromProvider, downloadFile, verifyUpload,
};
