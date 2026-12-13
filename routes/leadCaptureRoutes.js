// File: routes/leadCaptureRoutes.js
// Settings → Lead sources. Signed-in developer companies only.
//   lead_sources:view    see the sources, their addresses and everything that arrived
//   lead_sources:manage  set up, switch on/off, make new addresses, upload lead
//                        files, and set up telling Google / Meta what became a booking
//   + leads:create       "Make this a lead" and "Set aside" on items that were not added
// The owner always passes (hasPermission).

import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { protect, hasPermission, requireOrgType } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import {
  getSources, getChoices, putSource, postNewAddress, getSnippet, postTest,
  getActivity, getActivityItem, postMakeLead, postDismiss, postUpload,
  getAdReporting, putGoogle, postGoogleNewAddress, putMeta, deleteMetaKey, postMetaTest, getAdEvents, postRetryEvent,
} from '../controllers/leadCaptureController.js';

const router = express.Router();

const VIEW = hasPermission(PERMISSIONS.LEAD_SOURCES.VIEW);
const MANAGE = hasPermission(PERMISSIONS.LEAD_SOURCES.MANAGE);
const HANDLE = hasPermission(PERMISSIONS.LEAD_SOURCES.VIEW, PERMISSIONS.LEADS.CREATE);

// Lead files are held in memory for the request only.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (/\.(csv|tsv|txt|xlsx)$/i.test(file.originalname)) return cb(null, true);
    const err = new Error('Upload the lead file as CSV or Excel (.xlsx).');
    err.statusCode = 400;
    return cb(err);
  },
});

const testLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many tests. Please wait a few minutes.' },
});

router.use(protect);
router.use(requireOrgType('builder'));

router.get('/sources', VIEW, getSources);
router.get('/choices', VIEW, getChoices);
router.get('/sources/website/snippet', VIEW, getSnippet);
router.put('/sources/:kind', MANAGE, putSource);
router.post('/sources/:kind/new-address', MANAGE, postNewAddress);
router.post('/sources/:kind/test', MANAGE, testLimiter, postTest);

router.get('/activity', VIEW, getActivity);
router.get('/activity/:id', VIEW, getActivityItem);
router.post('/activity/:id/make-lead', HANDLE, postMakeLead);
router.post('/activity/:id/dismiss', HANDLE, postDismiss);

router.post('/upload', MANAGE, upload.single('file'), postUpload);

router.get('/ad-reporting', MANAGE, getAdReporting);
router.put('/ad-reporting/google', MANAGE, putGoogle);
router.post('/ad-reporting/google/new-address', MANAGE, postGoogleNewAddress);
router.put('/ad-reporting/meta', MANAGE, putMeta);
router.delete('/ad-reporting/meta/key', MANAGE, deleteMetaKey);
router.post('/ad-reporting/meta/test', MANAGE, testLimiter, postMetaTest);
router.get('/ad-reporting/events', MANAGE, getAdEvents);
router.post('/ad-reporting/events/:id/retry', MANAGE, postRetryEvent);

export default router;
