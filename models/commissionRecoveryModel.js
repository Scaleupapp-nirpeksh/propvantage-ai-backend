// File: models/commissionRecoveryModel.js
// Description: Commission "to recover" — commission already paid to a channel
//   partner on a booking that was later cancelled, or that the channel partner
//   was later removed from. One entry per commission
//   record. Shown to the developer and to the channel partner. There is no
//   automatic set-off against future payments: the developer marks the entry
//   recovered (amount, date, reference) or written off (reason).

import mongoose from 'mongoose';
import { PAYMENT_METHODS } from '../utils/commissionMoney.js';
import { RECOVERY_STATUSES, RECOVERY_CAUSES } from '../utils/commissionRecovery.js';

const recoveryLineSchema = new mongoose.Schema(
  {
    amount: { type: Number, required: true, min: 0 },
    recoveredOn: { type: Date, required: true },
    method: { type: String, enum: PAYMENT_METHODS, required: true },
    reference: { type: String, trim: true, required: true },
    note: { type: String, trim: true, default: '' },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    recordedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const historyEntrySchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    action: { type: String },
    note: { type: String, default: '' },
  },
  { _id: false }
);

const commissionRecoverySchema = new mongoose.Schema(
  {
    // The developer organisation that paid the commission.
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    // The developer's record of the channel partner firm.
    channelPartner: { type: mongoose.Schema.Types.ObjectId, ref: 'ChannelPartner', required: true, index: true },
    // The channel partner's own organisation (null for a firm not on the platform).
    cpOrg: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
    sale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', required: true, index: true },
    commissionRecord: { type: mongoose.Schema.Types.ObjectId, ref: 'CommissionRecord', required: true },
    // The channel partner's client record, when the booking came from one.
    prospect: { type: mongoose.Schema.Types.ObjectId, ref: 'Prospect', default: null },

    amount: { type: Number, required: true, min: 0 },
    amountRecovered: { type: Number, default: 0, min: 0 },
    currency: { type: String, default: 'INR', trim: true, uppercase: true },
    // Why: the booking was cancelled, or the channel partner was removed from it.
    cause: { type: String, enum: RECOVERY_CAUSES, default: 'booking_cancelled' },
    reason: { type: String, trim: true, default: '' },
    // Null when the channel partner was removed and the booking still stands.
    bookingCancelledAt: { type: Date, default: Date.now },

    status: { type: String, enum: RECOVERY_STATUSES, default: 'to_recover', index: true },
    recoveries: { type: [recoveryLineSchema], default: [] },
    writeOff: {
      reason: { type: String, trim: true, default: '' },
      amount: { type: Number, default: null },
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      at: { type: Date, default: null },
    },
    closedAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    history: { type: [historyEntrySchema], default: [] },
  },
  { timestamps: true }
);

// One entry per commission record — cancelling the same booking twice (direct
// and through an approval) must not create two.
commissionRecoverySchema.index({ commissionRecord: 1 }, { unique: true });
commissionRecoverySchema.index({ organization: 1, status: 1, createdAt: -1 });
commissionRecoverySchema.index({ cpOrg: 1, status: 1, createdAt: -1 });

const CommissionRecovery = mongoose.model('CommissionRecovery', commissionRecoverySchema);
export default CommissionRecovery;
