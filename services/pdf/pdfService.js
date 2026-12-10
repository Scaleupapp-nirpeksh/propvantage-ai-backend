// File: services/pdf/pdfService.js
// Description: Real PDF generation (pdfkit — pure JS, no headless browser).
//   renderInvoicePdf    — tax invoice
//   renderCostSheetPdf  — booking cost sheet for a sale
//   renderReceiptPdf    — payment receipt for a transaction
//   renderTemplatePdf   — generic "title + sections of label/value" document
// Every function resolves to a Buffer that starts with "%PDF-".
//
// Note: pdfkit's built-in Helvetica has no rupee glyph, so amounts are printed
// as "Rs. 1,23,456.00".

import PDFDocument from 'pdfkit';

const COLORS = {
  text: '#1f2937',
  muted: '#6b7280',
  rule: '#d1d5db',
  headerFill: '#f3f4f6',
  accent: '#1f3a5f',
};

const PAGE = { size: 'A4', margin: 48 };

// ─── Formatting helpers (exported for tests) ─────────────────────────────────

export const formatINR = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 'Rs. 0.00';
  const sign = n < 0 ? '-' : '';
  return `${sign}Rs. ${new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(n))}`;
};

export const formatDate = (value) => {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
};

export const humanize = (value) =>
  String(value ?? '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();

const personName = (p) =>
  p ? [p.firstName, p.lastName].filter(Boolean).join(' ').trim() || p.name || '' : '';

// pdfkit's standard fonts only cover WinAnsi; replace anything else so a stray
// character (₹, emoji, Devanagari) cannot corrupt the layout.
const safe = (value) =>
  String(value ?? '')
    .replace(/₹/g, 'Rs. ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '?');

// ─── Low-level drawing ───────────────────────────────────────────────────────

const createDoc = (title) => {
  const doc = new PDFDocument({
    size: PAGE.size,
    margin: PAGE.margin,
    bufferPages: true,
    info: { Title: safe(title), Creator: 'PropVantage AI', Producer: 'PropVantage AI' },
  });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  return { doc, done };
};

const contentWidth = (doc) => doc.page.width - doc.page.margins.left - doc.page.margins.right;
const bottomLimit = (doc) => doc.page.height - doc.page.margins.bottom - 24; // leave room for footer

const ensureSpace = (doc, needed) => {
  if (doc.y + needed > bottomLimit(doc)) doc.addPage();
};

const rule = (doc, y = doc.y) => {
  doc
    .moveTo(doc.page.margins.left, y)
    .lineTo(doc.page.width - doc.page.margins.right, y)
    .lineWidth(0.5)
    .strokeColor(COLORS.rule)
    .stroke();
};

const drawHeader = (doc, { orgName, orgLines = [], title, rightLines = [] }) => {
  const left = doc.page.margins.left;
  const width = contentWidth(doc);
  const top = doc.y;

  doc.font('Helvetica-Bold').fontSize(16).fillColor(COLORS.accent)
    .text(safe(orgName || 'PropVantage AI'), left, top, { width: width * 0.6 });
  doc.font('Helvetica').fontSize(9).fillColor(COLORS.muted);
  orgLines.filter(Boolean).forEach((line) => doc.text(safe(line), { width: width * 0.6 }));
  const leftBottom = doc.y;

  doc.font('Helvetica-Bold').fontSize(18).fillColor(COLORS.text)
    .text(safe(title), left + width * 0.6, top, { width: width * 0.4, align: 'right' });
  doc.font('Helvetica').fontSize(9).fillColor(COLORS.text);
  rightLines.filter(Boolean).forEach((line) =>
    doc.text(safe(line), left + width * 0.6, doc.y, { width: width * 0.4, align: 'right' })
  );

  doc.y = Math.max(leftBottom, doc.y) + 10;
  rule(doc);
  doc.y += 12;
  doc.x = left;
};

const sectionTitle = (doc, text) => {
  ensureSpace(doc, 40);
  doc.x = doc.page.margins.left;
  doc.font('Helvetica-Bold').fontSize(11).fillColor(COLORS.accent).text(safe(text));
  doc.moveDown(0.3);
};

/** Label/value pairs in two columns. `pairs` = [[label, value], ...]; empty values are skipped. */
const keyValueGrid = (doc, pairs) => {
  const rows = pairs.filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '');
  const left = doc.page.margins.left;
  const colWidth = contentWidth(doc) / 2;
  const labelWidth = 105;

  for (let i = 0; i < rows.length; i += 2) {
    const pair = [rows[i], rows[i + 1]].filter(Boolean);
    doc.font('Helvetica').fontSize(9);
    const heights = pair.map(([, v]) =>
      doc.heightOfString(safe(v), { width: colWidth - labelWidth - 10 })
    );
    const rowHeight = Math.max(...heights, 12) + 4;
    ensureSpace(doc, rowHeight);
    const y = doc.y;
    pair.forEach(([label, value], idx) => {
      const x = left + idx * colWidth;
      doc.font('Helvetica').fontSize(9).fillColor(COLORS.muted)
        .text(safe(label), x, y, { width: labelWidth });
      doc.font('Helvetica').fontSize(9).fillColor(COLORS.text)
        .text(safe(value), x + labelWidth, y, { width: colWidth - labelWidth - 10 });
    });
    doc.y = y + rowHeight;
  }
  doc.x = left;
  doc.moveDown(0.6);
};

/**
 * Simple table. columns = [{ header, width (fraction 0-1), align, key | value(row) }]
 */
const table = (doc, columns, rows) => {
  const left = doc.page.margins.left;
  const total = contentWidth(doc);
  const pad = 5;
  const widths = columns.map((c) => c.width * total);

  const drawHeaderRow = () => {
    const y = doc.y;
    doc.rect(left, y, total, 20).fill(COLORS.headerFill);
    let x = left;
    columns.forEach((col, i) => {
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor(COLORS.text)
        .text(safe(col.header), x + pad, y + 6, { width: widths[i] - pad * 2, align: col.align || 'left' });
      x += widths[i];
    });
    doc.y = y + 20;
  };

  ensureSpace(doc, 44);
  drawHeaderRow();

  rows.forEach((row) => {
    const cells = columns.map((col) => safe(col.value ? col.value(row) : row[col.key]));
    doc.font('Helvetica').fontSize(9);
    const height =
      Math.max(...cells.map((c, i) => doc.heightOfString(c, { width: widths[i] - pad * 2 })), 10) + 10;
    if (doc.y + height > bottomLimit(doc)) {
      doc.addPage();
      drawHeaderRow();
    }
    const y = doc.y;
    let x = left;
    cells.forEach((cell, i) => {
      doc.font('Helvetica').fontSize(9).fillColor(COLORS.text)
        .text(cell, x + pad, y + 5, { width: widths[i] - pad * 2, align: columns[i].align || 'left' });
      x += widths[i];
    });
    doc.y = y + height;
    rule(doc);
  });
  doc.x = left;
  doc.moveDown(0.8);
};

/** Right-aligned totals block. lines = [[label, value, { bold }], ...] */
const totals = (doc, lines) => {
  const total = contentWidth(doc);
  const blockWidth = total * 0.48;
  const x = doc.page.margins.left + total - blockWidth;
  lines
    .filter(Boolean)
    .forEach(([label, value, opts = {}]) => {
      const font = opts.bold ? 'Helvetica-Bold' : 'Helvetica';
      const size = opts.bold ? 10.5 : 9.5;
      const labelWidth = blockWidth * 0.55;
      const valueWidth = blockWidth * 0.45;
      doc.font(font).fontSize(size);
      // A long label wraps, so the row height follows the label, not a constant.
      const height = Math.max(doc.heightOfString(safe(label), { width: labelWidth }), size) + (opts.bold ? 6 : 4);
      ensureSpace(doc, height);
      const y = doc.y;
      doc.fillColor(COLORS.text).text(safe(label), x, y, { width: labelWidth });
      doc.font(font).fontSize(size).fillColor(COLORS.text)
        .text(safe(value), x + labelWidth, y, { width: valueWidth, align: 'right' });
      doc.y = y + height;
    });
  doc.x = doc.page.margins.left;
  doc.moveDown(0.6);
};

const paragraph = (doc, text, { muted = false, size = 9 } = {}) => {
  if (!text) return;
  doc.x = doc.page.margins.left;
  doc.font('Helvetica').fontSize(size).fillColor(muted ? COLORS.muted : COLORS.text);
  ensureSpace(doc, doc.heightOfString(safe(text), { width: contentWidth(doc) }) + 6);
  doc.text(safe(text), { width: contentWidth(doc) });
  doc.moveDown(0.5);
};

const finish = (doc, footerText) => {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const y = doc.page.height - doc.page.margins.bottom - 8;
    // Temporarily drop the bottom margin so writing the footer cannot trigger a new page.
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(8).fillColor(COLORS.muted)
      .text(safe(footerText), doc.page.margins.left, y, {
        width: contentWidth(doc) * 0.75,
        lineBreak: false,
      });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, doc.page.margins.left, y, {
      width: contentWidth(doc),
      align: 'right',
      lineBreak: false,
    });
    doc.page.margins.bottom = savedBottom;
  }
  doc.end();
};

