// File: services/esign/esignEvidence.js
// The audit trail kept for each signer, the words they agree to, and the
// plain-language legal note shown to the company. Pure functions only.

// Shown to the company wherever documents are sent for signing.
export const LEGAL_NOTE = [
  'Signing with a one-time code creates an electronic record: the signer reads the document, types their name, agrees, and confirms with a code sent to their email. PropVantage keeps who signed, when, from which device and IP address, and a fingerprint of the document.',
  'This is suitable for acknowledgements, cost sheet acceptance, booking forms and letters.',
  'An agreement for sale needs stamping and registration under your state\'s rules. For those, use Aadhaar e-sign and e-stamp through your own provider account (Leegality or Digio).',
].join(' ');

export const LEGAL_NOTE_POINTS = [
  'Signing with a one-time code is an electronic record with the signer\'s consent and a full trail: name typed, email, code check, time, IP address, device and the document\'s fingerprint.',
  'Good for acknowledgements, cost sheet acceptance, booking forms and letters.',
  'An agreement for sale needs stamping and registration under your state\'s rules — use Aadhaar e-sign and e-stamp through your own provider (Leegality or Digio) for those.',
];

export const ROLE_LABELS = {
  buyer: 'Buyer',
  co_applicant: 'Co-applicant',
  channel_partner: 'Channel partner',
  company: 'For the company',
  witness: 'Witness',
  other: 'Signer',
};

export const KIND_LABELS = {
  cost_sheet: 'Cost sheet acceptance',
  booking_form: 'Booking form',
  allotment_letter: 'Allotment letter',
  payment_schedule: 'Payment schedule',
  demand_letter: 'Demand letter acknowledgement',
  cp_agreement: 'Channel partner agreement',
  brokerage_invoice: 'Brokerage invoice acceptance',
  other: 'Document',
};

/** The exact words the signer ticks. Stored with their signature. */
export const consentText = ({ title, orgName }) =>
  `I have read "${title}"${orgName ? ` sent by ${orgName}` : ''}. I agree to sign it electronically, and I agree that my typed name${' '}(and drawn signature, if I add one) together with the code sent to my email is my signature on this document.`;

/** "13 Dec 2026, 6:42:10 pm IST" */
export const formatIST = (date) => {
  if (!date) return '';
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  const text = d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
  return `${text} IST`;
};

/** A short, readable device line from a browser's user-agent text. */
export const describeDevice = (userAgent) => {
  const ua = String(userAgent || '');
  if (!ua) return 'Unknown device';
  let device = 'Computer';
  if (/iPhone/i.test(ua)) device = 'iPhone';
  else if (/iPad/i.test(ua)) device = 'iPad';
  else if (/Android/i.test(ua)) device = /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  else if (/Windows/i.test(ua)) device = 'Windows computer';
  else if (/Macintosh|Mac OS X/i.test(ua)) device = 'Mac';
  else if (/Linux/i.test(ua)) device = 'Linux computer';

  let browser = 'Browser';
  if (/PropVantage/i.test(ua)) browser = 'PropVantage app';
  else if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser/i.test(ua)) browser = 'Samsung Internet';
  else if (/CriOS|Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/FxiOS|Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  return `${device} · ${browser}`;
};

/** Client IP as Express sees it (trust proxy is on), without the IPv6 prefix. */
export const clientIp = (req) => {
  const raw = String(req?.ip || req?.socket?.remoteAddress || '').trim();
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
};

export const userAgentOf = (req) => String((req?.get && req.get('User-Agent')) || '').slice(0, 400);

// The fields every completed one-time-code signature must carry.
export const REQUIRED_EVIDENCE_FIELDS = [
  'typedName',
  'email',
  'method',
  'codeVerified',
  'codeVerifiedAt',
  'consentText',
  'consentAt',
  'signedAt',
  'signedAtIST',
  'ipAddress',
  'userAgent',
  'device',
  'documentViewedAt',
  'documentHashBefore',
];

/** Fields missing from a signer's evidence (empty array = complete). */
export const missingEvidence = (evidence = {}, { includeAfter = false } = {}) => {
  const fields = includeAfter ? [...REQUIRED_EVIDENCE_FIELDS, 'documentHashAfter'] : REQUIRED_EVIDENCE_FIELDS;
  return fields.filter((f) => {
    const v = evidence?.[f];
    if (f === 'codeVerified') return v !== true;
    return v === undefined || v === null || String(v).trim() === '';
  });
};

/** Build the evidence record for a one-time-code signature. */
export const buildEvidence = ({
  signer,
  typedName,
  title,
  orgName,
  req,
  now = new Date(),
  documentHashBefore,
  documentViewedAt,
  signatureImage,
  channel = 'email',
}) => {
  const userAgent = userAgentOf(req);
  return {
    typedName: String(typedName || '').trim(),
    email: signer.email,
    phone: signer.phone || '',
    method: channel === 'sms' ? 'sms_code' : 'email_code',
    codeVerified: true,
    codeVerifiedAt: now,
    consentText: consentText({ title, orgName }),
    consentAt: now,
    signedAt: now,
    signedAtIST: formatIST(now),
    ipAddress: clientIp(req),
    userAgent,
    device: describeDevice(userAgent),
    documentViewedAt,
    documentHashBefore,
    signatureImage: signatureImage || undefined,
    inPerson: Boolean(signer.inPersonStartedAt),
    inPersonBy: signer.inPersonBy || undefined,
  };
};

/** "Email one-time code", "Aadhaar e-sign through Leegality", … */
export const methodLabel = (method) => {
  const m = String(method || '');
  if (m === 'email_code') return 'Email one-time code';
  if (m === 'sms_code') return 'SMS one-time code';
  if (m.startsWith('provider:')) {
    const [, provider, how] = m.split(':');
    const name = provider === 'leegality' ? 'Leegality' : provider === 'digio' ? 'Digio' : provider;
    const label = how === 'dsc' ? 'Digital signature (DSC)' : how === 'virtual' ? 'Electronic signature' : 'Aadhaar e-sign';
    return `${label} through ${name}`;
  }
  return m || 'Electronic signature';
};

/**
 * Accepts only a small PNG drawn signature as a data URL. Returns the clean
 * data URL or null. Anything else (other types, too big, not really a PNG) is dropped.
 */
export const MAX_SIGNATURE_BYTES = 150 * 1024;
export const cleanSignatureImage = (value) => {
  if (typeof value !== 'string' || !value) return null;
  const m = value.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  const bytes = Buffer.from(m[1], 'base64');
  if (bytes.length < 67 || bytes.length > MAX_SIGNATURE_BYTES) return null;
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!bytes.subarray(0, 8).equals(pngMagic)) return null;
  return `data:image/png;base64,${m[1]}`;
};

export default {
  LEGAL_NOTE, LEGAL_NOTE_POINTS, consentText, formatIST, describeDevice, clientIp, userAgentOf,
  REQUIRED_EVIDENCE_FIELDS, missingEvidence, buildEvidence, methodLabel, cleanSignatureImage,
};
