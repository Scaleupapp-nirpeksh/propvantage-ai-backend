// tests/unit/cpMoneyFaults.test.js
// DB-free tests for the channel partner commission money faults:
//   1. (B1)  invoice numbers unique per developer, safe when two are sent together
//   2. (B5)  partnership terms come before the commission rule; the source is recorded
//   3. (B6)  an invoice payment settles exactly what the invoice covers, in both ledgers
//   4. (§3.7) payment needs amount, date, mode and reference; part payment; no double pay
//   5. (journey 35) cancelling a booking with paid commission creates a "to recover" entry
//   6. (B9)  every channel partner on a shared booking gets their draft and notification
// Models are used for their schemas and with their query methods replaced; nothing
// here opens a database connection.
import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import crypto from 'crypto';
import mongoose from 'mongoose';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

// Notifications are not under test; keep them out of the way (no database).
const createNotification = jest.fn(async () => ({}));
const notifyUsersWithPermission = jest.fn(async () => ({ sent: 1 }));
jest.unstable_mockModule('../../services/notificationService.js', () => ({
  createNotification,
  notifyUsersWithPermission,
  default: { createNotification, notifyUsersWithPermission },
}));

const money = await import('../../utils/commissionMoney.js');
const {
  formatInvoiceNumber, highestInvoiceSequence, saveWithFreshInvoiceNumber,
  isValidCommissionTerms, partnershipTermsFor, computeCommission,
  normalisePayment, invoicePaymentFigures, recordPaymentFigures, recordStatusFromPayouts,
  allocateToPayouts, planInvoiceSettlement, applyPaymentToRecord, cpLedgerStatus,
  checkCommissionConsistency,
} = money;
const {
  buildRecoveryEntry, applyRecovery, applyWriteOff, recoveryFigures, presentRecovery,
  buildRecoveryNotification, RECOVERY_STATUSES,
} = await import('../../utils/commissionRecovery.js');
const { default: CommissionInvoice } = await import('../../models/commissionInvoiceModel.js');
const { default: CommissionInvoiceCounter } = await import('../../models/commissionInvoiceCounterModel.js');
const { default: CommissionRecord } = await import('../../models/commissionRecordModel.js');
const { default: CommissionRecovery } = await import('../../models/commissionRecoveryModel.js');
const { default: ChannelPartner } = await import('../../models/channelPartnerModel.js');
const { default: Prospect } = await import('../../models/prospectModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Notification } = await import('../../models/notificationModel.js');
const { PERMISSIONS, ALL_PERMISSIONS } = await import('../../config/permissions.js');
const paymentService = await import('../../services/commissionPaymentService.js');
const invoiceService = await import('../../services/commissionInvoiceService.js');
const { attributedPartners, buildInvoiceReadyNotification } = await import('../../services/commissionInvoiceTriggerService.js');
const {
  applySaleCancellationToCommissionRecord, markCommissionInvoiceCancelled, cleanUpCommissionAfterSaleCancellation,
} = await import('../../services/saleCancellationService.js');

const oid = () => new mongoose.Types.ObjectId();
const NOW = new Date('2026-12-12T10:00:00Z');
// A query chain that resolves to `value` whatever is chained on it.
const chain = (value) => {
  const q = { select: () => q, sort: () => q, limit: () => q, populate: () => q, lean: async () => value, then: (res, rej) => Promise.resolve(value).then(res, rej) };
  return q;
};
// The frontend only shows a server message that reads like a sentence
// (src/utils/plainError.js): 8–160 characters, a space, nothing technical.
const readsPlain = (message) =>
  message.length >= 8 && message.length <= 160 && message.includes(' ') && !/[_{}<>$]|null|undefined/.test(message);
const thrown = (fn) => { try { fn(); } catch (err) { return err; } return null; };

// A rule that pays in three parts, 5% TDS, 2% of the booking price.
const milestoneRule = {
  _id: 'rule-1', name: 'Standard 2%', tdsPercent: 5,
  rate: { method: 'percentage', percentage: 2, basis: 'sale_price' },
  payout: { schedule: 'tranches', tranches: [
    { label: 'On booking', percentage: 30, trigger: 'on_booking' },
    { label: 'On agreement', percentage: 30, trigger: 'on_agreement' },
    { label: 'On registration', percentage: 40, trigger: 'on_registration' },
  ] },
};
const sale = { _id: 'sale-1', organization: 'dev-org', salePrice: 10000000, costSheetSnapshot: { basePrice: 9000000 } };

// A commission record as the engine makes it: ₹2,00,000 gross, ₹10,000 TDS, three parts.
const makeRecord = (overrides = {}) => {
  const c = computeCommission({ rule: milestoneRule, sale, sharePct: 100 });
  return {
    _id: 'rec-1', organization: 'dev-org', sale: 'sale-1', channelPartner: 'cp-shadow-1',
    sharePct: 100, grossAmount: c.grossAmount, tdsAmount: c.tdsAmount, netAmount: c.netAmount,
    payouts: c.payouts, payments: [], history: [], status: 'accrued', ...overrides,
  };
};
// An invoice for `base` of commission: 18% GST, 5% TDS on the base.
const makeInvoice = (base, overrides = {}) => ({
  _id: 'inv-1', invoiceNumber: 'CP-INV-2026-27-0001', status: 'approved',
  baseAmount: base, gstAmount: base * 0.18, tdsAmount: base * 0.05, netPayable: base * 1.13,
  payments: [], history: [], ...overrides,
});

// ─── 1. Invoice numbers (B1) ─────────────────────────────────────────────────

describe('1. commission invoice numbers', () => {
  test('the number is unique per developer organisation, not across all developers', () => {
    // Before: `invoiceNumber: { unique: true }` on the path — developer B's
    // first invoice (…-0001) collided with developer A's.
    expect(CommissionInvoice.schema.path('invoiceNumber').options.unique).toBeFalsy();
    const compound = CommissionInvoice.schema.indexes()
      .find(([keys]) => keys.developerOrg === 1 && keys.invoiceNumber === 1 && Object.keys(keys).length === 2);
    expect(compound).toBeDefined();
    expect(compound[1].unique).toBe(true);
    // Drafts have no number yet and must not clash with each other.
    expect(compound[1].partialFilterExpression).toEqual({ invoiceNumber: { $type: 'string' } });
    // No index is left on the number alone.
    expect(CommissionInvoice.schema.indexes().some(([keys]) => Object.keys(keys).join() === 'invoiceNumber')).toBe(false);
  });

  test('number format, and the highest number is found by number rather than by date', () => {
    expect(formatInvoiceNumber('CP-INV', '2026-27', 42)).toBe('CP-INV-2026-27-0042');
    expect(formatInvoiceNumber('', '2026-27', 7)).toBe('CP-INV-2026-27-0007');
    expect(formatInvoiceNumber('CP-INV', '2026-27', 12345)).toBe('CP-INV-2026-27-12345');
    // Newest-created first is how the old code picked "latest": it would have read 0002 here.
    expect(highestInvoiceSequence(['CP-INV-2026-27-0002', 'CP-INV-2026-27-0041', 'CP-INV-2026-27-0009'])).toBe(41);
    expect(highestInvoiceSequence([])).toBe(0);
    expect(highestInvoiceSequence([null, 'junk'])).toBe(0);
  });

  describe('allocation', () => {
    let counters;
    const originals = {};
    beforeEach(() => {
      counters = new Map();
      const key = (k) => `${k.developerOrg}|${k.financialYear}`;
      originals.findOne = CommissionInvoiceCounter.findOne;
      originals.updateOne = CommissionInvoiceCounter.updateOne;
      originals.findOneAndUpdate = CommissionInvoiceCounter.findOneAndUpdate;
      originals.find = CommissionInvoice.find;
      CommissionInvoiceCounter.findOne = jest.fn((k) => chain(counters.has(key(k)) ? { _id: 'c' } : null));
      CommissionInvoiceCounter.updateOne = jest.fn(async (k, update) => {
        counters.set(key(k), Math.max(counters.get(key(k)) || 0, update.$max.seq));
      });
      // One step: read-and-increase cannot interleave.
      CommissionInvoiceCounter.findOneAndUpdate = jest.fn((k, update) => {
        const next = (counters.get(key(k)) || 0) + update.$inc.seq;
        counters.set(key(k), next);
        return chain({ seq: next });
      });
      CommissionInvoice.find = jest.fn(() => chain([]));
    });
    afterEach(() => {
      CommissionInvoiceCounter.findOne = originals.findOne;
      CommissionInvoiceCounter.updateOne = originals.updateOne;
      CommissionInvoiceCounter.findOneAndUpdate = originals.findOneAndUpdate;
      CommissionInvoice.find = originals.find;
    });

    test('two developers each start at 0001, which the per-developer index allows', async () => {
      const a = await CommissionInvoice.allocateInvoiceNumber('devA', '2026-27');
      const b = await CommissionInvoice.allocateInvoiceNumber('devB', '2026-27');
      expect(a).toBe('CP-INV-2026-27-0001');
      expect(b).toBe('CP-INV-2026-27-0001');
    });

    test('two invoices sent at the same moment to one developer get different numbers', async () => {
      // Before: both read "no invoices yet" and both got 0001.
      const [first, second] = await Promise.all([
        CommissionInvoice.allocateInvoiceNumber('devA', '2026-27'),
        CommissionInvoice.allocateInvoiceNumber('devA', '2026-27'),
      ]);
      expect(new Set([first, second]).size).toBe(2);
      expect([first, second].sort()).toEqual(['CP-INV-2026-27-0001', 'CP-INV-2026-27-0002']);
    });

    test('the first use continues after numbers already issued; a new year starts again', async () => {
      CommissionInvoice.find = jest.fn(() => chain([
        { invoiceNumber: 'CP-INV-2026-27-0042' }, { invoiceNumber: 'CP-INV-2026-27-0007' },
      ]));
      expect(await CommissionInvoice.allocateInvoiceNumber('devA', '2026-27')).toBe('CP-INV-2026-27-0043');
      expect(await CommissionInvoice.allocateInvoiceNumber('devA', '2026-27')).toBe('CP-INV-2026-27-0044');
      expect(CommissionInvoice.find).toHaveBeenCalledTimes(1); // only to start the counter
      CommissionInvoice.find = jest.fn(() => chain([]));
      expect(await CommissionInvoice.allocateInvoiceNumber('devA', '2027-28')).toBe('CP-INV-2027-28-0001');
    });
  });

  test('a duplicate number on save takes the next number and tries again', async () => {
    const numbers = ['N-1', 'N-2', 'N-3'];
    const allocate = jest.fn(async () => numbers.shift());
    const dup = Object.assign(new Error('E11000'), { code: 11000, keyPattern: { developerOrg: 1, invoiceNumber: 1 } });
    const save = jest.fn(async (n) => { if (n !== 'N-3') throw dup; return { invoiceNumber: n }; });
    await expect(saveWithFreshInvoiceNumber({ allocate, save })).resolves.toEqual({ invoiceNumber: 'N-3' });
    expect(allocate).toHaveBeenCalledTimes(3);
  });

  test('other errors are not retried, and it gives up after a few clashes', async () => {
    const other = Object.assign(new Error('validation'), { name: 'ValidationError' });
    const allocate = jest.fn(async () => 'N');
    await expect(saveWithFreshInvoiceNumber({ allocate, save: async () => { throw other; } })).rejects.toBe(other);
    expect(allocate).toHaveBeenCalledTimes(1);
    // A duplicate on a different unique index (one open invoice per booking) is not a number clash.
    const openDup = Object.assign(new Error('E11000'), { code: 11000, keyPattern: { sale: 1, cpOrg: 1 } });
    await expect(saveWithFreshInvoiceNumber({ allocate, save: async () => { throw openDup; } })).rejects.toBe(openDup);
    const dup = Object.assign(new Error('E11000'), { code: 11000, keyPattern: { invoiceNumber: 1 } });
    const always = jest.fn(async () => { throw dup; });
    await expect(saveWithFreshInvoiceNumber({ allocate, save: always, maxAttempts: 4 })).rejects.toBe(dup);
    expect(always).toHaveBeenCalledTimes(4);
  });
});

// ─── 2. Which rate applies (B5) ──────────────────────────────────────────────

describe('2. partnership terms come before the commission rule', () => {
  const flatRule = { _id: 'r', name: 'All projects 2%', tdsPercent: 5, rate: { method: 'percentage', percentage: 2, basis: 'sale_price' } };

  test('terms agreed with this channel partner are used when set and valid', () => {
    // Before: the engine read only the rule — a CP agreed at 3% was accrued at the rule's 2%.
    const c = computeCommission({ rule: flatRule, partnershipTerms: { type: 'percentage', value: 3 }, sale, sharePct: 100 });
    expect(c.grossAmount).toBe(300000);
    expect(c.rateSource).toBe('partnership_terms');
    expect(c.rateUsed).toMatchObject({ method: 'percentage', value: 3, basis: 'sale_price', basisAmount: 10000000, tdsPercent: 5 });
    expect(c.rateUsed.label).toBe('3% of the booking price, as agreed with this channel partner');
  });

  test('TDS and the payment parts still come from the rule when the rate comes from the partnership', () => {
    const c = computeCommission({ rule: milestoneRule, partnershipTerms: { type: 'percentage', value: 3 }, sale, sharePct: 100 });
    expect(c.tdsAmount).toBe(15000);
    expect(c.netAmount).toBe(285000);
    expect(c.payouts.map((p) => p.amount)).toEqual([85500, 85500, 114000]);
    expect(c.payouts.reduce((s, p) => s + p.amount, 0)).toBe(c.netAmount);
  });

  test('a fixed amount, shared between channel partners by their share', () => {
    const c = computeCommission({ rule: null, partnershipTerms: { type: 'flat', value: 150000 }, sale, sharePct: 40 });
    expect(c.grossAmount).toBe(60000);
    expect(c.tdsAmount).toBe(0); // no rule, so no TDS rate to apply
    expect(c.rateSource).toBe('partnership_terms');
    expect(c.rateUsed.label).toBe('₹1,50,000 fixed, as agreed with this channel partner');
    expect(c.payouts).toEqual([{ label: 'Full commission', amount: 60000, trigger: 'on_booking', status: 'pending', paidAmount: 0 }]);
  });

  test('terms that are missing or not valid fall back to the rule', () => {
    for (const terms of [null, undefined, {}, { type: 'percentage' }, { type: 'percentage', value: 0 },
      { type: 'percentage', value: 140 }, { type: 'flat', value: -5 }, { type: 'slab', value: 2 }, { type: 'flat', value: 'abc' }]) {
      expect(isValidCommissionTerms(terms)).toBe(false);
      const c = computeCommission({ rule: flatRule, partnershipTerms: terms, sale, sharePct: 100 });
      expect(c.rateSource).toBe('commission_rule');
      expect(c.grossAmount).toBe(200000);
    }
    expect(isValidCommissionTerms({ type: 'percentage', value: 2.5 })).toBe(true);
    expect(isValidCommissionTerms({ type: 'flat', value: '50000' })).toBe(true);
  });

  test('only terms that were actually agreed count: a pending or rejected partnership has none', () => {
    const commissionTerms = { type: 'percentage', value: 3, notes: 'x' };
    expect(partnershipTermsFor({ status: 'active', commissionTerms })).toEqual({ type: 'percentage', value: 3 });
    expect(partnershipTermsFor({ status: 'suspended', commissionTerms })).toEqual({ type: 'percentage', value: 3 });
    expect(partnershipTermsFor({ status: 'terminated', commissionTerms })).toEqual({ type: 'percentage', value: 3 });
    expect(partnershipTermsFor({ status: 'pending', commissionTerms })).toBeNull();
    expect(partnershipTermsFor({ status: 'rejected', commissionTerms })).toBeNull();
    expect(partnershipTermsFor({ status: 'active', commissionTerms: null })).toBeNull();
    expect(partnershipTermsFor(null)).toBeNull();
  });

  test('the rule: percentage of base price, fixed amount, and the source is recorded', () => {
    const basePriceRule = { name: 'Tower A', tdsPercent: 0, rate: { method: 'percentage', percentage: 1.5, basis: 'base_price' } };
    const a = computeCommission({ rule: basePriceRule, sale, sharePct: 100 });
    expect(a.grossAmount).toBe(135000);
    expect(a.rateSource).toBe('commission_rule');
    expect(a.rateUsed).toMatchObject({ method: 'percentage', value: 1.5, basis: 'base_price', basisAmount: 9000000, ruleName: 'Tower A' });
    expect(a.rateUsed.label).toBe('1.5% of the base price, from the commission rule "Tower A"');
    const b = computeCommission({ rule: { name: 'Flat', rate: { method: 'flat', flatAmount: 100000 } }, sale, sharePct: 50 });
    expect(b.grossAmount).toBe(50000);
    expect(b.rateUsed).toMatchObject({ method: 'flat', value: 100000, basis: null });
  });

  test('no rule: the commission the CP typed on the prospect, else nothing', () => {
    const a = computeCommission({ rule: null, prospectAgreement: { type: 'percentage', value: 2 }, sale, sharePct: 100 });
    expect(a.grossAmount).toBe(200000);
    expect(a.rateSource).toBe('prospect_agreement');
    const b = computeCommission({ rule: null, sale, sharePct: 100 });
    expect(b).toMatchObject({ grossAmount: 0, netAmount: 0, rateSource: 'none' });
    expect(b.rateUsed.label).toBe('No commission rate was found for this booking');
  });

  test('a record made before this change keeps the precedence it was made with', () => {
    const c = computeCommission({ rule: flatRule, partnershipTerms: { type: 'percentage', value: 3 }, sale, sharePct: 100, legacyPrecedence: true });
    expect(c.grossAmount).toBe(200000);
    expect(c.rateSource).toBe('commission_rule');
  });

  test('the commission record stores the source and the rate', () => {
    for (const path of ['rateSource', 'rateUsed.method', 'rateUsed.value', 'rateUsed.basis', 'rateUsed.basisAmount',
      'rateUsed.tdsPercent', 'rateUsed.label', 'partnership', 'legacyPrecedence']) {
      expect(CommissionRecord.schema.path(path)).toBeDefined();
    }
    expect(CommissionRecord.schema.path('rateSource').enumValues)
      .toEqual(expect.arrayContaining(['partnership_terms', 'commission_rule', 'prospect_agreement', 'none']));
    // An existing record has no source stored: it reads as null, which is how it is recognised.
    const existing = new CommissionRecord({ organization: oid(), sale: oid(), channelPartner: oid() });
    expect(existing.rateSource).toBeNull();
    expect(existing.legacyPrecedence).toBe(false);
    const c = computeCommission({ rule: flatRule, partnershipTerms: { type: 'percentage', value: 3 }, sale, sharePct: 100 });
    const rec = new CommissionRecord({
      organization: oid(), sale: oid(), channelPartner: oid(),
      grossAmount: c.grossAmount, tdsAmount: c.tdsAmount, netAmount: c.netAmount, payouts: c.payouts,
      rateSource: c.rateSource, rateUsed: c.rateUsed,
    });
    expect(rec.validateSync()).toBeUndefined();
    expect(rec.toObject().rateUsed.label).toContain('as agreed with this channel partner');
  });
});

// ─── 3. Invoice payment settles what the invoice covers (B6) ────────────────

describe('3. a milestone rule with one full invoice', () => {
  test('the fault: closing only "the first unpaid part" leaves the ledgers mismatched', () => {
    // What the old cascade did when the full invoice was paid.
    const record = makeRecord();
    record.payouts[0].status = 'paid';
    record.status = 'partially_paid';
    const invoice = makeInvoice(200000, { status: 'paid' });
    const check = checkCommissionConsistency(record, [invoice]);
    expect(check.ok).toBe(false);
    expect(check.issues.map((i) => i.code)).toContain('invoice_not_settled_on_record');
    expect(check.figures).toMatchObject({ net: 190000, paid: 57000, outstanding: 133000 });
  });

  test('paying the full invoice settles every part it covers, in both ledgers', () => {
    const record = makeRecord();
    const invoice = makeInvoice(200000);
    expect(record.payouts.map((p) => p.amount)).toEqual([57000, 57000, 76000]);

    const pay = { amount: invoice.netPayable, paidAt: NOW, method: 'bank_transfer', reference: 'UTR1' };
    invoice.payments.push(pay);
    const plan = planInvoiceSettlement(record, invoice, invoice.netPayable);
    expect(plan).toMatchObject({ target: 190000, already: 0, amount: 190000, coversWholeCommission: true, invoiceFullyPaid: true, exceedsBy: 0 });
    const result = applyPaymentToRecord(record, { ...pay, amount: plan.amount, invoiceId: invoice._id, invoiceNumber: invoice.invoiceNumber, userId: 'u', now: NOW });
    invoice.status = 'paid';

    expect(record.payouts.map((p) => p.status)).toEqual(['paid', 'paid', 'paid']);
    expect(record.payouts.map((p) => p.paidAmount)).toEqual([57000, 57000, 76000]);
    expect(record.status).toBe('paid');
    expect(result.allocated).toBe(190000);
    expect(record.payments).toHaveLength(3);
    expect(record.payments.every((l) => l.invoice === 'inv-1' && l.reference === 'UTR1' && l.method === 'bank_transfer')).toBe(true);
    expect(record.history[0].action).toBe('payout_paid_via_invoice');

    // The same amount is what gets copied to the channel partner's ledger.
    const cpPayments = [{ amount: result.allocated, commissionInvoice: 'inv-1', referenceNumber: 'UTR1' }];
    expect(checkCommissionConsistency(record, [invoice], { cpPayments })).toMatchObject({ ok: true, issues: [] });
    expect(cpLedgerStatus({ currentStatus: 'pending', expectedAmount: 200000, payments: cpPayments, recordFullyPaid: true })).toBe('paid');
  });

  test('an invoice for part of the commission settles exactly that part', () => {
    const record = makeRecord();
    const invoice = makeInvoice(60000, { status: 'paid' }); // 30% of ₹2,00,000
    invoice.payments.push({ amount: invoice.netPayable });
    const plan = planInvoiceSettlement(record, invoice, invoice.netPayable);
    expect(plan.amount).toBe(57000);
    applyPaymentToRecord(record, { amount: plan.amount, paidAt: NOW, method: 'upi', reference: 'U1', invoiceId: 'inv-1', now: NOW });
    expect(record.payouts.map((p) => p.status)).toEqual(['paid', 'pending', 'pending']);
    expect(record.status).toBe('partially_paid');
    expect(checkCommissionConsistency(record, [invoice]).ok).toBe(true);
  });

  test('an invoice that does not line up with the parts still settles the right amount', () => {
    const record = makeRecord();
    const invoice = makeInvoice(100000, { status: 'paid' }); // half of the commission
    invoice.payments.push({ amount: invoice.netPayable });
    const plan = planInvoiceSettlement(record, invoice, invoice.netPayable);
    expect(plan.amount).toBe(95000);
    applyPaymentToRecord(record, { amount: plan.amount, paidAt: NOW, method: 'cheque', reference: 'C1', invoiceId: 'inv-1', now: NOW });
    expect(record.payouts.map((p) => [p.status, p.paidAmount])).toEqual([['paid', 57000], ['pending', 38000], ['pending', 0]]);
    expect(recordPaymentFigures(record)).toEqual({ net: 190000, paid: 95000, outstanding: 95000 });
    expect(checkCommissionConsistency(record, [invoice]).ok).toBe(true);
  });

  test('part payments of one invoice settle in step, exactly, and applying one twice changes nothing', () => {
    const record = makeRecord();
    const invoice = makeInvoice(200000); // ₹2,26,000 payable
    const settle = (amount, reference) => {
      invoice.payments.push({ amount, reference });
      const cumulative = invoicePaymentFigures(invoice).paid;
      const plan = planInvoiceSettlement(record, invoice, cumulative);
      applyPaymentToRecord(record, { amount: plan.amount, paidAt: NOW, method: 'bank_transfer', reference, invoiceId: 'inv-1', now: NOW });
      return plan;
    };
    expect(settle(100000, 'A').amount).toBe(84070.8); // 100000 / 226000 of ₹1,90,000
    expect(record.status).toBe('partially_paid');
    expect(checkCommissionConsistency(record, [invoice]).ok).toBe(true);
    // Running the same step again: nothing more to apply.
    expect(planInvoiceSettlement(record, invoice, 100000).amount).toBe(0);

    expect(settle(126000, 'B').amount).toBe(105929.2);
    invoice.status = 'paid';
    expect(recordPaymentFigures(record)).toEqual({ net: 190000, paid: 190000, outstanding: 0 });
    expect(record.payouts.map((p) => p.status)).toEqual(['paid', 'paid', 'paid']);
    expect(record.status).toBe('paid');
    expect(checkCommissionConsistency(record, [invoice]).ok).toBe(true);
  });

  test('two invoices in turn, each for part of the commission', () => {
    const record = makeRecord();
    const first = makeInvoice(120000, { _id: 'inv-a', invoiceNumber: 'A', status: 'paid' });
    const second = makeInvoice(80000, { _id: 'inv-b', invoiceNumber: 'B', status: 'paid' });
    for (const inv of [first, second]) {
      inv.payments.push({ amount: inv.netPayable });
      const plan = planInvoiceSettlement(record, inv, inv.netPayable);
      applyPaymentToRecord(record, { amount: plan.amount, paidAt: NOW, method: 'upi', reference: inv._id, invoiceId: inv._id, now: NOW });
    }
    expect(record.status).toBe('paid');
    expect(checkCommissionConsistency(record, [first, second]).ok).toBe(true);
  });

  test('a commission of ₹0 (no rate found) is closed by a paid invoice, and the check says so', () => {
    const c = computeCommission({ rule: null, sale, sharePct: 100 });
    const record = { _id: 'r0', grossAmount: 0, tdsAmount: 0, netAmount: 0, payouts: c.payouts, payments: [], history: [], status: 'accrued' };
    const invoice = makeInvoice(200000, { status: 'paid' });
    invoice.payments.push({ amount: invoice.netPayable });
    const plan = planInvoiceSettlement(record, invoice, invoice.netPayable);
    expect(plan.amount).toBe(0);
    applyPaymentToRecord(record, { amount: 0, paidAt: NOW, method: 'upi', reference: 'Z', invoiceId: 'inv-1', closeZeroParts: true, now: NOW });
    expect(record.status).toBe('paid');
    expect(checkCommissionConsistency(record, [invoice]).issues.map((i) => i.code)).toEqual(['paid_invoice_zero_commission']);
  });
});

describe('3. consistency check', () => {
  test('a record with no invoices and nothing paid agrees', () => {
    expect(checkCommissionConsistency(makeRecord(), [])).toMatchObject({ ok: true, figures: { net: 190000, paid: 0, outstanding: 190000 } });
  });
  test('draft and rejected invoices are ignored; an approved unpaid one settles nothing yet', () => {
    const record = makeRecord();
    expect(checkCommissionConsistency(record, [makeInvoice(200000, { status: 'draft' }), makeInvoice(200000, { status: 'rejected' }), makeInvoice(200000)]).ok).toBe(true);
  });
  test('catches: parts that do not add up, payments that do not match, a wrong status, overpayment', () => {
    const a = makeRecord(); a.payouts[2].amount = 70000;
    expect(checkCommissionConsistency(a, []).issues.map((i) => i.code)).toContain('parts_do_not_add_up');
    const b = makeRecord(); b.payouts[0].paidAmount = 20000; b.payments.push({ amount: 5000 }); b.status = 'partially_paid';
    expect(checkCommissionConsistency(b, []).issues.map((i) => i.code)).toEqual(['payments_do_not_match_parts']);
    const c = makeRecord(); c.status = 'paid';
    expect(checkCommissionConsistency(c, []).issues.map((i) => i.code)).toEqual(['status_out_of_step']);
    const d = makeRecord({ tdsAmount: 1 });
    expect(checkCommissionConsistency(d, []).issues.map((i) => i.code)).toEqual(['tds_does_not_add_up']);
  });
  test('catches an invoice above the commission, and the CP ledger out of step', () => {
    const record = makeRecord();
    const invoice = makeInvoice(250000, { status: 'paid' });
    invoice.payments.push({ amount: invoice.netPayable });
    applyPaymentToRecord(record, { amount: planInvoiceSettlement(record, invoice, invoice.netPayable).amount, paidAt: NOW, method: 'upi', reference: 'X', invoiceId: 'inv-1', now: NOW });
    const check = checkCommissionConsistency(record, [invoice], { cpPayments: [{ amount: 57000, commissionInvoice: 'inv-1' }] });
    expect(check.issues.map((i) => i.code)).toEqual(['invoice_above_commission', 'cp_ledger_out_of_step']);
    expect(record.status).toBe('paid'); // never settles more than the whole commission
  });
  test('records paid before payment lines existed are judged on what can be known', () => {
    const ok = makeRecord({ status: 'paid' }); ok.payouts.forEach((p) => { p.status = 'paid'; });
    expect(checkCommissionConsistency(ok, [makeInvoice(200000, { status: 'paid' })])).toMatchObject({ ok: true, figures: { legacy: true, paid: 190000 } });
    // A cancelled invoice with nothing paid is not counted.
    expect(checkCommissionConsistency(ok, [makeInvoice(200000, { status: 'cancelled' })]).ok).toBe(true);
  });
});

// ─── 4. Paying (§3.7) ────────────────────────────────────────────────────────

describe('4. a payment needs amount, date, mode and reference', () => {
  const opts = { outstanding: 226000, defaultMethod: null, now: NOW };
  const full = { amount: 100000, paidAt: '2026-12-10', method: 'bank_transfer', reference: ' UTR123 ' };

  test('a complete payment is accepted and tidied', () => {
    expect(normalisePayment(full, opts)).toEqual({
      amount: 100000, paidAt: new Date('2026-12-10'), method: 'bank_transfer', reference: 'UTR123', note: '',
    });
    // The fuller field names are understood too.
    expect(normalisePayment({ amount: '500.129', paymentDate: '2026-12-01', mode: 'cheque', referenceNumber: '004512', note: 'HDFC' }, opts))
      .toEqual({ amount: 500.13, paidAt: new Date('2026-12-01'), method: 'cheque', reference: '004512', note: 'HDFC' });
  });

  test('the reference and the mode are required, with plain messages', () => {
    const noRef = thrown(() => normalisePayment({ ...full, reference: '   ' }, opts));
    expect(noRef.statusCode).toBe(400);
    expect(noRef.message).toBe('Enter the payment reference: the UTR, cheque number or receipt number.');
    const noMethod = thrown(() => normalisePayment({ ...full, method: undefined }, opts));
    expect(noMethod.statusCode).toBe(400);
    const badMethod = thrown(() => normalisePayment({ ...full, method: 'barter' }, opts));
    expect(badMethod.message).toBe(noMethod.message);
    for (const err of [noRef, noMethod]) expect(readsPlain(err.message)).toBe(true);
  });

  test('more than what is outstanding is refused; so is zero, a negative or junk', () => {
    const over = thrown(() => normalisePayment({ ...full, amount: 226000.01 }, opts));
    expect(over.statusCode).toBe(400);
    expect(over.message).toBe('You cannot pay more than what is outstanding. Outstanding is ₹2,26,000.');
    expect(readsPlain(over.message)).toBe(true);
    for (const amount of [0, -1, 'abc']) expect(thrown(() => normalisePayment({ ...full, amount }, opts)).statusCode).toBe(400);
    expect(normalisePayment({ ...full, amount: 226000 }, opts).amount).toBe(226000);
    const nothingDue = thrown(() => normalisePayment(full, { ...opts, outstanding: 0 }));
    expect(nothingDue.statusCode).toBe(409);
  });

  test('a date that is not a date, or is in the future, is refused', () => {
    expect(thrown(() => normalisePayment({ ...full, paidAt: 'yesterday-ish' }, opts)).message).toBe('The payment date is not a valid date.');
    expect(thrown(() => normalisePayment({ ...full, paidAt: '2027-01-15' }, opts)).message).toBe('The payment date cannot be in the future.');
  });

  test('what the existing invoice screens send still works: no amount means all that is outstanding, no date means today', () => {
    // CommissionBillsPanel sends { reference, method }; DevCommissionInvoiceCard adds paidAt.
    expect(normalisePayment({ reference: 'UTR9', method: 'upi' }, { ...opts, defaultMethod: 'bank_transfer' }))
      .toEqual({ amount: 226000, paidAt: NOW, method: 'upi', reference: 'UTR9', note: '' });
    expect(normalisePayment({ reference: 'UTR9' }, { ...opts, defaultMethod: 'bank_transfer' }).method).toBe('bank_transfer');
    // Where there is no safe default (a recovery), the amount must be given.
    expect(thrown(() => normalisePayment({ reference: 'R', method: 'upi' }, { ...opts, defaultAmountToOutstanding: false })).statusCode).toBe(400);
  });
});

describe('4. part payment figures', () => {
  test('invoice: unpaid, partly paid, paid, and invoices paid before part payment existed', () => {
    const inv = makeInvoice(200000);
    expect(invoicePaymentFigures(inv)).toEqual({ total: 226000, paid: 0, outstanding: 226000, paymentStatus: 'unpaid' });
    inv.payments.push({ amount: 100000 });
    expect(invoicePaymentFigures(inv)).toEqual({ total: 226000, paid: 100000, outstanding: 126000, paymentStatus: 'partly_paid' });
    inv.payments.push({ amount: 126000 });
    expect(invoicePaymentFigures(inv)).toEqual({ total: 226000, paid: 226000, outstanding: 0, paymentStatus: 'paid' });
    expect(invoicePaymentFigures(makeInvoice(200000, { status: 'paid', payments: undefined })))
      .toEqual({ total: 226000, paid: 226000, outstanding: 0, paymentStatus: 'paid' });
    // A cancelled invoice has nothing outstanding, whatever was paid.
    expect(invoicePaymentFigures(makeInvoice(200000, { status: 'cancelled', payments: [{ amount: 50000 }] })))
      .toMatchObject({ paid: 50000, outstanding: 0 });
  });

  test('the invoice stores each payment and where it stands', () => {
    for (const path of ['payments', 'amountPaid', 'paymentStatus']) expect(CommissionInvoice.schema.path(path)).toBeDefined();
    expect(CommissionInvoice.schema.path('paymentStatus').enumValues).toEqual(['unpaid', 'partly_paid', 'paid']);
    // 'approved' until paid in full — no new invoice status for older screens to trip on.
    expect(CommissionInvoice.schema.path('status').enumValues).toEqual(['draft', 'submitted', 'approved', 'rejected', 'paid', 'cancelled']);
    const line = CommissionInvoice.schema.path('payments').schema;
    for (const f of ['amount', 'paidAt', 'method', 'reference']) expect(line.path(f).isRequired).toBe(true);
    for (const path of ['payments', 'payouts.paidAmount']) expect(CommissionRecord.schema.path(path)).toBeDefined();
  });

  test('a part of a commission becomes paid only when paid in full', () => {
    const record = makeRecord();
    const first = allocateToPayouts(record.payouts, 20000, { payoutIndex: 0, paidOn: NOW });
    expect(first).toEqual({ lines: [{ payoutIndex: 0, label: 'On booking', amount: 20000 }], allocated: 20000, unallocated: 0 });
    expect(record.payouts[0]).toMatchObject({ status: 'pending', paidAmount: 20000 });
    expect(recordStatusFromPayouts(record)).toBe('partially_paid');
    allocateToPayouts(record.payouts, 37000, { payoutIndex: 0, paidOn: NOW });
    expect(record.payouts[0]).toMatchObject({ status: 'paid', paidAmount: 57000 });
    expect(record.payouts[1]).toMatchObject({ status: 'pending', paidAmount: 0 });
    // Money never spills past the part it was paid against.
    expect(allocateToPayouts(record.payouts, 60000, { payoutIndex: 1 })).toMatchObject({ allocated: 57000, unallocated: 3000 });
    expect(recordStatusFromPayouts({ status: 'cancelled', payouts: record.payouts })).toBe('cancelled');
    expect(recordStatusFromPayouts({ payouts: [{ status: 'pending', amount: 10 }] })).toBe('accrued');
  });

  test('the model method agrees with the pure status rule', () => {
    const rec = new CommissionRecord({ organization: oid(), sale: oid(), channelPartner: oid(), payouts: makeRecord().payouts });
    rec.payouts[0].paidAmount = 100;
    rec.recomputeStatus();
    expect(rec.status).toBe('partially_paid');
    rec.payouts.forEach((p) => { p.status = 'paid'; });
    rec.recomputeStatus();
    expect(rec.status).toBe('paid');
  });

  test('the channel partner ledger status', () => {
    expect(cpLedgerStatus({ currentStatus: 'pending', expectedAmount: 200000, payments: [] })).toBe('pending');
    expect(cpLedgerStatus({ currentStatus: 'pending', expectedAmount: 200000, payments: [{ amount: 57000 }] })).toBe('partially_paid');
    expect(cpLedgerStatus({ currentStatus: 'pending', expectedAmount: 200000, payments: [{ amount: 200000 }] })).toBe('paid');
    expect(cpLedgerStatus({ currentStatus: 'written_off', expectedAmount: 200000, payments: [{ amount: 200000 }], recordFullyPaid: true })).toBe('written_off');
  });
});

describe('4. the same commission cannot be paid twice', () => {
  const user = { _id: 'dev-user', organization: 'dev-org' };
  const originals = {};
  const stub = (model, name, impl) => {
    originals[`${model.modelName}.${name}`] = [model, name, model[name]];
    model[name] = jest.fn(impl);
    return model[name];
  };
  let record;
  let openInvoices;
  beforeEach(() => {
    record = { ...makeRecord(), increment: jest.fn(), save: jest.fn(async () => {}) };
    openInvoices = [];
    stub(CommissionRecord, 'findOne', async () => record);
    stub(CommissionRecord, 'findById', async () => record);
    stub(ChannelPartner, 'findById', () => chain({ channelPartnerOrg: null })); // a firm not on the platform
    stub(ChannelPartner, 'findOne', () => chain(null));
    stub(CommissionInvoice, 'find', () => chain(openInvoices));
    stub(Lead, 'findById', () => chain(null));
    stub(Prospect, 'findById', async () => null);
  });
  afterEach(() => {
    Object.values(originals).forEach(([model, name, fn]) => { model[name] = fn; });
    jest.clearAllMocks();
  });
  const rejection = async (promise) => promise.then(() => null, (err) => err);

  test('paying a commission directly is refused while a sent or approved invoice exists for it', async () => {
    openInvoices = [{ _id: 'inv-1', status: 'approved', invoiceNumber: 'CP-INV-2026-27-0001' }];
    const err = await rejection(paymentService.payCommissionPayout('rec-1', 0, { method: 'upi', reference: 'U1' }, user));
    expect(err.statusCode).toBe(409);
    expect(err.message).toBe('The channel partner has sent an invoice for this commission. Record the payment on that invoice so it is not paid twice.');
    expect(readsPlain(err.message)).toBe(true);
    expect(record.save).not.toHaveBeenCalled();
    expect(record.payouts[0].status).toBe('pending');
    // Sent or approved — for this record or this CP's booking. A draft does not
    // block (tests/unit/cpStage1Tidy.test.js).
    expect(CommissionInvoice.find).toHaveBeenCalledWith({
      $or: [{ commissionRecord: 'rec-1' }],
      status: { $in: ['submitted', 'approved'] },
    });
  });

  test('paying directly with nothing but a click is refused: mode and reference are required', async () => {
    // Before: PUT …/payouts/0/pay with no body marked the part paid — no amount, date or reference.
    const err = await rejection(paymentService.payCommissionPayout('rec-1', 0, {}, user));
    expect(err.statusCode).toBe(400);
    expect(record.save).not.toHaveBeenCalled();
    const noRef = await rejection(paymentService.payCommissionPayout('rec-1', 0, { method: 'upi' }, user));
    expect(noRef.message).toBe('Enter the payment reference: the UTR, cheque number or receipt number.');
  });

  test('a direct payment records amount, date, mode and reference; part payment keeps the rest outstanding', async () => {
    const part = await paymentService.payCommissionPayout('rec-1', 0, { amount: 20000, paidAt: '2026-12-01', method: 'cheque', reference: '004512' }, user);
    expect(part.record.payouts[0]).toMatchObject({ status: 'pending', paidAmount: 20000 });
    expect(part.record.status).toBe('partially_paid');
    expect(part.record.payments[0]).toMatchObject({ amount: 20000, paidOn: new Date('2026-12-01'), method: 'cheque', reference: '004512', payoutIndex: 0, invoice: null, recordedBy: 'dev-user' });
    expect(part.payment).toMatchObject({ amount: 20000, net: 190000, paid: 20000, outstanding: 170000 });
    expect(record.increment).toHaveBeenCalled(); // guarded against a change made in between

    const over = await rejection(paymentService.payCommissionPayout('rec-1', 0, { amount: 37000.5, method: 'upi', reference: 'U2' }, user));
    expect(over.message).toBe('You cannot pay more than what is outstanding. Outstanding is ₹37,000.');
    const sameRef = await rejection(paymentService.payCommissionPayout('rec-1', 0, { amount: 100, method: 'cheque', reference: '004512' }, user));
    expect(sameRef.statusCode).toBe(409);

    // No amount: all that is outstanding on that part, dated today.
    const rest = await paymentService.payCommissionPayout('rec-1', 0, { method: 'upi', reference: 'U3' }, user);
    expect(rest.record.payouts[0]).toMatchObject({ status: 'paid', paidAmount: 57000 });
    expect(rest.record.payouts[1].status).toBe('pending');
    expect(checkCommissionConsistency(record, []).ok).toBe(true);

    // Paid already: nothing is recorded again.
    const again = await paymentService.payCommissionPayout('rec-1', 0, { method: 'upi', reference: 'U4' }, user);
    expect(again.alreadyPaid).toBe(true);
    expect(record.payments).toHaveLength(2);
  });

  test('a cancelled commission, a ₹0 commission and another developer\'s commission cannot be paid', async () => {
    record.status = 'cancelled';
    expect((await rejection(paymentService.payCommissionPayout('rec-1', 0, { method: 'upi', reference: 'U' }, user))).statusCode).toBe(409);
    record.status = 'accrued';
    record.payouts[0].amount = 0;
    expect((await rejection(paymentService.payCommissionPayout('rec-1', 0, { method: 'upi', reference: 'U' }, user))).message).toContain('₹0');
    expect((await rejection(paymentService.payCommissionPayout('rec-1', 9, { method: 'upi', reference: 'U' }, user))).statusCode).toBe(404);
    CommissionRecord.findOne = jest.fn(async () => null);
    expect((await rejection(paymentService.payCommissionPayout('rec-1', 0, { method: 'upi', reference: 'U' }, user))).statusCode).toBe(404);
    expect(CommissionRecord.findOne).toHaveBeenCalledWith({ _id: 'rec-1', organization: 'dev-org' });
  });

  test('an invoice payment is refused when part of the commission was already paid directly', async () => {
    const paidDirectly = makeRecord();
    applyPaymentToRecord(paidDirectly, { amount: 57000, paidAt: NOW, method: 'upi', reference: 'D1', payoutIndex: 0, now: NOW });
    const invoice = makeInvoice(200000);
    const err = thrown(() => paymentService.assertInvoicePaymentFitsRecord(paidDirectly, invoice, invoice.netPayable));
    expect(err.statusCode).toBe(409);
    expect(err.message).toContain('Only ₹1,33,000 of commission is still unpaid');
    // A payment that fits what is still unpaid is fine.
    expect(thrown(() => paymentService.assertInvoicePaymentFitsRecord(paidDirectly, invoice, 150000))).toBeNull();
    expect(thrown(() => paymentService.assertInvoicePaymentFitsRecord(makeRecord({ status: 'cancelled' }), invoice, 1000)).statusCode).toBe(409);
    expect(thrown(() => paymentService.assertInvoicePaymentFitsRecord(null, invoice, 1000))).toBeNull();
  });

  describe('recording a payment on an invoice', () => {
    let invoice;
    let saved;
    beforeEach(() => {
      invoice = { ...makeInvoice(200000), developerOrg: 'dev-org', cpOrg: 'cp-org', sale: 'sale-1', lead: 'lead-1', prospect: null, commissionRecord: 'rec-1' };
      saved = null;
      stub(CommissionInvoice, 'findById', async () => invoice);
      stub(CommissionInvoice, 'findOneAndUpdate', async (filter, update) => {
        saved = { filter, update };
        invoice = { ...invoice, ...update.$set, payments: [...invoice.payments, update.$push.payments], history: [...invoice.history, update.$push.history] };
        return { ...invoice, toObject: () => ({ ...invoice }) };
      });
    });

    test('part payment: the invoice stays approved, shows what is outstanding, and settles its share of the commission', async () => {
      const out = await invoiceService.recordPayment('inv-1', { amount: 100000, paidAt: '2026-12-05', method: 'bank_transfer', reference: 'UTR-A' }, user);
      expect(out).toMatchObject({ status: 'approved', paymentStatus: 'partly_paid', amountPaid: 100000, outstandingAmount: 126000, paymentReference: 'UTR-A' });
      expect(out.payments[0]).toMatchObject({ amount: 100000, paidAt: new Date('2026-12-05'), method: 'bank_transfer', reference: 'UTR-A', recordedBy: 'dev-user' });
      expect(saved.update.$set.status).toBeUndefined();
      // Saved only if no other payment slipped in between.
      expect(saved.filter).toEqual({ _id: 'inv-1', status: 'approved', 'payments.0': { $exists: false } });
      expect(recordPaymentFigures(record).paid).toBe(84070.8);
      expect(record.status).toBe('partially_paid');
      expect(notifyUsersWithPermission).toHaveBeenCalledWith(expect.objectContaining({
        organizationId: 'cp-org', type: 'commission_invoice_paid', title: 'Part payment on invoice CP-INV-2026-27-0001',
        relatedEntity: expect.objectContaining({ entityType: 'CommissionInvoice', entityId: 'inv-1' }),
      }));

      const over = await rejection(invoiceService.recordPayment('inv-1', { amount: 126000.5, method: 'upi', reference: 'UTR-B' }, user));
      expect(over.message).toBe('You cannot pay more than what is outstanding. Outstanding is ₹1,26,000.');
      const sameRef = await rejection(invoiceService.recordPayment('inv-1', { amount: 1000, method: 'upi', reference: 'UTR-A' }, user));
      expect(sameRef.statusCode).toBe(409);

      // What the existing screen sends — { reference, method } — pays the rest.
      const rest = await invoiceService.recordPayment('inv-1', { reference: 'UTR-C', method: 'upi' }, user);
      expect(rest).toMatchObject({ status: 'paid', paymentStatus: 'paid', amountPaid: 226000, outstandingAmount: 0 });
      expect(saved.filter['payments.1']).toEqual({ $exists: false });
      expect(record.payouts.map((p) => p.status)).toEqual(['paid', 'paid', 'paid']);
      expect(record.status).toBe('paid');
      expect(checkCommissionConsistency(record, [invoice]).ok).toBe(true);

      const again = await rejection(invoiceService.recordPayment('inv-1', { reference: 'UTR-D' }, user));
      expect(again.message).toBe('This invoice is already paid in full.');
    });

    test('a reference is always required, the invoice must be approved, and it must be the caller\'s', async () => {
      expect((await rejection(invoiceService.recordPayment('inv-1', { amount: 1000 }, user))).statusCode).toBe(400);
      invoice.status = 'submitted';
      expect((await rejection(invoiceService.recordPayment('inv-1', { reference: 'R' }, user))).statusCode).toBe(409);
      invoice.status = 'approved';
      expect((await rejection(invoiceService.recordPayment('inv-1', { reference: 'R' }, { _id: 'x', organization: 'other-dev' }))).statusCode).toBe(404);
      expect(CommissionInvoice.findOneAndUpdate).not.toHaveBeenCalled();
    });

    test('nothing is saved when the commission was already paid directly, or when someone else paid first', async () => {
      applyPaymentToRecord(record, { amount: 190000, paidAt: NOW, method: 'upi', reference: 'D', now: NOW });
      const err = await rejection(invoiceService.recordPayment('inv-1', { reference: 'R' }, user));
      expect(err.statusCode).toBe(409);
      expect(CommissionInvoice.findOneAndUpdate).not.toHaveBeenCalled();

      record = { ...makeRecord(), increment: jest.fn(), save: jest.fn(async () => {}) };
      CommissionInvoice.findOneAndUpdate = jest.fn(async () => null); // the invoice changed in between
      const clash = await rejection(invoiceService.recordPayment('inv-1', { reference: 'R' }, user));
      expect(clash.statusCode).toBe(409);
      expect(clash.message).toBe('This invoice was changed by someone else just now. Open it again and retry.');
      expect(record.save).not.toHaveBeenCalled();
    });
  });
});

// ─── 5. Cancellation after commission was paid (journey 35) ─────────────────

describe('5. commission to recover', () => {
  const cancelledSale = { _id: 'sale-1', organization: 'dev-org', salePrice: 10000000, lead: 'lead-1', cancelledAt: NOW };

  test('unpaid commission is cancelled; paid commission is flagged and the record is closed', () => {
    const unpaid = makeRecord();
    expect(applySaleCancellationToCommissionRecord(unpaid, { actorId: 'u' })).toBe('cancelled');
    expect(unpaid.status).toBe('cancelled');
    expect(buildRecoveryEntry({ record: unpaid, sale: cancelledSale })).toBeNull();

    // Before: a history note "needs manual reconciliation" and nothing else.
    const partPaid = makeRecord();
    applyPaymentToRecord(partPaid, { amount: 57000, paidAt: NOW, method: 'upi', reference: 'U1', payoutIndex: 0, now: NOW });
    expect(applySaleCancellationToCommissionRecord(partPaid, { actorId: 'u' })).toBe('flagged');
    expect(partPaid.status).toBe('cancelled'); // the unpaid parts can no longer be paid
    expect(partPaid.history.at(-1).action).toBe('sale_cancelled_paid_commission_to_recover');
    expect(partPaid.history.at(-1).note).toContain('₹57,000');
    // Cancelling again does not flag it twice.
    expect(applySaleCancellationToCommissionRecord(partPaid, { actorId: 'u' })).toBe('unchanged');

    // A part payment (no part fully paid) is money out too.
    const sliver = makeRecord();
    applyPaymentToRecord(sliver, { amount: 1000, paidAt: NOW, method: 'upi', reference: 'U2', payoutIndex: 0, now: NOW });
    expect(applySaleCancellationToCommissionRecord(sliver, { actorId: 'u' })).toBe('flagged');
  });

  test('the entry: amount paid, booking, date, reason, status "to recover"', () => {
    const record = makeRecord();
    applyPaymentToRecord(record, { amount: 114000, paidAt: NOW, method: 'upi', reference: 'U1', now: NOW });
    const entry = buildRecoveryEntry({ record, sale: cancelledSale, cpOrgId: 'cp-org', prospectId: 'p-1', reason: 'Buyer withdrew', actorId: 'approver', now: NOW });
    expect(entry).toMatchObject({
      organization: 'dev-org', channelPartner: 'cp-shadow-1', cpOrg: 'cp-org', sale: 'sale-1', commissionRecord: 'rec-1', prospect: 'p-1',
      amount: 114000, amountRecovered: 0, reason: 'Booking cancelled: Buyer withdrew', bookingCancelledAt: NOW, status: 'to_recover', createdBy: 'approver',
    });
    expect(buildRecoveryEntry({ record, sale: cancelledSale }).reason).toBe('Booking cancelled after commission was paid');
    expect(RECOVERY_STATUSES).toEqual(['to_recover', 'recovered', 'written_off']);
    expect(CommissionRecovery.schema.path('status').enumValues).toEqual(RECOVERY_STATUSES);
    // One entry per commission record, even if the booking is cancelled twice.
    expect(CommissionRecovery.schema.indexes().some(([keys, o]) => keys.commissionRecord === 1 && o.unique)).toBe(true);
    const doc = new CommissionRecovery({ ...entry, history: [], organization: oid(), channelPartner: oid(), cpOrg: oid(), sale: oid(), commissionRecord: oid(), prospect: oid(), createdBy: oid() });
    expect(doc.validateSync()).toBeUndefined();
  });

  test('a part-paid invoice cancelled with the booking says what was paid', () => {
    const inv = makeInvoice(200000, { payments: [{ amount: 100000 }] });
    markCommissionInvoiceCancelled(inv, { actorId: 'u', actorOrgId: 'o' });
    expect(inv.status).toBe('cancelled');
    expect(inv.history[0].note).toContain('₹1,00,000 was already paid');
  });

  describe('cancelling a booking shared between two channel partners', () => {
    const makeDeps = () => {
      const paid = { ...makeRecord({ _id: 'rec-a', channelPartner: 'cp-a' }), save: jest.fn(async () => {}) };
      applyPaymentToRecord(paid, { amount: 190000, paidAt: NOW, method: 'upi', reference: 'U1', now: NOW });
      const unpaid = { ...makeRecord({ _id: 'rec-b', channelPartner: 'cp-b' }), save: jest.fn(async () => {}) };
      const created = [];
      return {
        records: [paid, unpaid], created,
        CommissionInvoice: { find: jest.fn(async () => []) },
        CommissionRecord: { find: jest.fn(async () => [paid, unpaid]) },
        ChannelPartner: { findById: jest.fn((id) => chain({ channelPartnerOrg: id === 'cp-a' ? 'cp-org-a' : 'cp-org-b' })) },
        Lead: { findById: jest.fn(() => chain({ sourceProspect: 'p-1' })) },
        Prospect: { findOne: jest.fn((q) => chain(q.organization === 'cp-org-a' ? { _id: 'p-1' } : null)) },
        CommissionRecovery: { create: jest.fn(async (entry) => { created.push(entry); return { ...entry, _id: 'recov-1' }; }) },
        createNotification: jest.fn(async () => {}),
        notifyUsersWithPermission: jest.fn(async () => {}),
      };
    };
    const args = {
      sale: cancelledSale, wasCpAttributed: true,
      cpPartners: [{ channelPartner: 'cp-a', agentUser: 'agent-a' }, { channelPartner: 'cp-b', agentUser: 'agent-b' }],
      actorId: 'approver', actorOrgId: 'dev-org', reason: 'Buyer withdrew',
    };

    test('paid commission gets a "to recover" entry and both sides are told', async () => {
      const deps = makeDeps();
      const outcome = await cleanUpCommissionAfterSaleCancellation(args, deps);
      expect(outcome).toEqual({ invoicesCancelled: 0, recordsCancelled: 1, recordsFlagged: 1, recoveriesCreated: 1, notified: true });
      expect(deps.records.map((r) => r.status)).toEqual(['cancelled', 'cancelled']);
      expect(deps.created).toHaveLength(1);
      expect(deps.created[0]).toMatchObject({ commissionRecord: 'rec-a', cpOrg: 'cp-org-a', prospect: 'p-1', amount: 190000, status: 'to_recover', reason: 'Booking cancelled: Buyer withdrew' });

      const recoveryNotices = deps.notifyUsersWithPermission.mock.calls.map((c) => c[0]).filter((n) => n.type === 'commission_recovery_created');
      expect(recoveryNotices.map((n) => [n.organizationId, n.permission])).toEqual([
        ['dev-org', 'channel_partners:manage_commissions'],
        ['cp-org-a', 'cp_commission_invoices:view'],
      ]);
      expect(recoveryNotices[1].message).toContain('₹1,90,000');
      expect(recoveryNotices[1].relatedEntity).toEqual({ entityType: 'Sale', entityId: 'sale-1' });
      for (const type of ['commission_recovery_created', 'commission_recovery_updated']) {
        expect(Notification.schema.path('type').enumValues).toContain(type);
      }
    });

    test('every channel partner on the booking is told it was cancelled, not only the first (B9)', async () => {
      const deps = makeDeps();
      await cleanUpCommissionAfterSaleCancellation(args, deps);
      const direct = deps.createNotification.mock.calls.map((c) => [c[0].recipient, c[0].organization, c[0].type]);
      expect(direct).toEqual([['agent-a', 'cp-org-a', 'sale_cancelled'], ['agent-b', 'cp-org-b', 'sale_cancelled']]);
      const broadcast = deps.notifyUsersWithPermission.mock.calls.map((c) => c[0]).filter((n) => n.type === 'sale_cancelled');
      expect(broadcast.map((n) => [n.organizationId, n.excludeUserIds])).toEqual([['cp-org-a', ['agent-a']], ['cp-org-b', ['agent-b']]]);
    });

    test('cancelling the same booking twice does not list the amount twice', async () => {
      const deps = makeDeps();
      deps.CommissionRecovery.create = jest.fn(async () => { throw Object.assign(new Error('E11000'), { code: 11000 }); });
      const outcome = await cleanUpCommissionAfterSaleCancellation(args, deps);
      expect(outcome.recoveriesCreated).toBe(0);
      expect(deps.notifyUsersWithPermission.mock.calls.some((c) => c[0].type === 'commission_recovery_created')).toBe(false);
    });
  });

  describe('marking an entry recovered or written off', () => {
    const makeEntry = () => ({ _id: 'e1', organization: 'dev-org', cpOrg: 'cp-org', sale: 'sale-1', amount: 190000, amountRecovered: 0, status: 'to_recover', recoveries: [], history: [] });

    test('recovered needs amount, mode and reference; part recovery keeps it open', () => {
      const entry = makeEntry();
      expect(thrown(() => applyRecovery(entry, { method: 'upi', reference: 'R1' }, { now: NOW })).message).toBe('Enter the amount that was paid.');
      expect(thrown(() => applyRecovery(entry, { amount: 1000, reference: 'R1' }, { now: NOW })).statusCode).toBe(400);
      expect(thrown(() => applyRecovery(entry, { amount: 1000, method: 'upi' }, { now: NOW })).statusCode).toBe(400);
      expect(thrown(() => applyRecovery(entry, { amount: 190001, method: 'upi', reference: 'R1' }, { now: NOW })).message)
        .toBe('You cannot pay more than what is outstanding. Outstanding is ₹1,90,000.');
      expect(entry.recoveries).toHaveLength(0);

      applyRecovery(entry, { amount: 90000, recoveredOn: '2026-12-11', method: 'bank_transfer', reference: 'R1', note: 'first part' }, { userId: 'dev-user', now: NOW });
      expect(entry.status).toBe('to_recover');
      expect(entry.recoveries[0]).toMatchObject({ amount: 90000, recoveredOn: new Date('2026-12-11'), method: 'bank_transfer', reference: 'R1', note: 'first part', recordedBy: 'dev-user' });
      expect(recoveryFigures(entry)).toEqual({ amount: 190000, recovered: 90000, outstanding: 100000 });
      expect(presentRecovery(entry)).toMatchObject({ amountRecovered: 90000, outstandingAmount: 100000 });

      applyRecovery(entry, { amount: 100000, method: 'cheque', reference: 'R2' }, { userId: 'dev-user', now: NOW });
      expect(entry.status).toBe('recovered');
      expect(entry.closedAt).toBe(NOW);
      expect(recoveryFigures(entry).outstanding).toBe(0);
      expect(thrown(() => applyRecovery(entry, { amount: 1, method: 'upi', reference: 'R3' }, { now: NOW })).statusCode).toBe(409);
      expect(thrown(() => applyWriteOff(entry, { reason: 'too late' }, { now: NOW })).statusCode).toBe(409);
    });

    test('written off needs a reason and writes off only what is still outstanding', () => {
      const entry = makeEntry();
      const noReason = thrown(() => applyWriteOff(entry, { reason: '  ' }, { now: NOW }));
      expect(noReason.statusCode).toBe(400);
      expect(noReason.message).toBe('Give a reason for writing this amount off.');
      applyRecovery(entry, { amount: 40000, method: 'upi', reference: 'R1' }, { now: NOW });
      applyWriteOff(entry, { reason: 'Firm has closed' }, { userId: 'owner', now: NOW });
      expect(entry.status).toBe('written_off');
      expect(entry.writeOff).toEqual({ reason: 'Firm has closed', amount: 150000, by: 'owner', at: NOW });
      expect(recoveryFigures(entry).outstanding).toBe(0);
      expect(thrown(() => applyRecovery(entry, { amount: 1, method: 'upi', reference: 'R2' }, { now: NOW })).statusCode).toBe(409);
    });

    test('writing off has its own permission; the notices read plainly for each side', () => {
      expect(PERMISSIONS.CHANNEL_PARTNERS.WRITE_OFF_COMMISSION_RECOVERY).toBe('channel_partners:write_off_commission_recovery');
      expect(ALL_PERMISSIONS).toContain('channel_partners:write_off_commission_recovery');
      const entry = makeEntry();
      const cp = buildRecoveryNotification({ entry, forCp: true, event: 'written_off', actorId: 'u' });
      expect(cp).toMatchObject({ organization: 'cp-org', type: 'commission_recovery_updated', actionUrl: '/partner/commission#to-return' });
      expect(cp.message).toContain('Nothing more is due from you');
      const dev = buildRecoveryNotification({ entry, forCp: false, event: 'created' });
      expect(dev).toMatchObject({ organization: 'dev-org', type: 'commission_recovery_created', actionUrl: '/channel-partners/commission-records?tab=recover' });
    });
  });
});

// ─── 6. Bookings shared between channel partners (B9) ────────────────────────

describe('6. every channel partner on a shared booking', () => {
  const lead = { channelPartnerAttribution: { partners: [
    { channelPartner: 'cp-a', agentUser: 'agent-a', sharePct: 60 },
    { channelPartner: 'cp-b', agentUser: 'agent-b', sharePct: 40 },
  ] } };

  test('each attributed channel partner is returned with their share and their own agent', () => {
    // Before: partners[0] only.
    const booking = { channelPartnerAttribution: { viaChannelPartner: true, partners: [
      { channelPartner: 'cp-a', sharePct: 60 }, { channelPartner: 'cp-b', sharePct: 40 },
    ] } };
    expect(attributedPartners(booking, lead)).toEqual([
      { channelPartner: 'cp-a', sharePct: 60, agentUser: 'agent-a' },
      { channelPartner: 'cp-b', sharePct: 40, agentUser: 'agent-b' },
    ]);
  });

  test('the booking is the authority when its channel partners were changed after booking; the lead is the fallback', () => {
    const edited = { channelPartnerAttribution: { viaChannelPartner: true, partners: [
      { channelPartner: 'cp-b', sharePct: 50 }, { channelPartner: 'cp-c', sharePct: 50 }, { channelPartner: 'cp-c', sharePct: 50 }, { sharePct: 0 },
    ] } };
    expect(attributedPartners(edited, lead)).toEqual([
      { channelPartner: 'cp-b', sharePct: 50, agentUser: 'agent-b' },
      { channelPartner: 'cp-c', sharePct: 50, agentUser: null },
    ]);
    expect(attributedPartners({ channelPartnerAttribution: { viaChannelPartner: false, partners: [] } }, lead).map((p) => p.channelPartner)).toEqual(['cp-a', 'cp-b']);
    expect(attributedPartners({}, {})).toEqual([]);
  });

  test('each draft is for that channel partner\'s own share', () => {
    const forShare = (sharePct) => computeCommission({ rule: milestoneRule, sale, sharePct }).grossAmount;
    expect([forShare(60), forShare(40)]).toEqual([120000, 80000]);
    // The developer's record for this CP comes first; the CP's own figure is the fallback.
    expect(invoiceService.pickDraftBaseAmount({ recordGross: 80000, prospectExpected: 200000 })).toBe(80000);
    expect(invoiceService.pickDraftBaseAmount({ recordGross: 0, prospectExpected: 200000 })).toBe(200000);
    expect(invoiceService.pickDraftBaseAmount({})).toBe(0);
  });

  test('the "invoice ready" notice carries a link the notification model keeps', () => {
    const n = buildInvoiceReadyNotification({ cpOrgId: 'cp-org-b', developerName: 'Skyline Homes', triggerPct: 0.2, draftInvoiceId: 'inv-9', saleId: 'sale-1', actorUserId: 'u' });
    expect(n).toMatchObject({ organization: 'cp-org-b', type: 'commission_invoice_ready', relatedEntity: { entityType: 'CommissionInvoice', entityId: 'inv-9' } });
    expect(n.message).toContain('Skyline Homes have crossed 20%');
    expect(n.message).toContain('for your share');
    expect(buildInvoiceReadyNotification({ cpOrgId: 'c', developerName: 'D', triggerPct: 0.2, draftInvoiceId: null, saleId: 'sale-1' }).relatedEntity)
      .toEqual({ entityType: 'Sale', entityId: 'sale-1' });
  });
});
