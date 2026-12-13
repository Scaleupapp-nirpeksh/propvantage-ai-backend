// File: models/calendarFeedModel.js
// Description: One private calendar link per person ("my PropVantage diary in
// my own calendar"), with what they chose to include.
//
// The link carries a random secret. Only its SHA-256 is used to look it up; the
// secret itself is kept AES-256-GCM encrypted (utils/encryption.js, select:false)
// so its owner can see and copy the link again. Making a new link retires the old
// one: a retired link gets an empty calendar, which clears the old events from
// any calendar that still reads it.

import mongoose from 'mongoose';

export const RECENT_FETCH_LIMIT = 20;
export const RETIRED_LINK_LIMIT = 5;

const fetchSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    // served       — the calendar was sent
    // old_link     — a link that was replaced was used (sent an empty calendar)
    // stopped      — the person stopped their link (sent an empty calendar)
    // not_allowed  — the person may no longer use it (left, or permission taken away)
    result: { type: String, enum: ['served', 'old_link', 'stopped', 'not_allowed'], required: true },
    client: { type: String, default: '' }, // e.g. "Google Calendar", "iPhone or Mac Calendar"
    events: { type: Number, default: 0 },
  },
  { _id: false }
);

const calendarFeedSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },

    // The current link. Empty when the person has no link (never made, or stopped).
    tokenHash: { type: String, default: null },
    tokenEncrypted: { type: String, default: null, select: false },
    tokenHint: { type: String, default: '' }, // last 4 characters, to tell links apart
    linkCreatedAt: { type: Date, default: null },

    // Links that were replaced or stopped (newest first, a few kept).
    retiredLinks: [
      {
        _id: false,
        hash: { type: String, required: true },
        hint: { type: String, default: '' },
        retiredAt: { type: Date, default: Date.now },
        reason: { type: String, enum: ['replaced', 'stopped'], default: 'replaced' },
      },
    ],

    include: {
      siteVisits: { type: Boolean, default: true },
      followUps: { type: Boolean, default: true },
      tasks: { type: Boolean, default: true },
      milestones: { type: Boolean, default: true },
      payments: { type: Boolean, default: true },
    },
    // 'mine'     — payment dues on bookings this person made
    // 'projects' — every booking in their projects (needs payments:verify)
    paymentScope: { type: String, enum: ['mine', 'projects'], default: 'mine' },
    reminderMinutes: { type: Number, default: 30 },

    lastFetchedAt: { type: Date, default: null },
    fetchCount: { type: Number, default: 0 },
    lastClient: { type: String, default: '' },
    recentFetches: { type: [fetchSchema], default: [] },
  },
  { timestamps: true }
);

calendarFeedSchema.index(
  { tokenHash: 1 },
  { unique: true, partialFilterExpression: { tokenHash: { $type: 'string' } } }
);
calendarFeedSchema.index({ 'retiredLinks.hash': 1 });

const CalendarFeed = mongoose.models.CalendarFeed || mongoose.model('CalendarFeed', calendarFeedSchema);

export default CalendarFeed;
