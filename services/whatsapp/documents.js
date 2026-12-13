// File: services/whatsapp/documents.js
// Description: The documents a WhatsApp message can carry, rendered as PDF.
//   Cost sheet, receipt and invoice reuse services/pdf/pdfService.js exactly as
//   the existing download buttons do; the payment schedule is drawn here.
//   Every loader is scoped to one organization.

import PDFDocument from 'pdfkit';
import Sale from '../../models/salesModel.js';
import PaymentTransaction from '../../models/paymentTransactionModel.js';
import PaymentPlan from '../../models/paymentPlanModel.js';
import Invoice from '../../models/invoiceModel.js';
import Installment from '../../models/installmentModel.js';
import Organization from '../../models/organizationModel.js';
// Registered for populate() (project, unit, buyer, sales person).
import '../../models/projectModel.js';
import '../../models/unitModel.js';
import '../../models/leadModel.js';
import '../../models/userModel.js';
import {
  renderInvoicePdf,
  renderCostSheetPdf,
  renderReceiptPdf,
  formatINR,
  formatDate,
} from '../pdf/pdfService.js';

export const PDF_KINDS = ['cost_sheet', 'payment_schedule', 'receipt', 'invoice'];

const safeFileName = (name) => String(name).replace(/[^A-Za-z0-9._-]+/g, '-');
const saleRef = (sale) => sale?.saleNumber || (sale?._id ? `SAL-${String(sale._id).slice(-6).toUpperCase()}` : '');

const loadOrg = (organization) =>
  Organization.findById(organization).select('name city country contactInfo reraRegistrationNumber').lean();

const notFound = (message) => {
  const err = new Error(message);
  err.statusCode = 404;
  return err;
};

/** The file name a document gets (also shown in the apps before download). */
export const pdfFileName = (kind, ref) => {
  const r = ref || 'document';
  if (kind === 'cost_sheet') return safeFileName(`Cost-Sheet-${r}.pdf`);
  if (kind === 'payment_schedule') return safeFileName(`Payment-Schedule-${r}.pdf`);
  if (kind === 'receipt') return safeFileName(`Receipt-${r}.pdf`);
  if (kind === 'invoice') return safeFileName(`Invoice-${r}.pdf`);
  return safeFileName(`${r}.pdf`);
};

// ─── Loaders (also used to build share-link labels) ─────────────────────────

export const loadSaleForDocs = (organization, saleId) =>
  Sale.findOne({ _id: saleId, organization })
    .populate('project', 'name location')
    .populate('unit', 'unitNumber floor fullAddress area bedrooms')
    .populate('lead', 'firstName lastName email phone')
    .populate('salesPerson', 'firstName lastName');

export const loadTransactionForDocs = (organization, transactionId) =>
  PaymentTransaction.findOne({ _id: transactionId, organization })
    .populate('project', 'name location')
    .populate('customer', 'firstName lastName email phone')
    .populate('paymentAllocations.installment', 'installmentNumber description');

export const loadInvoiceForDocs = (organization, invoiceId) =>
  Invoice.findOne({ _id: invoiceId, organization })
    .populate('project', 'name gstNumber location')
    .populate('unit', 'unitNumber floor fullAddress')
    .populate('customer', 'firstName lastName email phone')
    .populate('sale', 'salePrice bookingDate lead');

/** The unit of a payment, reached through its payment plan's booking. */
export const unitAndSaleOfTransaction = async (txn) => {
  const plan = await PaymentPlan.findById(txn.paymentPlan)
    .select('sale')
    .populate({ path: 'sale', select: 'unit lead', populate: { path: 'unit', select: 'unitNumber floor fullAddress' } })
    .lean();
  return { unit: plan?.sale?.unit || null, sale: plan?.sale || null };
};

// ─── Payment schedule PDF ────────────────────────────────────────────────────

