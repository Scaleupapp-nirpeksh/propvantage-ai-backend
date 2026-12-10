// File: models/accountingCustomerLinkModel.js
// "This customer in the accounting system is this buyer in PropVantage."
// Written when a person matches an unknown customer by hand, so the choice is
// remembered for every later payment from the same customer.

import mongoose from 'mongoose';

const accountingCustomerLinkSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    connection: { type: mongoose.Schema.Types.ObjectId, ref: 'AccountingConnection', required: true },
    remoteCustomerId: { type: String, required: true },
    lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', required: true },
    linkedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

accountingCustomerLinkSchema.index({ connection: 1, remoteCustomerId: 1 }, { unique: true });

const AccountingCustomerLink = mongoose.model('AccountingCustomerLink', accountingCustomerLinkSchema);
export default AccountingCustomerLink;
