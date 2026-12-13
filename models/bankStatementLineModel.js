// File: models/bankStatementLineModel.js
// One money-in line of an uploaded bank statement, the booking it most likely
// belongs to, and what a person decided. Only credits are stored.

import mongoose from 'mongoose';

const allocationSchema = new mongoose.Schema({
  installment: { type: mongoose.Schema.Types.ObjectId, ref: 'Installment' },
  installmentNumber: Number,
  description: String,
  amount: Number,
}, { _id: false });

const matchSchema = new mongoose.Schema({
  sale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale' },
  paymentPlan: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentPlan' },
  lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead' },
  project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project' },
  buyerName: String,
  unit: String,
  projectName: String,
  score: Number,
  confidence: String,
  reasons: [String],
  warnings: [String],
  allocation: { type: [allocationSchema], default: undefined }, // absent = oldest unpaid instalments first
  outstanding: Number,
}, { _id: false });

export const LINE_STATES = ['to_review', 'recorded', 'already_recorded', 'not_buyer', 'failed'];
export const CONFIDENCES = ['sure', 'likely', 'possible', 'chosen', 'none'];

const bankStatementLineSchema = new mongoose.Schema({
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
  statement: { type: mongoose.Schema.Types.ObjectId, ref: 'BankStatement', required: true, index: true },
  rowNumber: Number,
  date: Date,
  valueDate: Date,
  amount: { type: Number, required: true, min: 0 },
  narration: { type: String, maxlength: 600 },   // long account numbers already cut to the last 4 digits
  reference: { type: String, maxlength: 64 },
  references: [String],
  cheques: [String],
  payerName: { type: String, maxlength: 80 },
  payerKey: { type: String, maxlength: 80 },
  // Same line in any statement of this organization → same fingerprint. The
  // receipt recorded from it is numbered from it, so it can never be recorded twice.
  fingerprint: { type: String, required: true },

  state: { type: String, enum: LINE_STATES, default: 'to_review' },
  confidence: { type: String, enum: CONFIDENCES, default: 'none' },
  message: { type: String, maxlength: 600 },
  match: { type: matchSchema, default: null },
  alternatives: { type: [matchSchema], default: [] },
  alreadyRecorded: {
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentTransaction' },
    transactionNumber: String,
    paymentDate: Date,
    amount: Number,
    buyerName: String,
    why: String,
  },

  transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentTransaction', default: null },
  transactionNumber: { type: String, default: null },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  recordedAt: { type: Date, default: null },

  note: { type: String, trim: true, maxlength: 300 },
  handledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  handledAt: { type: Date, default: null },

  claimUntil: { type: Date, default: null },
}, { timestamps: true });

bankStatementLineSchema.index({ organization: 1, fingerprint: 1 });
bankStatementLineSchema.index({ statement: 1, rowNumber: 1 });

const BankStatementLine = mongoose.model('BankStatementLine', bankStatementLineSchema);
export default BankStatementLine;
