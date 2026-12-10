// File: controllers/pdfController.js
// Description: PDF download endpoints — invoice, sale cost sheet, payment receipt.
// Each handler scopes by organization, checks project-level access, and streams
// a real application/pdf response.

import asyncHandler from 'express-async-handler';
import Invoice from '../models/invoiceModel.js';
import Sale from '../models/salesModel.js';
import PaymentTransaction from '../models/paymentTransactionModel.js';
import PaymentPlan from '../models/paymentPlanModel.js';
import Organization from '../models/organizationModel.js';
import { verifyProjectAccess } from '../utils/projectAccessHelper.js';
import {
  renderInvoicePdf,
  renderCostSheetPdf,
  renderReceiptPdf,
} from '../services/pdf/pdfService.js';

const safeFileName = (name) => String(name).replace(/[^A-Za-z0-9._-]+/g, '-');

const sendPdf = (res, buffer, fileName) => {
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${safeFileName(fileName)}"`,
    'Content-Length': buffer.length,
    'Cache-Control': 'private, no-store',
  });
  res.end(buffer);
};

const loadOrg = (req) =>
  Organization.findById(req.user.organization)
    .select('name city country contactInfo reraRegistrationNumber')
    .lean();

/**
 * @desc    Download an invoice as PDF
 * @route   GET /api/invoices/:id/pdf
 * @access  Private (invoices:view)
 */
export const downloadInvoicePdf = asyncHandler(async (req, res) => {
  const invoice = await Invoice.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  })
    .populate('project', 'name gstNumber')
    .populate('unit', 'unitNumber floor fullAddress')
    .populate('customer', 'firstName lastName email phone')
    .populate('sale', 'salePrice bookingDate');

  if (!invoice) {
    res.status(404);
    throw new Error('Invoice not found');
  }
  verifyProjectAccess(req, res, invoice.project?._id || invoice.project);

  const buffer = await renderInvoicePdf(invoice, (await loadOrg(req)) || {});
  sendPdf(res, buffer, `Invoice-${invoice.invoiceNumber || invoice._id}.pdf`);
});

/**
 * @desc    Download the booking cost sheet for a sale as PDF
 * @route   GET /api/sales/:id/cost-sheet/pdf
 * @access  Private (sales:documents)
 */
export const downloadSaleCostSheetPdf = asyncHandler(async (req, res) => {
  const sale = await Sale.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  })
    .populate('project', 'name')
    .populate('unit', 'unitNumber floor fullAddress area bedrooms')
    .populate('lead', 'firstName lastName email phone')
    .populate('salesPerson', 'firstName lastName');

  if (!sale) {
    res.status(404);
    throw new Error('Sale not found');
  }
  verifyProjectAccess(req, res, sale.project?._id || sale.project);

  const buffer = await renderCostSheetPdf(sale, (await loadOrg(req)) || {});
  const ref = sale.saleNumber || String(sale._id).slice(-6).toUpperCase();
  sendPdf(res, buffer, `Cost-Sheet-${ref}.pdf`);
});

/**
 * @desc    Download a payment receipt as PDF
 * @route   GET /api/payments/transactions/:transactionId/receipt
 * @access  Private (payments:view)
 */
export const downloadPaymentReceiptPdf = asyncHandler(async (req, res) => {
  const txn = await PaymentTransaction.findOne({
    _id: req.params.transactionId,
    organization: req.user.organization,
  })
    .populate('project', 'name')
    .populate('customer', 'firstName lastName email phone')
    .populate('paymentAllocations.installment', 'installmentNumber description');

  if (!txn) {
    res.status(404);
    throw new Error('Payment transaction not found');
  }
  verifyProjectAccess(req, res, txn.project?._id || txn.project);

  if (['bounced', 'cancelled', 'refunded'].includes(txn.status)) {
    res.status(400);
    throw new Error(`A receipt cannot be issued for a ${txn.status} payment`);
  }

  // Unit is reached through the payment plan's sale; optional for display.
  let unit = null;
  const plan = await PaymentPlan.findById(txn.paymentPlan)
    .select('sale')
    .populate({ path: 'sale', select: 'unit', populate: { path: 'unit', select: 'unitNumber floor fullAddress' } })
    .lean();
  unit = plan?.sale?.unit || null;

  const buffer = await renderReceiptPdf(txn, (await loadOrg(req)) || {}, { unit });
  sendPdf(res, buffer, `Receipt-${txn.receiptNumber || txn.transactionNumber || txn._id}.pdf`);
});
