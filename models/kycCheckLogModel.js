// File: models/kycCheckLogModel.js
// One line per identity check: who, when, what (kind + masked number), result.
// Checks through the company's own provider account are marked `billable`
// because the provider charges per check; the monthly count is read from here.
// Never holds a full PAN, GST number or any part of Aadhaar beyond the last 4.

import mongoose from 'mongoose';

export const KYC_LOG_KINDS = ['pan', 'gstin', 'aadhaar', 'pan_aadhaar_link', 'test'];

const kycCheckLogSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    kind: { type: String, enum: KYC_LOG_KINDS, required: true },
    method: { type: String, enum: ['free', 'provider', 'secure_qr', 'offline_xml'], required: true },
    provider: { type: String, default: null },
    billable: { type: Boolean, default: false },
    subjectType: { type: String, default: null },
    subjectId: { type: mongoose.Schema.Types.ObjectId, default: null },
    person: { type: String, default: null },
    valueHint: { type: String, default: '' },   // e.g. XXXXXX234F, 27XXXXXXXXXX1Z5, XXXX XXXX 1234
    outcome: { type: String, required: true },  // a KYC status, or 'error' / 'ok'
    message: { type: String, default: '' },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    month: { type: String, required: true },    // YYYY-MM, India time
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

kycCheckLogSchema.index({ organization: 1, createdAt: -1 });
kycCheckLogSchema.index({ organization: 1, billable: 1, month: 1 });

/** "2026-12" for a date, India time. */
export const indiaMonth = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7);

const KycCheckLog = mongoose.model('KycCheckLog', kycCheckLogSchema);
export default KycCheckLog;