const orgHeaderLines = (org = {}) => [
  org.contactInfo?.address,
  [org.city, org.country].filter(Boolean).join(', '),
  org.contactInfo?.phone ? `Phone: ${org.contactInfo.phone}` : null,
  org.contactInfo?.website,
  org.reraRegistrationNumber ? `RERA: ${org.reraRegistrationNumber}` : null,
];

const unitLabel = (unit) =>
  unit ? unit.fullAddress || [unit.unitNumber && `Unit ${unit.unitNumber}`, unit.floor != null && `Floor ${unit.floor}`].filter(Boolean).join(', ') : '';

// ─── Invoice ─────────────────────────────────────────────────────────────────

/**
 * @param {Object} invoice  Invoice document with project, unit, customer, sale populated
 * @param {Object} org      Organization document
 * @returns {Promise<Buffer>}
 */
export const renderInvoicePdf = async (invoice, org = {}) => {
  const { doc, done } = createDoc(`Invoice ${invoice.invoiceNumber || ''}`);
  const fs = invoice.financialSummary || {};
  const pay = invoice.paymentDetails || {};
  const cancelled = invoice.status === 'cancelled';

  drawHeader(doc, {
    orgName: org.name,
    orgLines: orgHeaderLines(org),
    title: cancelled ? 'INVOICE (CANCELLED)' : 'TAX INVOICE',
    rightLines: [
      `Invoice No: ${invoice.invoiceNumber || '-'}`,
      `Date: ${formatDate(invoice.invoiceDate)}`,
      `Due date: ${formatDate(invoice.dueDate)}`,
      `Status: ${humanize(invoice.status)}`,
    ],
  });

  sectionTitle(doc, 'Billed to');
  keyValueGrid(doc, [
    ['Customer', personName(invoice.customer)],
    ['Project', invoice.project?.name],
    ['Phone', invoice.customer?.phone],
    ['Unit', unitLabel(invoice.unit)],
    ['Email', invoice.customer?.email],
    ['Invoice type', humanize(invoice.type)],
    ['Project GSTIN', invoice.project?.gstNumber],
    ['Financial year', invoice.financialYear],
  ]);

  sectionTitle(doc, 'Particulars');
  table(
    doc,
    [
      { header: '#', width: 0.06, value: (r) => r._index },
      { header: 'Description', width: 0.4, value: (r) => r.description },
      { header: 'Amount', width: 0.2, align: 'right', value: (r) => formatINR(r.totalPrice) },
      { header: 'GST %', width: 0.1, align: 'right', value: (r) => (r.gstRate ? `${r.gstRate}%` : '-') },
      { header: 'GST', width: 0.24, align: 'right', value: (r) => (r.gstAmount ? formatINR(r.gstAmount) : '-') },
    ],
    (invoice.lineItems || []).map((item, i) => ({
      _index: i + 1,
      description: item.description,
      totalPrice: item.totalPrice,
      gstRate: item.gstRate,
      gstAmount: item.gstAmount,
    }))
  );

  totals(doc, [
    ['Subtotal', formatINR(fs.subtotal)],
    fs.discountAmount ? ['Discount', `-${formatINR(fs.discountAmount)}`] : null,
    ['Taxable amount', formatINR(fs.taxableAmount)],
    fs.cgstAmount ? ['CGST', formatINR(fs.cgstAmount)] : null,
    fs.sgstAmount ? ['SGST', formatINR(fs.sgstAmount)] : null,
    fs.igstAmount ? ['IGST', formatINR(fs.igstAmount)] : null,
    ['Total', formatINR(fs.totalAmount), { bold: true }],
    pay.totalPaid ? ['Paid', formatINR(pay.totalPaid)] : null,
    pay.totalPaid ? ['Balance due', formatINR(pay.pendingAmount ?? (fs.totalAmount || 0) - pay.totalPaid), { bold: true }] : null,
  ]);

  if (fs.amountInWords) paragraph(doc, `Amount in words: ${fs.amountInWords}`);
  if (invoice.notes?.customerNotes) paragraph(doc, `Notes: ${invoice.notes.customerNotes}`);
  if (cancelled && invoice.cancellationDetails?.cancellationReason) {
    paragraph(doc, `Cancelled: ${invoice.cancellationDetails.cancellationReason}`);
  }
  paragraph(doc, 'This is a computer-generated invoice and does not require a signature.', { muted: true, size: 8 });

  finish(doc, `${org.name || 'PropVantage AI'} - Invoice ${invoice.invoiceNumber || ''}`);
  return done;
};

