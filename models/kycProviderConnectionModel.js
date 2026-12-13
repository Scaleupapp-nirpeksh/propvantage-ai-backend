// File: models/kycProviderConnectionModel.js
// The company's own identity-check provider account (Surepass, Signzy or
// Karza). One per organisation. The key is stored AES-256-GCM encrypted
// (utils/encryption.js), is excluded from queries by default, and is never
// returned: the screen shows only its last 4 characters.

import mongoose from 'mongoose';

const kycProviderConnectionSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    provider: { type: String, enum: ['surepass', 'signzy', 'karza'], required: true },
    environment: { type: String, enum: ['live', 'test'], default: 'live' },
    credentials: {
      type: new mongoose.Schema({ key: String }, { _id: false }),
      select: false,
    },
    credentialHint: { type: String, default: '' },
    status: { type: String, enum: ['connected', 'error'], default: 'connected' },
    lastTestedAt: Date,
    lastTestOk: Boolean,
    lastTestMessage: String,
    connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    connectedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

const KycProviderConnection = mongoose.model('KycProviderConnection', kycProviderConnectionSchema);
export default KycProviderConnection;
