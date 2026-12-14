// File: services/leadcapture/tokens.js
// Private addresses for lead sources. Pure helpers — no database.
//
// A token is 32 random bytes written in lower-case base32 (52 characters), so
// the same token works in a web address and in the local part of an email
// address (which mail systems treat as case-insensitive): leads-<token>@<domain>
// is 58 characters, inside the 64 an email local part may have.

import crypto from 'crypto';
import { publicApiRoot } from '../../utils/publicBase.js';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
export const TOKEN_LENGTH = 52; // ceil(256 / 5)
export const EMAIL_PREFIX = 'leads-';
const TOKEN_RE = /^[a-z2-7]{52}$/;

/** Lower-case base32 (RFC 4648 alphabet, no padding). */
export function base32(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** A new unguessable token (32 random bytes). */
export const newToken = () => base32(crypto.randomBytes(32));

export const looksLikeToken = (value) => TOKEN_RE.test(String(value || ''));

/** SHA-256 of the token, used to look a source up without storing the token in clear. */
export const hashToken = (token) => crypto.createHash('sha256').update(String(token || '').toLowerCase()).digest('hex');

/** Constant-time comparison of two short secrets (e.g. the Google Ads key). */
export function sameSecret(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hb = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(ha, hb) && String(a ?? '') !== '';
}

/** A readable random key for Google Ads lead forms (the company may also type its own). */
export const newGoogleKey = () => `pv-${base32(crypto.randomBytes(15))}`;

/** Base of the public server address, e.g. https://api.prop-vantage.com/api */
// Works whether PUBLIC_API_BASE_URL is set with or without "/api" (utils/publicBase.js).
export const publicApiBase = () => publicApiRoot(process.env.LEAD_CAPTURE_PUBLIC_BASE_URL);

/** The domain inbound email already arrives on (the support helpdesk domain). */
export const emailDomain = () =>
  String(process.env.LEAD_CAPTURE_EMAIL_DOMAIN || process.env.HELPDESK_DOMAIN || 'helpdesk.prop-vantage.com').toLowerCase();

export const webAddressFor = (token) => `${publicApiBase()}/public/lead-sources/${token}`;
export const emailAddressFor = (token) => `${EMAIL_PREFIX}${token}@${emailDomain()}`;
export const conversionsFileFor = (token) => `${publicApiBase()}/public/lead-sources/${token}/google-conversions.csv`;

/** The address people copy for a source of this kind. */
export const addressFor = (kind, token) => (kind === 'portal_email' ? emailAddressFor(token) : webAddressFor(token));

/** `"Name" <a@b.com>` → a@b.com, lower-cased, without a +tag. */
export function plainAddress(value) {
  if (!value) return '';
  const m = String(value).match(/<([^>]+)>/);
  const email = (m ? m[1] : String(value)).trim().toLowerCase();
  const at = email.lastIndexOf('@');
  if (at < 0) return email;
  return `${email.slice(0, at).split('+')[0]}${email.slice(at)}`;
}

/** The token in a leads-<token>@<our domain> address, or null. */
export function tokenFromAddress(value) {
  const email = plainAddress(value);
  const at = email.lastIndexOf('@');
  if (at < 0) return null;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (domain !== emailDomain() || !local.startsWith(EMAIL_PREFIX)) return null;
  const token = local.slice(EMAIL_PREFIX.length);
  return looksLikeToken(token) ? token : null;
}

/**
 * The lead-source token an inbound message was sent to, or null.
 * Looks at the envelope recipients first: an auto-forwarded email keeps the
 * portal's original To header (the developer's own address), and only the
 * envelope says it was delivered to leads-…@.
 */
export function tokenFromMessage(msg) {
  if (!msg) return null;
  const list = (v) => (Array.isArray(v) ? v : v ? String(v).split(',') : []);
  const candidates = [...list(msg.recipients), ...list(msg.to), ...list(msg.cc)];
  for (const candidate of candidates) {
    const token = tokenFromAddress(candidate);
    if (token) return token;
  }
  return null;
}
