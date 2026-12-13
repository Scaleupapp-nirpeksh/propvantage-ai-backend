// tests/unit/esignEvidence.test.js
// The audit trail kept for every signer must be complete.
import { describe, test, expect } from '@jest/globals';
import {
  buildEvidence, missingEvidence, REQUIRED_EVIDENCE_FIELDS, formatIST, describeDevice, clientIp,
  cleanSignatureImage, methodLabel, consentText, LEGAL_NOTE,
} from '../../services/esign/esignEvidence.js';

const req = (ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1', ip = '::ffff:49.36.10.20') => ({
  ip,
  get: (h) => (h === 'User-Agent' ? ua : undefined),
});

describe('signer audit record', () => {
  const now = new Date('2026-12-13T13:12:10Z');
  const evidence = buildEvidence({
    signer: { name: 'Ravi Kumar', email: 'ravi@example.com', phone: '9820012345' },
    typedName: '  Ravi   Kumar ',
    title: 'Cost sheet acceptance',
    orgName: 'Hubtown',
    req: req(),
    now,
    documentHashBefore: 'a'.repeat(64),
    documentViewedAt: new Date('2026-12-13T13:05:00Z'),
  });

  test('has every required field', () => {
    expect(missingEvidence(evidence)).toEqual([]);
    for (const f of REQUIRED_EVIDENCE_FIELDS) expect(evidence[f]).toBeDefined();
  });

  test('records name typed, email, code check, time in India, IP, device and fingerprint', () => {
    expect(evidence.typedName).toBe('Ravi   Kumar'); // trimmed; the signing step also collapses spaces
    expect(evidence.email).toBe('ravi@example.com');
    expect(evidence.codeVerified).toBe(true);
    expect(evidence.codeVerifiedAt).toEqual(now);
    expect(evidence.method).toBe('email_code');
    expect(evidence.signedAtIST).toBe('13 Dec 2026, 6:42:10 pm IST');
    expect(evidence.ipAddress).toBe('49.36.10.20');
    expect(evidence.device).toBe('iPhone · Safari');
    expect(evidence.documentHashBefore).toBe('a'.repeat(64));
    expect(evidence.consentText).toContain('Cost sheet acceptance');
    expect(evidence.consentText).toContain('Hubtown');
  });

  test('a record missing pieces is caught', () => {
    expect(missingEvidence({ ...evidence, ipAddress: '' })).toEqual(['ipAddress']);
    expect(missingEvidence({ ...evidence, codeVerified: false })).toEqual(['codeVerified']);
    expect(missingEvidence({ ...evidence, documentViewedAt: undefined })).toEqual(['documentViewedAt']);
    expect(missingEvidence(evidence, { includeAfter: true })).toEqual(['documentHashAfter']);
    expect(missingEvidence({ ...evidence, documentHashAfter: 'b'.repeat(64) }, { includeAfter: true })).toEqual([]);
  });
});

describe('helpers', () => {
  test('formatIST shows India time', () => {
    expect(formatIST(new Date('2026-01-01T00:00:00Z'))).toBe('01 Jan 2026, 5:30:00 am IST');
    expect(formatIST(null)).toBe('');
  });

  test('describeDevice reads common phones and browsers', () => {
    expect(describeDevice('Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36')).toBe('Android phone · Chrome');
    expect(describeDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Edg/120.0')).toBe('Windows computer · Edge');
    expect(describeDevice('PropVantage/3 CFNetwork/1490 Darwin/23.0 iPhone')).toBe('iPhone · PropVantage app');
    expect(describeDevice('')).toBe('Unknown device');
  });

  test('clientIp drops the IPv6 prefix', () => {
    expect(clientIp({ ip: '::ffff:10.0.0.1' })).toBe('10.0.0.1');
    expect(clientIp({ ip: '2405:201::1' })).toBe('2405:201::1');
  });

  test('only a small real PNG is kept as a drawn signature', () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    expect(cleanSignatureImage(png)).toBe(png);
    expect(cleanSignatureImage('data:image/jpeg;base64,/9j/4AAQ')).toBeNull();
    expect(cleanSignatureImage('data:image/png;base64,' + Buffer.from('not a png at all, just text that is long enough to pass length checks.....').toString('base64'))).toBeNull();
    expect(cleanSignatureImage('data:image/png;base64,' + Buffer.alloc(200 * 1024, 1).toString('base64'))).toBeNull();
    expect(cleanSignatureImage('<script>')).toBeNull();
  });

  test('method labels and legal note are plain words', () => {
    expect(methodLabel('email_code')).toBe('Email one-time code');
    expect(methodLabel('provider:leegality:aadhaar')).toBe('Aadhaar e-sign through Leegality');
    expect(methodLabel('provider:digio:dsc')).toBe('Digital signature (DSC) through Digio');
    expect(consentText({ title: 'Allotment letter', orgName: 'Hubtown' })).toMatch(/I agree to sign it electronically/);
    expect(LEGAL_NOTE).toMatch(/agreement for sale needs stamping and registration/i);
    expect(LEGAL_NOTE).not.toMatch(/webhook|token|api key|payload|sync/i);
  });
});
