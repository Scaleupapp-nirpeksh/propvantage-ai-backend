// File: services/esign/esignTokens.js
// Pure helpers for private links, one-time codes and fingerprints.
// Nothing here touches the database, so every rule is unit-testable.

import crypto from 'crypto';

export const TOKEN_BYTES = 32;               // 256 bits of randomness per link
export const CODE_TTL_MS = 10 * 60 * 1000;   // a code works for 10 minutes
export const MAX_CODE_ATTEMPTS = 5;          // 5 wrong tries, then the link locks
export const CODE_RESEND_GAP_MS = 30 * 1000; // at most one code every 30 seconds
export const MAX_CODES_PER_LINK = 10;        // and at most 10 codes per link
export const DEFAULT_EXPIRY_DAYS = 7;
export const MIN_EXPIRY_DAYS = 1;
export const MAX_EXPIRY_DAYS = 90;
export const SIGNED_COPY_DAYS = 30;          // signers can fetch the signed copy this long after completion

/** A new unguessable link token (URL-safe, 43 characters). */
export const newToken = () => crypto.randomBytes(TOKEN_BYTES).toString('base64url');

/** What we store and look up by: SHA-256 of the token. */
export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** A token must look like one of ours before we spend a database lookup on it. */
export const looksLikeToken = (token) => typeof token === 'string' && /^[A-Za-z0-9_-]{40,64}$/.test(token);

/** SHA-256 fingerprint of a file, as lowercase hex. */
export const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/** Equal-length, constant-time string comparison. */
export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length || x.length === 0) return false;
  return crypto.timingSafeEqual(x, y);
};

// ─── One-time codes ──────────────────────────────────────────────────────────

/** A cryptographically random 6-digit code. */
export const newCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

/** Salted hash so a leaked database row does not reveal the code. */
export const hashCode = (code, salt) =>
  crypto.createHmac('sha256', String(salt)).update(String(code)).digest('hex');

/**
 * Fresh code state for a signer. Keeps the running count of wrong tries:
 * asking for a new code never resets the 5-try limit.
 */
export const issueCode = (otp = {}, now = new Date()) => {
  const code = newCode();
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    code,
    otp: {
      ...otp,
      codeHash: hashCode(code, salt),
      salt,
      expiresAt: new Date(now.getTime() + CODE_TTL_MS),
      sentCount: (otp.sentCount || 0) + 1,
      lastSentAt: now,
    },
  };
};

/**
 * Can a new code be sent now? Returns { ok } or { ok:false, reason, waitSeconds? }.
 */
export const canSendCode = (otp = {}, now = new Date()) => {
  if (otp.lockedAt) return { ok: false, reason: 'locked' };
  if ((otp.sentCount || 0) >= MAX_CODES_PER_LINK) return { ok: false, reason: 'too_many_codes' };
  if (otp.lastSentAt) {
    const since = now.getTime() - new Date(otp.lastSentAt).getTime();
    if (since < CODE_RESEND_GAP_MS) {
      return { ok: false, reason: 'too_soon', waitSeconds: Math.ceil((CODE_RESEND_GAP_MS - since) / 1000) };
    }
  }
  return { ok: true };
};

/**
 * Check a code. Never throws. Returns the next otp state and a verdict:
 *   { ok:true }                                     — code correct (code is used up)
 *   { ok:false, reason:'locked' }                   — 5 wrong tries already
 *   { ok:false, reason:'no_code' | 'expired' }      — ask for a new code
 *   { ok:false, reason:'wrong', attemptsLeft, locked }
 */
export const checkCode = (otp = {}, entered, now = new Date()) => {
  if (otp.lockedAt || (otp.failedAttempts || 0) >= MAX_CODE_ATTEMPTS) {
    return { ok: false, reason: 'locked', otp: { ...otp, lockedAt: otp.lockedAt || now } };
  }
  if (!otp.codeHash || !otp.salt) return { ok: false, reason: 'no_code', otp };
  if (!otp.expiresAt || new Date(otp.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, reason: 'expired', otp };
  }
  const clean = String(entered ?? '').replace(/\s+/g, '');
  if (/^\d{6}$/.test(clean) && safeEqual(hashCode(clean, otp.salt), otp.codeHash)) {
    return { ok: true, otp: { ...otp, codeHash: null, salt: null, expiresAt: null } };
  }
  const failedAttempts = (otp.failedAttempts || 0) + 1;
  const locked = failedAttempts >= MAX_CODE_ATTEMPTS;
  return {
    ok: false,
    reason: 'wrong',
    attemptsLeft: Math.max(0, MAX_CODE_ATTEMPTS - failedAttempts),
    locked,
    otp: { ...otp, failedAttempts, lockedAt: locked ? now : otp.lockedAt || null, ...(locked ? { codeHash: null, salt: null } : {}) },
  };
};

// ─── Expiry ──────────────────────────────────────────────────────────────────

/** Days the company chose, kept inside 1–90; anything unusable becomes 7. */
export const clampExpiryDays = (days) => {
  const n = Math.round(Number(days));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_EXPIRY_DAYS;
  return Math.min(MAX_EXPIRY_DAYS, Math.max(MIN_EXPIRY_DAYS, n));
};

export const expiryFrom = (days, now = new Date()) =>
  new Date(now.getTime() + clampExpiryDays(days) * 24 * 60 * 60 * 1000);

export const isPast = (date, now = new Date()) => Boolean(date) && new Date(date).getTime() <= now.getTime();

/** Masks an email for screens a stranger might see: "ra***@gmail.com". */
export const maskEmail = (email) => {
  const s = String(email || '');
  const at = s.indexOf('@');
  if (at < 1) return s ? '***' : '';
  const local = s.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length))}***${s.slice(at)}`;
};

/** Masks a phone number to its last 4 digits. */
export const maskPhone = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? `******${digits.slice(-4)}` : '';
};

/** "SIGN-7F3K2Q" — short, readable, printed on every page. */
export const newReference = () => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += alphabet[crypto.randomInt(0, alphabet.length)];
  return `SIGN-${out}`;
};

export default {
  newToken, hashToken, looksLikeToken, sha256, safeEqual, newCode, hashCode, issueCode, canSendCode,
  checkCode, clampExpiryDays, expiryFrom, isPast, maskEmail, maskPhone, newReference,
};
