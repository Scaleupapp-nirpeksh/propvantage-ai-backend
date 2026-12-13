// File: routes/kycRoutes.js
// "Check PAN, Aadhaar and GST" — see controllers/kycController.js.
// Mounted at /api/kyc. Every route needs sign-in.

import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { protect, hasPermission, hasAnyPermission, requireOrgType } from '../middleware/authMiddleware.js';
import { PERMISSIONS, CP_PERMISSIONS } from '../config/permissions.js';
import {
  getLeadChecks, checkLeadPan, checkLeadGstin, checkLeadPanAadhaarLink, checkLeadAadhaarQr, checkLeadAadhaarOffline,
  getChannelPartnerChecks, checkChannelPartnerPan, checkChannelPartnerGstin,
  getMyFirmChecks, checkMyFirmPan, checkMyFirmGstin,
  getProviderSettings, saveProviderSettings, testProviderSettings, disconnectProvider, listCheckLog,
} from '../controllers/kycController.js';

const router = express.Router();

const byUser = (req) => String(req.user?._id || 'anonymous');
const limiter = (windowMs, max, message) =>
  rateLimit({ windowMs, max, keyGenerator: byUser, standardHeaders: true, legacyHeaders: false, message: { message } });

// Checks (the paid ones cost money; keep loops and double-clicks in check).
const checkLimiter = limiter(60 * 1000, 30, 'Too many checks in a minute. Please wait a moment.');
// Aadhaar: also stops anyone guessing a 4-digit share code.
const aadhaarLimiter = limiter(15 * 60 * 1000, 20, 'Too many Aadhaar checks. Please try again in 15 minutes.');
const providerLimiter = limiter(15 * 60 * 1000, 15, 'Too many tries. Please try again in a few minutes.');

// The Aadhaar offline file: one small ZIP, held in memory only, wiped after the check.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 5, fieldSize: 1024 },
  fileFilter: (req, file, cb) => {
    if (/\.zip$/i.test(file.originalname || '') || /zip|octet-stream/i.test(file.mimetype || '')) return cb(null, true);
    const err = new Error('Please upload the Aadhaar offline file — a ZIP file from the UIDAI website.');
    err.statusCode = 400;
    return cb(err);
  },
});
const uploadZip = (req, res, next) =>
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    res.status(400);
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return next(new Error('This file is too large to be an Aadhaar offline file.'));
    }
    return next(new Error(err.statusCode === 400 ? err.message : 'We could not read that upload. Please try again.'));
  });

router.use(protect);

const builder = requireOrgType('builder');
const canCheck = hasPermission(PERMISSIONS.KYC.CHECK);

// Buyers and co-applicants (a booking's buyer is its lead).
router.get('/leads/:leadId', builder, hasAnyPermission(PERMISSIONS.KYC.CHECK, PERMISSIONS.LEADS.VIEW), getLeadChecks);
router.post('/leads/:leadId/pan', builder, canCheck, checkLimiter, checkLeadPan);
router.post('/leads/:leadId/gstin', builder, canCheck, checkLimiter, checkLeadGstin);
router.post('/leads/:leadId/pan-aadhaar-link', builder, canCheck, checkLimiter, checkLeadPanAadhaarLink);
router.post('/leads/:leadId/aadhaar/qr', builder, canCheck, aadhaarLimiter, checkLeadAadhaarQr);
router.post('/leads/:leadId/aadhaar/offline', builder, canCheck, aadhaarLimiter, uploadZip, checkLeadAadhaarOffline);

// Developer's channel partner firms.
router.get('/channel-partners/:id', builder, hasAnyPermission(PERMISSIONS.KYC.CHECK, PERMISSIONS.CHANNEL_PARTNERS.VIEW), getChannelPartnerChecks);
router.post('/channel-partners/:id/pan', builder, canCheck, checkLimiter, checkChannelPartnerPan);
router.post('/channel-partners/:id/gstin', builder, canCheck, checkLimiter, checkChannelPartnerGstin);

// A channel partner's own firm.
const partner = requireOrgType('channel_partner');
router.get('/my-firm', partner, hasAnyPermission(CP_PERMISSIONS.KYC.CHECK, CP_PERMISSIONS.ORG.VIEW), getMyFirmChecks);
router.post('/my-firm/pan', partner, hasPermission(CP_PERMISSIONS.KYC.CHECK), checkLimiter, checkMyFirmPan);
router.post('/my-firm/gstin', partner, hasPermission(CP_PERMISSIONS.KYC.CHECK), checkLimiter, checkMyFirmGstin);

// Settings → Identity checks.
const manage = hasPermission(PERMISSIONS.KYC.MANAGE_PROVIDER);
router.get('/provider', builder, manage, getProviderSettings);
router.put('/provider', builder, manage, providerLimiter, saveProviderSettings);
router.post('/provider/test', builder, manage, providerLimiter, testProviderSettings);
router.delete('/provider', builder, manage, disconnectProvider);
router.get('/provider/log', builder, manage, listCheckLog);

export default router;
