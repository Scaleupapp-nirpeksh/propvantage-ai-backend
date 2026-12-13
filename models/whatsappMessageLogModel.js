// File: models/whatsappMessageLogModel.js
// Description: One WhatsApp message a person PREPARED (click-to-chat). We can
//   never know it was actually sent — the person presses Send in WhatsApp — so
//   this is a record of "prepared by <name>", with the message used.

import mongoose from 'mongoose';

const whatsappMessageLogSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    preparedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    preparedByName: { type: String, trim: true, default: '' },
    contextType: { type: String, required: true },
    contextId: { type: mongoose.Schema.Types.ObjectId, required: true },
    templateKey: { type: String, trim: true, default: '' },
    templateTitle: { type: String, trim: true, default: '' },
    language: { type: String, enum: ['en', 'hi'], default: 'en' },
    method: { type: String, enum: ['link', 'pdf', 'text'], default: 'text' },
    bulk: { type: Boolean, default: false },
    text: { type: String, default: '', maxlength: 4000 },
    recipientName: { type: String, trim: true, default: '' },
    recipientKind: { type: String, trim: true, default: '' },
    phoneLast4: { type: String, trim: true, default: '' },
    // Records the message is about (for activity lists).
    lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null, index: true },
    sale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', default: null, index: true },
    installment: { type: mongoose.Schema.Types.ObjectId, ref: 'Installment', default: null },
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentTransaction', default: null },
    invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', default: null },
    channelPartner: { type: mongoose.Schema.Types.ObjectId, ref: 'ChannelPartner', default: null, index: true },
    commissionInvoice: { type: mongoose.Schema.Types.ObjectId, ref: 'CommissionInvoice', default: null, index: true },
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
    shareLink: { type: mongoose.Schema.Types.ObjectId, ref: 'ShareLink', default: null },
    // The lead-timeline entry written for this message (buyer messages only).
    interaction: { type: mongoose.Schema.Types.ObjectId, ref: 'Interaction', default: null },
  },
  { timestamps: true }
);

whatsappMessageLogSchema.index({ organization: 1, contextType: 1, contextId: 1, createdAt: -1 });
whatsappMessageLogSchema.index({ organization: 1, installment: 1, createdAt: -1 });

const WhatsAppMessageLog = mongoose.model('WhatsAppMessageLog', whatsappMessageLogSchema);
export default WhatsAppMessageLog;
