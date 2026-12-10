// File: services/accounting/providers/netsuite/keys.js
// Key material for NetSuite's OAuth 2.0 client-credentials (machine-to-machine)
// login. PropVantage generates the key pair itself, so the customer's
// administrator never handles a private key: they upload the public
// certificate to NetSuite and paste two ids back.

import crypto from 'crypto';
import * as x509 from '@peculiar/x509';

x509.cryptoProvider.set(crypto.webcrypto);

const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
// NetSuite accepts certificates valid for at most two years.
const VALID_DAYS = 729;

const toPem = (label, buffer) =>
  `-----BEGIN ${label}-----\n${buffer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

const base64url = (input) => Buffer.from(input).toString('base64url');

/** @returns {Promise<{ privateKeyPem: string, certificatePem: string, expiresAt: Date }>} */
export const generateKeyMaterial = async () => {
  const keys = await crypto.webcrypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify']);
  const notBefore = new Date(Date.now() - 5 * 60 * 1000); // tolerate small clock differences
  const expiresAt = new Date(Date.now() + VALID_DAYS * 24 * 60 * 60 * 1000);

  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    // Positive serial number (leading hex digit below 8).
    serialNumber: `1${crypto.randomBytes(8).toString('hex').slice(1)}`,
    name: 'CN=PropVantage AI Accounting Connector, O=PropVantage AI',
    notBefore,
    notAfter: expiresAt,
    signingAlgorithm: ALGORITHM,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
    ],
  });

  const pkcs8 = Buffer.from(await crypto.webcrypto.subtle.exportKey('pkcs8', keys.privateKey));
  return {
    privateKeyPem: toPem('PRIVATE KEY', pkcs8),
    certificatePem: certificate.toString('pem'),
    expiresAt,
  };
};

/**
 * The signed statement ("client assertion") NetSuite exchanges for an access token.
 * ES256, valid for five minutes.
 */
export const buildClientAssertion = ({ clientId, certificateId, privateKeyPem, tokenUrl, now = Date.now() }) => {
  const issuedAt = Math.floor(now / 1000);
  const header = { typ: 'JWT', alg: 'ES256', kid: certificateId };
  const payload = {
    iss: clientId,
    scope: ['rest_webservices'],
    aud: tokenUrl,
    iat: issuedAt,
    exp: issuedAt + 300,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363', // raw r||s, as JWT ES256 requires
  });
  return `${signingInput}.${signature.toString('base64url')}`;
};

/** Verify a client assertion against a certificate. Used by the practice system. */
export const verifyClientAssertion = (assertion, certificatePem) => {
  const parts = String(assertion || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (header.alg !== 'ES256') return null;
    const publicKey = new crypto.X509Certificate(certificatePem).publicKey;
    const ok = crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(parts[2], 'base64url')
    );
    return ok ? { header, payload } : null;
  } catch {
    return null;
  }
};
