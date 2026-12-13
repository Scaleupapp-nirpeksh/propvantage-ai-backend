// File: routes/whatsappRoutes.js
// Description: WhatsApp click-to-chat (no WhatsApp business number needed).
//   All routes need sign-in. Editing message texts and settings needs
//   messages:manage_templates. Everything else follows the permission of the
//   record or document involved, checked inside services/whatsapp/*.

import express from 'express';
import rateLimit from 'express-rate-limit';
import { protect, hasPermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import {
  getTemplates, updateTemplate, resetTemplateText, addTemplate, removeTemplate,
  getWhatsAppSettings, updateWhatsAppSettings,
  getMessageOptions, composeMessage, logMessage, getMessageActivity, getReminders,
  getLinks, createLink, switchOffLink, renewLink, downloadDocumentPdf,
} from '../controllers/whatsappController.js';

const router = express.Router();
router.use(protect);

const MANAGE = hasPermission(PERMISSIONS.MESSAGES.MANAGE_TEMPLATES);

// Putting messages together makes links and PDFs: keep loops in check.
const workLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 90,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `wa_${req.user?._id || req.ip}`,
  message: { message: 'Too many messages prepared in a minute. Please wait a moment and try again.' },
});

router.get('/templates', getTemplates);
router.post('/templates', MANAGE, addTemplate);
router.put('/templates/:key', MANAGE, updateTemplate);
router.post('/templates/:key/reset', MANAGE, resetTemplateText);
router.delete('/templates/:key', MANAGE, removeTemplate);

router.get('/settings', getWhatsAppSettings);
router.put('/settings', MANAGE, updateWhatsAppSettings);

router.get('/options', getMessageOptions);
router.post('/compose', workLimiter, composeMessage);
router.post('/log', workLimiter, logMessage);
router.get('/activity', getMessageActivity);
router.get('/reminders', hasPermission(PERMISSIONS.PAYMENTS.VIEW), getReminders);

router.get('/links', getLinks);
router.post('/links', workLimiter, createLink);
router.post('/links/:linkId/off', switchOffLink);
router.post('/links/:linkId/renew', workLimiter, renewLink);

router.get('/documents/:kind/:id/pdf', workLimiter, downloadDocumentPdf);

export default router;
