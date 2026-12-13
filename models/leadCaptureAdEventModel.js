// File: models/leadCaptureAdEventModel.js
// One row per (lead, stage) told to Meta's Conversions API, so each stage is
// sent once, failures are retried, and the company sees a log of what was sent.

import mongoose from 'mongoose';

export const AD_EVENT_STATUSES = ['waiting', 'sent', 'failed', 'given_up'];

const leadCaptureAdEventSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    platform: { type: String, enum: ['meta'], default: 'meta' },
    lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', required: true },
    item: { type: mongoose.Schema.Types.ObjectId, ref: 'LeadCaptureItem', default: null },
    stage: { type: String, required: true },
    eventName: { type: String, required: true },
    eventTime: { type: Date, required: true },
    status: { type: String, enum: AD_EVENT_STATUSES, default: 'waiting' },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    lastError: { type: String, default: '' },
    sentAt: { type: Date, default: null },
    traceId: { type: String, default: '' },
  },
  { timestamps: true }
);

leadCaptureAdEventSchema.index({ organization: 1, platform: 1, lead: 1, stage: 1 }, { unique: true });
leadCaptureAdEventSchema.index({ organization: 1, createdAt: -1 });
leadCaptureAdEventSchema.index({ status: 1, nextAttemptAt: 1 });

const LeadCaptureAdEvent = mongoose.model('LeadCaptureAdEvent', leadCaptureAdEventSchema);
export default LeadCaptureAdEvent;
