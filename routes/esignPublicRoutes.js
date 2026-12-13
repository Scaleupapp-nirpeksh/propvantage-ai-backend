// File: routes/esignPublicRoutes.js
// Public signing page and public "check a signed file". NO sign-in: the
// unguessable private link token (32 random bytes) is the only key. Every
// route is rate-limited per link + IP address, and bodies are size-capped.

import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import {
  getSigningPage, getSigningDocument, requestSigningCode, submitSignature, declineSigning, getSignedCopy, verifySignedFile,
} from '../controllers/esignPublicController.js';

const router = express.Router();

const limiter = (max, windowMs, code) => rateLimit({
  windowMs,
  max,
  keyGenerator: (req) => `${req.params.token || 'none'}_${req.ip}`,
  message: { success: false, message: 'Too many tries. Please wait a few minutes and try again.', code },
  standardHeaders: true,
  legacyHeaders: false,
});

const viewLimiter = limiter(90, 15 * 60 * 1000, 'ESIGN_VIEW_RATE_LIMITED');
const codeLimiter = limiter(8, 15 * 60 * 1000, 'ESIGN_CODE_RATE_LIMITED');
const signLimiter = limiter(20, 15 * 60 * 1000, 'ESIGN_SIGN_RATE_LIMITED');
const verifyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => `esign-verify_${req.ip}`,
  message: { success: false, message: 'Too many checks. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

/** Refuses bodies larger than `bytes` before any work is done. */
export const capBody = (bytes) => (req, res, next) => {
  const len = Number(req.headers['content-length'] || 0);
  if (len > bytes) return res.status(413).json({ success: false, message: 'That is too much to send at once.' });
  return next();
};

const verifyUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 5 } });
const acceptFile = (req, res, next) =>
  verifyUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    return res.status(400).json({ success: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'This file is larger than 25 MB.' : 'The file could not be received. Please try again.' });
  });

router.get('/sign/:token', viewLimiter, getSigningPage);
router.get('/sign/:token/document', viewLimiter, getSigningDocument);
router.get('/sign/:token/signed', viewLimiter, getSignedCopy);
router.post('/sign/:token/code', codeLimiter, capBody(2 * 1024), requestSigningCode);
router.post('/sign/:token/sign', signLimiter, capBody(300 * 1024), submitSignature);
router.post('/sign/:token/decline', signLimiter, capBody(8 * 1024), declineSigning);
router.post('/verify', verifyLimiter, capBody(26 * 1024 * 1024), acceptFile, verifySignedFile);

export default router;
