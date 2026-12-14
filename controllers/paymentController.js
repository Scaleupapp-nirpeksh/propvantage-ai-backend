// File: controllers/paymentController.js
// Description: Handles payment plan creation, installment management, and payment processing

import asyncHandler from 'express-async-handler';
import PaymentPlan from '../models/paymentPlanModel.js';
import Installment from '../models/installmentModel.js';
import PaymentTransaction from '../models/paymentTransactionModel.js';
import Project from '../models/projectModel.js';
import Sale from '../models/salesModel.js';
import { verifyProjectAccess, projectAccessFilter } from '../utils/projectAccessHelper.js';
import { accessibleProjectSet } from '../utils/accessibleProjectSet.js';
import {
  createPaymentPlan,
  updatePaymentTransaction,
  recalculatePaymentPlan,
  processPayment,
  getPaymentSummary,
  getOverduePaymentsReport
} from '../services/paymentService.js';
import { applyCurrentStatus } from '../services/payments/installmentStatus.js';
import {
  findRecentDuplicatePayment,
  duplicatePaymentMessage,
  wantsDuplicate,
} from '../services/payments/duplicatePayment.js';
import { newTransactionNumber } from '../utils/transactionNumber.js';

/**
 * @desc    Create a new payment plan for a sale
 * @route   POST /api/payments/plans
 * @access  Private (Management/Sales roles)
 */
const createNewPaymentPlan = asyncHandler(async (req, res) => {
  const { saleId, templateName, customizations } = req.body;

  // Validate input
  if (!saleId || !templateName) {
    res.status(400);
    throw new Error('Choose a booking and a payment plan template.');
  }

  // Check if sale exists and belongs to organization
  const sale = await Sale.findOne({
    _id: saleId,
    organization: req.user.organization
  }).populate('project').populate('lead');

  if (!sale) {
    res.status(404);
    throw new Error('We could not find that booking, or you are not allowed to see it.');
  }

  verifyProjectAccess(req, res, sale.project);

  // Check if payment plan already exists
  const existingPlan = await PaymentPlan.findOne({ sale: saleId });
  if (existingPlan) {
    res.status(400);
    throw new Error('Payment plan already exists for this sale.');
  }

  try {
    const result = await createPaymentPlan(sale, templateName, req.user._id);
    
    // Add customizations if provided
    if (customizations) {
      const paymentPlan = result.paymentPlan;
      
      // Apply custom payment terms
      if (customizations.paymentTerms) {
        Object.assign(paymentPlan.paymentTerms, customizations.paymentTerms);
      }
      
      // Apply custom amounts breakdown
      if (customizations.amountBreakdown) {
        Object.assign(paymentPlan.amountBreakdown, customizations.amountBreakdown);
      }
      
      // Add modification history
      paymentPlan.addModificationHistory(
        req.user._id,
        'Payment plan customized during creation',
        'Custom payment terms applied'
      );
      
      await paymentPlan.save();
    }

    res.status(201).json({
      success: true,
      data: result,
      message: 'Payment plan created successfully'
    });
  } catch (error) {
    res.status(400);
    throw new Error(error.message);
  }
});

/**
 * @desc    Get payment plan details with installments and transactions
 * @route   GET /api/payments/plans/:saleId
 * @access  Private
 */
const getPaymentPlanDetails = asyncHandler(async (req, res) => {
  const { saleId } = req.params;

  // Find payment plan by sale ID
  const paymentPlan = await PaymentPlan.findOne({
    sale: saleId,
    organization: req.user.organization
  });

  if (!paymentPlan) {
    res.status(404);
    throw new Error('Payment plan not found.');
  }

  verifyProjectAccess(req, res, paymentPlan.project);

  try {
    const summary = await getPaymentSummary(paymentPlan._id);

    res.json({
      success: true,
      data: summary
    });
  } catch (error) {
    res.status(500);
    throw new Error(error.message);
  }
});

/**
 * @desc    Update payment plan details
 * @route   PUT /api/payments/plans/:planId
 * @access  Private (Management roles)
 */
const updatePaymentPlan = asyncHandler(async (req, res) => {
  const { planId } = req.params;
  const { paymentTerms, notes, reason } = req.body;

  const paymentPlan = await PaymentPlan.findOne({
    _id: planId,
    organization: req.user.organization
  });

  if (!paymentPlan) {
    res.status(404);
    throw new Error('Payment plan not found.');
  }

  verifyProjectAccess(req, res, paymentPlan.project);

  // Update payment terms if provided
  if (paymentTerms) {
    Object.assign(paymentPlan.paymentTerms, paymentTerms);
  }

  // Update notes if provided
  if (notes) {
    paymentPlan.notes = notes;
  }

  // Add modification history
  paymentPlan.addModificationHistory(
    req.user._id,
    `Payment plan updated: ${JSON.stringify(req.body)}`,
    reason || 'Payment plan modifications'
  );

  await paymentPlan.save();

  // Recalculate if payment terms changed
  if (paymentTerms) {
    await recalculatePaymentPlan(paymentPlan._id);
  }

  res.json({
    success: true,
    data: paymentPlan,
    message: 'Payment plan updated successfully'
  });
});

