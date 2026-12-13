// File: data/backfillEsignPermissions.js
// One-time: grant esign:send ("Sign documents") to existing default roles that
// predate it. Owners (builder and channel partner) already pass every check.
//   Business Head, Sales Head, Sales Manager, Finance Head, Finance Manager → esign:send
//   CP Owner → esign:send (so the role list shows it; owners pass anyway)
// esign:manage_provider stays with the owner only.
//
// Run once:  node data/backfillEsignPermissions.js
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import connectDB from '../config/db.js';
import Role from '../models/roleModel.js';

dotenv.config();

const run = async () => {
  try {
    await connectDB();
    const res = await Role.updateMany(
      { isDefault: true, slug: { $in: ['business-head', 'sales-head', 'sales-manager', 'finance-head', 'finance-manager', 'cp-owner'] } },
      { $addToSet: { permissions: 'esign:send' } }
    );
    console.log(`Granted esign:send to ${res.modifiedCount} role(s).`);
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
