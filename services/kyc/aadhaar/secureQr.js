// File: services/kyc/aadhaar/secureQr.js
// Read UIDAI's "Secure QR code" (printed on Aadhaar letters, PVC cards and
// e-Aadhaar since 2019) and check UIDAI's digital signature on it.
//
// Format (UIDAI Secure QR code specification):
//   the QR holds one long decimal number
//   → that number as big-endian bytes
//   → GZip-decompressed
//   → text fields separated by the byte 255, then the photo (JPEG 2000),
//     then (optionally) hashes of the e-mail and mobile number,
//     and the last 256 bytes are UIDAI's RSA-2048 SHA-256 signature over
//     every byte before them.
//
// Field order. Version 2 and later start with a version field ("V2"):
//   V2+: version, email/mobile indicator, reference id, name, dob, gender,
//        care of, district, landmark, house, location, pin code, post office,
//        state, street, sub-district, village/town/city, last 4 of mobile
//   V1:  (no version) email/mobile indicator, reference id, name, dob, gender, …
// The reference id starts with the LAST 4 DIGITS of the Aadhaar number,
// followed by the time the QR was made (YYYYMMDDHHMMSSsss).
//
// Nothing here is stored. The caller keeps only what it is allowed to keep.

import zlib from 'zlib';
import { KycError } from '../kycError.js';
import { verifyWithUidai } from './certs.js';

const MAX_DIGITS = 20000;       // a QR code cannot hold more
const MAX_UNZIPPED = 512 * 1024; // a real one is a few kilobytes
const SIGNATURE_LENGTH = 256;
const SEPARATOR = 255;

const FIELDS_V1 = ['indicator', 'referenceId', 'name', 'dob', 'gender'];
const FIELDS_V2 = ['version', 'indicator', 'referenceId', 'name', 'dob', 'gender'];

const OLD_QR_MESSAGE =
  'This is the older kind of Aadhaar QR code, which UIDAI did not sign, so it cannot be checked. ' +
  'Please scan the QR code on a recent Aadhaar letter, card or e-Aadhaar, or use the Aadhaar offline file.';

/** Decimal string → big-endian bytes. */
export const decimalToBytes = (digits) => {
  let hex = BigInt(digits).toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return Buffer.from(hex, 'hex');
};

/** Bytes → decimal string (the reverse, used by tests to make a QR). */
export const bytesToDecimal = (bytes) => BigInt(`0x${Buffer.from(bytes).toString('hex')}`).toString(10);

/**
 * When the QR says it was made, from the reference id (YYYYMMDDHHMMSSsss after
 * the first 4 digits). India time.
 */
export const referenceIdTime = (referenceId) => {
  const m = String(referenceId || '').match(/^\d{4}(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/);
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Unpack a Secure QR code. Does not check the signature.
 * @param {string} text the scanned text (digits)
 * @returns {{ version: string, fields: Record<string,string>, signedData: Buffer, signature: Buffer }}
 * @throws {KycError}
 */
export const unpackSecureQr = (text) => {
  const raw = String(text ?? '').trim();
  if (!raw) throw new KycError('Nothing was scanned. Please scan the QR code again.', { code: 'empty' });
  if (raw.startsWith('<') || /PrintLetterBarcodeData|<\?xml/i.test(raw)) {
    throw new KycError(OLD_QR_MESSAGE, { code: 'old_qr' });
  }
  if (!/^\d+$/.test(raw)) {
    throw new KycError('This is not an Aadhaar QR code. Please scan the QR code printed on the Aadhaar.', { code: 'not_aadhaar' });
  }
  if (raw.length > MAX_DIGITS || raw.length < 300) {
    throw new KycError('This is not an Aadhaar QR code. Please scan the QR code printed on the Aadhaar.', { code: 'not_aadhaar' });
  }

  let unzipped;
  try {
    unzipped = zlib.gunzipSync(decimalToBytes(raw), { maxOutputLength: MAX_UNZIPPED });
  } catch (err) {
    throw new KycError('This QR code could not be read as an Aadhaar QR code. Please scan it again, holding the phone steady.', {
      code: 'not_aadhaar', detail: err.message,
    });
  }
  if (unzipped.length <= SIGNATURE_LENGTH + 20) {
    throw new KycError('This QR code is too short to be an Aadhaar QR code.', { code: 'not_aadhaar' });
  }

  const signedData = unzipped.subarray(0, unzipped.length - SIGNATURE_LENGTH);
  const signature = unzipped.subarray(unzipped.length - SIGNATURE_LENGTH);

  // Is there a version field ("V2", "V3", …) before the first separator?
  const firstSep = signedData.indexOf(SEPARATOR);
  const head = firstSep > 0 ? signedData.subarray(0, firstSep).toString('latin1') : '';
  const hasVersion = /^V\d+$/.test(head);
  const names = hasVersion ? FIELDS_V2 : FIELDS_V1;

  // Only the leading text fields are read; the photo after them may itself
  // contain the byte 255, so nothing past the fields we need is split.
  const fields = {};
  let start = 0;
  for (const name of names) {
    const end = signedData.indexOf(SEPARATOR, start);
    if (end < 0) throw new KycError('This QR code is not a complete Aadhaar QR code. Please scan it again.', { code: 'not_aadhaar' });
    fields[name] = signedData.subarray(start, end).toString('latin1').trim();
    start = end + 1;
  }

  if (!/^\d{4}/.test(fields.referenceId || '')) {
    throw new KycError('This QR code is not an Aadhaar QR code we can read.', { code: 'not_aadhaar' });
  }

  return { version: hasVersion ? fields.version : 'V1', fields, signedData, signature };
};

/**
 * Read and check a Secure QR code.
 * @param {string} text
 * @returns {{ signature: 'verified'|'not_verified', outsideValidity: boolean, version: string,
 *            last4: string, name: string, dob: string, gender: string, generatedAt: Date|null }}
 */
export const readSecureQr = (text) => {
  const { version, fields, signedData, signature } = unpackSecureQr(text);
  const generatedAt = referenceIdTime(fields.referenceId);
  const check = verifyWithUidai(signedData, signature, { algorithm: 'rsa-sha256', signedAt: generatedAt });
  return {
    signature: check.verified ? 'verified' : 'not_verified',
    outsideValidity: check.outsideValidity,
    version,
    last4: fields.referenceId.slice(0, 4),
    name: fields.name || '',
    dob: fields.dob || '',
    gender: fields.gender || '',
    generatedAt,
  };
};
