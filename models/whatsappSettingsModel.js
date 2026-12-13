// File: models/whatsappSettingsModel.js
// Description: Per-company WhatsApp settings: how long share links keep
//   working, the default language, and an exact site location link per project
//   (used for {location_link} in site visit messages).

import mongoose from 'mongoose';

export const DEFAULT_LINK_VALIDITY_DAYS = 30;

const whatsappSettingsSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    linkValidityDays: { type: Number, default: DEFAULT_LINK_VALIDITY_DAYS, min: 1, max: 365 },
    defaultLanguage: { type: String, enum: ['en', 'hi'], default: 'en' },
    projectLocations: [
      {
        _id: false,
        project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
        link: { type: String, trim: true, maxlength: 500 },
      },
    ],
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

const WhatsAppSettings = mongoose.model('WhatsAppSettings', whatsappSettingsSchema);
export default WhatsAppSettings;
