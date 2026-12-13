// File: models/bankPayerLinkModel.js
// "Money from 'R K SHARMA' is Rajesh Sharma's": learnt each time a person
// records a bank statement line, and used as a clue on the next statement.

import mongoose from 'mongoose';

const bankPayerLinkSchema = new mongoose.Schema({
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
  payerKey: { type: String, required: true, maxlength: 80 },
  lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', required: true },
  linkedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

bankPayerLinkSchema.index({ organization: 1, payerKey: 1 }, { unique: true });

const BankPayerLink = mongoose.model('BankPayerLink', bankPayerLinkSchema);
export default BankPayerLink;
