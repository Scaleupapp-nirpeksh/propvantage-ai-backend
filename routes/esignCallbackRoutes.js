// File: routes/esignCallbackRoutes.js
// The private web address each company gives its Leegality / Digio account:
//   POST /api/public/esign/callback/<token>
// Mounted in server.js BEFORE the JSON parser, because Digio signs the exact
// bytes it sends; the body is read raw here and parsed by the service.

import express from 'express';
import rateLimit from 'express-rate-limit';
import { providerCallback } from '../controllers/esignPublicController.js';

const router = express.Router();

const callbackLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  keyGenerator: (req) => `esign-cb_${req.ip}`,
  message: { success: false, message: 'Too many requests.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// 2 MB read limit; anything over 1 MB is recorded as rejected by the service.
const rawBody = express.raw({ type: () => true, limit: '2mb' });
const readRaw = (req, res, next) =>
  rawBody(req, res, (err) => {
    if (!err) return next();
    return res.status(err.status === 413 ? 413 : 400).json({ success: false, message: err.status === 413 ? 'Too large.' : 'Could not read the update.' });
  });

router.post('/:token', callbackLimiter, readRaw, providerCallback);

export default router;