// ─── Cost sheet ──────────────────────────────────────────────────────────────

/**
 * Rows for the cost-sheet table, tolerant of the snapshot shapes in use:
 * a `components` array (name/amount/gstRate), or flat price fields.
 * Exported for tests.
 */
export const costSheetRows = (sale) => {
  const cs = sale.costSheetSnapshot || {};
  const rows = [];

  if (Array.isArray(cs.components) && cs.components.length > 0) {
    cs.components.forEach((c) => {
      const amount = Number(c.amount) || 0;
      const gstRate = Number(c.gstRate) || 0;
      rows.push({
        description: c.name || c.description || humanize(c.code || c.category || 'Charge'),
        amount,
        gstRate,
        gstAmount: Number.isFinite(Number(c.gstAmount)) && c.gstAmount != null ? Number(c.gstAmount) : (amount * gstRate) / 100,
      });
    });
    return rows;
  }

  const flat = [
    ['Base price', cs.basePrice],
    ['Floor rise charges', cs.floorRiseCharges ?? cs.floorRise],
    ['Preferential location charges', cs.plcCharges ?? cs.plc],
    ['Parking charges', cs.parkingCharges],
    ['Amenities / club charges', cs.amenityCharges ?? cs.clubCharges],
    ['Additional charges', cs.additionalCharges],
  ];
  flat.forEach(([description, value]) => {
    const amount = Number(value);
    if (Number.isFinite(amount) && amount !== 0) rows.push({ description, amount, gstRate: 0, gstAmount: 0 });
  });
  if (rows.length === 0) {
    rows.push({
      description: 'Agreed sale price',
      amount: Number(cs.negotiatedPrice ?? sale.salePrice) || 0,
      gstRate: 0,
      gstAmount: 0,
    });
  }
  return rows;
};

