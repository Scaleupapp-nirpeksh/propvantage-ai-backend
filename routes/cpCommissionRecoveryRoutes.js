// File: routes/cpCommissionRecoveryRoutes.js
// Description: The channel partner's view of commission "to recover" —
//   commission it was paid on a booking that was later cancelled. Read only.

import express from 'express';
import { protect, hasPermission, requireOrgType } from '../middleware/authMiddleware.js';
import { CP_PERMISSIONS } from '../config/permissions.js';
import { listRecoveriesForCp } from '../controllers/commissionPaymentController.js';

const router = express.Router();

router.use(protect);
router.use(requireOrgType('channel_partner'));

router.get('/', hasPermission(CP_PERMISSIONS.COMMISSION_INVOICES.VIEW), listRecoveriesForCp);

export default router;
