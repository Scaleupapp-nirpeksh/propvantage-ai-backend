// tests/unit/moneyFixes.test.js
// DB-free tests for the money fixes found by the iPhone run-throughs:
// invoice export cells, instalment status as the days pass, the duplicate
// payment guard, "paid so far", amounts in ₹, plain project alerts, the
// commission invoice notice, lead score freshness, sales filters, unit counts
// for estimates, a grace period of 0 days, and the invoice status rules.
// Every name and amount here is made up.
import { describe, test, expect } from '@jest/globals';
import crypto from 'crypto';
import mongoose from 'mongoose';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { csvCell } = await import('../../utils/csvCell.js');
const { buildInvoiceExportRow, invoicesCsv } = await import('../../utils/invoiceExport.js');
const {
  installmentStatusAt, applyCurrentStatus, installmentStatusRefreshSteps,
} = await import('../../services/payments/installmentStatus.js');
const {
  paymentReferenceOf, isSamePayment, wantsDuplicate, duplicatePaymentMessage,
} = await import('../../services/payments/duplicatePayment.js');
const { countsAsPaid } = await import('../../services/payments/paidStatuses.js');
const { inr } = await import('../../utils/inr.js');
const { numberOr } = await import('../../utils/numberOr.js');
const { leadNeedsScoreRecalculation } = await import('../../utils/leadScoreFreshness.js');
const { buildSalesQueryFilters, withProject, castSaleFilter } = await import('../../utils/salesFilters.js');
const { newTransactionNumber } = await import('../../utils/transactionNumber.js');
const { generateProjectAlerts, outstandingInstallmentsMatch } = await import('../../services/leadershipDashboardService.js');
const {
  buildInvoiceSubmittedNotification, DEVELOPER_COMMISSION_INVOICES_URL,
} = await import('../../services/commissionInvoiceService.js');
const { inventoryMatchQuery } = await import('../../controllers/predictiveController.js');
const { default: Invoice, financialYearOf } = await import('../../models/invoiceModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Sale } = await import('../../models/salesModel.js');
const { default: User } = await import('../../models/userModel.js');
const { default: PaymentTransaction } = await import('../../models/paymentTransactionModel.js');
const { NOTIFICATION_TYPES } = await import('../../models/notificationModel.js');
const { summaryLines: refreshSummary } = await import('../../data/refreshInstallmentStatuses.js');
const { summaryChanged, summaryLines: recomputeSummary } = await import('../../data/recomputePaymentPlanSummaries.js');

const oid = () => new mongoose.Types.ObjectId();
const D = (s) => new Date(`${s}T00:00:00.000Z`);

// ─── 1. Invoices ────────────────────────────────────────────────────────────

describe('invoice: financial year and status rules', () => {
  test('financial year runs April to March', () => {
    expect(financialYearOf(D('2026-12-14'))).toBe('2026-27');
    expect(financialYearOf(D('2027-03-31'))).toBe('2026-27');
    expect(financialYearOf(D('2026-04-01'))).toBe('2026-27');
    expect(financialYearOf(D('2026-03-15'))).toBe('2025-26');
  });

  const unpaid = (status, dueDate = D('2099-01-01')) => new Invoice({
    status, dueDate,
    financialSummary: { subtotal: 100, taxableAmount: 100, totalGstAmount: 0, totalAmount: 100, amountInWords: 'x' },
    paymentDetails: { totalPaid: 0, pendingAmount: 100 },
  });

  test('saving an invoice that is ready to send keeps it ready to send (not "sent")', () => {
    const inv = unpaid('generated');
    inv.updateStatusBasedOnPayment();
    expect(inv.status).toBe('generated');
  });

  test('a draft stays a draft, even past its due date', () => {
    const inv = unpaid('draft', D('2020-01-01'));
    inv.updateStatusBasedOnPayment();
    expect(inv.status).toBe('draft');
  });

  test('a sent invoice past its due date becomes overdue; a cancelled one stays cancelled', () => {
    const sent = unpaid('sent', D('2020-01-01'));
    sent.updateStatusBasedOnPayment();
    expect(sent.status).toBe('overdue');
    const cancelled = unpaid('cancelled', D('2020-01-01'));
    cancelled.paymentDetails.totalPaid = 40;
    cancelled.updateStatusBasedOnPayment();
    expect(cancelled.status).toBe('cancelled');
  });
});

describe('invoice export: missing references, quoting, formulas', () => {
  test('an invoice whose buyer, project, unit and author were removed still exports', () => {
    const row = buildInvoiceExportRow({
      invoiceNumber: 'INV-2026-27-000001', invoiceDate: D('2026-12-01'), dueDate: null,
      customer: null, project: null, unit: undefined, generatedBy: null, type: 'booking_invoice', status: 'draft',
      financialSummary: { subtotal: 100, totalGstAmount: 5, totalAmount: 105 },
      paymentDetails: { totalPaid: 0, pendingAmount: 105 }, createdAt: undefined,
    });
    expect(row['Customer Name']).toBe('');
    expect(row['Project Name']).toBe('');
    expect(row['Unit Number']).toBe('');
    expect(row['Generated By']).toBe('');
    expect(row['Due Date']).toBe('');
    expect(row['Invoice Type']).toBe('BOOKING INVOICE');
    expect(row['Paid Amount']).toBe(0);
  });

  test('cells are quoted, quotes doubled, formula-looking text neutralised', () => {
    expect(csvCell('Shah, Rohan')).toBe('"Shah, Rohan"');
    expect(csvCell('He said "yes"')).toBe('"He said ""yes"""');
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('+91 98200 00000')).toBe(`"'+91 98200 00000"`);
    expect(csvCell('@SUM(A1)')).toBe(`"'@SUM(A1)"`);
    expect(csvCell('-cmd')).toBe(`"'-cmd"`);
    expect(csvCell('-500')).toBe('"-500"');
    expect(csvCell(0)).toBe('0');
    expect(csvCell(null)).toBe('');
    const csv = invoicesCsv([buildInvoiceExportRow({ invoiceNumber: 'INV-1', customer: { firstName: '=cmd', lastName: 'X' } })]);
    const [header, line] = csv.trim().split('\n');
    expect(header.startsWith('"Invoice Number","Invoice Date"')).toBe(true);
    expect(line).toContain(`"'=cmd X"`);
  });
});

