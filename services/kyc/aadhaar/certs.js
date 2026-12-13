// File: services/kyc/aadhaar/certs.js
// UIDAI's public certificates, used to check that an Aadhaar Secure QR code or
// offline e-KYC file was really signed by UIDAI.
//
// The certificates are files in services/kyc/aadhaar/certs/ (.cer, .crt or
// .pem, DER or PEM). KYC_UIDAI_CERT_DIR may point to another folder instead.
// Several may be present at once: UIDAI changes its key from time to time and
// older Aadhaar letters stay signed with the key of their day.
//
// BEFORE GOING LIVE: download the current certificate(s) from UIDAI's
// "UIDAI certificate details" page (Data and downloads section of
// uidai.gov.in, Offline e-KYC and Secure QR tables), check the fingerprint
// against what UIDAI publishes, and put the file(s) in that folder.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CERT_DIR = path.join(HERE, 'certs');

let cache = null;
let override = null;

const readCertificateFile = (file) => {
  const raw = fs.readFileSync(file);
  // Accept PEM or DER. X509Certificate takes either.
  const cert = new crypto.X509Certificate(raw);
  return {
    name: path.basename(file),
    publicKey: cert.publicKey,
    validFrom: new Date(cert.validFrom),
    validTo: new Date(cert.validTo),
    fingerprint256: cert.fingerprint256,
    subject: cert.subject,
  };
};

/** Load every certificate in the folder. Files that cannot be read are skipped. */
export const loadCertificates = (dir = process.env.KYC_UIDAI_CERT_DIR || DEFAULT_CERT_DIR) => {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /\.(cer|crt|pem|der)$/i.test(f));
  } catch {
    return [];
  }
  const certs = [];
  for (const f of files.sort()) {
    try {
      certs.push(readCertificateFile(path.join(dir, f)));
    } catch {
      // not a certificate — ignore
    }
  }
  return certs;
};

/** The certificates in use (cached after the first read). */
export const getCertificates = () => {
  if (override) return override;
  if (!cache) cache = loadCertificates();
  return cache;
};

/** True when at least one UIDAI certificate is installed. */
export const aadhaarCheckingReady = () => getCertificates().length > 0;

/**
 * For tests: use these certificates instead of the folder.
 * @param {Array<{name:string, publicKey:crypto.KeyObject, validFrom?:Date, validTo?:Date}>|null} certs
 */
export const setCertificatesForTesting = (certs) => {
  override = certs;
};

/** Forget the cached folder read (after a certificate is added). */
export const reloadCertificates = () => {
  cache = null;
};

const ALGORITHMS = {
  'rsa-sha256': 'RSA-SHA256',
  'rsa-sha1': 'RSA-SHA1',
};

/**
 * Check a signature against every installed certificate.
 * @param {Buffer} data       the signed bytes
 * @param {Buffer} signature  the signature bytes
 * @param {object} [opts]
 * @param {'rsa-sha256'|'rsa-sha1'} [opts.algorithm='rsa-sha256']
 * @param {Date|null} [opts.signedAt] when the document says it was made (for a validity note)
 * @returns {{ verified: boolean, certificate: string|null, outsideValidity: boolean }}
 */
export const verifyWithUidai = (data, signature, { algorithm = 'rsa-sha256', signedAt = null } = {}) => {
  const alg = ALGORITHMS[algorithm] || 'RSA-SHA256';
  for (const cert of getCertificates()) {
    let ok = false;
    try {
      ok = crypto.verify(alg, data, cert.publicKey, signature);
    } catch {
      ok = false;
    }
    if (ok) {
      const outsideValidity = Boolean(
        signedAt && cert.validFrom && cert.validTo &&
          (signedAt < cert.validFrom || signedAt > cert.validTo)
      );
      return { verified: true, certificate: cert.name, outsideValidity };
    }
  }
  return { verified: false, certificate: null, outsideValidity: false };
};
