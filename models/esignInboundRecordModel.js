// File: models/esignInboundRecordModel.js
// Every update a signing provider sends to a company's private web address is
// recorded here — received, accepted, duplicate or rejected (with the reason) —
// so the company can see exactly what arrived. Bodies are trimmed and never
// hold keys; personal data is limited to what the provider itself sent about
// the signing.

import mongoose from 'mongoose';

export const INBOUND_OUTCOMES = ['received', 'accepted', 'duplicate', 'rejected'];

const esignInboundRecordSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
    provider: { type: String, default: '' },
    outcome: { type: String, enum: INBOUND_OUTCOMES, default: 'received', index: true },
    reason: { type: String, default: '' },
    eventKey: { type: String, default: '' }, // provider event id, or a hash of the body
    providerRequestId: { type: String, default: '' },
    providerStatus: { type: String, default: '' },
    request: { type: mongoose.Schema.Types.ObjectId, ref: 'EsignRequest', default: null },
    ipAddress: { type: String, default: '' },
    size: { type: Number, default: 0 },
    summary: { type: String, default: '' }, // one plain line for the screen
  },
  { timestamps: true }
);

esignInboundRecordSchema.index({ organization: 1, createdAt: -1 });
esignInboundRecordSchema.index({ organization: 1, eventKey: 1 });
// Keep a year of history.
esignInboundRecordSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 24 * 60 * 60 });

const EsignInboundRecord = mongoose.model('EsignInboundRecord', esignInboundRecordSchema);
export default EsignInboundRecord;
