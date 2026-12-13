// File: models/esignRequestModel.js
// "Sign documents": one record per document sent for signing.
//
// Two ways to sign:
//   method 'otp'      — PropVantage's own signing page. Each signer opens a
//                       private link, reads the document, types their name,
//                       ticks "I agree" and confirms with a 6-digit code sent
//                       to their email. Works with no outside account.
//   method 'provider' — Aadhaar e-sign / e-stamp through the company's own
//                       Leegality or Digio account (services/esign/providers).
//
// Every signer keeps a full audit trail (name typed, email, code verified,
// time in India, IP address, device, document fingerprint before and after).
// Link tokens are stored only as a SHA-256 hash (for lookup) and encrypted
// (so a reminder can resend the same link). Codes are stored only as a salted hash.

import mongoose from 'mongoose';

export const DOCUMENT_KINDS = [
  'cost_sheet',          // cost sheet acceptance
  'booking_form',        // booking form / application
  'allotment_letter',
  'payment_schedule',
  'demand_letter',       // demand letter acknowledgement
  'cp_agreement',        // channel partner agreement / empanelment
  'brokerage_invoice',   // brokerage invoice acceptance
  'other',               // any uploaded PDF
];

export const LINKED_KINDS = ['sale', 'lead', 'channel_partner', 'commission_invoice', 'none'];

export const REQUEST_STATUSES = ['in_progress', 'completed', 'declined', 'cancelled', 'expired', 'failed'];

// waiting: signs in order and it is not their turn yet (no email sent)
// sent: link emailed · opened: link opened at least once
export const SIGNER_STATUSES = ['waiting', 'sent', 'opened', 'signed', 'declined', 'expired', 'cancelled'];

export const SIGNER_ROLES = ['buyer', 'co_applicant', 'channel_partner', 'company', 'witness', 'other'];

export const PROVIDER_SIGN_METHODS = ['aadhaar', 'dsc', 'virtual'];

const otpSchema = new mongoose.Schema(
  {
    codeHash: { type: String, default: null },
    salt: { type: String, default: null },
    expiresAt: { type: Date, default: null },
    // Wrong tries, counted across every code sent on this link. At 5 the
    // link locks; only the sender can issue a fresh link.
    failedAttempts: { type: Number, default: 0 },
    lockedAt: { type: Date, default: null },
    sentCount: { type: Number, default: 0 },
    lastSentAt: { type: Date, default: null },
    sentTo: { type: String, default: '' }, // masked address the last code went to
    channel: { type: String, enum: ['email', 'sms'], default: 'email' },
  },
  { _id: false }
);

const evidenceSchema = new mongoose.Schema(
  {
    typedName: { type: String, trim: true },
    email: { type: String, trim: true, lowercase: true },
    phone: { type: String, trim: true },
    method: { type: String }, // 'email_code' | 'sms_code' | 'provider:<id>:<method>'
    codeVerified: { type: Boolean, default: false },
    codeVerifiedAt: { type: Date },
    consentText: { type: String },
    consentAt: { type: Date },
    signedAt: { type: Date },
    signedAtIST: { type: String }, // "13 Dec 2026, 6:42:10 pm IST"
    ipAddress: { type: String },
    userAgent: { type: String },
    device: { type: String },      // "iPhone · Safari"
    documentViewedAt: { type: Date },
    documentHashBefore: { type: String }, // SHA-256 of the document the signer saw
    documentHashAfter: { type: String },  // SHA-256 of the final signed file
    signatureImage: { type: String },     // optional drawn signature (PNG data URL)
    inPerson: { type: Boolean, default: false }, // signed on the sender's phone
    inPersonBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    providerReference: { type: String },  // signer reference at the provider, if any
  },
  { _id: false }
);

const signerSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  email: { type: String, required: true, trim: true, lowercase: true, maxlength: 200 },
  phone: { type: String, trim: true, default: '' },
  role: { type: String, enum: SIGNER_ROLES, default: 'other' },
  order: { type: Number, default: 1, min: 1 },
  // Provider signing only: how this person signs (Aadhaar e-sign, DSC token, or a typed/drawn signature).
  providerSignMethod: { type: String, enum: PROVIDER_SIGN_METHODS, default: 'aadhaar' },

  tokenHash: { type: String },
  tokenEnc: { type: String, select: false },
  tokenIssuedAt: { type: Date },

  status: { type: String, enum: SIGNER_STATUSES, default: 'waiting' },
  sentAt: { type: Date },
  firstOpenedAt: { type: Date },
  lastOpenedAt: { type: Date },
  openCount: { type: Number, default: 0 },
  signedAt: { type: Date },
  declinedAt: { type: Date },
  declineReason: { type: String, trim: true, maxlength: 500 },
  reminderCount: { type: Number, default: 0 },
  lastReminderAt: { type: Date },
  inPersonStartedAt: { type: Date },
  inPersonBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

  otp: { type: otpSchema, default: () => ({}) },
  evidence: { type: evidenceSchema, default: () => ({}) },

  // Provider signing only
  providerSignUrl: { type: String, default: '' },
  providerSignerId: { type: String, default: '' },
});

const eventSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    type: { type: String, required: true }, // created, sent, opened, viewed, code_sent, code_failed, locked, signed, declined, reminded, cancelled, expired, completed, link_renewed, provider_update, failed
    signer: { type: mongoose.Schema.Types.ObjectId, default: null },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    note: { type: String, default: '' },
    ipAddress: { type: String, default: '' },
  },
  { _id: false }
);

const fileRefSchema = new mongoose.Schema(
  {
    s3Key: { type: String },
    fileName: { type: String },
    size: { type: Number },
    sha256: { type: String },
    pageCount: { type: Number },
    source: { type: String, enum: ['generated', 'uploaded', 'provider', 'built'], default: 'generated' },
    fileId: { type: mongoose.Schema.Types.ObjectId, ref: 'File', default: null },
  },
  { _id: false }
);

const esignRequestSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    reference: { type: String, required: true }, // "SIGN-7F3K2Q" — printed on every page
    title: { type: String, required: true, trim: true, maxlength: 200 },
    message: { type: String, trim: true, maxlength: 1000, default: '' },
    documentKind: { type: String, enum: DOCUMENT_KINDS, required: true },

    linkedKind: { type: String, enum: LINKED_KINDS, default: 'none' },
    linkedId: { type: mongoose.Schema.Types.ObjectId, default: null },
    linkedLabel: { type: String, default: '' },
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },

    method: { type: String, enum: ['otp', 'provider'], default: 'otp' },
    signingOrder: { type: String, enum: ['sequential', 'parallel'], default: 'sequential' },
    expiresAt: { type: Date, required: true },
    status: { type: String, enum: REQUEST_STATUSES, default: 'in_progress', index: true },

    original: { type: fileRefSchema, default: () => ({}) },
    signed: { type: fileRefSchema, default: null },

    signers: { type: [signerSchema], default: [] },
    events: { type: [eventSchema], default: [] },

    // Provider signing only
    provider: { type: String, default: '' },
    providerRequestId: { type: String, default: '', index: true },
    providerStatus: { type: String, default: '' },
    stamp: {
      wanted: { type: Boolean, default: false },
      state: { type: String, trim: true, default: '' },
      value: { type: Number, min: 0, default: 0 }, // chosen by the company; never computed here
      articleCode: { type: String, trim: true, default: '' },
      description: { type: String, trim: true, default: '' },
      firstParty: { type: String, trim: true, default: '' },
      secondParty: { type: String, trim: true, default: '' },
      paidBy: { type: String, trim: true, default: '' },
    },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    createdByName: { type: String, default: '' },
    completedAt: { type: Date, default: null },
    // Short claim while the signed copy is being built, so it is built once.
    finishingAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    cancelReason: { type: String, trim: true, default: '' },
    failureReason: { type: String, default: '' },
  },
  { timestamps: true }
);

esignRequestSchema.index({ organization: 1, status: 1, createdAt: -1 });
esignRequestSchema.index({ organization: 1, linkedKind: 1, linkedId: 1, createdAt: -1 });
esignRequestSchema.index({ organization: 1, provider: 1, providerRequestId: 1 });
esignRequestSchema.index({ 'signed.sha256': 1 });
esignRequestSchema.index({ 'original.sha256': 1 });
esignRequestSchema.index({ 'signers.tokenHash': 1 });

const EsignRequest = mongoose.model('EsignRequest', esignRequestSchema);
export default EsignRequest;
