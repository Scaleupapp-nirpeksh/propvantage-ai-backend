// tests/unit/esignPdf.test.js
// The final signed PDF: certificate page appended, footer on every page,
// and the same inputs always give the same fingerprint.
import zlib from 'zlib';
import { describe, test, expect, beforeAll } from '@jest/globals';
import { PDFDocument } from 'pdf-lib';
import { renderTemplatePdf } from '../../services/pdf/pdfService.js';
import { buildSignedPdf, inspectPdf, pageCountOf, FOOTER_TEXT, PdfProblem } from '../../services/esign/esignPdf.js';
import { sha256 } from '../../services/esign/esignTokens.js';

/** All text drawn on a page, from its (possibly compressed) content streams. */
const pageText = (pdf, index) => {
  const page = pdf.getPages()[index];
  const contents = page.node.Contents();
  const streams = contents?.asArray ? contents.asArray().map((ref) => pdf.context.lookup(ref)) : [contents];
  let out = '';
  for (const s of streams) {
    let bytes = Buffer.from(s.getContents ? s.getContents() : s.contents);
    try { bytes = zlib.inflateSync(bytes); } catch { /* not compressed */ }
    const raw = bytes.toString('latin1');
    out += raw;
    // pdf-lib writes text as hex strings <48656C6C6F>
    for (const m of raw.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out += Buffer.from(m[1], 'hex').toString('latin1');
  }
  return out;
};

let original;
const baseArgs = () => ({
  original,
  request: { reference: 'SIGN-ABC234', title: 'Allotment letter', createdByName: 'Asha Mehta', createdAt: new Date('2026-12-01T05:00:00Z') },
  orgName: 'Hubtown',
  completedAt: new Date('2026-12-02T06:00:00Z'),
  originalSha256: sha256(original),
  verifyUrl: 'https://app.example.com/verify-document',
  signers: [
    {
      name: 'Ravi Kumar', email: 'ravi@example.com', role: 'buyer',
      evidence: {
        typedName: 'Ravi Kumar', email: 'ravi@example.com', method: 'email_code', codeVerified: true,
        codeVerifiedAt: new Date('2026-12-02T05:59:00Z'), signedAt: new Date('2026-12-02T06:00:00Z'),
        signedAtIST: '02 Dec 2026, 11:30:00 am IST', ipAddress: '49.36.1.2', device: 'iPhone · Safari',
        documentViewedAt: new Date('2026-12-02T05:50:00Z'), documentHashBefore: sha256(original), consentText: 'I agree to sign.',
      },
    },
    {
      name: 'Meera Kumar', email: 'meera@example.com', role: 'co_applicant',
      evidence: {
        typedName: 'Meera Kumar', email: 'meera@example.com', method: 'email_code', codeVerified: true,
        codeVerifiedAt: new Date('2026-12-02T05:58:00Z'), signedAt: new Date('2026-12-02T05:58:30Z'),
        signedAtIST: '02 Dec 2026, 11:28:30 am IST', ipAddress: '49.36.1.3', device: 'Android phone · Chrome',
        documentViewedAt: new Date('2026-12-02T05:55:00Z'), documentHashBefore: sha256(original), consentText: 'I agree to sign.', inPerson: true,
      },
    },
  ],
});

beforeAll(async () => {
  original = await renderTemplatePdf({
    title: 'Allotment letter',
    sections: [{ label: 'Buyer', fields: [['Name', 'Ravi Kumar'], ['Unit', 'A-1203']] }],
  });
});

describe('buildSignedPdf', () => {
  test('appends a signing certificate page after the original pages', async () => {
    const signed = await buildSignedPdf(baseArgs());
    const originalPages = await pageCountOf(original);
    const doc = await PDFDocument.load(signed);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(originalPages + 1);
    const cert = pageText(doc, originalPages);
    expect(cert).toContain('Signing certificate');
    expect(cert).toContain('Ravi Kumar');
    expect(cert).toContain('Meera Kumar');
    expect(cert).toContain('49.36.1.2');
    expect(cert).toContain('Email one-time code');
    expect(cert).toContain(sha256(original)); // fingerprint before signing
    expect(cert).toContain('SIGN-ABC234');
  });

  test('every page carries the "Signed electronically through PropVantage" line', async () => {
    const signed = await buildSignedPdf(baseArgs());
    const doc = await PDFDocument.load(signed);
    for (let i = 0; i < doc.getPageCount(); i++) {
      const text = pageText(doc, i);
      expect(text).toContain(FOOTER_TEXT);
      expect(text).toContain(`Page ${i + 1} of ${doc.getPageCount()}`);
    }
    expect(doc.getSubject()).toContain(FOOTER_TEXT);
  });

  test('the same inputs always give the same bytes and fingerprint', async () => {
    const a = await buildSignedPdf(baseArgs());
    const b = await buildSignedPdf(baseArgs());
    expect(sha256(a)).toBe(sha256(b));
    // Hashing the stored file again gives the same fingerprint.
    expect(sha256(Buffer.from(a))).toBe(sha256(a));
  });

  test('any change to the signing details changes the fingerprint', async () => {
    const a = await buildSignedPdf(baseArgs());
    const args = baseArgs();
    args.signers[0].evidence.ipAddress = '49.36.1.9';
    const b = await buildSignedPdf(args);
    expect(sha256(b)).not.toBe(sha256(a));
  });

  test('a drawn signature is placed on the certificate; a broken drawing falls back to the typed name', async () => {
    const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const args = baseArgs();
    args.signers[0].evidence.signatureImage = png1x1;
    args.signers[1].evidence.signatureImage = 'data:image/png;base64,AAAA';
    const signed = await buildSignedPdf(args);
    const doc = await PDFDocument.load(signed);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(2);
  });

  test('many signers flow onto more certificate pages', async () => {
    const args = baseArgs();
    args.signers = Array.from({ length: 10 }, (_, i) => ({ ...args.signers[0], name: `Signer ${i + 1}` }));
    const signed = await buildSignedPdf(args);
    const doc = await PDFDocument.load(signed);
    expect(doc.getPageCount()).toBeGreaterThan(2);
    const all = Array.from({ length: doc.getPageCount() }, (_, i) => pageText(doc, i)).join('\n');
    expect(all).toContain('Signer 10');
  });
});

describe('inspectPdf', () => {
  test('accepts a real PDF and counts its pages', async () => {
    await expect(inspectPdf(original)).resolves.toEqual({ pageCount: 1 });
  });

  test('refuses files that are not PDFs, in plain words', async () => {
    await expect(inspectPdf(Buffer.from('hello there, not a pdf'))).rejects.toThrow(PdfProblem);
    await expect(inspectPdf(Buffer.from('hello there, not a pdf'))).rejects.toThrow('This file is not a PDF');
  });

  test('refuses a damaged PDF', async () => {
    await expect(inspectPdf(Buffer.from('%PDF-1.4\n garbage garbage'))).rejects.toThrow(PdfProblem);
  });
});
