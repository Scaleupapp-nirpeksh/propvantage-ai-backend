// File: models/tallyExportModel.js
// One file made for Tally. It keeps the entries exactly as they were written,
// so the same file can be downloaded again later, byte for byte.

import mongoose from 'mongoose';

const tallyExportSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    createdByName: { type: String, default: '' },
    from: { type: String, required: true }, // YYYY-MM-DD, India
    to: { type: String, required: true },
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
    projectName: { type: String, default: '' },
    everything: { type: Boolean, default: false }, // "send everything again"
    settings: { type: mongoose.Schema.Types.Mixed, default: {} }, // the names used for this file

    masters: { type: [mongoose.Schema.Types.Mixed], default: [] },
    vouchers: { type: [mongoose.Schema.Types.Mixed], default: [] },
    heldBack: { type: [mongoose.Schema.Types.Mixed], default: [] },
    attention: { type: [mongoose.Schema.Types.Mixed], default: [] },
    counts: { type: mongoose.Schema.Types.Mixed, default: {} },

    status: { type: String, enum: ['made', 'taken_back'], default: 'made' },
    takenBackAt: { type: Date, default: null },
    takenBackBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    downloadedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

tallyExportSchema.index({ organization: 1, createdAt: -1 });

const TallyExport = mongoose.model('TallyExport', tallyExportSchema);
export default TallyExport;
