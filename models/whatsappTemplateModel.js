// File: models/whatsappTemplateModel.js
// Description: A company's own wording for one WhatsApp message in one language.
//   The starting texts live in code (services/whatsapp/defaultTemplates.js); a
//   row here exists only when the company changed a built-in text, switched a
//   Hindi version off, or added a message of its own (key `custom_<hex>`).

import mongoose from 'mongoose';

const whatsappTemplateSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    key: { type: String, required: true, trim: true, maxlength: 64 },
    language: { type: String, enum: ['en', 'hi'], required: true },
    // Empty body = "use the starting text" (a row may exist only to switch Hindi off).
    body: { type: String, default: '', maxlength: 1500 },
    enabled: { type: Boolean, default: true },
    // Own messages only.
    isCustom: { type: Boolean, default: false },
    title: { type: String, trim: true, maxlength: 80, default: '' },
    contexts: { type: [String], default: [] },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

whatsappTemplateSchema.index({ organization: 1, key: 1, language: 1 }, { unique: true });

const WhatsAppTemplate = mongoose.model('WhatsAppTemplate', whatsappTemplateSchema);
export default WhatsAppTemplate;
