// File: models/accountingSyncRecordModel.js
// One row per PropVantage record sent (or attempted) to the accounting system.
// It is both the link to the remote record (so nothing is ever sent twice) and
// the sync log the finance team reads.

import mongoose from 'mongoose';

const accountingSyncRecordSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    provider: { type: String, required: true },
    // The connection this row belongs to. A new connection starts a clean log.
    connection: { type: mongoose.Schema.Types.ObjectId, ref: 'AccountingConnection', required: true },

    flow: { type: String, enum: ['customers', 'invoices', 'payments'], required: true },
    entityId: { type: mongoose.Schema.Types.ObjectId, required: true },

    // What a person recognises: "Asha Rao", "INV-2026-0042", "RCPT-0091".
    label: { type: String, default: '' },
    amount: { type: Number, default: null },
    recordDate: { type: Date, default: null },

    status: { type: String, enum: ['synced', 'failed'], required: true },
    // Our id in the remote system (idempotency key) and the id it assigned.
    externalId: { type: String, required: true },
    remoteId: { type: String, default: null },

    // Plain-language reason, shown as-is to the finance team.
    error: { type: String, default: null },
    // Technical detail for support (remote error code / raw message).
    errorDetail: { type: String, default: null },
    // true: will be tried again by the next run. false: needs a person to fix
    // something (a mapping, the record itself) and press Retry.
    retryable: { type: Boolean, default: false },
    // Sent, but something a person should look at (e.g. totals differ).
    warning: { type: String, default: null },

    // What the record looked like when it was sent ("amount|status"), so a later
    // change in PropVantage can be noticed.
    fingerprint: { type: String, default: null },
    // Set when the PropVantage record was changed or cancelled after sending.
    // The books are never altered automatically: a person is told what to fix.
    drift: { type: String, default: null },
    driftAcknowledgedAt: { type: Date, default: null },

    // Customers only: balance comparison with the accounting system.
    remoteBalance: { type: Number, default: null },
    expectedBalance: { type: Number, default: null },
    balanceCheckedAt: { type: Date, default: null },

    attempts: { type: Number, default: 0 },
    lastAttemptAt: Date,
    syncedAt: Date,
  },
  { timestamps: true }
);

accountingSyncRecordSchema.index({ connection: 1, flow: 1, entityId: 1 }, { unique: true });
accountingSyncRecordSchema.index({ organization: 1, connection: 1, status: 1, updatedAt: -1 });

const AccountingSyncRecord = mongoose.model('AccountingSyncRecord', accountingSyncRecordSchema);
export default AccountingSyncRecord;