/**
 * @desc    Get all installments for a payment plan
 * @route   GET /api/payments/installments/:planId
 * @access  Private
 */
const getInstallments = asyncHandler(async (req, res) => {
  const { planId } = req.params;
  const { status, overdue } = req.query;

  // Verify payment plan belongs to organization
  const paymentPlan = await PaymentPlan.findOne({
    _id: planId,
    organization: req.user.organization
  });

  if (!paymentPlan) {
    res.status(404);
    throw new Error('Payment plan not found.');
  }

  verifyProjectAccess(req, res, paymentPlan.project);

  // Every instalment of the plan, each with its status as of today (the stored
  // one can be days old), then the status filter on that current status.
  const all = applyCurrentStatus(
    await Installment.getInstallmentsWithDetails({ paymentPlan: paymentPlan._id })
  );
  const wanted = overdue === 'true' ? 'overdue' : (typeof status === 'string' && status ? status : null);
  const installments = wanted ? all.filter((i) => i.status === wanted) : all;

  res.json({
    success: true,
    data: installments,
    count: installments.length
  });
});

/**
 * @desc    Update installment amount or due date
 * @route   PUT /api/payments/installments/:installmentId
 * @access  Private (Management roles)
 */
const updateInstallment = asyncHandler(async (req, res) => {
  const { installmentId } = req.params;
  const { amount, dueDate, reason } = req.body;

  const installment = await Installment.findOne({
    _id: installmentId,
    organization: req.user.organization
  });

  if (!installment) {
    res.status(404);
    throw new Error('Installment not found.');
  }

  verifyProjectAccess(req, res, installment.project);

  try {
    let result = { installment };

    // Update amount if provided
    if (amount && amount !== installment.currentAmount) {
      await installment.updateAmount(amount, req.user._id, reason);
      result.amountUpdated = true;
      result.previousAmount = installment.currentAmount;
      result.newAmount = amount;
    }

    // Update due date if provided
    if (dueDate && new Date(dueDate).getTime() !== installment.currentDueDate.getTime()) {
      await installment.updateDueDate(new Date(dueDate), req.user._id, reason);
      result.dueDateUpdated = true;
      result.previousDueDate = installment.currentDueDate;
      result.newDueDate = dueDate;
    }

    // Recalculate payment plan
    await recalculatePaymentPlan(installment.paymentPlan);

    res.json({
      success: true,
      data: result,
      message: 'Installment updated successfully'
    });
  } catch (error) {
    res.status(400);
    throw new Error(error.message);
  }
});

/**
 * @desc    Waive an installment
 * @route   POST /api/payments/installments/:installmentId/waive
 * @access  Private (Senior Management roles)
 */
const waiveInstallment = asyncHandler(async (req, res) => {
  const { installmentId } = req.params;
  const { reason } = req.body;

  if (!reason) {
    res.status(400);
    throw new Error('Reason for waiver is required.');
  }

  const installment = await Installment.findOne({
    _id: installmentId,
    organization: req.user.organization
  });

  if (!installment) {
    res.status(404);
    throw new Error('Installment not found.');
  }

  verifyProjectAccess(req, res, installment.project);

  try {
    await installment.waiveInstallment(req.user._id, reason);
    
    // Recalculate payment plan
    await recalculatePaymentPlan(installment.paymentPlan);

    res.json({
      success: true,
      data: installment,
      message: 'Installment waived successfully'
    });
  } catch (error) {
    res.status(400);
    throw new Error(error.message);
  }
});

/**
 * @desc    Record a new payment transaction
 * @route   POST /api/payments/transactions
 * @access  Private (Sales/Finance roles)
 */