// ─── 2. Payment virtuals when allocations were not selected ─────────────────

describe('payment totalAllocated / unallocatedAmount', () => {
  test('unknown (not a crash) when paymentAllocations was left out of the query', () => {
    const p = new PaymentTransaction({ amount: 1000 });
    p.paymentAllocations = undefined;
    expect(() => p.toJSON()).not.toThrow();
    expect(p.totalAllocated).toBeUndefined();
    expect(p.unallocatedAmount).toBeUndefined();
  });
  test('worked out when the allocations are there', () => {
    const p = new PaymentTransaction({ amount: 1000, paymentAllocations: [{ installment: oid(), allocatedAmount: 600 }] });
    expect(p.totalAllocated).toBe(600);
    expect(p.unallocatedAmount).toBe(400);
  });
});

// ─── 3. Instalment status as the days pass ──────────────────────────────────

describe('instalment status as of today', () => {
  const base = { currentAmount: 1000, paidAmount: 0, currentDueDate: D('2026-12-13'), gracePeriodEndDate: D('2026-12-20') };
  test('the same rule as Installment#updateStatus', () => {
    expect(installmentStatusAt({ ...base, status: 'pending' }, D('2026-12-10'))).toBe('pending');
    expect(installmentStatusAt({ ...base, status: 'pending' }, D('2026-12-14'))).toBe('due');
    expect(installmentStatusAt({ ...base, status: 'due' }, D('2026-12-21'))).toBe('overdue');
    expect(installmentStatusAt({ ...base, gracePeriodEndDate: null, status: 'due' }, D('2026-12-14'))).toBe('overdue');
    expect(installmentStatusAt({ ...base, paidAmount: 400, status: 'due' }, D('2026-12-21'))).toBe('partially_paid');
    expect(installmentStatusAt({ ...base, paidAmount: 1000, status: 'overdue' }, D('2026-12-21'))).toBe('paid');
  });
  test('waived, cancelled and paid instalments keep their status', () => {
    expect(installmentStatusAt({ ...base, status: 'waived' }, D('2027-06-01'))).toBe('waived');
    expect(installmentStatusAt({ ...base, status: 'cancelled' }, D('2027-06-01'))).toBe('cancelled');
  });
  test('applyCurrentStatus changes the list in memory only', () => {
    const list = [{ ...base, status: 'due' }, { ...base, status: 'waived' }];
    applyCurrentStatus(list, D('2026-12-25'));
    expect(list.map((i) => i.status)).toEqual(['overdue', 'waived']);
  });
  test('the refresh only moves unpaid, open instalments forward', () => {
    const [toOverdue, toDue] = installmentStatusRefreshSteps(D('2026-12-14'));
    expect(toOverdue.to).toBe('overdue');
    expect(toOverdue.filter.status).toEqual({ $in: ['pending', 'due'] });
    expect(toOverdue.filter.paidAmount).toEqual({ $not: { $gt: 0 } });
    expect(toDue.filter.status).toBe('pending');
    expect(refreshSummary({ apply: false, overdue: 3, due: 1, total: 4 })[0]).toMatch(/^DRY RUN/);
    expect(refreshSummary({ apply: true, overdue: 1, due: 0, total: 1 }).join('\n')).toContain('To "overdue": 1 instalment moved');
  });
});

