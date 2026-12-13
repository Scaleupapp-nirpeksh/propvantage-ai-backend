// File: models/leadCaptureItemModel.js
// Everything that arrives through a lead source is written here, whatever
// happened to it, so the company can see what came in:
//   accepted   a new lead was made
//   duplicate  the person is already a lead (a note was added to that lead)
//   rejected   not added, with the reason in plain words
//   review     needs a person: could not be read, or no project / phone
//   test       a test (Google Ads "Send test data", "Send a test" button)
//   dismissed  a person looked at it and chose not to add it
//
// Items hold personal details (name, phone, email) and are deleted after a
// year (TTL on expiresAt).

import mongoose from 'mongoose';

export const ITEM_KINDS = ['website', 'google_ads', 'connector', 'portal_email', 'portal_push', 'file'];
export const ITEM_STATUSES = ['accepted', 'duplicate', 'rejected', 'review', 'test', 'dismissed'];
const KEEP_DAYS = 365;

const detailsSchema = new mongoose.Schema(
  {
    name: String,
    firstName: String,
    lastName: String,
    phone: String,
    email: String,
    projectText: String,
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project' },
    bhk: String,
    budgetText: String,
    budgetMin: Number,
    budgetMax: Number,
    timeline: String,
    city: String,
    message: String,
    listingId: String,
    // Where it came from
    campaign: String,
    campaignId: String,
    adGroup: String,
    adName: String,
    formName: String,
    formId: String,
    keyword: String,
    utmSource: String,
    utmMedium: String,
    utmCampaign: String,
    utmContent: String,
    utmTerm: String,
    page: String,
    platform: String,
    // Click and lead ids the ads use to recognise their own leads
    gclid: String,
    metaLeadId: String,
    extras: [{ _id: false, label: String, value: String }],
  },
  { _id: false }
);

const leadCaptureItemSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    source: { type: mongoose.Schema.Types.ObjectId, ref: 'LeadCaptureSource', default: null },
    kind: { type: String, enum: ITEM_KINDS, required: true },
    // Plain name of where it came from: Website, Google Ads, Facebook, 99acres…
    channel: { type: String, default: '' },
    status: { type: String, enum: ITEM_STATUSES, required: true },
    // A short code for the reason (spam, no_phone, no_project, …) and the words people see.
    reasonCode: { type: String, default: '' },
    reason: { type: String, default: '' },

    // Id the sender gave it (Google lead id, Meta lead id, email message id),
    // used to spot the same item arriving twice.
    externalId: { type: String, default: undefined },

    lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null },
    duplicateOf: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null },

    details: { type: detailsSchema, default: () => ({}) },

    // Inbound email only
    email: {
      from: String,
      subject: String,
      messageId: String,
    },
    // Gmail (or another mailbox) asking the company to confirm forwarding.
    forwardingConfirmation: {
      provider: String,
      code: String,
      link: String,
    },
    // What arrived, kept so a person can read it and make a lead by hand.
    raw: {
      type: new mongoose.Schema({ text: String, fields: mongoose.Schema.Types.Mixed }, { _id: false }),
      select: false,
    },

    // File uploads only
    upload: { fileName: String, row: Number },

    handledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    handledAt: { type: Date, default: null },

    expiresAt: { type: Date, default: () => new Date(Date.now() + KEEP_DAYS * 86400000) },
  },
  { timestamps: true }
);

leadCaptureItemSchema.index({ organization: 1, createdAt: -1 });
leadCaptureItemSchema.index({ organization: 1, status: 1, createdAt: -1 });
leadCaptureItemSchema.index(
  { organization: 1, kind: 1, externalId: 1 },
  { partialFilterExpression: { externalId: { $type: 'string' } } }
);
leadCaptureItemSchema.index(
  { organization: 1, 'details.gclid': 1 },
  { partialFilterExpression: { 'details.gclid': { $type: 'string' } } }
);
leadCaptureItemSchema.index({ organization: 1, channel: 1, createdAt: -1 });
leadCaptureItemSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const LeadCaptureItem = mongoose.model('LeadCaptureItem', leadCaptureItemSchema);
export default LeadCaptureItem;