const recordPayment = asyncHandler(async (req, res) => {
  const {
    amount,
    paymentDate,
    paymentMethod,
    paymentMethodDetails,
    paymentReference,   // frontend sends a flat reference string
    notes,
  } = req.body;

  // ── Resolve the payment plan ────────────────────────────────────────
  // The frontend's RecordPaymentPage sends `sale`; this controller was
  // written to take `paymentPlanId`. Accept either: if only `sale` is
  // given, look up that sale's payment plan.
  let paymentPlanId = req.body.paymentPlanId || req.body.paymentPlan;
  const saleId = req.body.sale;

  if (!amount || !paymentDate || !paymentMethod) {
    res.status(400);
    throw new Error('Amount, payment date, and payment method are required.');
  }
  if (!paymentPlanId && !saleId) {
    res.status(400);
    throw new Error('Choose the booking or payment plan this payment is for.');
  }

  let paymentPlan;
  if (paymentPlanId) {
    paymentPlan = await PaymentPlan.findOne({
      _id: paymentPlanId,
      organization: req.user.organization,
    });
  } else {
    paymentPlan = await PaymentPlan.findOne({
      sale: saleId,
      organization: req.user.organization,
    });
  }

  if (!paymentPlan) {
    res.status(404);
    throw new Error(
      saleId && !req.body.paymentPlanId
        ? 'No payment plan found for this sale. Create a payment plan first.'
        : 'Payment plan not found.'
    );
  }
  paymentPlanId = paymentPlan._id;

  verifyProjectAccess(req, res, paymentPlan.project);

  // ── Normalise allocations ───────────────────────────────────────────
  // processPayment expects an array: [{ installment, allocatedAmount, allocationType }].
  // The frontend sends `allocation` as an object map: { <installmentId>: amount }.
  // Also accept an already-correct `allocations` array.
  let allocations = req.body.allocations;
  if ((!allocations || !allocations.length) && req.body.allocation && typeof req.body.allocation === 'object') {
    allocations = Object.entries(req.body.allocation)
      .filter(([, amt]) => Number(amt) > 0)
      .map(([installmentId, amt]) => ({
        installment: installmentId,
        allocatedAmount: Number(amt),
        allocationType: 'principal',
      }));
  }

  // Fold a flat paymentReference into paymentMethodDetails.
  const resolvedMethodDetails = paymentMethodDetails || (paymentReference
    ? { referenceNumber: paymentReference }
    : undefined);

  // ── The same payment recorded twice? ─────────────────────────────────
  // Same plan + amount + method + reference (or, with no reference, the same
  // amount on the same day) recorded in the last 10 minutes → 409, unless the
  // caller confirms with `allowDuplicate: true`.
  if (!wantsDuplicate(req.body)) {
    const earlier = await findRecentDuplicatePayment(PaymentTransaction, {
      organization: req.user.organization,
      paymentPlan: paymentPlanId,
      amount,
      paymentMethod,
      paymentDate,
      paymentMethodDetails: resolvedMethodDetails,
    });
    if (earlier) {
      return res.status(409).json({
        success: false,
        code: 'POSSIBLE_DUPLICATE_PAYMENT',
        message: duplicatePaymentMessage(earlier),
        duplicateOf: {
          _id: earlier._id,
          transactionNumber: earlier.transactionNumber,
          amount: earlier.amount,
          paymentDate: earlier.paymentDate,
          paymentMethod: earlier.paymentMethod,
          recordedAt: earlier.createdAt,
        },
      });
    }
  }

  const paymentData = {
    organization: req.user.organization,
    project: paymentPlan.project,
    paymentPlan: paymentPlanId,
    customer: paymentPlan.customer,
    amount,
    transactionNumber: newTransactionNumber(),
    paymentDate: new Date(paymentDate),
    paymentMethod,
    paymentMethodDetails: resolvedMethodDetails,
    notes,
    status: 'completed' // Default to completed, can be changed to pending if approval needed
  };

  try {
    const result = await processPayment(paymentData, allocations, req.user._id);

    res.status(201).json({
      success: true,
      data: result,
      message: 'Payment recorded successfully'
    });
  } catch (error) {
    res.status(400);
    throw new Error(error.message);
  }
});

/**
 * @desc    Update payment transaction amount
 * @route   PUT /api/payments/transactions/:transactionId
 * @access  Private (Finance/Management roles)
 */
const updatePaymentTransactionAmount = asyncHandler(async (req, res) => {
  const { transactionId } = req.params;
  const { amount, reason } = req.body;

  if (!amount || !reason) {
    res.status(400);
    throw new Error('New amount and reason are required.');
  }

  // Verify transaction exists and belongs to organization
  const transaction = await PaymentTransaction.findOne({
    _id: transactionId,
    organization: req.user.organization
  });

  if (!transaction) {
    res.status(404);
    throw new Error('Payment not found.');
  }

  verifyProjectAccess(req, res, transaction.project);

  try {
    const result = await updatePaymentTransaction(transactionId, amount, req.user._id, reason);

    res.json({
      success: true,
      data: result,
      message: 'Payment transaction updated successfully'
    });
  } catch (error) {
    res.status(400);
    throw new Error(error.message);
  }
});

