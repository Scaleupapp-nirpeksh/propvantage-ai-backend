// File: models/bankStatementLayoutModel.js
// "Which column is which" as a person told us, remembered per company and bank
// so the next statement with the same column names is read without asking.

import mongoose from 'mongoose';

const col = { type: Number, default: null };

const bankStatementLayoutSchema = new mongoose.Schema({
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
  bankCode: { type: String, required: true, trim: true },
  signature: { type: String, required: true },          // the column names, as a comparable string
  headers: [{ type: String, maxlength: 120 }],
  columns: { date: col, valueDate: col, narration: col, reference: col, credit: col, debit: col, amount: col, type: col },
  label: { type: String, maxlength: 200 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

bankStatementLayoutSchema.index({ organization: 1, bankCode: 1, signature: 1 }, { unique: true });

const BankStatementLayout = mongoose.model('BankStatementLayout', bankStatementLayoutSchema);
export default BankStatementLayout;
