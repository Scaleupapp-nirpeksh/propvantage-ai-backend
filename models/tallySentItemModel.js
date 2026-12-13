// File: models/tallySentItemModel.js
// The log of what has gone to Tally: one row per PropVantage item (a buyer, a
// channel partner, an invoice, a payment, a commission or a commission
// payment). The next file includes only items that are new or have changed
// since; this is also where "sent to Tally on <date>" is read from.

import mongoose from 'mongoose';

export const TALLY_KINDS = ['buyer', 'partner', 'sale', 'receipt', 'commission', 'commission_payment'];

const tallySentItemSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    kind: { type: String, enum: TALLY_KINDS, required: true },
    key: { type: String, required: true }, // the PropVantage record id (or record id + payment number)
    fingerprint: { type: String, required: true },
    // For buyers and partners: the ledger name used in Tally. Kept for good so
    // later entries always use the same ledger, even if the name changes here.
    ledgerName: { type: String, default: '' },
    label: { type: String, default: '' },
    date: { type: String, default: null }, // YYYYMMDD of the entry
    amountPaise: { type: Number, default: null },
    projectId: { type: String, default: null },
    firstSentAt: { type: Date, required: true },
    lastSentAt: { type: Date, required: true },
    lastExport: { type: mongoose.Schema.Types.ObjectId, ref: 'TallyExport', required: true },
    timesSent: { type: Number, default: 1 },
    // What it was before the last file, so "Send these again" can put it back.
    previous: {
      type: new mongoose.Schema(
        { fingerprint: String, lastSentAt: Date, lastExport: mongoose.Schema.Types.ObjectId, timesSent: Number },
        { _id: false }
      ),
      default: null,
    },
    // Sent, and later cancelled / bounced in PropVantage: Tally must be fixed by hand.
    removal: {
      type: new mongoose.Schema(
        {
          noticedAt: Date,
          reason: String,
          doneAt: Date,
          doneBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        },
        { _id: false }
      ),
      default: null,
    },
  },
  { timestamps: true }
);

tallySentItemSchema.index({ organization: 1, kind: 1, key: 1 }, { unique: true });
tallySentItemSchema.index({ organization: 1, lastExport: 1 });
tallySentItemSchema.index({ organization: 1, kind: 1, ledgerName: 1 });

const TallySentItem = mongoose.model('TallySentItem', tallySentItemSchema);
export default TallySentItem;
