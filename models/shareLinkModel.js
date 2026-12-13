// File: models/shareLinkModel.js
// Description: A public link to ONE document (cost sheet, payment schedule,
//   receipt, invoice or a project file such as the brochure), sent to a buyer
//   in a WhatsApp message. Opened without signing in, guarded by a random
//   address (32 bytes). Only a hash of the address is used to find the link;
//   the address itself is kept encrypted so staff can copy it again. It stops
//   working when it expires or is switched off, and a new address can be made
//   (the old one stops working).

import mongoose from 'mongoose';

export const SHARE_LINK_KINDS = ['cost_sheet', 'payment_schedule', 'receipt', 'invoice', 'brochure'];

const openEventSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    // view = the page was opened, download = the file was fetched,
    // refused = someone tried an expired / switched-off link.
    action: { type: String, enum: ['view', 'download', 'refused'], required: true },
    reason: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

const shareLinkSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    kind: { type: String, enum: SHARE_LINK_KINDS, required: true },
    // The one document this link shows.
    sale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', default: null },
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentTransaction', default: null },
    invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', default: null },
    file: { type: mongoose.Schema.Types.ObjectId, ref: 'File', default: null },
    // Where it shows on timelines.
    lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null, index: true },
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
    label: { type: String, trim: true, default: '' },

    tokenHash: { type: String, required: true, unique: true },
    tokenEnc: { type: String, required: true },
    tokenEnd: { type: String, default: '' }, // last 4 characters, to tell links apart

    expiresAt: { type: Date, required: true },
    active: { type: Boolean, default: true },
    switchedOffAt: { type: Date, default: null },
    switchedOffBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    renewedAt: { type: Date, default: null },

    openCount: { type: Number, default: 0 },
    downloadCount: { type: Number, default: 0 },
    refusedCount: { type: Number, default: 0 },
    firstOpenedAt: { type: Date, default: null },
    lastOpenedAt: { type: Date, default: null },
    events: { type: [openEventSchema], default: [] }, // newest last, capped at 100
    // The lead-timeline entry that says "Opened the cost sheet link, N times".
    timelineInteraction: { type: mongoose.Schema.Types.ObjectId, ref: 'Interaction', default: null },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

shareLinkSchema.index({ organization: 1, kind: 1, sale: 1, transaction: 1, invoice: 1, file: 1, active: 1 });

const ShareLink = mongoose.model('ShareLink', shareLinkSchema);
export default ShareLink;
