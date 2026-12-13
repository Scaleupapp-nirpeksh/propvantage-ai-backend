// File: data/backfillTallyPermission.js
// One-time: grant accounting:tally ("Tally files": make Tally files, compare
// with Tally, set Tally names) to the existing Finance Head, Finance Manager
// and Business Head role documents of every organization (they predate the
// permission). New organizations get it from data/defaultRoles.js. The owner
// role needs nothing: it passes every check.
//
// DRY RUN BY DEFAULT — it only counts. To write:
//   node data/backfillTallyPermission.js --apply
// Safe to run again: $addToSet never adds the permission twice.
// data/backfillIntegrationPermissions.js does this and the other integration
// permissions in one go; the rule for which roles get it lives there.
import mongoose from 'mongoose';
import { runFromCommandLine } from './backfillIntegrationPermissions.js';

runFromCommandLine({ only: ['tally'] }).catch(async (err) => {
  console.error('Backfill failed:', err.message);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
