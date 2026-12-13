// File: routes/leadCapturePublicRoutes.js
// Public lead source addresses (no sign-in). Mounted in server.js BEFORE the
// app-wide CORS rule, because a company's own website form posts here from the
// company's website, which the app-wide rule would refuse. This router answers
// any website (no cookies, no credentials), caps the body at 64 KB, limits
// requests per connection and per address, and parses its own body.

import express from 'express';
import rateLimit from 'express-rate-limit';
import { receiveLead, checkAddress, googleConversions } from '../controllers/leadCapturePublicController.js';

const router = express.Router();

router.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  res.set('Access-Control-Max-Age', '600');
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

const limited = (message) => (req, res) => res.status(429).json({ success: false, message });

// Per connection, across all addresses.
const perConnection = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `lc_ip_${req.ip}`,
  handler: limited('Too many requests. Please try again in a few minutes.'),
});

// Per address, from everywhere.
const perAddress = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `lc_addr_${String(req.params.token || '').slice(0, 60)}`,
  handler: limited('This address has received too many requests this hour. Please try again later.'),
});

const perFile = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `lc_file_${req.ip}`,
  handler: limited('Too many requests for this file. Please try again later.'),
});

const body = [
  express.json({ limit: '64kb', type: ['application/json', 'text/plain', 'application/*+json'] }),
  express.urlencoded({ extended: false, limit: '64kb', parameterLimit: 100 }),
];

router.get('/:token/google-conversions.csv', perFile, googleConversions);
router.get('/:token', perConnection, checkAddress);
router.post('/:token', perConnection, perAddress, ...body, receiveLead);

// Unreadable or oversized bodies get a plain answer, not a technical one.
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'Too much was sent. Send one lead at a time.' });
  }
  if (err?.type === 'entity.parse.failed' || err?.type === 'parameters.too.many') {
    return res.status(400).json({ success: false, message: 'What was sent could not be read. Send the lead as a form or as JSON.' });
  }
  console.error('[leadcapture] public address error:', err?.message);
  return res.status(500).json({ success: false, message: 'Something went wrong on our side. Please try again in a moment.' });
});

export default router;
