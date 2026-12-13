// File: models/leadCaptureSourceModel.js
// One "lead source" per organisation and kind: the private web address (or
// inbound email address) that brings leads in from a website form, Google Ads
// lead forms, lead tools such as Zapier (Facebook / Instagram lead ads), and
// property portals.
//
// The private part of the address (the token) is stored twice:
//   tokenHash  SHA-256, used to find the source when something arrives
//   tokenEnc   AES-256-GCM (utils/encryption.js), so the settings screen can
//              show the full address again. select:false.
// "Make a new address" replaces both; the old address stops working at once.

import mongoose from 'mongoose';

export const SOURCE_KINDS = ['website', 'google_ads', 'connector', 'portal_email', 'portal_push'];

const assignmentSchema = new mongoose.Schema(
  {
    // one:   every new lead goes to the first person in `users`
    // turns: new leads are shared in turn among `users`
    mode: { type: String, enum: ['one', 'turns'], default: 'one' },
    users: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    nextIndex: { type: Number, default: 0 },
  },
  { _id: false }
);

const leadCaptureSourceSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    kind: { type: String, enum: SOURCE_KINDS, required: true },
    enabled: { type: Boolean, default: true },

    tokenHash: { type: String, required: true, unique: true },
    tokenEnc: { type: String, select: false },
    tokenCreatedAt: { type: Date, default: Date.now },

    defaultProject: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
    assignment: { type: assignmentSchema, default: () => ({}) },

    // Website form only. When set, a browser may send leads only from these sites.
    allowedSites: { type: [String], default: [] },
    // Website form only. Where the visitor is taken after sending the form.
    thankYouUrl: { type: String, trim: true, default: '' },

    // Google Ads lead forms only. The key typed into Google Ads next to the
    // address; Google sends it with every lead. Encrypted, select:false.
    googleKeyEnc: { type: String, select: false },
    googleKeyHint: { type: String, default: '' },

    lastReceivedAt: { type: Date, default: null },
    receivedCount: { type: Number, default: 0 },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

leadCaptureSourceSchema.index({ organization: 1, kind: 1 }, { unique: true });

const LeadCaptureSource = mongoose.model('LeadCaptureSource', leadCaptureSourceSchema);
export default LeadCaptureSource;
