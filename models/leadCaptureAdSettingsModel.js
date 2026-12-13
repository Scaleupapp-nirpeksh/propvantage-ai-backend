// File: models/leadCaptureAdSettingsModel.js
// "Tell the ads what became a booking" — one record per organisation.
//
// Google: a private link to a file of conversions that Google Ads fetches on a
//   schedule (offline conversion import). Off until the company switches it on.
// Meta: the company's own dataset (pixel) id and access key from Meta Events
//   Manager. The key is AES-256-GCM encrypted, select:false, never returned and
//   never logged; the screen shows its last four characters only. Nothing is
//   sent to Meta until the company switches it on.

import mongoose from 'mongoose';

// The lead stages the ads can be told about, and the lead status each one means.
export const AD_STAGES = {
  qualified: 'Qualified',
  site_visit: 'Site Visit Completed',
  booked: 'Booked',
};
export const AD_STAGE_KEYS = Object.keys(AD_STAGES);

export const DEFAULT_GOOGLE_NAMES = {
  qualified: 'PropVantage - Qualified lead',
  site_visit: 'PropVantage - Site visit done',
  booked: 'PropVantage - Booking',
};
export const DEFAULT_META_EVENTS = {
  qualified: 'Qualified',
  site_visit: 'Site Visit Completed',
  booked: 'Booked',
};

const googleStage = new mongoose.Schema(
  {
    on: { type: Boolean, default: true },
    name: { type: String, trim: true, default: '' },
    value: { type: Number, default: null, min: 0 },
    // Booked only: use the booking's sale price when there is one.
    useBookingValue: { type: Boolean, default: false },
  },
  { _id: false }
);

const metaStage = new mongoose.Schema(
  {
    on: { type: Boolean, default: true },
    eventName: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

const leadCaptureAdSettingsSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },

    google: {
      enabled: { type: Boolean, default: false },
      enabledAt: { type: Date, default: null },
      fileTokenHash: { type: String, default: undefined },
      fileTokenEnc: { type: String, select: false },
      currency: { type: String, default: 'INR' },
      stages: {
        qualified: { type: googleStage, default: () => ({ name: DEFAULT_GOOGLE_NAMES.qualified }) },
        site_visit: { type: googleStage, default: () => ({ name: DEFAULT_GOOGLE_NAMES.site_visit }) },
        booked: { type: googleStage, default: () => ({ name: DEFAULT_GOOGLE_NAMES.booked }) },
      },
      lastFetchedAt: { type: Date, default: null },
      lastFetchRows: { type: Number, default: 0 },
    },

    meta: {
      enabled: { type: Boolean, default: false },
      enabledAt: { type: Date, default: null },
      datasetId: { type: String, trim: true, default: '' },
      accessTokenEnc: { type: String, select: false },
      keyHint: { type: String, default: '' },
      testEventCode: { type: String, trim: true, default: '' },
      stages: {
        qualified: { type: metaStage, default: () => ({ eventName: DEFAULT_META_EVENTS.qualified }) },
        site_visit: { type: metaStage, default: () => ({ eventName: DEFAULT_META_EVENTS.site_visit }) },
        booked: { type: metaStage, default: () => ({ eventName: DEFAULT_META_EVENTS.booked }) },
      },
      lastSentAt: { type: Date, default: null },
      lastError: { type: String, default: '' },
      lastErrorAt: { type: Date, default: null },
      lastTest: {
        at: Date,
        ok: Boolean,
        message: String,
      },
    },

    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

leadCaptureAdSettingsSchema.index(
  { 'google.fileTokenHash': 1 },
  { unique: true, partialFilterExpression: { 'google.fileTokenHash': { $type: 'string' } } }
);

const LeadCaptureAdSettings = mongoose.model('LeadCaptureAdSettings', leadCaptureAdSettingsSchema);
export default LeadCaptureAdSettings;
