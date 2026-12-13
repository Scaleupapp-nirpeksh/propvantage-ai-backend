// File: routes/publicDocRoutes.js
// Description: Unauthenticated, rate-limited routes for WhatsApp share links.
// NO `protect` — access is the random 32-byte link address. Two limits: one per
// address + IP (a person refreshing), and a wider one per IP across all
// addresses (someone guessing). GET only: there is no request body to accept.

import express from 'express';
import rateLimit from 'express-rate-limit';
import { viewSharedDocument, getSharedDocumentFile, sendPage } from '../controllers/publicDocController.js';
import { problemPage } from '../services/whatsapp/publicPage.js';

const router = express.Router();

const busy = (req, res) => sendPage(res, problemPage('busy'));

const perIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 150,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `doc_ip_${req.ip}`,
  handler: busy,
});

const perLinkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `doc_${req.params.token || 'unknown'}_${req.ip}`,
  handler: busy,
});

router.use(perIpLimiter);
router.get('/:token', perLinkLimiter, viewSharedDocument);
router.get('/:token/file', perLinkLimiter, getSharedDocumentFile);

export default router;
