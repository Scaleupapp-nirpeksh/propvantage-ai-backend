// File: models/tallySettingsModel.js
// One per organization: how PropVantage's figures are named in the company's
// Tally (ledger and voucher type names), and what to send. Saved once,
// reused for every file. See services/tally/tallyEntries.js for the shape.

import mongoose from 'mongoose';

const tallySettingsSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    mapping: { type: mongoose.Schema.Types.Mixed, default: {} },
    savedAt: { type: Date, default: null },
    savedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // So two people pressing "Make the file" at the same moment never mark the same entries twice.
    exportLockUntil: { type: Date, default: null },
  },
  { timestamps: true }
);

const TallySettings = mongoose.model('TallySettings', tallySettingsSchema);
export default TallySettings;
