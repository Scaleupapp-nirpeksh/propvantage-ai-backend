// File: scripts/fixCommissionInvoiceNumberIndex.js
// Description: One-off change to the commissioninvoices indexes.
//   Commission invoice numbers used to be unique across ALL developers, while
//   each developer numbers from 0001 every financial year — so two developers'
//   first invoices collided. Numbers are now unique per developer organisation.
//
//   What it does:
//     1. reports the indexes on the collection
//     2. checks no developer already has the same number twice
//     3. drops the old index on invoiceNumber alone
//     4. creates the unique index on (developerOrg, invoiceNumber)
//     5. starts each developer + financial-year counter at the highest number
//        already issued
//
//   DRY RUN BY DEFAULT — it only reports. To make the changes:
//     node scripts/fixCommissionInvoiceNumberIndex.js --apply
//   Uses MONGO_URI from the environment (.env). Safe to run more than once.

import 'dotenv/config';
import mongoose from 'mongoose';
import CommissionInvoice from '../models/commissionInvoiceModel.js';
import CommissionInvoiceCounter from '../models/commissionInvoiceCounterModel.js';
import { highestInvoiceSequence } from '../utils/commissionMoney.js';

const APPLY = process.argv.includes('--apply');
const NEW_INDEX_KEYS = { developerOrg: 1, invoiceNumber: 1 };
const NEW_INDEX_OPTIONS = {
  unique: true,
  partialFilterExpression: { invoiceNumber: { $type: 'string' } },
  name: 'developerOrg_1_invoiceNumber_1',
};

const sameKeys = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  // No automatic index building: this script decides what is created.
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
  const collection = CommissionInvoice.collection;
  console.log(APPLY ? 'APPLY mode: changes will be made.' : 'DRY RUN: nothing will be changed. Add --apply to make the changes.');

  const indexes = await collection.indexes();
  console.log(`\nIndexes on ${collection.collectionName}:`);
  indexes.forEach((ix) => console.log(`  ${ix.name}  ${JSON.stringify(ix.key)}${ix.unique ? '  unique' : ''}${ix.sparse ? '  sparse' : ''}`));

  // 2. The new index cannot be built if one developer has a number twice.
  const duplicates = await collection.aggregate([
    { $match: { invoiceNumber: { $type: 'string' } } },
    { $group: { _id: { developerOrg: '$developerOrg', invoiceNumber: '$invoiceNumber' }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
  ]).toArray();
  if (duplicates.length > 0) {
    console.log(`\nSTOP: ${duplicates.length} invoice number(s) are used twice by the same developer. Renumber these first:`);
    duplicates.forEach((d) => console.log(`  developer ${d._id.developerOrg}  ${d._id.invoiceNumber}  x${d.count}`));
    return;
  }
  console.log('\nNo developer has the same invoice number twice.');

  // 3. Old index on invoiceNumber alone (the global unique one).
  const oldIndexes = indexes.filter((ix) => sameKeys(ix.key, { invoiceNumber: 1 }));
  for (const ix of oldIndexes) {
    console.log(`${APPLY ? 'Dropping' : 'Would drop'} index ${ix.name} (${ix.unique ? 'unique across all developers' : 'not unique'}).`);
    if (APPLY) await collection.dropIndex(ix.name);
  }
  if (oldIndexes.length === 0) console.log('No index on invoiceNumber alone — nothing to drop.');

  // 4. New per-developer unique index.
  const existingNew = indexes.find((ix) => sameKeys(ix.key, NEW_INDEX_KEYS));
  if (existingNew?.unique) {
    console.log(`Index ${existingNew.name} already exists.`);
  } else {
    console.log(`${APPLY ? 'Creating' : 'Would create'} unique index on (developerOrg, invoiceNumber).`);
    if (APPLY) await collection.createIndex(NEW_INDEX_KEYS, NEW_INDEX_OPTIONS);
  }

  // 5. Counters: continue after the highest number already issued.
  const groups = await collection.aggregate([
    { $match: { invoiceNumber: { $type: 'string' } } },
    { $group: { _id: { developerOrg: '$developerOrg', financialYear: '$financialYear' }, numbers: { $push: '$invoiceNumber' } } },
  ]).toArray();
  console.log(`\nCounters for ${groups.length} developer + financial year pair(s):`);
  for (const g of groups) {
    const highest = highestInvoiceSequence(g.numbers);
    console.log(`  developer ${g._id.developerOrg}  FY ${g._id.financialYear}: ${g.numbers.length} numbered, highest ${highest} — ${APPLY ? 'counter set to at least' : 'counter would be set to at least'} ${highest}`);
    if (APPLY) {
      await CommissionInvoiceCounter.updateOne(
        { developerOrg: g._id.developerOrg, financialYear: g._id.financialYear },
        { $max: { seq: highest } },
        { upsert: true }
      );
    }
  }
  if (APPLY) await CommissionInvoiceCounter.createIndexes();
  console.log(APPLY ? '\nDone.' : '\nDry run finished. Nothing was changed.');
}

main()
  .catch((err) => { console.error('Failed:', err.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
