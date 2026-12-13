// File: data/backfillCalendarPermission.js
// One-time: grant calendar:feed ("my calendar link") to every existing
// developer-side role, so people in organisations created before the calendar
// link existed can use it too. New organisations get it from data/defaultRoles.js.
//
// Channel-partner roles are left alone: their permissions live in a separate
// namespace (config/permissions.js → CP_PERMISSIONS) and the calendar link is a
// developer-side feature.
//
// Run once on the server:  node data/backfillCalendarPermission.js
// Safe to run again: $addToSet never adds the permission twice.
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import connectDB from '../config/db.js';
import Role from '../models/roleModel.js';
import Organization from '../models/organizationModel.js';

dotenv.config();

const run = async () => {
  try {
    await connectDB();
    const cpOrgIds = await Organization.find({ type: 'channel_partner' }).distinct('_id');
    const res = await Role.updateMany(
      { organization: { $nin: cpOrgIds } },
      { $addToSet: { permissions: 'calendar:feed' } }
    );
    console.log(`Granted calendar:feed to ${res.modifiedCount} role(s).`);
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