// ─── 4. Duplicate payment guard ─────────────────────────────────────────────

describe('the same payment recorded twice', () => {
  const earlier = {
    amount: 500000, paymentMethod: 'bank_transfer', paymentDate: D('2026-12-14'), status: 'completed',
    paymentMethodDetails: { referenceNumber: 'UTR 1234 5678' }, transactionNumber: 'TXN1797215592054PYPEXY',
  };
  test('same amount, method and reference → a repeat', () => {
    expect(isSamePayment({ amount: '500000', paymentMethod: 'bank_transfer', paymentDate: '2026-12-15', paymentMethodDetails: { referenceNumber: 'utr12345678' } }, earlier)).toBe(true);
  });
  test('a different reference, method or amount is a different payment', () => {
    expect(isSamePayment({ amount: 500000, paymentMethod: 'bank_transfer', paymentMethodDetails: { referenceNumber: 'UTR999' } }, earlier)).toBe(false);
    expect(isSamePayment({ amount: 500000, paymentMethod: 'cheque', paymentMethodDetails: { referenceNumber: 'UTR12345678' } }, earlier)).toBe(false);
    expect(isSamePayment({ amount: 500001, paymentMethod: 'bank_transfer', paymentMethodDetails: { referenceNumber: 'UTR12345678' } }, earlier)).toBe(false);
  });
  test('no reference: the same amount on the same day (India time) is a repeat', () => {
    expect(isSamePayment({ amount: 500000, paymentMethod: 'cash', paymentDate: '2026-12-14T10:00:00+05:30' }, earlier)).toBe(true);
    expect(isSamePayment({ amount: 500000, paymentMethod: 'cash', paymentDate: '2026-12-16' }, earlier)).toBe(false);
  });
  test('a bounced or cancelled earlier payment is never a reason to refuse', () => {
    expect(isSamePayment({ amount: 500000, paymentMethod: 'bank_transfer', paymentMethodDetails: { referenceNumber: 'UTR12345678' } }, { ...earlier, status: 'bounced' })).toBe(false);
  });
  test('references and the confirm flag', () => {
    expect(paymentReferenceOf({ chequeNumber: ' 000123 ' })).toBe('000123');
    expect(paymentReferenceOf({})).toBe('');
    expect(wantsDuplicate({ allowDuplicate: true })).toBe(true);
    expect(wantsDuplicate({ allowDuplicate: 'true' })).toBe(true);
    expect(wantsDuplicate({})).toBe(false);
    expect(duplicatePaymentMessage(earlier)).toBe(
      'A payment of ₹5,00,000 for this booking was recorded a few minutes ago (receipt TXN1797215592054PYPEXY). '
      + 'If this is a second payment, record it again and confirm that it is not a repeat.'
    );
  });
});

