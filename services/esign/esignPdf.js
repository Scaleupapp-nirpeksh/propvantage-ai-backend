// File: services/esign/esignPdf.js
// Reads PDFs that are sent for signing and builds the final signed file:
//   • a small "Signed electronically through PropVantage" line on every page
//   • a signing certificate appended at the end (each signer's name, time in
//     India, IP address, device, method, and the document's fingerprint)
//
// Uses pdf-lib (pure JS). The original pages are copied as they are; nothing
// on them is changed except the footer line. The output is deterministic for
// the same inputs (dates are fixed to the completion time), so the same
// document always produces the same fingerprint.

import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import { formatIST, methodLabel, ROLE_LABELS } from './esignEvidence.js';

export const MAX_PDF_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_PAGES = 300;
export const FOOTER_TEXT = 'Signed electronically through PropVantage';

const INK = rgb(0.12, 0.16, 0.22);
const MUTED = rgb(0.42, 0.45, 0.5);
const RULE = rgb(0.82, 0.84, 0.86);
const ACCENT = rgb(0.12, 0.23, 0.37);

export class PdfProblem extends Error {
  constructor(message) {
    super(message);
    this.name = 'PdfProblem';
  }
}

/** Standard PDF fonts only cover basic Latin; swap anything else so text never breaks. */
export const pdfSafe = (value) =>
  String(value ?? '')
    .replace(/₹/g, 'Rs. ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/·/g, '-')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

export const isPdfBuffer = (buffer) =>
  Buffer.isBuffer(buffer) && buffer.length > 8 && buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'));

/**
 * Opens a PDF and checks it can be signed: real PDF, not locked with a
 * password, not too big, a sensible number of pages.
 * @returns {Promise<{ pageCount: number }>}
 */
export const inspectPdf = async (buffer) => {
  if (!isPdfBuffer(buffer)) throw new PdfProblem('This file is not a PDF. Please choose a PDF file.');
  if (buffer.length > MAX_PDF_BYTES) throw new PdfProblem('This PDF is larger than 20 MB. Please make it smaller and try again.');
  let doc;
  try {
    doc = await PDFDocument.load(buffer, { updateMetadata: false });
  } catch (err) {
    if (/encrypt/i.test(err?.message || '')) {
      throw new PdfProblem('This PDF is locked with a password. Please remove the password and try again.');
    }
    throw new PdfProblem('This PDF could not be opened. It may be damaged — please save it again and retry.');
  }
  let pageCount;
  try {
    pageCount = doc.getPageCount();
  } catch {
    throw new PdfProblem('This PDF could not be opened. It may be damaged — please save it again and retry.');
  }
  if (pageCount < 1) throw new PdfProblem('This PDF has no pages.');
  if (pageCount > MAX_PAGES) throw new PdfProblem(`This PDF has more than ${MAX_PAGES} pages. Please split it.`);
  return { pageCount };
};

// ─── Footer on each original page ────────────────────────────────────────────

const drawFooter = (page, font, text) => {
  const size = 7;
  const box = page.getCropBox ? page.getCropBox() : page.getMediaBox();
  const angle = ((page.getRotation()?.angle || 0) % 360 + 360) % 360;
  const pad = 12;
  const opts = { size, font, color: MUTED };
  // Place the line along the edge the reader sees as the bottom, whatever the page rotation.
  if (angle === 90) {
    page.drawText(text, { ...opts, x: box.x + box.width - pad, y: box.y + pad, rotate: degrees(90) });
  } else if (angle === 180) {
    page.drawText(text, { ...opts, x: box.x + box.width - pad, y: box.y + box.height - pad, rotate: degrees(180) });
  } else if (angle === 270) {
    page.drawText(text, { ...opts, x: box.x + pad, y: box.y + box.height - pad, rotate: degrees(270) });
  } else {
    page.drawText(text, { ...opts, x: box.x + pad + 8, y: box.y + pad - 4 });
  }
};

// ─── Certificate pages ───────────────────────────────────────────────────────

const A4 = [595.28, 841.89];
const MARGIN = 48;

const wrap = (text, font, size, width) => {
  const words = pdfSafe(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  const fits = (s) => font.widthOfTextAtSize(s, size) <= width;
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (fits(next)) { line = next; continue; }
    if (line) lines.push(line);
    if (fits(word)) { line = word; continue; }
    // A single very long word (a fingerprint, an email): hard-break it.
    let chunk = '';
    for (const ch of word) {
      if (fits(chunk + ch)) chunk += ch;
      else { lines.push(chunk); chunk = ch; }
    }
    line = chunk;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
};

class CertificateWriter {
  constructor(pdf, fonts, footerLine) {
    this.pdf = pdf;
    this.fonts = fonts;
    this.footerLine = footerLine;
    this.pages = [];
    this.newPage();
  }

  newPage() {
    this.page = this.pdf.addPage(A4);
    this.pages.push(this.page);
    this.y = A4[1] - MARGIN;
  }

  get width() { return A4[0] - MARGIN * 2; }

  ensure(height) {
    if (this.y - height < MARGIN + 24) this.newPage();
  }

  text(value, { font = this.fonts.regular, size = 9.5, color = INK, indent = 0, gap = 3, width } = {}) {
    const w = (width || this.width) - indent;
    const lines = wrap(value, font, size, w);
    for (const line of lines) {
      this.ensure(size + gap);
      this.y -= size;
      this.page.drawText(line, { x: MARGIN + indent, y: this.y, size, font, color });
      this.y -= gap;
    }
  }

  rule() {
    this.ensure(10);
    this.y -= 4;
    this.page.drawLine({ start: { x: MARGIN, y: this.y }, end: { x: MARGIN + this.width, y: this.y }, thickness: 0.6, color: RULE });
    this.y -= 8;
  }

  space(h) { this.y -= h; }

  /** label on the left, value on the right */
  row(label, value, { mono = false } = {}) {
    if (value === undefined || value === null || String(value).trim() === '') return;
    const labelW = 150;
    const size = 9;
    const valueFont = mono ? this.fonts.mono : this.fonts.regular;
    const valueSize = mono ? 8 : size;
    const lines = wrap(value, valueFont, valueSize, this.width - labelW - 8);
    const labelLines = wrap(label, this.fonts.regular, size, labelW);
    const height = Math.max(lines.length * (valueSize + 3), labelLines.length * (size + 3));
    this.ensure(height + 2);
    const top = this.y;
    let ly = top;
    for (const l of labelLines) {
      ly -= size;
      this.page.drawText(l, { x: MARGIN, y: ly, size, font: this.fonts.regular, color: MUTED });
      ly -= 3;
    }
    let y = top;
    for (const line of lines) {
      y -= valueSize;
      this.page.drawText(line, { x: MARGIN + labelW + 8, y, size: valueSize, font: valueFont, color: INK });
      y -= 3;
    }
    this.y = top - height - 2;
  }

  finishFooters(startNumber, total) {
    this.pages.forEach((page, i) => {
      const n = startNumber + i;
      page.drawLine({ start: { x: MARGIN, y: MARGIN }, end: { x: A4[0] - MARGIN, y: MARGIN }, thickness: 0.4, color: RULE });
      page.drawText(pdfSafe(`${this.footerLine} - Page ${n} of ${total}`), { x: MARGIN, y: MARGIN - 14, size: 7, font: this.fonts.regular, color: MUTED });
    });
  }
}

const dataUrlBytes = (dataUrl) => {
  const m = String(dataUrl || '').match(/^data:image\/png;base64,(.+)$/);
  return m ? Buffer.from(m[1], 'base64') : null;
};

/**
 * Builds the final signed PDF.
 * @param {object} opts
 * @param {Buffer} opts.original        the PDF every signer saw
 * @param {object} opts.request         { reference, title, createdByName, createdAt, documentKind }
 * @param {Array}  opts.signers         [{ name, email, role, evidence: {...} }] in signing order
 * @param {string} opts.orgName
 * @param {Date}   opts.completedAt
 * @param {string} opts.originalSha256
 * @param {string} [opts.verifyUrl]     where anyone can check a copy
 * @returns {Promise<Buffer>}
 */
export const buildSignedPdf = async ({ original, request, signers, orgName, completedAt, originalSha256, verifyUrl }) => {
  const when = completedAt ? new Date(completedAt) : new Date();
  const pdf = await PDFDocument.load(original, { updateMetadata: false });
  const fonts = {
    regular: await pdf.embedFont(StandardFonts.Helvetica),
    bold: await pdf.embedFont(StandardFonts.HelveticaBold),
    italic: await pdf.embedFont(StandardFonts.TimesRomanItalic),
    mono: await pdf.embedFont(StandardFonts.Courier),
  };

  const originalPages = pdf.getPageCount();
  const footerLine = `${FOOTER_TEXT} - ${request.reference}`;

  // Certificate first (we need its page count for "Page x of y").
  const cert = new CertificateWriter(pdf, fonts, footerLine);
  cert.text('Signing certificate', { font: fonts.bold, size: 18, color: ACCENT, gap: 6 });
  cert.text(FOOTER_TEXT, { size: 10, color: MUTED, gap: 10 });
  cert.rule();

  cert.text('Document', { font: fonts.bold, size: 11, color: ACCENT, gap: 6 });
  cert.row('Title', request.title);
  cert.row('Reference', request.reference);
  cert.row('Sent by', [request.createdByName, orgName].filter(Boolean).join(', '));
  cert.row('Sent on', formatIST(request.createdAt));
  cert.row('Completed on', formatIST(when));
  cert.row('Pages in the document', String(originalPages));
  cert.row('Document fingerprint (SHA-256) before signing', originalSha256, { mono: true });
  cert.space(6);
  cert.rule();

  cert.text(`Signers (${signers.length})`, { font: fonts.bold, size: 11, color: ACCENT, gap: 6 });

  for (const [i, s] of signers.entries()) {
    const e = s.evidence || {};
    cert.ensure(150);
    cert.text(`${i + 1}. ${s.name}`, { font: fonts.bold, size: 10.5, gap: 5 });

    // The signature itself: drawn image if there is one, else the typed name in a script-like face.
    const img = dataUrlBytes(e.signatureImage);
    let drewImage = false;
    if (img) {
      try {
        const png = await pdf.embedPng(img);
        const scale = Math.min(180 / png.width, 50 / png.height, 1);
        const w = png.width * scale;
        const h = png.height * scale;
        cert.ensure(h + 8);
        cert.y -= h;
        cert.page.drawImage(png, { x: MARGIN + 158, y: cert.y, width: w, height: h });
        cert.page.drawText('Signature', { x: MARGIN, y: cert.y + h / 2 - 4, size: 9, font: fonts.regular, color: MUTED });
        cert.y -= 6;
        drewImage = true;
      } catch { /* an unreadable drawing falls back to the typed name */ }
    }
    if (!drewImage && e.typedName) {
      cert.ensure(26);
      cert.y -= 18;
      cert.page.drawText('Signature', { x: MARGIN, y: cert.y + 3, size: 9, font: fonts.regular, color: MUTED });
      cert.page.drawText(pdfSafe(e.typedName), { x: MARGIN + 158, y: cert.y, size: 18, font: fonts.italic, color: INK });
      cert.y -= 8;
    }

    cert.row('Name typed', e.typedName);
    cert.row('Email', e.email || s.email);
    cert.row('Signed as', s.roleLabel || ROLE_LABELS[s.role] || s.role);
    cert.row('Method', methodLabel(e.method));
    cert.row('Code checked at', e.codeVerifiedAt ? formatIST(e.codeVerifiedAt) : '');
    cert.row('Signed at', e.signedAtIST || formatIST(e.signedAt));
    cert.row('IP address', e.ipAddress);
    cert.row('Device', e.device);
    cert.row('Document opened at', e.documentViewedAt ? formatIST(e.documentViewedAt) : '');
    if (e.inPerson) cert.row('Where', 'Signed in person on the sender\'s phone; the code went to the signer\'s own email');
    cert.row('Fingerprint of what they saw', e.documentHashBefore, { mono: true });
    if (e.consentText) cert.row('Agreed to', e.consentText);
    cert.space(4);
    cert.rule();
  }

  cert.space(4);
  cert.text(
    'PropVantage keeps the fingerprint of this complete signed file. Changing anything in the file - even one character - gives a different fingerprint, so a changed copy will not match.'
      + (verifyUrl ? ` Anyone can check a copy at ${verifyUrl}` : ''),
    { size: 8.5, color: MUTED }
  );

  const total = originalPages + cert.pages.length;
  // Footer on every original page.
  pdf.getPages().slice(0, originalPages).forEach((page, i) => {
    drawFooter(page, fonts.regular, pdfSafe(`${footerLine} - Page ${i + 1} of ${total}`));
  });
  cert.finishFooters(originalPages + 1, total);

  // Fixed metadata so the same inputs always give the same bytes.
  pdf.setProducer('PropVantage');
  pdf.setCreator('PropVantage');
  pdf.setModificationDate(when);
  if (!pdf.getCreationDate()) pdf.setCreationDate(when);
  pdf.setSubject(pdfSafe(`${FOOTER_TEXT} - ${request.reference}`));

  const bytes = await pdf.save({ useObjectStreams: false });
  return Buffer.from(bytes);
};

/** Small helper used by tests and the verify screen: page count of any PDF buffer. */
export const pageCountOf = async (buffer) => (await PDFDocument.load(buffer, { updateMetadata: false })).getPageCount();

export default { inspectPdf, buildSignedPdf, pageCountOf, isPdfBuffer, pdfSafe, PdfProblem, FOOTER_TEXT };
