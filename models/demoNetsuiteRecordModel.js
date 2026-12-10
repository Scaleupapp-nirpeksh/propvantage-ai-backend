// File: models/demoNetsuiteRecordModel.js
// Storage for the built-in practice NetSuite (services/accounting/demoNetsuite).
// Holds whatever the connector sent, keyed by the demo account, so a person can
// see what arrived. Never used by live connections.

import mongoose from 'mongoose';

const demoNetsuiteRecordSchema = new mongoose.Schema(
  {
    account: { type: String, required: true, index: true }, // demo account id (realm)
    recordType: { type: String, required: true },           // customer | invoice | customerpayment
    internalId: { type: String, required: true },
    externalId: { type: String, default: null },
    body: { type: mongoose.Schema.Types.Mixed, default: {} },
    deleted: { type: Boolean, default: false },
  },
  { timestamps: true, minimize: false }
);

demoNetsuiteRecordSchema.index({ account: 1, recordType: 1, internalId: 1 }, { unique: true });
demoNetsuiteRecordSchema.index(
  { account: 1, recordType: 1, externalId: 1 },
  { unique: true, partialFilterExpression: { externalId: { $type: 'string' } } }
);

const DemoNetsuiteRecord = mongoose.model('DemoNetsuiteRecord', demoNetsuiteRecordSchema);
export default DemoNetsuiteRecord;