/**
 * @param {Object} sale  Sale document with project, unit, lead, salesPerson populated
 * @param {Object} org   Organization document
 * @returns {Promise<Buffer>}
 */
export const renderCostSheetPdf = async (sale, org = {}) => {
  const ref = sale.saleNumber || String(sale._id).slice(-6).toUpperCase();
  const { doc, done } = createDoc(`Cost Sheet ${ref}`);
  const cs = sale.costSheetSnapshot || {};
  const rows = costSheetRows(sale);

  drawHeader(doc, {
    orgName: org.name,
    orgLines: orgHeaderLines(org),
    title: 'COST SHEET',
    rightLines: [
      `Booking ref: ${ref}`,
      `Booking date: ${formatDate(sale.bookingDate)}`,
      `Status: ${sale.status || '-'}`,
    ],
  });

  sectionTitle(doc, 'Booking details');
  keyValueGrid(doc, [
    ['Customer', personName(sale.lead)],
    ['Project', sale.project?.name],
    ['Phone', sale.lead?.phone],
    ['Unit', unitLabel(sale.unit)],
    ['Email', sale.lead?.email],
    ['Area', sale.unit?.area != null ? `${sale.unit.area} sq ft` : null],
    ['Sales person', personName(sale.salesPerson)],
    ['Configuration', sale.unit?.bedrooms != null ? `${sale.unit.bedrooms} BHK` : null],
  ]);

  sectionTitle(doc, 'Cost breakdown');
  const anyGst = rows.some((r) => r.gstAmount);
  table(
    doc,
    anyGst
      ? [
          { header: 'Description', width: 0.46, key: 'description' },
          { header: 'Amount', width: 0.22, align: 'right', value: (r) => formatINR(r.amount) },
          { header: 'GST %', width: 0.1, align: 'right', value: (r) => (r.gstRate ? `${r.gstRate}%` : '-') },
          { header: 'GST', width: 0.22, align: 'right', value: (r) => (r.gstAmount ? formatINR(r.gstAmount) : '-') },
        ]
      : [
          { header: 'Description', width: 0.7, key: 'description' },
          { header: 'Amount', width: 0.3, align: 'right', value: (r) => formatINR(r.amount) },
        ],
    rows
  );

  const subtotal = rows.reduce((s, r) => s + r.amount, 0);
  const rowsGst = rows.reduce((s, r) => s + (r.gstAmount || 0), 0);
  const gst = rowsGst || Number(cs.gst ?? cs.gstAmount) || 0;
  const discount = Number(sale.discountAmount) || 0;
  const computedTotal = subtotal - discount + gst;
  const total = Number(cs.totalAmount ?? cs.finalAmount) || computedTotal;

  totals(doc, [
    ['Subtotal', formatINR(subtotal)],
    discount ? ['Discount', `-${formatINR(discount)}`] : null,
    gst ? ['GST', formatINR(gst)] : null,
    ['Total', formatINR(total), { bold: true }],
    ['Agreed sale price', formatINR(sale.salePrice)],
    sale.stampDuty ? ['Stamp duty (payable separately)', formatINR(sale.stampDuty)] : null,
    sale.tokenAmount ? ['Token received', formatINR(sale.tokenAmount)] : null,
  ]);

  const schedule = sale.paymentPlanSnapshot?.schedule;
  if (Array.isArray(schedule) && schedule.length > 0) {
    sectionTitle(doc, `Payment schedule${sale.paymentPlanSnapshot.templateName ? ` - ${sale.paymentPlanSnapshot.templateName}` : ''}`);
    table(
      doc,
      [
        { header: '#', width: 0.06, value: (r) => r._index },
        { header: 'Milestone', width: 0.46, value: (r) => r.description || r.milestone || r.name || '-' },
        { header: 'Due', width: 0.18, value: (r) => (r.dueDate ? formatDate(r.dueDate) : '-') },
        { header: '%', width: 0.08, align: 'right', value: (r) => (r.percentage != null ? `${r.percentage}%` : '-') },
        { header: 'Amount', width: 0.22, align: 'right', value: (r) => (r.amount != null ? formatINR(r.amount) : '-') },
      ],
      schedule.map((s, i) => ({ ...s, _index: i + 1 }))
    );
  }

  paragraph(
    doc,
    'This cost sheet reflects the terms recorded at booking. Statutory charges and taxes are subject to the rates applicable on the date of payment.',
    { muted: true, size: 8 }
  );

  finish(doc, `${org.name || 'PropVantage AI'} - Cost sheet ${ref}`);
  return done;
};

