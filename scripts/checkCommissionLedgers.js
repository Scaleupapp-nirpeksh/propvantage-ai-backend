// File: scripts/checkCommissionLedgers.js
// Description: One-off check (and optional correction) of commission records
//   against their invoices.
//
//   Before the fix, paying an invoice closed only "the first unpaid part" of
//   the commission record. With a rule that pays in parts and one invoice for
//   the whole commission, the invoice was paid but the developer's record
//   stayed part-paid and the channel partner's ledger was short.
//
//   What it does:
//     • runs checkCommissionConsistency on every commission record that has
//       an invoice or a payment, and lists every record that does not agree
//     • with --apply, corrects ONE case only: an invoice for the whole
//       commission is fully paid, but the record still shows parts unpaid.
//       The remaining parts are settled against that invoice (same date, mode
//       and reference) and the same amount is added to the channel partner's
//       ledger. Everything else is listed for a person to look at.
//
//   DRY RUN BY DEFAULT — it only reports. To make the correction:
//     node scripts/checkCommissionLedgers.js --apply
//   Optional: --org=<developer organisation id> to limit it to one developer.
//   Uses MONGO_URI from the environment (.env). Prints ids and amounts only —
//   no names, phone numbers or bank details.

import 'dotenv/config';
import mongoose from 'mongoose';
import CommissionRecord from '../models/commissionRecordModel.js';
import CommissionInvoice from '../models/commissionInvoiceModel.js';
import ChannelPartner from '../models/channelPartnerModel.js';
import Prospect from '../models/prospectModel.js';
import {
  checkCommissionConsistency,
  invoiceCoverage,
  invoicePaymentFigures,
  recordPaymentFigures,
  applyPaymentToRecord,
  cpLedgerStatus,
} from '../utils/commissionMoney.js';

const APPLY = process.argv.includes('--apply');
const ORG = (process.argv.find((a) => a.startsWith('--org=')) || '').slice(6) || null;

async function invoicesFor(record) {
  const or = [{ commissionRecord: record._id }];
  const shadow = await ChannelPartner.findById(record.channelPartner).select('channelPartnerOrg').lean();
  if (shadow?.channelPartnerOrg) or.push({ sale: record.sale, cpOrg: shadow.channelPartnerOrg });
  return CommissionInvoice.find({ $or: or }).lean();
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
  console.log(APPLY ? 'APPLY mode: the one known case will be corrected.' : 'DRY RUN: nothing will be changed. Add --apply to correct the one known case.');

  const filter = ORG ? { organization: ORG } : {};
  const cursor = CommissionRecord.find(filter).cursor();
  let checked = 0;
  let disagree = 0;
  let correctable = 0;
  let corrected = 0;

  for await (const record of cursor) {
    const invoices = await invoicesFor(record);
    const { paid } = recordPaymentFigures(record);
    if (invoices.length === 0 && !(paid > 0)) continue;
    checked += 1;

    const result = checkCommissionConsistency(record.toObject(), invoices);
    if (result.ok) continue;
    disagree += 1;
    console.log(`\nRecord ${record._id} (developer ${record.organization}, booking ${record.sale}) — status ${record.status}`);
    console.log(`  after TDS ${result.figures.net}, paid ${result.figures.paid}, outstanding ${result.figures.outstanding}`);
    result.issues.forEach((i) => console.log(`  - ${i.code}: ${i.message}`));

    // The one case that is corrected automatically.
    const fullInvoice = invoices.find(
      (inv) => inv.status === 'paid' && invoiceCoverage(record, inv) >= 1 && invoicePaymentFigures(inv).paymentStatus === 'paid'
    );
    const { outstanding } = recordPaymentFigures(record);
    if (!fullInvoice || record.status === 'cancelled' || !(outstanding > 0)) {
      console.log('  → needs a person to look at it.');
      continue;
    }
    correctable += 1;
    console.log(`  → invoice ${fullInvoice.invoiceNumber} for the whole commission is paid; ${APPLY ? 'settling' : 'would settle'} the remaining ${outstanding}.`);
    if (!APPLY) continue;

    const payment = {
      amount: outstanding,
      paidAt: fullInvoice.paidAt || new Date(),
      method: fullInvoice.paymentMethod || 'bank_transfer',
      reference: fullInvoice.paymentReference || fullInvoice.invoiceNumber,
    };
    const applied = applyPaymentToRecord(record, {
      ...payment,
      invoiceId: fullInvoice._id,
      invoiceNumber: fullInvoice.invoiceNumber,
      userId: fullInvoice.paidBy || null,
      closeZeroParts: true,
    });
    record.history.push({
      by: fullInvoice.paidBy || null,
      action: 'ledger_correction',
      note: `One-off correction: invoice ${fullInvoice.invoiceNumber} was paid in full; remaining parts settled.`,
    });
    await record.save();

    if (fullInvoice.prospect && applied.allocated > 0) {
      const prospect = await Prospect.findById(fullInvoice.prospect);
      if (prospect) {
        prospect.commission = prospect.commission || {};
        prospect.commission.payments = prospect.commission.payments || [];
        prospect.commission.payments.push({
          amount: applied.allocated,
          receivedAt: payment.paidAt,
          method: payment.method,
          referenceNumber: `${payment.reference} (balance)`,
          notes: `Correction: balance of CommissionInvoice ${fullInvoice.invoiceNumber}`,
          commissionInvoice: fullInvoice._id,
          recordedBy: fullInvoice.paidBy || prospect.assignedAgent,
          recordedAt: new Date(),
        });
        prospect.commission.status = cpLedgerStatus({
          currentStatus: prospect.commission.status,
          expectedAmount: prospect.commission.expectedAmount,
          payments: prospect.commission.payments,
          recordFullyPaid: record.status === 'paid',
        });
        await prospect.save();
      }
    }
    corrected += 1;
  }

  console.log(`\nChecked ${checked} commission record(s) with an invoice or a payment.`);
  console.log(`${disagree} do not agree; ${correctable} are the known case${APPLY ? `; ${corrected} corrected` : ''}.`);
  console.log(APPLY ? 'Done.' : 'Dry run finished. Nothing was changed.');
}

main()
  .catch((err) => { console.error('Failed:', err.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