/**
 * @desc    Get payment transactions for a payment plan
 * @route   GET /api/payments/transactions/:planId
 * @access  Private
 */
const getPaymentTransactions = asyncHandler(async (req, res) => {
  const { planId } = req.params;
  const { status, method, startDate, endDate } = req.query;

  // Verify payment plan belongs to organization
  const paymentPlan = await PaymentPlan.findOne({
    _id: planId,
    organization: req.user.organization
  });

  if (!paymentPlan) {
    res.status(404);
    throw new Error('Payment plan not found.');
  }

  verifyProjectAccess(req, res, paymentPlan.project);

  // Build query filters
  const filters = { paymentPlan: planId };
  
  if (status) {
    filters.status = status;
  }
  
  if (method) {
    filters.paymentMethod = method;
  }
  
  if (startDate && endDate) {
    filters.paymentDate = {
      $gte: new Date(startDate),
      $lte: new Date(endDate)
    };
  }

  const transactions = await PaymentTransaction.getTransactionsWithDetails(filters);

  res.json({
    success: true,
    data: transactions,
    count: transactions.length
  });
});

/**
 * @desc    Verify a payment transaction
 * @route   POST /api/payments/transactions/:transactionId/verify
 * @access  Private (Finance roles)
 */
const verifyPaymentTransaction = asyncHandler(async (req, res) => {
  const { transactionId } = req.params;
  const { verificationStatus, verificationNotes, bankStatementMatched } = req.body;

  if (!verificationStatus) {
    res.status(400);
    throw new Error('Verification status is required.');
  }

  const transaction = await PaymentTransaction.findOne({
    _id: transactionId,
    organization: req.user.organization
  });

  if (!transaction) {
    res.status(404);
    throw new Error('Payment not found.');
  }

  verifyProjectAccess(req, res, transaction.project);

  const verificationData = {
    verificationStatus,
    verificationNotes,
    bankStatementMatched: bankStatementMatched || false
  };

  try {
    await transaction.verifyPayment(req.user._id, verificationData);

    res.json({
      success: true,
      data: transaction,
      message: 'Payment verification completed'
    });
  } catch (error) {
    res.status(400);
    throw new Error(error.message);
  }
});

/**
 * @desc    Get overdue payments report
 * @route   GET /api/payments/reports/overdue
 * @access  Private (Management/Finance roles)
 */
const getOverduePayments = asyncHandler(async (req, res) => {
  try {
    const report = await getOverduePaymentsReport(req.user.organization);

    // 2026-05-25 fix: the service returns `customerGroups`, not
    // `overdueByCustomer`. The previous code crashed with
    // "Cannot read properties of undefined (reading 'filter')" for any
    // non-Org-Owner user (because they have req.accessibleProjectIds set,
    // which entered this branch). Org Owners never hit the branch because
    // they have no project-scope limit, which is why the bug went unnoticed
    // until a Sales Head / Project Director tried the page.
    // null = every project (owner): no filter. An empty list = no projects:
    // nothing is shown (it used to be read as "no filter").
    const accessibleSet = accessibleProjectSet(req.accessibleProjectIds);
    if (accessibleSet) {
      report.customerGroups = (report.customerGroups || []).filter((entry) =>
        entry.project && accessibleSet.has(entry.project._id?.toString())
      );
      report.totalOverdueAmount = report.customerGroups.reduce(
        (sum, entry) => sum + (entry.totalOverdue || 0), 0
      );
      report.totalOverdueCustomers = report.customerGroups.length;
      report.totalOverdueInstallments = report.customerGroups.reduce(
        (sum, entry) => sum + ((entry.installments || []).length), 0
      );
    }

    res.json({
      success: true,
      data: report
    });
  } catch (error) {
    res.status(500);
    throw new Error(error.message);
  }
});

/**
 * @desc    Get payments due today
 * @route   GET /api/payments/reports/due-today
 * @access  Private
 */
const getPaymentsDueToday = asyncHandler(async (req, res) => {
  try {
    let dueToday = await Installment.getDueInstallments(req.user.organization);

    // Filter by accessible projects. null = every project (owner): no filter.
    // An empty list = no projects: nothing is shown.
    const accessibleSet = accessibleProjectSet(req.accessibleProjectIds);
    if (accessibleSet) {
      dueToday = dueToday.filter(inst =>
        inst.project && accessibleSet.has(inst.project._id?.toString())
      );
    }

    res.json({
      success: true,
      data: dueToday,
      count: dueToday.length
    });
  } catch (error) {
    res.status(500);
    throw new Error(error.message);
  }
});

