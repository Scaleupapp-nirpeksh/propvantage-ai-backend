// File: routes/esignRoutes.js
// "Sign documents" for signed-in people.
//   esign:send            — send, list, detail, remind, cancel, new link,
//                           sign in person, download (Owner, Business Head,
//                           Sales Head, Sales Manager, Finance Head, Finance
//                           Manager; channel partner owner for their own documents)
//   esign:manage_provider — connect the company's own Leegality / Digio account (owner)

import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { protect, hasPermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import {
  getOptions, createRequest, listRequests, getRequest, remindSigners, cancelRequest, newSignerLink,
  signInPerson, finishAgain, refreshFromProvider, downloadFile, verifyUpload,
} from '../controllers/esignController.js';
import {
  getProviderSetup, connect, test, saveSettings, newAddress, disconnect, updates,
} from '../controllers/esignProviderController.js';

const router = express.Router();

const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 30, fieldSize: 64 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname || '');
    cb(ok ? null : Object.assign(new Error('Please choose a PDF file.'), { esign: true }), ok);
  },
});

/** Upload problems answered in plain words instead of a server error. */
const acceptPdf = (req, res, next) =>
  pdfUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? 'This PDF is larger than 20 MB. Please make it smaller and try again.'
      : err.esign ? err.message : 'The file could not be received. Please try again.';
    return res.status(400).json({ success: false, message });
  });

const sendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  keyGenerator: (req) => `esign-send-${req.user?._id || req.ip}`,
  message: { success: false, message: 'Too many documents sent in a short time. Please wait a few minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const actionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => `esign-act-${req.user?._id || req.ip}`,
  message: { success: false, message: 'Too many requests. Please wait a moment.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const connectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => `esign-connect-${req.user?._id || req.ip}`,
  message: { success: false, message: 'Too many connection attempts. Please try again in a few minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.use(protect);

const send = hasPermission(PERMISSIONS.ESIGN.SEND);
const manage = hasPermission(PERMISSIONS.ESIGN.MANAGE_PROVIDER);

// ─── The company's provider account (owner) ──────────────────────────────────
router.get('/provider', manage, getProviderSetup);
router.post('/provider/connect', manage, connectLimiter, connect);
router.post('/provider/test', manage, connectLimiter, test);
router.put('/provider/settings', manage, saveSettings);
router.post('/provider/new-address', manage, newAddress);
router.delete('/provider', manage, disconnect);
router.get('/provider/updates', manage, updates);

// ─── Sending and following up ────────────────────────────────────────────────
router.get('/options', send, getOptions);
router.get('/requests', send, listRequests);
router.post('/requests', send, sendLimiter, acceptPdf, createRequest);
router.get('/requests/:id', send, getRequest);
router.get('/requests/:id/file', send, downloadFile);
router.post('/requests/:id/remind', send, actionLimiter, remindSigners);
router.post('/requests/:id/cancel', send, actionLimiter, cancelRequest);
router.post('/requests/:id/finish', send, actionLimiter, finishAgain);
router.post('/requests/:id/refresh', send, actionLimiter, refreshFromProvider);
router.post('/requests/:id/signers/:signerId/new-link', send, actionLimiter, newSignerLink);
router.post('/requests/:id/signers/:signerId/in-person', send, actionLimiter, signInPerson);

// Anyone signed in may check whether a file is a genuine signed copy.
router.post('/verify', actionLimiter, acceptPdf, verifyUpload);

export default router;
