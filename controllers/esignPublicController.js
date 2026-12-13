// File: controllers/esignPublicController.js
// The public signing page (no sign-in: the private link token is the key),
// the public "check a signed file" page, and the provider's update address.
// Unknown links get one generic answer, so links cannot be guessed or probed.

import asyncHandler from 'express-async-handler';
import {
  SignError, openLink, documentForSigner, sendCode, signDocument, declineDocument, signedCopyForSigner, verifyFile,
} from '../services/esign/esignService.js';
import { handleCallback } from '../services/esign/esignProviderService.js';
import { clientIp } from '../services/esign/esignEvidence.js';
import { isPdfBuffer } from '../services/esign/esignPdf.js';

const reply = (res, err) => {
  if (err instanceof SignError) {
    return res.status(err.status || 400).json({ success: false, message: err.message, code: err.code || '' });
  }
  throw err;
};

const sendPdf = (res, buffer, fileName, disposition = 'inline') => {
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${disposition}; filename="${String(fileName).replace(/[^A-Za-z0-9._-]+/g, '-')}"`,
    'Content-Length': buffer.length,
    'Cache-Control': 'private, no-store',
    // Opened straight in a phone browser from the signing page on the website.
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  res.end(buffer);
};

const noStore = (res) => res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });

/** @route GET /api/public/esign/sign/:token */
export const getSigningPage = asyncHandler(async (req, res) => {
  noStore(res);
  try {
    res.json({ success: true, data: await openLink(req.params.token, req) });
  } catch (err) {
    reply(res, err);
  }
});

/** @route GET /api/public/esign/sign/:token/document */
export const getSigningDocument = asyncHandler(async (req, res) => {
  try {
    const { buffer, fileName } = await documentForSigner(req.params.token, req);
    sendPdf(res, buffer, fileName, req.query.download === '1' ? 'attachment' : 'inline');
  } catch (err) {
    reply(res, err);
  }
});

/** @route POST /api/public/esign/sign/:token/code   { channel?: 'email' | 'sms' } */
export const requestSigningCode = asyncHandler(async (req, res) => {
  noStore(res);
  try {
    const channel = req.body?.channel === 'sms' ? 'sms' : 'email';
    res.json({ success: true, data: await sendCode(req.params.token, req, { channel }) });
  } catch (err) {
    reply(res, err);
  }
});

/** @route POST /api/public/esign/sign/:token/sign   { typedName, agree, code, signatureImage? } */
export const submitSignature = asyncHandler(async (req, res) => {
  noStore(res);
  try {
    const b = req.body || {};
    const data = await signDocument(req.params.token, req, {
      typedName: typeof b.typedName === 'string' ? b.typedName : '',
      agree: b.agree === true || b.agree === 'true',
      code: typeof b.code === 'string' || typeof b.code === 'number' ? String(b.code) : '',
      signatureImage: typeof b.signatureImage === 'string' ? b.signatureImage : null,
    });
    res.json({ success: true, message: 'Signed. Thank you.', data });
  } catch (err) {
    reply(res, err);
  }
});

/** @route POST /api/public/esign/sign/:token/decline   { reason } */
export const declineSigning = asyncHandler(async (req, res) => {
  noStore(res);
  try {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : '';
    res.json({ success: true, message: 'The sender has been told.', data: await declineDocument(req.params.token, req, { reason }) });
  } catch (err) {
    reply(res, err);
  }
});

/** @route GET /api/public/esign/sign/:token/signed */
export const getSignedCopy = asyncHandler(async (req, res) => {
  try {
    const { buffer, fileName } = await signedCopyForSigner(req.params.token);
    sendPdf(res, buffer, fileName, 'attachment');
  } catch (err) {
    reply(res, err);
  }
});

/** @route POST /api/public/esign/verify   (multipart "file") */
export const verifySignedFile = asyncHandler(async (req, res) => {
  noStore(res);
  const buffer = req.file?.buffer;
  if (!buffer?.length) return res.status(400).json({ success: false, message: 'Please choose the PDF to check.' });
  if (!isPdfBuffer(buffer)) return res.status(400).json({ success: false, message: 'This file is not a PDF.' });
  res.json({ success: true, data: await verifyFile(buffer) });
});

/** @route POST /api/public/esign/callback/:token — the provider's updates (raw body) */
export const providerCallback = asyncHandler(async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const { status, body } = await handleCallback({
    token: req.params.token,
    rawBody,
    headers: req.headers,
    ip: clientIp(req),
  });
  res.status(status).json(body);
});

export default {
  getSigningPage, getSigningDocument, requestSigningCode, submitSignature, declineSigning, getSignedCopy,
  verifySignedFile, providerCallback,
};
