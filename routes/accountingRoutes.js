// File: routes/accountingRoutes.js
// Accounting connector (NetSuite first). Everything here needs the
// `integrations:manage` permission (the owner always has it), except the
// practice NetSuite, which — like the real one — accepts only its own signed tokens.

import express from 'express';
import rateLimit from 'express-rate-limit';
import { protect, hasPermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import demoNetsuiteRouter from '../services/accounting/demoNetsuite/router.js';
import {
  getProviders,
  getConnection,
  startConnection,
  downloadCertificate,
  verifyConnection,
  connectDemo,
  testConnection,
  disconnect,
  getReferenceData,
  saveMapping,
  saveSettings,
  getSyncSummary,
  syncNow,
  listRecords,
  retrySyncRecord,
  listDemoRecords,
  markRecordHandled,
  listInbound,
  searchBuyers,
  addInbound,
  ignoreInboundRecord,
  restoreInboundRecord,
  markInboundHandled,
  listBalanceDifferences,
  simulateDemo,
} from '../controllers/accountingController.js';

const router = express.Router();

// Practice NetSuite. The account in the address must be a practice account.
router.use('/demo-netsuite/:account', demoNetsuiteRouter);

router.use(protect);
router.use(hasPermission(PERMISSIONS.INTEGRATIONS.MANAGE));

// Connecting makes outbound login attempts; keep guesses and loops in check.
const connectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { message: 'Too many connection attempts. Please try again in a few minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});
const syncLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: { message: 'Too many sync requests. Please wait a moment.' },
  standardHeaders: true,
  legacyHeaders: false,
});

router.get('/providers', getProviders);

router.get('/connection', getConnection);
router.post('/connection/start', connectLimiter, startConnection);
router.get('/connection/certificate', downloadCertificate);
router.post('/connection/verify', connectLimiter, verifyConnection);
router.post('/connection/demo', connectLimiter, connectDemo);
router.post('/connection/test', connectLimiter, testConnection);
router.delete('/connection', disconnect);

router.get('/reference-data', getReferenceData);
router.put('/mapping', saveMapping);
router.put('/settings', saveSettings);

router.get('/summary', getSyncSummary);
router.post('/sync', syncLimiter, syncNow);
router.get('/records', listRecords);
router.post('/records/:id/retry', syncLimiter, retrySyncRecord);

router.post('/records/:id/handled', markRecordHandled);

// Received from the accounting system
router.get('/inbound', listInbound);
router.get('/buyers', searchBuyers);
router.post('/inbound/:id/add', syncLimiter, addInbound);
router.post('/inbound/:id/ignore', ignoreInboundRecord);
router.post('/inbound/:id/restore', restoreInboundRecord);
router.post('/inbound/:id/handled', markInboundHandled);
router.get('/balances', listBalanceDifferences);

router.get('/demo/records', listDemoRecords);
router.post('/demo/simulate', syncLimiter, simulateDemo);

export default router;
