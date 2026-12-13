// File: data/backfillLeadSourcesPermissions.js
// One-time: give the lead sources permissions to existing default roles (new
// companies get them from data/defaultRoles.js). Owners always have access.
//   Business Head, Project Director, Sales Head, Marketing Head → view + manage
//   Sales Manager                                               → view
// Run on the server: node data/backfillLeadSourcesPermissions.js
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import connectDB from '../config/db.js';
import Role from '../models/roleModel.js';

dotenv.config();

const run = async () => {
  try {
    await connectDB();
    const both = await Role.updateMany(
      { name: { $in: ['Business Head', 'Project Director', 'Sales Head', 'Marketing Head'] } },
      { $addToSet: { permissions: { $each: ['lead_sources:view', 'lead_sources:manage'] } } }
    );
    const view = await Role.updateMany(
      { name: 'Sales Manager' },
      { $addToSet: { permissions: 'lead_sources:view' } }
    );
    console.log(`Lead sources: ${both.modifiedCount} role(s) can now set up sources, ${view.modifiedCount} can see them.`);
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
