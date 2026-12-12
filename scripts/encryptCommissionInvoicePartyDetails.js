// File: scripts/encryptCommissionInvoicePartyDetails.js
// Description: One-off — encrypt the channel partner's bank account number and
//   PAN on commission invoices saved before these fields were encrypted.
//
//   New and re-saved invoices are encrypted by the model
//   (models/commissionInvoiceModel.js). Invoices saved earlier hold
//   cpParty.bankAccountNumber and cpParty.pan in plain text. They still read
//   correctly; this script encrypts them where they are stored.
//
//   What it does:
//     • reads every commission invoice straight from the collection (so the
//       values are seen exactly as stored)
//     • for each of the two fields that holds a value which is not yet
//       encrypted, encrypts it
//     • with --apply, writes the encrypted value back, and only if the stored
//       value is still the one that was read (an invoice edited in between is
//       left for the next run)
//     • then checks that every value it wrote decrypts back to the original
//   Nothing else on the invoice is touched (no other field, no timestamps).
//   Safe to run more than once: values already encrypted are skipped.
//
//   DRY RUN BY DEFAULT — it only counts. To write:
//     node scripts/encryptCommissionInvoicePartyDetails.js --apply
//   Optional: --org=<developer organisation id> to limit it to one developer.
//   Uses MONGO_URI and ENCRYPTION_KEY from the environment (.env). The
//   ENCRYPTION_KEY must be the one the server runs with, or the server will
//   not be able to read what this writes. Take a database backup first.
//   Prints invoice ids and counts only — never a bank account number or PAN.

import 'dotenv/config';
import { pathToFileURL } from 'url';
import mongoose from 'mongoose';
import { encrypt, decrypt, isEncrypted } from '../utils/encryption.js';
import CommissionInvoice, { COMMISSION_INVOICE_ENCRYPTED_FIELDS } from '../models/commissionInvoiceModel.js';

const APPLY = process.argv.includes('--apply');
const ORG = (process.argv.find((a) => a.startsWith('--org=')) || '').slice(6) || null;

const readPath = (obj, path) => path.split('.').reduce((cur, key) => (cur == null ? undefined : cur[key]), obj);

/**
 * Pure: what to change on one stored invoice. Returns null when both fields
 * are empty or already encrypted.
 * @returns {{ filter: object, set: object, originals: object }|null}
 */
export function planInvoiceEncryption(rawInvoice, { encryptValue = encrypt, fields = COMMISSION_INVOICE_ENCRYPTED_FIELDS } = {}) {
  const filter = { _id: rawInvoice._id };
  const set = {};
  const originals = {};
  for (const path of fields) {
    const stored = readPath(rawInvoice, path);
    if (typeof stored !== 'string' || !stored || isEncrypted(stored)) continue;
    filter[path] = stored; // write only if it is still what we read
    set[path] = encryptValue(stored);
    originals[path] = stored;
  }
  return Object.keys(set).length > 0 ? { filter, set, originals } : null;
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  // Fails here, before anything is read, when the key is missing or malformed.
  if (decrypt(encrypt('check')) !== 'check') throw new Error('ENCRYPTION_KEY did not round-trip a test value');

  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
  const collection = CommissionInvoice.collection; // the driver: no model hooks, values as stored

  const query = {
    $or: COMMISSION_INVOICE_ENCRYPTED_FIELDS.map((path) => ({ [path]: { $type: 'string', $ne: '' } })),
  };
  if (ORG) {
    if (!mongoose.isValidObjectId(ORG)) throw new Error('--org is not a valid id');
    query.developerOrg = new mongoose.Types.ObjectId(ORG);
  }

  const counts = { looked: 0, alreadyEncrypted: 0, toEncrypt: 0, written: 0, changedMeanwhile: 0, failedCheck: 0 };
  const perField = Object.fromEntries(COMMISSION_INVOICE_ENCRYPTED_FIELDS.map((f) => [f, 0]));

  const projection = Object.fromEntries(COMMISSION_INVOICE_ENCRYPTED_FIELDS.map((f) => [f, 1]));
  const cursor = collection.find(query, { projection });
  for await (const raw of cursor) {
    counts.looked += 1;
    const plan = planInvoiceEncryption(raw);
    if (!plan) {
      counts.alreadyEncrypted += 1;
      continue;
    }
    counts.toEncrypt += 1;
    for (const path of Object.keys(plan.set)) perField[path] += 1;
    if (!APPLY) continue;

    const result = await collection.updateOne(plan.filter, { $set: plan.set });
    if (result.modifiedCount !== 1) {
      counts.changedMeanwhile += 1;
      console.log(`  invoice ${raw._id}: changed by someone else just now — left for the next run`);
      continue;
    }
    counts.written += 1;

    // Read it back as stored and make sure it decrypts to what was there.
    const after = await collection.findOne({ _id: raw._id }, { projection });
    const ok = Object.entries(plan.originals).every(([path, original]) => {
      const stored = readPath(after, path);
      return isEncrypted(stored) && decrypt(stored) === original;
    });
    if (!ok) {
      // Put the original back rather than leave a value that cannot be read.
      await collection.updateOne({ _id: raw._id }, { $set: plan.originals });
      counts.written -= 1;
      counts.failedCheck += 1;
      console.log(`  invoice ${raw._id}: the encrypted value did not read back — original restored`);
    }
  }

  console.log('');
  console.log(APPLY ? 'APPLIED.' : 'DRY RUN — nothing was written. Run again with --apply to write.');
  console.log(`  invoices with a bank account number or PAN: ${counts.looked}`);
  console.log(`  already encrypted:                          ${counts.alreadyEncrypted}`);
  console.log(`  ${APPLY ? 'needed encrypting' : 'would be encrypted'}:                         ${counts.toEncrypt}`);
  for (const [path, n] of Object.entries(perField)) console.log(`      ${path}: ${n}`);
  if (APPLY) {
    console.log(`  written:                                    ${counts.written}`);
    console.log(`  changed in between, left for the next run:  ${counts.changedMeanwhile}`);
    console.log(`  failed the read-back check (restored):      ${counts.failedCheck}`);
  }
  await mongoose.disconnect();
  if (counts.failedCheck > 0) process.exitCode = 1;
}

// Run only when started directly (the tests import planInvoiceEncryption).
const startedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (startedDirectly) {
  main().catch(async (err) => {
    console.error('Failed:', err.message);
    try { await mongoose.disconnect(); } catch { /* ignore */ }
    process.exit(1);
  });
}
