// File: models/kycRecordModel.js
// The latest identity-check results for ONE person or firm: a lead's buyer, one
// of its co-applicants, a developer's channel partner firm, or a channel
// partner's own firm.
//
// What is kept, and nothing more:
//   PAN / GST:  the outcome, the problems and warnings in words, the official
//               name/status/address the provider gave (if a provider was
//               used), a keyed hash of the number (for "changed since" and
//               duplicate warnings) and who checked when.
//   Aadhaar:    ONLY the last 4 digits, the name as on Aadhaar, the match
//               results, the method, the time and who checked. Never the full
//               number, the QR code, the offline file or the photo.
//   onFile:     a GST number given for a buyer (leads have no GST field), and
//               the PAN/GST a channel partner gives for its own firm —
//               encrypted at rest.

import mongoose from 'mongoose';
import encryptionPlugin from '../utils/encryptionPlugin.js';

export const KYC_SUBJECT_TYPES = ['lead', 'channel_partner', 'cp_org'];
export const KYC_STATUSES = [
  'verified', 'name_close', 'name_differs', 'details_differ', 'looks_right', 'not_valid', 'could_not_check',
];

const nameMatchSchema = new mongoose.Schema(
  { result: { type: String, enum: ['match', 'close', 'differs'] }, reason: String },
  { _id: false }
);

const numberCheckSchema = new mongoose.Schema(
  {
    status: { type: String, enum: KYC_STATUSES },
    method: { type: String, enum: ['free', 'provider'] },
    provider: { type: String, default: null },
    valueHash: String,          // keyed hash of the number checked
    valueTail: String,          // masked form, e.g. XXXXXX234F
    holderType: String,         // PAN 4th letter
    stateCode: String,          // GST state code
    problems: [String],
    warnings: [String],
    official: {
      name: String,             // name as per the Income Tax Department
      legalName: String,        // GST legal name
      tradeName: String,
      gstStatus: String,
      address: String,          // GST principal place of business (public record)
      registeredOn: String,
      constitution: String,
      panStatus: String,
      aadhaarLinked: { type: Boolean, default: undefined },
    },
    nameMatch: { type: nameMatchSchema, default: undefined },
    providerError: String,
    checkedAt: Date,
    checkedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { _id: false }
);

const aadhaarCheckSchema = new mongoose.Schema(
  {
    status: { type: String, enum: KYC_STATUSES },
    method: { type: String, enum: ['secure_qr', 'offline_xml'] },
    last4: { type: String, match: /^\d{4}$/ },
    nameOnAadhaar: String,
    nameMatch: { type: nameMatchSchema, default: undefined },
    dobMatch: { type: String, enum: ['match', 'year_matches', 'differs', 'not_on_file', 'not_given'] },
    last4Matches: { type: Boolean, default: undefined },
    checkedAt: Date,
    checkedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { _id: false, strict: 'throw' }
);

const linkCheckSchema = new mongoose.Schema(
  {
    linked: { type: Boolean, default: null },
    provider: String,
    valueHash: String,
    error: String,
    checkedAt: Date,
    checkedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { _id: false }
);

const kycRecordSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    subjectType: { type: String, enum: KYC_SUBJECT_TYPES, required: true },
    subjectId: { type: mongoose.Schema.Types.ObjectId, required: true },
    // 'buyer', 'co:0', 'co:1' … or 'firm'
    person: { type: String, required: true, match: /^(buyer|firm|co:\d{1,2})$/ },
    // Keyed hash of the person's name when last checked: tells us a
    // co-applicant slot now holds someone else.
    nameKey: String,
    // Keyed hash of the PAN (never the PAN) — finds the same PAN elsewhere.
    panHash: { type: String, default: null },

    onFile: {
      pan: { type: String, default: undefined },   // encrypted at rest (channel partner's own firm only)
      gstin: { type: String, default: undefined }, // encrypted at rest
    },

    pan: { type: numberCheckSchema, default: undefined },
    gstin: { type: numberCheckSchema, default: undefined },
    aadhaar: { type: aadhaarCheckSchema, default: undefined },
    panAadhaarLink: { type: linkCheckSchema, default: undefined },
  },
  { timestamps: true }
);

kycRecordSchema.index({ organization: 1, subjectType: 1, subjectId: 1, person: 1 }, { unique: true });
kycRecordSchema.index({ organization: 1, panHash: 1 }, { partialFilterExpression: { panHash: { $type: 'string' } } });

kycRecordSchema.plugin(encryptionPlugin, { fields: ['onFile.pan', 'onFile.gstin'] });

const KycRecord = mongoose.model('KycRecord', kycRecordSchema);
export default KycRecord;