// ─── 6. Paid so far ─────────────────────────────────────────────────────────

describe('"paid so far" leaves out payments that brought in no money', () => {
  test('bounced, failed, cancelled and refunded do not count', () => {
    expect(['completed', 'cleared', 'pending', 'processing'].every((status) => countsAsPaid({ status }))).toBe(true);
    expect(['bounced', 'failed', 'cancelled', 'refunded'].some((status) => countsAsPaid({ status }))).toBe(false);
  });
});

// ─── 7. Outstanding from instalments ────────────────────────────────────────

describe('outstanding: open instalments of live plans', () => {
  test('the match', () => {
    const org = oid(); const plans = [oid()];
    const pf = { project: { $in: [oid()] } };
    expect(outstandingInstallmentsMatch(org, plans, pf)).toEqual({
      organization: org, paymentPlan: { $in: plans },
      status: { $in: ['pending', 'due', 'overdue', 'partially_paid'] }, ...pf,
    });
  });
  test('payment plan summary "changed" check (used by the recompute script)', () => {
    expect(summaryChanged({ totalOutstanding: 0 }, { totalOutstanding: 8652825 })).toBe(true);
    expect(summaryChanged({ totalPaid: 10.001, nextDueDate: D('2026-12-13') }, { totalPaid: 10, nextDueDate: D('2026-12-13') })).toBe(false);
    expect(recomputeSummary({ apply: false, plans: 3, changed: 2 })[0]).toMatch(/^DRY RUN/);
  });
});

// ─── 8. Estimates for one project ───────────────────────────────────────────

describe('estimates: the unit match uses ObjectIds', () => {
  test('project and organization ids are cast for the aggregate', () => {
    const project = oid();
    const m = inventoryMatchQuery(String(oid()), String(project), '2BHK');
    expect(m.organization).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(m.project).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(String(m.project)).toBe(String(project));
    expect(m.type).toBe('2BHK');
    expect(inventoryMatchQuery(oid(), null, 'all')).not.toHaveProperty('project');
  });
});

// ─── 9. Project alerts in plain words ───────────────────────────────────────

describe('project comparison alerts', () => {
  const quiet = {
    construction: { delayed: 0, costVariance: { variancePercent: 0 } },
    invoicing: { overdueCount: 0, overdueAmount: 0 },
    revenue: { achievementRate: 0 }, tasks: { overdue: 0 }, od: { overdueCount: 0 },
  };
  test('plural, with ₹ and Indian grouping', () => {
    const alerts = generateProjectAlerts({
      ...quiet,
      construction: { delayed: 2, costVariance: { variancePercent: 0 } },
      invoicing: { overdueCount: 3, overdueAmount: 450000 },
      od: { overdueCount: 2, overdueAmount: 8652825 },
    });
    expect(alerts.map((a) => a.message)).toEqual([
      '2 construction milestones are behind schedule',
      '3 invoices are overdue, ₹4,50,000 in all',
      '2 instalments are overdue, ₹86,52,825 in all',
    ]);
  });
  test('singular', () => {
    const alerts = generateProjectAlerts({
      ...quiet,
      construction: { delayed: 1, costVariance: { variancePercent: 0 } },
      od: { overdueCount: 1, overdueAmount: 125000.4 },
    });
    expect(alerts.map((a) => a.message)).toEqual([
      '1 construction milestone is behind schedule',
      '1 instalment is overdue (₹1,25,000)',
    ]);
    alerts.forEach((a) => expect(a.message).not.toMatch(/\(s\)|totaling/));
  });
});

// ─── 10. Receipt numbers ────────────────────────────────────────────────────

describe('receipt numbers', () => {
  test('the format a payment recorded by hand gets', () => {
    expect(newTransactionNumber(1797215592054)).toMatch(/^TXN1797215592054[0-9A-Z]{6}$/);
  });
});

// ─── 11. Commission invoice notice ──────────────────────────────────────────

