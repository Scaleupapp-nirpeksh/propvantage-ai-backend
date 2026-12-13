// File: services/kyc/aadhaar/offlineXml.js
// Read UIDAI's "Aadhaar paperless offline e-KYC" file: the ZIP a resident
// downloads from the UIDAI website, locked with a 4-digit share code. Inside
// is an XML record signed by UIDAI:
//   <OfflinePaperlessKyc referenceId="<last 4 of Aadhaar><YYYYMMDDHHMMSSsss>">
//     <UidData>
//       <Poi name="…" dob="DD-MM-YYYY" gender="M|F|T" e="…" m="…"/>
//       <Poa …address…/>
//       <Pht>…photo…</Pht>
//     </UidData>
//     <Signature …/>
//   </OfflinePaperlessKyc>
//
// Only the name, date of birth, gender and the last 4 digits are read out;
// the address and photo are never read into the result. Nothing is stored.

import { KycError } from '../kycError.js';
import { readOfflineZip } from './zipCrypto.js';
import { parseXml, rootElement, findDescendant, attr, verifyEnvelopedSignature } from './xmlDsig.js';
import { getCertificates } from './certs.js';
import { referenceIdTime } from './secureQr.js';

const NOT_EKYC = 'This file is not an Aadhaar offline record. Please upload the ZIP file downloaded from the UIDAI website.';

/**
 * Read the XML record (already unzipped) and check UIDAI's signature.
 * @param {Buffer|string} xml
 */
export const readOfflineXml = (xml) => {
  const doc = parseXml(xml);
  const root = rootElement(doc);
  if (!root || !/OfflinePaperlessKyc$/.test(root.name)) throw new KycError(NOT_EKYC, { code: 'not_ekyc' });

  const referenceId = attr(root, 'referenceId') || '';
  const poi = findDescendant(root, 'Poi');
  if (!poi || !/^\d{4}/.test(referenceId)) throw new KycError(NOT_EKYC, { code: 'not_ekyc' });

  // Some versions also carry a masked number on UidData (e.g. "xxxxxxxx1234").
  const uidData = findDescendant(root, 'UidData');
  const maskedUid = attr(uidData, 'uid') || '';
  const last4 = referenceId.slice(0, 4);
  const maskedAgrees = !/\d{4}$/.test(maskedUid) || maskedUid.slice(-4) === last4;

  const check = verifyEnvelopedSignature(doc, getCertificates());
  const generatedAt = referenceIdTime(referenceId);

  return {
    signature: check.verified && maskedAgrees ? 'verified' : 'not_verified',
    signatureReason: check.reason,
    last4,
    name: attr(poi, 'name') || '',
    dob: attr(poi, 'dob') || attr(poi, 'yob') || '',
    gender: attr(poi, 'gender') || '',
    generatedAt,
  };
};

/**
 * Open the offline e-KYC ZIP with the share code and read it.
 * @param {Buffer} zipBuffer
 * @param {string} shareCode the 4-digit code the resident chose
 */
export const readOfflineEkyc = (zipBuffer, shareCode) => {
  const code = String(shareCode ?? '').trim();
  if (!/^\d{4}$/.test(code)) {
    throw new KycError('The share code is the 4-digit number chosen when the Aadhaar offline file was downloaded.', { code: 'wrong_share_code' });
  }
  const { xml } = readOfflineZip(zipBuffer, code);
  try {
    return readOfflineXml(xml);
  } finally {
    xml.fill(0);
  }
};
