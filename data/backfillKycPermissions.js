// File: data/backfillKycPermissions.js
// One-time: give the identity-check permission to the built-in roles of
// organisations that existed before it. New organisations get it from
// data/defaultRoles.js. Owners (and CP Owners) need nothing: owner roles pass
// every permission check. Run once with: node data/backfillKycPermissions.js
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import connectDB from '../config/db.js';
import Role from '../models/roleModel.js';

dotenv.config();

const run = async () => {
  try {
    await connectDB();
    const dev = await Role.updateMany(
      { slug: { $in: ['business-head', 'sales-head', 'sales-manager', 'finance-head', 'finance-manager'] }, isDefault: true },
      { $addToSet: { permissions: 'kyc:check' } }
    );
    const cp = await Role.updateMany({ slug: 'cp-owner' }, { $addToSet: { permissions: 'cp_kyc:check' } });
    console.log(`kyc:check backfill — ${dev.modifiedCount} developer role(s), ${cp.modifiedCount} CP Owner role(s) updated.`);
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
