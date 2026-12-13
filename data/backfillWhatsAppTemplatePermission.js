// File: data/backfillWhatsAppTemplatePermission.js
// One-time: grant messages:manage_templates (edit the company's WhatsApp
//   message texts and share-link settings) to existing Business Head /
//   Sales Head / Marketing Head role documents, which predate the permission.
//   The Organization Owner bypasses permission checks and needs nothing.
//   Run once after deploying:  node data/backfillWhatsAppTemplatePermission.js
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import connectDB from '../config/db.js';
import Role from '../models/roleModel.js';

dotenv.config();

const run = async () => {
  try {
    await connectDB();
    const res = await Role.updateMany(
      { isDefault: true, slug: { $in: ['business-head', 'sales-head', 'marketing-head'] } },
      { $addToSet: { permissions: 'messages:manage_templates' } }
    );
    console.log(`Granted messages:manage_templates to ${res.modifiedCount} role(s).`);
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