describe('"New commission invoice" notification', () => {
  test('links to the invoices tab and shows ₹ with two decimals', () => {
    const id = oid();
    const n = buildInvoiceSubmittedNotification({ _id: id, invoiceNumber: 'CPI-2026-27-0004', netPayable: 253108.7, currency: 'INR', lead: oid() });
    expect(n.actionUrl).toBe(DEVELOPER_COMMISSION_INVOICES_URL);
    expect(n.actionUrl).toBe('/channel-partners/commission-records?tab=bills');
    expect(n.message).toBe('A channel partner sent an invoice for ₹2,53,108.70 (the amount to pay, after TDS).');
    expect(n.message).not.toContain('INR');
    expect(n.relatedEntity).toEqual({ entityType: 'CommissionInvoice', entityId: id, displayLabel: 'CPI-2026-27-0004' });
  });
  test('₹ amounts: whole rupees, or exactly two decimals', () => {
    expect(inr(253108.7)).toBe('₹2,53,108.70');
    expect(inr(8652825)).toBe('₹86,52,825');
    expect(inr(undefined)).toBe('₹0');
  });
  test('commission recovery alerts can be switched off and the choice is kept', () => {
    for (const type of ['commission_recovery_created', 'commission_recovery_updated']) {
      expect(NOTIFICATION_TYPES).toContain(type);
      expect(User.schema.path(`preferences.notificationPreferences.${type}`)).toBeTruthy();
    }
  });
});

// ─── 12. Lead score ─────────────────────────────────────────────────────────

describe('lead score freshness', () => {
  const now = D('2026-12-14');
  test('the Lead model has the method the score endpoint calls', () => {
    const lead = new Lead({ firstName: 'Asha', phone: '+919800000000', lastScoreUpdate: D('2026-12-13') });
    expect(typeof lead.needsScoreRecalculation).toBe('function');
    expect(lead.needsScoreRecalculation(now)).toBe(false);
  });
  test('never worked out, older than 7 days, or the lead was in touch since → yes', () => {
    expect(leadNeedsScoreRecalculation({}, now)).toBe(true);
    expect(leadNeedsScoreRecalculation({ lastScoreUpdate: D('2026-12-01') }, now)).toBe(true);
    expect(leadNeedsScoreRecalculation({ lastScoreUpdate: D('2026-12-10'), engagementMetrics: { lastInteractionDate: D('2026-12-12') } }, now)).toBe(true);
    expect(leadNeedsScoreRecalculation({ lastScoreUpdate: D('2026-12-10'), engagementMetrics: { lastInteractionDate: D('2026-12-09') } }, now)).toBe(false);
  });
});

// ─── 13. Sales filters ──────────────────────────────────────────────────────

describe('sales filters for totals and the pipeline', () => {
  const org = oid(); const a = oid(); const b = oid();
  test('project, salesperson and period are applied, and cast for an aggregate', () => {
    const sp = oid();
    const f = castSaleFilter(Sale, buildSalesQueryFilters(
      { project: String(a), salesperson: String(sp), period: '30' },
      { organization: org }, D('2026-12-14'),
    ));
    expect(f.project).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(String(f.project)).toBe(String(a));
    expect(f.salesPerson).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(f.bookingDate.$gte.toISOString()).toBe('2026-11-14T00:00:00.000Z');
  });
  test('asking for a project outside the ones a person may see matches nothing', () => {
    const base = { organization: org, project: { $in: [a] } };
    expect(withProject(base, String(b)).project).toEqual({ $in: [] });
    expect(String(withProject(base, String(a)).project)).toBe(String(a));
    expect(withProject(base, 'all')).toBe(base);
    expect(buildSalesQueryFilters({ projectId: String(b) }, base).project).toEqual({ $in: [] });
  });
});

// ─── 14. Grace period of 0 days ─────────────────────────────────────────────

describe('a grace period of 0 days', () => {
  test('is kept; nothing given falls back', () => {
    expect(numberOr(0, 7)).toBe(0);
    expect(numberOr('0', 7)).toBe(0);
    expect(numberOr(undefined, 7)).toBe(7);
    expect(numberOr(null, 7)).toBe(7);
    expect(numberOr('', 7)).toBe(7);
    expect(numberOr('abc', 7)).toBe(7);
    expect(numberOr(14, 7)).toBe(14);
  });
});