// ─── Payment receipt ─────────────────────────────────────────────────────────

/**
 * @param {Object} txn  PaymentTransaction with project, customer populated and
 *                      paymentAllocations.installment populated where available
 * @param {Object} org  Organization document
 * @param {Object} [extra]  { unit } optional unit for display
 * @returns {Promise<Buffer>}
 */
export const renderReceiptPdf = async (txn, org = {}, extra = {}) => {
  const receiptNo = txn.receiptNumber || txn.transactionNumber || String(txn._id);
  const { doc, done } = createDoc(`Receipt ${receiptNo}`);
  const details = txn.paymentMethodDetails || {};
  const confirmed = ['completed', 'cleared'].includes(txn.status);

  drawHeader(doc, {
    orgName: org.name,
    orgLines: orgHeaderLines(org),
    title: confirmed ? 'PAYMENT RECEIPT' : 'PAYMENT ACKNOWLEDGEMENT',
    rightLines: [
      `Receipt No: ${receiptNo}`,
      `Date: ${formatDate(txn.receiptDate || txn.paymentDate)}`,
      `Status: ${humanize(txn.status)}`,
    ],
  });

  sectionTitle(doc, 'Received from');
  keyValueGrid(doc, [
    ['Customer', personName(txn.customer)],
    ['Project', txn.project?.name],
    ['Phone', txn.customer?.phone],
    ['Unit', unitLabel(extra.unit)],
    ['Email', txn.customer?.email],
  ]);

  sectionTitle(doc, 'Payment details');
  keyValueGrid(doc, [
    ['Amount', formatINR(txn.amount)],
    ['Payment date', formatDate(txn.paymentDate)],
    ['Method', humanize(txn.paymentMethod)],
    ['Transaction No', txn.transactionNumber],
    ['Reference', details.referenceNumber || details.transactionId || details.gatewayTransactionId || details.chequeNumber || details.ddNumber || details.loanReferenceNumber],
    ['Bank', details.bankName || details.lenderName],
    ['Cheque date', details.chequeDate ? formatDate(details.chequeDate) : null],
    ['Deposited to', txn.receivedInAccount?.bankName],
  ]);

  const allocations = (txn.paymentAllocations || []).filter((a) => a && a.allocatedAmount);
  if (allocations.length > 0) {
    sectionTitle(doc, 'Applied towards');
    table(
      doc,
      [
        { header: 'Instalment', width: 0.5, value: (a) => {
            const inst = a.installment;
            if (inst && typeof inst === 'object' && (inst.description || inst.installmentNumber != null)) {
              return [inst.installmentNumber != null ? `#${inst.installmentNumber}` : null, inst.description].filter(Boolean).join(' - ');
            }
            return 'Instalment';
          } },
        { header: 'Type', width: 0.22, value: (a) => humanize(a.allocationType || 'principal') },
        { header: 'Amount', width: 0.28, align: 'right', value: (a) => formatINR(a.allocatedAmount) },
      ],
      allocations
    );
  }

  totals(doc, [['Total received', formatINR(txn.amount), { bold: true }]]);

  if (!confirmed) {
    paragraph(doc, 'This payment is recorded but not yet cleared. This document is an acknowledgement, not a final receipt.');
  }
  if (['cheque', 'demand_draft'].includes(txn.paymentMethod)) {
    paragraph(doc, 'Cheque and demand draft payments are subject to realisation.', { muted: true, size: 8 });
  }
  paragraph(doc, 'This is a computer-generated receipt and does not require a signature.', { muted: true, size: 8 });

  finish(doc, `${org.name || 'PropVantage AI'} - Receipt ${receiptNo}`);
  return done;
};

