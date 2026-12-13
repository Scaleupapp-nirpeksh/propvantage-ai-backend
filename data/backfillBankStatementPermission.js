// File: data/backfillBankStatementPermission.js
// One-time: grant payments:bank_statement ("Match a bank statement") to the
// existing Finance Head, Finance Manager and Business Head role documents of
// every organization (they predate the permission). New organizations get it
// from data/defaultRoles.js. The owner role needs nothing: it passes every check.
// Usage: node data/backfillBankStatementPermission.js
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import connectDB from '../config/db.js';
import Role from '../models/roleModel.js';

dotenv.config();

const ROLES = [
  { slug: 'finance-head', name: 'Finance Head' },
  { slug: 'finance-manager', name: 'Finance Manager' },
  { slug: 'business-head', name: 'Business Head' },
];

const run = async () => {
  try {
    await connectDB();
    const res = await Role.updateMany(
      { $or: [{ slug: { $in: ROLES.map((r) => r.slug) } }, { name: { $in: ROLES.map((r) => r.name) } }] },
      { $addToSet: { permissions: 'payments:bank_statement' } }
    );
    console.log(`Granted payments:bank_statement to ${res.modifiedCount} role(s).`);
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
