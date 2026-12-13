// File: models/bankStatementModel.js
// One uploaded bank statement and what came of it. The file itself is never
// kept: only its name, a fingerprint of its bytes (to spot the same file
// uploaded again) and, of the account number, the last 4 digits.

import mongoose from 'mongoose';

const bucket = { count: { type: Number, default: 0 }, total: { type: Number, default: 0 } };

const bankStatementSchema = new mongoose.Schema({
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  fileName: { type: String, trim: true, maxlength: 200, required: true },
  fileHash: { type: String, required: true },
  fileSize: { type: Number },
  format: { type: String, enum: ['csv', 'xls', 'xlsx'] },
  bankCode: { type: String, trim: true },
  bankName: { type: String, trim: true },
  // Never more than the last 4 digits.
  accountLast4: {
    type: String,
    default: null,
    validate: { validator: (v) => v === null || v === undefined || /^\d{4}$/.test(v), message: 'Only the last 4 digits of an account number may be kept.' },
  },
  layout: { type: String, trim: true },
  project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
  projectName: { type: String, trim: true, default: null },
  periodFrom: { type: Date },
  periodTo: { type: Date },
  rows: { type: Number, default: 0 },
  debitsSkipped: { type: Number, default: 0 },
  // Snapshot for the history list; the review screen recounts from the lines.
  summary: {
    credits: bucket,
    matched: bucket,
    recorded: bucket,
    alreadyRecorded: bucket,
    notBuyer: bucket,
    leftOver: bucket,
    sure: bucket,
    likely: bucket,
    possible: bucket,
    noMatch: bucket,
  },
}, { timestamps: true });

bankStatementSchema.index({ organization: 1, fileHash: 1 });
bankStatementSchema.index({ organization: 1, createdAt: -1 });

const BankStatement = mongoose.model('BankStatement', bankStatementSchema);
export default BankStatement;
