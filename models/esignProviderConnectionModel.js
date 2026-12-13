// File: models/esignProviderConnectionModel.js
// One Aadhaar e-sign / e-stamp provider account per organization (Leegality or
// Digio), brought by the company itself. Keys are stored AES-256-GCM encrypted
// (utils/encryption.js), are excluded from queries by default and are never
// returned: the screen sees only the last 4 characters.
//
// The provider tells PropVantage about progress by calling a private web
// address that belongs to this company only: /api/public/esign/callback/<token>.
// The token is stored hashed (for lookup) and encrypted (so the owner can copy
// the address again). Making a new address stops the old one at once.

import mongoose from 'mongoose';

const esignProviderConnectionSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    provider: { type: String, enum: ['leegality', 'digio'], required: true },
    // 'sandbox' uses the provider's test system; 'live' the real one.
    mode: { type: String, enum: ['sandbox', 'live'], default: 'sandbox' },
    status: { type: String, enum: ['connected', 'error'], default: 'connected' },

    credentials: {
      type: mongoose.Schema.Types.Mixed, // { [fieldKey]: encrypted string }
      select: false,
    },
    credentialHint: { type: String, default: '' },
    // True when a salt/secret was given, so updates are checked against the provider's own signature.
    updateCheck: { type: Boolean, default: false },

    callbackTokenHash: { type: String, index: true },
    callbackTokenEnc: { type: String, select: false },
    callbackIssuedAt: { type: Date },

    // Company's own defaults for new requests. Stamp values are always the
    // company's choice; PropVantage never works out stamp duty.
    defaults: {
      signMethod: { type: String, enum: ['aadhaar', 'dsc', 'virtual'], default: 'aadhaar' },
      stampState: { type: String, trim: true, default: '' },
      stampSeries: { type: String, trim: true, default: '' }, // provider's own name for a stamp group, if they use one
      profileId: { type: String, trim: true, default: '' },   // Leegality workflow/profile id
    },

    lastTestedAt: Date,
    lastTestOk: Boolean,
    lastTestMessage: String,
    // Set the first time a real signed file comes back from this provider.
    provenAt: { type: Date, default: null },

    connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

const EsignProviderConnection = mongoose.model('EsignProviderConnection', esignProviderConnectionSchema);
export default EsignProviderConnection;
