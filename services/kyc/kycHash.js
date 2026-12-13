// File: services/kyc/kycHash.js
// Keyed hashes, so we can tell "is this the same PAN?" without keeping the PAN
// in a form anyone could search or reverse. A plain SHA-256 of a PAN could be
// reversed by trying every PAN; this one needs the server's secret.
//
// The key is derived from ENCRYPTION_KEY (the key that already protects PAN
// at rest) with HKDF, so no new secret has to be set up.

import crypto from 'crypto';

let derived = null;
let derivedFrom = null;

const key = () => {
  const master = process.env.ENCRYPTION_KEY;
  if (!master || master.length !== 64) {
    throw new Error('ENCRYPTION_KEY must be a 64-character hex string (32 bytes)');
  }
  if (derived && derivedFrom === master) return derived;
  derived = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(master, 'hex'), Buffer.from('propvantage-kyc'), Buffer.from('kyc-hash-v1'), 32));
  derivedFrom = master;
  return derived;
};

/**
 * @param {'pan'|'gstin'|'name'} label what kind of value this is
 * @param {string} value already normalised (upper case, no spaces)
 * @returns {string|null} hex digest, or null for an empty value
 */
export const kycHash = (label, value) => {
  const v = String(value ?? '').trim();
  if (!v) return null;
  return crypto.createHmac('sha256', key()).update(`${label}:${v}`).digest('hex');
};

/** Name hash: case, spacing and titles do not matter. */
export const nameKeyOf = (name) =>
  kycHash('name', String(name ?? '').toUpperCase().replace(/[^A-Z]/g, ''));