/**
 * @desc    Get payment statistics for organization
 * @route   GET /api/payments/reports/statistics
 * @access  Private (Management roles)
 */
const getPaymentStatistics = asyncHandler(async (req, res) => {
  const { period = '30' } = req.query;
  const orgId = req.user.organization;
  
  // Calculate date range
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - parseInt(period));

  try {
    // Get payment statistics
    const stats = await PaymentTransaction.aggregate([
      {
        $match: {
          organization: orgId,
          ...projectAccessFilter(req),
          status: { $in: ['completed', 'cleared'] },
          paymentDate: { $gte: startDate }
        }
      },
      {
        $group: {
          _id: null,
          totalPayments: { $sum: 1 },
          totalAmount: { $sum: '$amount' },
          averagePayment: { $avg: '$amount' }
        }
      }
    ]);

    // Get overdue statistics
    const overdueStats = await Installment.aggregate([
      {
        $match: {
          organization: orgId,
          ...projectAccessFilter(req),
          status: 'overdue'
        }
      },
      {
        $group: {
          _id: null,
          overdueInstallments: { $sum: 1 },
          overdueAmount: { $sum: '$pendingAmount' }
        }
      }
    ]);

    // Get payment method breakdown
    const methodBreakdown = await PaymentTransaction.aggregate([
      {
        $match: {
          organization: orgId,
          ...projectAccessFilter(req),
          status: { $in: ['completed', 'cleared'] },
          paymentDate: { $gte: startDate }
        }
      },
      {
        $group: {
          _id: '$paymentMethod',
          count: { $sum: 1 },
          amount: { $sum: '$amount' }
        }
      }
    ]);

    // Overall receivables position (all time, excluding waived/cancelled):
    // what has been collected, what is still outstanding, and how much of what
    // has fallen due to date has actually been collected.
    const now = new Date();
    const positionAgg = await Installment.aggregate([
      {
        $match: {
          organization: orgId,
          ...projectAccessFilter(req),
          status: { $nin: ['waived', 'cancelled'] }
        }
      },
      {
        $project: {
          currentAmount: { $ifNull: ['$currentAmount', 0] },
          paidAmount: { $ifNull: ['$paidAmount', 0] },
          isDue: { $lte: ['$currentDueDate', now] }
        }
      },
      {
        $addFields: {
          outstanding: { $max: [0, { $subtract: ['$currentAmount', '$paidAmount'] }] }
        }
      },
      {
        $group: {
          _id: null,
          totalScheduled: { $sum: '$currentAmount' },
          totalCollected: { $sum: '$paidAmount' },
          totalOutstanding: { $sum: '$outstanding' },
          dueToDate: { $sum: { $cond: ['$isDue', '$currentAmount', 0] } },
          collectedOfDue: { $sum: { $cond: ['$isDue', { $min: ['$paidAmount', '$currentAmount'] }, 0] } },
          overdueOutstanding: { $sum: { $cond: ['$isDue', '$outstanding', 0] } }
        }
      }
    ]);
    const pos = positionAgg[0] || {
      totalScheduled: 0, totalCollected: 0, totalOutstanding: 0,
      dueToDate: 0, collectedOfDue: 0, overdueOutstanding: 0
    };
    const position = {
      totalScheduled: pos.totalScheduled,
      totalCollected: pos.totalCollected,
      totalOutstanding: pos.totalOutstanding,
      dueToDate: pos.dueToDate,
      overdueOutstanding: pos.overdueOutstanding,
      // null (not 0) when nothing has fallen due yet, so the UI can show "no data"
      collectionRate: pos.dueToDate > 0
        ? Math.round((pos.collectedOfDue / pos.dueToDate) * 1000) / 10
        : null
    };

    const statistics = {
      period: `${period} days`,
      position,
      payments: stats[0] || { totalPayments: 0, totalAmount: 0, averagePayment: 0 },
      overdue: overdueStats[0] || { overdueInstallments: 0, overdueAmount: 0 },
      methodBreakdown,
      generatedAt: new Date()
    };

    res.json({
      success: true,
      data: statistics
    });
  } catch (error) {
    res.status(500);
    throw new Error(`Failed to generate payment statistics: ${error.message}`);
  }
});

export {
  createNewPaymentPlan,
  getPaymentPlanDetails,
  updatePaymentPlan,
  getInstallments,
  updateInstallment,
  waiveInstallment,
  recordPayment,
  updatePaymentTransactionAmount,
  getPaymentTransactions,
  verifyPaymentTransaction,
  getOverduePayments,
  getPaymentsDueToday,
  getPaymentStatistics
};