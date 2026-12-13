// File: routes/tallyRoutes.js
// Tally by files (no live connection). Every route needs `accounting:tally`
// (owner always; Finance Head and Finance Manager by default).

import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { protect, hasPermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import {
  getTallySettings,
  saveTallySettings,
  previewTallyExport,
  createTallyExport,
  listTallyExports,
  getTallyExport,
  downloadTallyFile,
  takeBackTallyExport,
  getTallyAttention,
  doneTallyAttention,
  getTallySentStatus,
  compareTallyFile,
} from '../controllers/tallyController.js';

export const MAX_TALLY_UPLOAD_BYTES = 20 * 1024 * 1024;

// Tally exports are held in memory for the length of the request and never written to disk.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_TALLY_UPLOAD_BYTES, files: 1, fields: 10 },
  fileFilter: (req, file, cb) => {
    if (/\.(xml|xlsx|xls|csv|txt)$/i.test(file.originalname || '')) return cb(null, true);
    const err = new Error('Choose a file Tally exported: XML, Excel (.xlsx) or CSV.');
    err.statusCode = 400;
    return cb(err);
  },
});

/** Upload problems in plain words (too large, wrong kind) instead of a server fault. */
const receiveFile = (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    res.status(400);
    if (err.code === 'LIMIT_FILE_SIZE') return next(new Error('This file is larger than 20 MB. Export a shorter period from Tally and try again.'));
    return next(new Error(err.statusCode ? err.message : 'We could not receive this file. Please try again.'));
  });
};

const heavyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: { message: 'Too many Tally files in a short time. Please wait a few minutes and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const router = express.Router();

router.use(protect);
router.use(hasPermission(PERMISSIONS.TALLY.USE));

router.get('/settings', getTallySettings);
router.put('/settings', saveTallySettings);

router.post('/preview', heavyLimiter, previewTallyExport);
router.post('/exports', heavyLimiter, createTallyExport);
router.get('/exports', listTallyExports);
router.get('/exports/:id', getTallyExport);
router.get('/exports/:id/file', downloadTallyFile);
router.post('/exports/:id/send-again', takeBackTallyExport);

router.get('/attention', getTallyAttention);
router.post('/attention/:id/done', doneTallyAttention);
router.get('/sent', getTallySentStatus);

router.post('/compare', heavyLimiter, receiveFile, compareTallyFile);

export default router;