// ─── Generic template document ───────────────────────────────────────────────

/**
 * @param {Object} opts
 * @param {string} opts.title
 * @param {string[]} [opts.metaLines]   lines under the title (generated on / by)
 * @param {Array<{ label: string, fields: Array<[string, string]> }>} opts.sections
 * @param {string} [opts.footer]
 * @param {Object} [opts.pageSettings]  { size, orientation }
 * @returns {Promise<Buffer>}
 */
export const renderTemplatePdf = async ({ title, metaLines = [], sections = [], footer, orgName }) => {
  const { doc, done } = createDoc(title);
  drawHeader(doc, { orgName: orgName || 'PropVantage AI', orgLines: metaLines, title: '' });
  doc.font('Helvetica-Bold').fontSize(16).fillColor(COLORS.text).text(safe(title), doc.page.margins.left);
  doc.moveDown(0.8);

  sections.forEach((section) => {
    const fields = (section.fields || []).filter(([, v]) => v !== undefined && v !== null && String(v) !== '');
    if (fields.length === 0) return;
    sectionTitle(doc, section.label || 'Information');
    const left = doc.page.margins.left;
    const labelWidth = 170;
    const valueWidth = contentWidth(doc) - labelWidth - 10;
    fields.forEach(([label, value]) => {
      doc.font('Helvetica').fontSize(9.5);
      const h = Math.max(doc.heightOfString(safe(value), { width: valueWidth }), doc.heightOfString(safe(label), { width: labelWidth }), 12) + 5;
      ensureSpace(doc, h);
      const y = doc.y;
      doc.fillColor(COLORS.muted).text(safe(label), left, y, { width: labelWidth });
      doc.fillColor(COLORS.text).text(safe(value), left + labelWidth + 10, y, { width: valueWidth });
      doc.y = y + h;
    });
    doc.x = left;
    doc.moveDown(0.6);
  });

  finish(doc, footer || title);
  return done;
};

export default {
  renderInvoicePdf,
  renderCostSheetPdf,
  renderReceiptPdf,
  renderTemplatePdf,
  formatINR,
  formatDate,
  humanize,
  costSheetRows,
};
