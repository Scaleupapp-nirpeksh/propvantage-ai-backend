// File: controllers/publicDocController.js
// Description: The public document page behind a WhatsApp share link, and the
//   document itself. No sign-in: access is the random link address only. Each
//   link shows exactly one document and nothing else. Opens are counted (not
//   link-preview fetches), refused tries are recorded on the link, and unknown
//   addresses get the same plain "not valid" page whether or not they existed.

import asyncHandler from 'express-async-handler';
import Organization from '../models/organizationModel.js';
import File from '../models/fileModel.js';
import { getPresignedDownloadUrl } from '../services/s3Service.js';
import { findByToken, linkState, recordUse, isPreviewBot, isWellFormedToken } from '../services/whatsapp/shareLinks.js';
import { renderDocument } from '../services/whatsapp/documents.js';
import { documentPage, problemPage } from '../services/whatsapp/publicPage.js';

const sendPage = (res, { status, html }) => {
  res.status(status).set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
  });
  res.send(html);
};

const orgNameOf = async (organization) => {
  const org = await Organization.findById(organization).select('name').lean();
  return org?.name || '';
};

const isPersonGet = (req) => req.method === 'GET' && !isPreviewBot(req.get('user-agent'));

/** Find a usable link or answer with the right plain page. */
const usableLink = async (req, res) => {
  const { token } = req.params;
  if (!isWellFormedToken(token)) {
    sendPage(res, problemPage('unknown'));
    return null;
  }
  const link = await findByToken(token);
  if (!link) {
    sendPage(res, problemPage('unknown'));
    return null;
  }
  const state = linkState(link);
  if (!state.ok) {
    if (isPersonGet(req)) await recordUse(link, 'refused', { reason: state.reason });
    sendPage(res, problemPage(state.reason, await orgNameOf(link.organization)));
    return null;
  }
  return link;
};

/**
 * @desc    The page a buyer sees for one shared document
 * @route   GET /api/public/doc/:token
 * @access  Public (random link address)
 */
export const viewSharedDocument = asyncHandler(async (req, res) => {
  const link = await usableLink(req, res);
  if (!link) return;
  if (isPersonGet(req)) await recordUse(link, 'view');
  sendPage(res, documentPage({
    orgName: await orgNameOf(link.organization),
    label: link.label,
    token: req.params.token,
    expiresAt: link.expiresAt,
    isPdf: link.kind !== 'brochure',
  }));
});

/**
 * @desc    The shared document itself (PDF, or the brochure file)
 * @route   GET /api/public/doc/:token/file?download=1
 * @access  Public (random link address)
 */
export const getSharedDocumentFile = asyncHandler(async (req, res) => {
  const link = await usableLink(req, res);
  if (!link) return;
  const download = req.query.download === '1' || req.query.download === 'true';

  if (link.kind === 'brochure') {
    const file = await File.findOne({ _id: link.file, organization: link.organization })
      .select('s3Key status')
      .lean();
    if (!file || !file.s3Key || ['deleted', 'archived', 'expired'].includes(file.status)) {
      sendPage(res, problemPage('unavailable', await orgNameOf(link.organization)));
      return;
    }
    if (isPersonGet(req)) await recordUse(link, 'download');
    const url = await getPresignedDownloadUrl(file.s3Key, 300);
    res.set('Cache-Control', 'no-store');
    res.redirect(302, url);
    return;
  }

  const docId = link.kind === 'receipt' ? link.transaction : link.kind === 'invoice' ? link.invoice : link.sale;
  let rendered;
  try {
    rendered = await renderDocument(link.organization, link.kind, docId);
  } catch (err) {
    if (!err.statusCode) console.error('[whatsapp] shared document could not be made:', err.message);
    sendPage(res, problemPage('unavailable', await orgNameOf(link.organization)));
    return;
  }
  if (isPersonGet(req)) await recordUse(link, 'download');
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${rendered.fileName}"`,
    'Content-Length': rendered.buffer.length,
    'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  res.end(rendered.buffer);
});

export { sendPage };
