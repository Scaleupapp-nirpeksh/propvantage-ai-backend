// File: routes/channelPartnerRoutes.js
// Description: Channel Partner module routes — registry + commission rules.

import express from 'express';
import { protect, hasPermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import {
  createChannelPartner,
  getChannelPartners,
  getChannelPartnerById,
  updateChannelPartner,
  createAgent,
  getAgents,
  updateAgent,
  createCommissionRule,
  getCommissionRules,
  getCommissionRuleById,
  updateCommissionRule,
  getCommissionRecords,
  editSaleAttribution,
  getChannelPartnerDashboard,
} from '../controllers/channelPartnerController.js';
import {
  payPayout,
  listRecoveries,
  recoverRecovery,
  writeOffRecovery,
} from '../controllers/commissionPaymentController.js';

const router = express.Router();

router.use(protect);

// ─── Commission rules (before /:id to avoid path capture) ────
router
  .route('/commission-rules')
  .get(hasPermission(PERMISSIONS.CHANNEL_PARTNERS.VIEW), getCommissionRules)
  .post(
    hasPermission(PERMISSIONS.CHANNEL_PARTNERS.MANAGE_COMMISSION_RULES),
    createCommissionRule
  );

router
  .route('/commission-rules/:id')
  .get(hasPermission(PERMISSIONS.CHANNEL_PARTNERS.VIEW), getCommissionRuleById)
  .put(
    hasPermission(PERMISSIONS.CHANNEL_PARTNERS.MANAGE_COMMISSION_RULES),
    updateCommissionRule
  );

// ─── Commission records ─────────────────────────────────────
router.get(
  '/commission-records',
  hasPermission(PERMISSIONS.CHANNEL_PARTNERS.VIEW),
  getCommissionRecords
);

router.put(
  '/commission-records/:id/payouts/:index/pay',
  hasPermission(PERMISSIONS.CHANNEL_PARTNERS.MANAGE_COMMISSIONS),
  // Goes through services/commissionPaymentService.js — the same place invoice
  // payments are applied — and is refused while the channel partner has sent
  // an invoice for the commission (a draft does not block), so the same
  // commission cannot be paid twice.
  payPayout
);

// ─── Commission to recover (paid, then the booking was cancelled) ──
router.get(
  '/commission-recoveries',
  hasPermission(PERMISSIONS.CHANNEL_PARTNERS.VIEW),
  listRecoveries
);
router.post(
  '/commission-recoveries/:id/recover',
  hasPermission(PERMISSIONS.CHANNEL_PARTNERS.MANAGE_COMMISSIONS),
  recoverRecovery
);
router.post(
  '/commission-recoveries/:id/write-off',
  hasPermission(PERMISSIONS.CHANNEL_PARTNERS.WRITE_OFF_COMMISSION_RECOVERY),
  writeOffRecovery
);

// ─── Performance dashboard ──────────────────────────────────
router.get(
  '/dashboard',
  hasPermission(PERMISSIONS.CHANNEL_PARTNERS.VIEW),
  getChannelPartnerDashboard
);

// ─── Booking attribution edit ───────────────────────────────
router.put(
  '/sales/:saleId/attribution',
  hasPermission(PERMISSIONS.CHANNEL_PARTNERS.EDIT_BOOKING_ATTRIBUTION),
  editSaleAttribution
);

// ─── Agents ──────────────────────────────────────────────────
router.put(
  '/agents/:agentId',
  hasPermission(PERMISSIONS.CHANNEL_PARTNERS.UPDATE),
  updateAgent
);

// ─── Channel partner firms ───────────────────────────────────
router
  .route('/')
  .get(hasPermission(PERMISSIONS.CHANNEL_PARTNERS.VIEW), getChannelPartners)
  .post(hasPermission(PERMISSIONS.CHANNEL_PARTNERS.CREATE), createChannelPartner);

router
  .route('/:id')
  .get(hasPermission(PERMISSIONS.CHANNEL_PARTNERS.VIEW), getChannelPartnerById)
  .put(hasPermission(PERMISSIONS.CHANNEL_PARTNERS.UPDATE), updateChannelPartner);

router
  .route('/:id/agents')
  .get(hasPermission(PERMISSIONS.CHANNEL_PARTNERS.VIEW), getAgents)
  .post(hasPermission(PERMISSIONS.CHANNEL_PARTNERS.UPDATE), createAgent);

export default router;
