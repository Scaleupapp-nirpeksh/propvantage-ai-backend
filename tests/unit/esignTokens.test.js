// tests/unit/esignTokens.test.js
// Private links, expiry and the 5-try code lock for "Sign documents".
import { describe, test, expect } from '@jest/globals';
import {
  newToken, hashToken, looksLikeToken, sha256, issueCode, checkCode, canSendCode, clampExpiryDays, expiryFrom,
  isPast, maskEmail, maskPhone, newReference, MAX_CODE_ATTEMPTS, CODE_TTL_MS, CODE_RESEND_GAP_MS, MAX_CODES_PER_LINK,
} from '../../services/esign/esignTokens.js';

describe('private link tokens', () => {
  test('are 32 random bytes, URL-safe, and never repeat', () => {
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
      const t = newToken();
      expect(Buffer.from(t, 'base64url')).toHaveLength(32);
      expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(looksLikeToken(t)).toBe(true);
      seen.add(t);
    }
    expect(seen.size).toBe(200);
  });

  test('are stored as a stable SHA-256 hash, never as themselves', () => {
    const t = newToken();
    expect(hashToken(t)).toBe(hashToken(t));
    expect(hashToken(t)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashToken(t)).not.toContain(t);
    expect(hashToken(newToken())).not.toBe(hashToken(t));
  });

  test('anything that does not look like a link token is refused before a lookup', () => {
    for (const bad of ['', 'short', 'x'.repeat(80), 'abc$def'.repeat(8), null, undefined, 12345, { $ne: '' }]) {
      expect(looksLikeToken(bad)).toBe(false);
    }
  });
});

describe('expiry', () => {
  test('the company chooses 1–90 days; default 7', () => {
    expect(clampExpiryDays(undefined)).toBe(7);
    expect(clampExpiryDays('abc')).toBe(7);
    expect(clampExpiryDays(0)).toBe(7);
    expect(clampExpiryDays(-3)).toBe(7);
    expect(clampExpiryDays(1)).toBe(1);
    expect(clampExpiryDays(14)).toBe(14);
    expect(clampExpiryDays('30')).toBe(30);
    expect(clampExpiryDays(365)).toBe(90);
  });

  test('expiryFrom adds whole days and isPast checks against now', () => {
    const now = new Date('2026-12-13T10:00:00Z');
    expect(expiryFrom(7, now).toISOString()).toBe('2026-12-20T10:00:00.000Z');
    expect(isPast(new Date('2026-12-13T09:59:59Z'), now)).toBe(true);
    expect(isPast(new Date('2026-12-13T10:00:01Z'), now)).toBe(false);
    expect(isPast(null, now)).toBe(false);
  });
});

describe('one-time codes', () => {
  const now = new Date('2026-12-13T10:00:00Z');

  test('a code is 6 digits, stored salted, and works once', () => {
    const { code, otp } = issueCode({}, now);
    expect(code).toMatch(/^\d{6}$/);
    expect(otp.codeHash).not.toContain(code);
    expect(otp.salt).toBeTruthy();
    expect(otp.expiresAt.getTime() - now.getTime()).toBe(CODE_TTL_MS);
    const ok = checkCode(otp, code, now);
    expect(ok.ok).toBe(true);
    expect(ok.otp.codeHash).toBeNull(); // used up
    expect(checkCode(ok.otp, code, now)).toMatchObject({ ok: false, reason: 'no_code' });
  });

  test('wrong codes count down, and the 5th wrong try locks the link', () => {
    let { code, otp } = issueCode({}, now);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 1; i < MAX_CODE_ATTEMPTS; i++) {
      const v = checkCode(otp, wrong, now);
      expect(v).toMatchObject({ ok: false, reason: 'wrong', attemptsLeft: MAX_CODE_ATTEMPTS - i, locked: false });
      otp = v.otp;
    }
    const fifth = checkCode(otp, wrong, now);
    expect(fifth).toMatchObject({ ok: false, reason: 'wrong', attemptsLeft: 0, locked: true });
    expect(fifth.otp.lockedAt).toEqual(now);
    // Even the right code is refused once locked.
    expect(checkCode(fifth.otp, code, now)).toMatchObject({ ok: false, reason: 'locked' });
  });

  test('asking for a new code never resets the wrong-try count', () => {
    let { otp } = issueCode({}, now);
    for (let i = 0; i < 4; i++) otp = checkCode(otp, 'nope00', now).otp;
    expect(otp.failedAttempts).toBe(4);
    const later = new Date(now.getTime() + CODE_RESEND_GAP_MS + 1000);
    const again = issueCode(otp, later);
    expect(again.otp.failedAttempts).toBe(4);
    const wrong = again.code === '999999' ? '888888' : '999999';
    expect(checkCode(again.otp, wrong, later)).toMatchObject({ locked: true });
  });

  test('an expired code is refused without counting as a wrong try', () => {
    const { code, otp } = issueCode({}, now);
    const late = new Date(now.getTime() + CODE_TTL_MS + 1);
    const v = checkCode(otp, code, late);
    expect(v).toMatchObject({ ok: false, reason: 'expired' });
    expect(v.otp.failedAttempts || 0).toBe(0);
  });

  test('codes cannot be asked for too fast, too often, or on a locked link', () => {
    const { otp } = issueCode({}, now);
    expect(canSendCode(otp, new Date(now.getTime() + 5000))).toMatchObject({ ok: false, reason: 'too_soon' });
    expect(canSendCode(otp, new Date(now.getTime() + CODE_RESEND_GAP_MS))).toEqual({ ok: true });
    expect(canSendCode({ sentCount: MAX_CODES_PER_LINK }, now)).toMatchObject({ ok: false, reason: 'too_many_codes' });
    expect(canSendCode({ lockedAt: now }, now)).toMatchObject({ ok: false, reason: 'locked' });
  });
});

describe('small helpers', () => {
  test('fingerprints are stable SHA-256 hex', () => {
    const buf = Buffer.from('%PDF-1.4 test');
    expect(sha256(buf)).toBe(sha256(Buffer.from('%PDF-1.4 test')));
    expect(sha256(buf)).toMatch(/^[a-f0-9]{64}$/);
    expect(sha256(Buffer.from('%PDF-1.4 tesT'))).not.toBe(sha256(buf));
  });

  test('masks keep personal data off public pages', () => {
    expect(maskEmail('ravi.kumar@gmail.com')).toBe('ra***@gmail.com');
    expect(maskPhone('+91 98200 12345')).toBe('******2345');
    expect(newReference()).toMatch(/^SIGN-[A-Z2-9]{6}$/);
  });
});