const STATUS_WORDS = {
  pending: 'Upcoming',
  due: 'Due',
  overdue: 'Overdue',
  partially_paid: 'Part paid',
  paid: 'Paid',
  waived: 'Waived',
  cancelled: 'Cancelled',
};

// pdfkit's built-in font only covers Latin-1.
const safe = (value) =>
  String(value ?? '')
    .replace(/₹/g, 'Rs. ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '?');

/**
 * Rows for the schedule: the booking's instalments when a payment plan exists,
 * otherwise the schedule saved with the booking. Exported for tests.
 */
export const scheduleRows = (sale, installments = []) => {
  if (installments.length > 0) {
    return installments
      .filter((i) => i.status !== 'cancelled')
      .sort((a, b) => (a.installmentNumber || 0) - (b.installmentNumber || 0))
      .map((i) => ({
        number: i.installmentNumber,
        description: i.description || i.milestoneDescription || '-',
        dueDate: i.currentDueDate || i.originalDueDate,
        amount: Number(i.currentAmount ?? i.originalAmount) || 0,
        paid: Number(i.paidAmount) || 0,
        status: STATUS_WORDS[i.status] || '',
      }));
  }
  const schedule = sale?.paymentPlanSnapshot?.schedule;
  if (!Array.isArray(schedule)) return [];
  return schedule.map((s, idx) => ({
    number: idx + 1,
    description: s.description || s.milestone || s.name || '-',
    dueDate: s.dueDate || null,
    amount: Number(s.amount) || 0,
    paid: 0,
    status: '',
  }));
};

export const renderScheduleBuffer = (sale, rows, org = {}) =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Payment schedule ${saleRef(sale)}`, Creator: 'PropVantage AI' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const accent = '#1f3a5f';
    const muted = '#6b7280';
    const text = '#1f2937';

    doc.font('Helvetica-Bold').fontSize(16).fillColor(accent).text(safe(org.name || 'PropVantage AI'), left, doc.y, { width });
    if (org.reraRegistrationNumber) doc.font('Helvetica').fontSize(9).fillColor(muted).text(safe(`RERA: ${org.reraRegistrationNumber}`));
    doc.moveDown(0.6);
    doc.font('Helvetica-Bold').fontSize(18).fillColor(text).text('PAYMENT SCHEDULE');
    doc.moveDown(0.3);

    const buyer = [sale?.lead?.firstName, sale?.lead?.lastName].filter(Boolean).join(' ');
    const unit = sale?.unit?.unitNumber ? `Unit ${sale.unit.unitNumber}` : sale?.unit?.fullAddress || '';
    doc.font('Helvetica').fontSize(10).fillColor(text);
    [
      buyer ? `Buyer: ${buyer}` : null,
      [sale?.project?.name, unit].filter(Boolean).join(' - ') || null,
      `Booking ref: ${saleRef(sale)}`,
      sale?.salePrice ? `Agreed sale price: ${formatINR(sale.salePrice)}` : null,
    ].filter(Boolean).forEach((line) => doc.text(safe(line), { width }));
    doc.moveDown(0.8);

    const cols = [
      { header: '#', w: 0.06, align: 'left', v: (r) => String(r.number ?? '') },
      { header: 'Instalment', w: 0.38, align: 'left', v: (r) => r.description },
      { header: 'Due date', w: 0.16, align: 'left', v: (r) => (r.dueDate ? formatDate(r.dueDate) : '-') },
      { header: 'Amount', w: 0.2, align: 'right', v: (r) => formatINR(r.amount) },
      { header: 'Status', w: 0.2, align: 'right', v: (r) => r.status || '' },
    ];
    const bottom = () => doc.page.height - doc.page.margins.bottom - 20;
    const headerRow = () => {
      const y = doc.y;
      doc.rect(left, y, width, 20).fill('#f3f4f6');
      let x = left;
      cols.forEach((c) => {
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(text).text(c.header, x + 5, y + 6, { width: c.w * width - 10, align: c.align });
        x += c.w * width;
      });
      doc.y = y + 20;
    };
    headerRow();
    rows.forEach((r) => {
      const cells = cols.map((c) => safe(c.v(r)));
      doc.font('Helvetica').fontSize(9);
      const h = Math.max(...cells.map((cell, i) => doc.heightOfString(cell, { width: cols[i].w * width - 10 })), 10) + 10;
      if (doc.y + h > bottom()) { doc.addPage(); headerRow(); }
      const y = doc.y;
      let x = left;
      cells.forEach((cell, i) => {
        doc.font('Helvetica').fontSize(9).fillColor(text).text(cell, x + 5, y + 5, { width: cols[i].w * width - 10, align: cols[i].align });
        x += cols[i].w * width;
      });
      doc.y = y + h;
      doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.5).strokeColor('#d1d5db').stroke();
    });
    if (rows.length === 0) {
      doc.moveDown(0.5);
      doc.font('Helvetica').fontSize(10).fillColor(muted).text('The instalments for this booking have not been set up yet.', left, doc.y, { width });
    }
    const total = rows.reduce((s, r) => s + r.amount, 0);
    const paid = rows.reduce((s, r) => s + r.paid, 0);
    doc.moveDown(0.8);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(text).text(safe(`Total: ${formatINR(total)}`), left, doc.y, { width, align: 'right' });
    if (paid > 0) doc.font('Helvetica').fontSize(10).text(safe(`Paid so far: ${formatINR(paid)}`), { width, align: 'right' });
    doc.moveDown(1);
    doc.font('Helvetica').fontSize(8).fillColor(muted).text(
      'Due dates linked to construction milestones may change with progress on site. Taxes and statutory charges are as applicable on the date of payment.',
      left, doc.y, { width }
    );
    doc.end();
  });

// ─── One entry point ────────────────────────────────────────────────────────

/**
 * Render a document. `id` = sale id (cost_sheet, payment_schedule),
 * transaction id (receipt) or invoice id (invoice).
 * Returns { buffer, fileName, project } — project for access checks.
 */
export const renderDocument = async (organization, kind, id, { record } = {}) => {
  const org = (await loadOrg(organization)) || {};
  if (kind === 'cost_sheet' || kind === 'payment_schedule') {
    const sale = record || (await loadSaleForDocs(organization, id));
    if (!sale) throw notFound('We could not find that booking.');
    if (kind === 'cost_sheet') {
      const buffer = await renderCostSheetPdf(sale, org);
      return { buffer, fileName: pdfFileName(kind, saleRef(sale)), project: sale.project };
    }
    const installments = await Installment.find({ sale: sale._id, organization }).lean();
    const buffer = await renderScheduleBuffer(sale, scheduleRows(sale, installments), org);
    return { buffer, fileName: pdfFileName(kind, saleRef(sale)), project: sale.project };
  }
  if (kind === 'receipt') {
    const txn = record || (await loadTransactionForDocs(organization, id));
    if (!txn) throw notFound('We could not find that payment.');
    if (['bounced', 'cancelled', 'refunded'].includes(txn.status)) {
      const err = new Error(`A receipt cannot be given for a ${txn.status} payment.`);
      err.statusCode = 400;
      throw err;
    }
    const { unit } = await unitAndSaleOfTransaction(txn);
    const buffer = await renderReceiptPdf(txn, org, { unit });
    return { buffer, fileName: pdfFileName(kind, txn.receiptNumber || txn.transactionNumber || String(txn._id)), project: txn.project };
  }
  if (kind === 'invoice') {
    const invoice = record || (await loadInvoiceForDocs(organization, id));
    if (!invoice) throw notFound('We could not find that invoice.');
    const buffer = await renderInvoicePdf(invoice, org);
    return { buffer, fileName: pdfFileName(kind, invoice.invoiceNumber || String(invoice._id)), project: invoice.project };
  }
  throw notFound('We could not find that document.');
};
