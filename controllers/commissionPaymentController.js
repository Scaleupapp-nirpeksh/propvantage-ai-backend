// File: controllers/commissionPaymentController.js
// Description: HTTP handlers for paying a commission directly (no invoice) and
//   for commission "to recover" entries. Thin wrappers; the rules live in
//   services/commissionPaymentService.js and services/commissionRecoveryService.js.

import asyncHandler from 'express-async-handler';
import { payCommissionPayout } from '../services/commissionPaymentService.js';
import * as recoveries from '../services/commissionRecoveryService.js';

const callSvc = async (fn, res) => {
  try {
    return await fn();
  } catch (err) {
    if (err?.statusCode) res.status(err.statusCode);
    throw err;
  }
};

/**
 * @desc    Record a payment against one part of a commission (no invoice)
 * @route   PUT /api/channel-partners/commission-records/:id/payouts/:index/pay
 * @body    { method, reference, amount?, paidAt?, note? }
 * @access  Private (channel_partners:manage_commissions)
 */
export const payPayout = asyncHandler(async (req, res) => {
  const result = await callSvc(
    () => payCommissionPayout(req.params.id, req.params.index, req.body || {}, req.user),
    res
  );
  if (result.alreadyPaid) {
    return res.json({
      success: true,
      data: result.record,
      alreadyPaid: true,
      message: 'This part was already paid in full. Nothing new was recorded.',
    });
  }
  res.json({ success: true, data: result.record, payment: result.payment });
});

/**
 * @desc    Commission to recover — developer's list
 * @route   GET /api/channel-partners/commission-recoveries
 * @access  Private (channel_partners:view)
 */
export const listRecoveries = asyncHandler(async (req, res) => {
  const { data, summary } = await callSvc(() => recoveries.listForDeveloper(req.query, req.user), res);
  res.json({ success: true, count: data.length, summary, data });
});

/**
 * @desc    Mark a commission-to-recover entry recovered (in full or in part)
 * @route   POST /api/channel-partners/commission-recoveries/:id/recover
 * @body    { amount, recoveredOn?, method, reference, note? }
 * @access  Private (channel_partners:manage_commissions)
 */
export const recoverRecovery = asyncHandler(async (req, res) => {
  const data = await callSvc(() => recoveries.markRecovered(req.params.id, req.body || {}, req.user), res);
  res.json({ success: true, data });
});

/**
 * @desc    Write off what is still outstanding on a commission-to-recover entry
 * @route   POST /api/channel-partners/commission-recoveries/:id/write-off
 * @body    { reason }
 * @access  Private (channel_partners:write_off_commission_recovery)
 */
export const writeOffRecovery = asyncHandler(async (req, res) => {
  const data = await callSvc(() => recoveries.writeOff(req.params.id, req.body || {}, req.user), res);
  res.json({ success: true, data });
});

/**
 * @desc    Commission to recover — the channel partner's list
 * @route   GET /api/cp/commission-recoveries
 * @access  Private (cp_commission_invoices:view, channel partner organisations)
 */
export const listRecoveriesForCp = asyncHandler(async (req, res) => {
  const { data, summary } = await callSvc(() => recoveries.listForChannelPartner(req.query, req.user), res);
  res.json({ success: true, count: data.length, summary, data });
});
