// File: models/commissionInvoiceCounterModel.js
// Description: Running number for commission invoices, one per developer
//   organisation and financial year. Increased in a single database step so
//   two invoices sent at the same moment never get the same number.

import mongoose from 'mongoose';

const commissionInvoiceCounterSchema = new mongoose.Schema(
  {
    developerOrg: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    financialYear: { type: String, required: true, trim: true }, // 'YYYY-YY'
    seq: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

commissionInvoiceCounterSchema.index({ developerOrg: 1, financialYear: 1 }, { unique: true });

const CommissionInvoiceCounter = mongoose.model('CommissionInvoiceCounter', commissionInvoiceCounterSchema);
export default CommissionInvoiceCounter;
