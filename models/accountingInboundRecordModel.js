// File: models/accountingInboundRecordModel.js
// Something found in the accounting system that PropVantage did not send
// (today: a customer payment recorded there by the accounts team).
//
// It is stored here FIRST, exactly as found, and only then considered for
// PropVantage's own records. Nothing that arrives touches a payment plan until
// it has been matched to a buyer and either approved by a person or, if the
// organization chose automatic adding, found to be unambiguous.

import mongoose from 'mongoose';

export const INBOUND_STATES = [
  'needs_matching', // we cannot tell which buyer / which plan: a person chooses
  'needs_review',   // matched; waiting for a person to add it (or it looks like a duplicate)
  'posted',         // added to PropVantage as a receipt
  'changed',        // added earlier, then edited / voided / deleted in the accounting system
  'ignored',        // a person said: do not bring this in
  'failed',         // adding it failed; will say why
];

const accountingInboundRecordSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    connection: { type: mongoose.Schema.Types.ObjectId, ref: 'AccountingConnection', required: true },
    provider: { type: String, required: true },
    kind: { type: String, enum: ['payment'], required: true },

    // As found in the accounting system.
    remoteId: { type: String, required: true },
    remoteNumber: { type: String, default: '' },
    remoteModified: { type: String, default: '' },
    // true once the record has been read again in a LATER look and its
    // "last changed" time had not moved. Until then it is always re-read, so an
    // edit made in the same second as our first look cannot slip through.
    remoteConfirmed: { type: Boolean, default: false },
    remoteCustomerId: { type: String, default: '' },
    remoteCustomerName: { type: String, default: '' },
    amount: { type: Number, required: true },
    recordDate: { type: Date, default: null },
    memo: { type: String, default: '' },
    voided: { type: Boolean, default: false },

    state: { type: String, enum: INBOUND_STATES, required: true },
    // Plain-language explanation of the state, shown as-is.
    reason: { type: String, default: '' },
    // What it needs from a person, as a code the screen can act on.
    needs: { type: String, enum: ['buyer', 'plan', 'confirm_duplicate', 'confirm_overpayment', 'approve', null], default: null },

    lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null },
    paymentPlan: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentPlan', default: null },
    possibleDuplicateOf: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentTransaction', default: null },

    // Once added.
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentTransaction', default: null },
    postedAmount: { type: Number, default: null },
    postedDate: { type: Date, default: null },
    postedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    postedAt: { type: Date, default: null },
    postedAutomatically: { type: Boolean, default: false },

    handledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    handledAt: { type: Date, default: null },

    attempts: { type: Number, default: 0 },
    // Short claim so two people (or a person and the scheduler) cannot add the same payment at once.
    claimUntil: { type: Date, default: null },
  },
  { timestamps: true }
);

accountingInboundRecordSchema.index({ connection: 1, kind: 1, remoteId: 1 }, { unique: true });
accountingInboundRecordSchema.index({ organization: 1, connection: 1, state: 1, recordDate: -1 });

const AccountingInboundRecord = mongoose.model('AccountingInboundRecord', accountingInboundRecordSchema);
export default AccountingInboundRecord;
