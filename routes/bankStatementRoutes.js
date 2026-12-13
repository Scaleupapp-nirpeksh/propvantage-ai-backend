// File: routes/bankStatementRoutes.js
// "Match a bank statement" — mounted at /api/payments/bank-statements.
// Everything needs `payments:bank_statement`; recording a payment also needs
// the existing `payments:record`. The owner passes every check.

import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { protect, hasPermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import { MAX_FILE_BYTES } from '../services/bankStatement/readFile.js';
import {
  getBanks,
  deleteLayout,
  uploadStatement,
  listStatements,
  getStatement,
  confirmLine,
  confirmSure,
  changeMatch,
  notBuyer,
  reopenLine,
  searchBookings,
} from '../controllers/bankStatementController.js';

const router = express.Router();

// The statement is held in memory for the length of the request and never written to disk.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 10, fieldSize: 64 * 1024 },
});

/** multer's own refusals, in plain words. */
const receiveFile = (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    res.status(400);
    if (err.code === 'LIMIT_FILE_SIZE') return next(new Error('This file is too big (the limit is 10 MB). Download a shorter period, for example one month, and upload that.'));
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') return next(new Error('Upload one statement file at a time.'));
    return next(new Error('The file could not be received. Please try again.'));
  });
};

const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => String(req.user?._id || req.ip),
  message: { message: 'Too many statements uploaded just now. Please wait a few minutes and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
});
const recordLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  keyGenerator: (req) => String(req.user?._id || req.ip),
  message: { message: 'Too many tries just now. Please wait a moment.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const canUse = hasPermission(PERMISSIONS.PAYMENTS.BANK_STATEMENT);
const canRecord = hasPermission(PERMISSIONS.PAYMENTS.BANK_STATEMENT, PERMISSIONS.PAYMENTS.RECORD);

router.use(protect);

router.get('/banks', canUse, getBanks);
router.delete('/layouts/:id', canUse, deleteLayout);
router.get('/bookings', canUse, searchBookings);

router.get('/', canUse, listStatements);
router.post('/', canUse, uploadLimiter, receiveFile, uploadStatement);
router.get('/:id', canUse, getStatement);

router.post('/:id/confirm-sure', canRecord, recordLimiter, confirmSure);
router.post('/:id/lines/:lineId/confirm', canRecord, recordLimiter, confirmLine);
router.put('/:id/lines/:lineId/match', canUse, changeMatch);
router.post('/:id/lines/:lineId/not-buyer', canUse, notBuyer);
router.post('/:id/lines/:lineId/reopen', canUse, reopenLine);

export default router;
