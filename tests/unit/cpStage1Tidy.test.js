// tests/unit/cpStage1Tidy.test.js
// DB-free tests for the loose ends left between the channel partner privacy
// work and the commission money work:
//   1. the CP's view of the developer's commission entry shows the rate and part payments
//   2. the old "mark payout paid" handler is gone
//   3. a notice about a shared lead goes to every channel partner on it
//   4. commission invoices are shaped per side: an allow-list for the channel
//      partner, hidden bank account number and PAN for developer users who do
//      not pay commission
//   5. the invoice's bank account number and PAN are encrypted in the database,
//      and invoices saved before that still read
//   6. a draft invoice does not block a direct payment; the same commission
//      still cannot be paid twice
//   7. a channel partner removed from a booking after being paid is listed "to recover"
// Models are used for their schemas and with their query methods replaced; nothing
// here opens a database connection.
import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const createNotification = jest.fn(async () => ({}));
const notifyUsersWithPermission = jest.fn(async () => ({ sent: 1 }));
jest.unstable_mockModule('../../services/notificationService.js', () => ({
  createNotification,
  notifyUsersWithPermission,
  default: { createNotification, notifyUsersWithPermission },
}));

const {
  cpCommissionRecordView, cpNotifyTargets, cpClientFor,
  CP_COMMISSION_RECORD_VIEW_FIELDS, CP_COMMISSION_RATE_FIELDS, CP_COMMISSION_PAYOUT_FIELDS,
} = await import('../../utils/cpLeadView.js');
const {
  cpInvoiceView, developerInvoiceView, commissionIsPercentOfBookingPrice, CP_INVOICE_VIEW_FIELDS,
} = await import('../../utils/commissionInvoiceView.js');
const { canSeeFullPayoutDetails } = await import('../../utils/channelPartnerView.js');
const { PERMISSIONS } = await import('../../config/permissions.js');
const { computeCommission, applyPaymentToRecord, recordPaymentFigures, checkCommissionConsistency } =
  await import('../../utils/commissionMoney.js');
const { buildRecoveryEntry, buildRecoveryNotification, RECOVERY_CAUSES } = await import('../../utils/commissionRecovery.js');
const { encrypt, decrypt, isEncrypted } = await import('../../utils/encryption.js');
const { default: CommissionInvoice, COMMISSION_INVOICE_ENCRYPTED_FIELDS } = await import('../../models/commissionInvoiceModel.js');
const { default: CommissionRecord } = await import('../../models/commissionRecordModel.js');
const { default: CommissionRecovery } = await import('../../models/commissionRecoveryModel.js');
const { default: ChannelPartner } = await import('../../models/channelPartnerModel.js');
const { default: Organization } = await import('../../models/organizationModel.js');
const { default: Prospect } = await import('../../models/prospectModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const paymentService = await import('../../services/commissionPaymentService.js');
const invoiceService = await import('../../services/commissionInvoiceService.js');
const {
  applyAttributionRemovalToCommissionRecord, applySaleCancellationToCommissionRecord, listPaidCommissionToRecover,
} = await import('../../services/saleCancellationService.js');
const { planInvoiceEncryption } = await import('../../scripts/encryptCommissionInvoicePartyDetails.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// The text of one function: from its first line to the next top-level declaration.
const fnBody = (src, startMarker) => {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`not found: ${startMarker}`);
  const rest = src.slice(start + startMarker.length);
  const next = rest.search(/\n(?:export )?(?:const|async function|function) |\n\/\*\*\n/);
  return next < 0 ? rest : rest.slice(0, next);
};

const oid = () => new mongoose.Types.ObjectId();
const NOW = new Date('2026-12-12T10:00:00Z');
const chain = (value) => {
  const q = { select: () => q, sort: () => q, limit: () => q, populate: () => q, lean: async () => value, then: (res, rej) => Promise.resolve(value).then(res, rej) };
  return q;
};
const rejection = async (promise) => promise.then(() => null, (err) => err);
const thrown = (fn) => { try { fn(); } catch (err) { return err; } return null; };
// The standard for a message shown to a user: short, a sentence, nothing technical.
const readsPlain = (message) =>
  message.length >= 8 && message.length <= 200 && message.includes(' ') && !/[_{}<>$]|null|undefined/.test(message);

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
const sale = { _id: 'sale-1', organization: 'dev-org', lead: 'lead-1', salePrice: 10000000, costSheetSnapshot: { basePrice: 9000000 } };
// ₹2,00,000 gross, ₹10,000 TDS, ₹1,90,000 to pay in parts of 57,000 / 57,000 / 76,000.
const makeRecord = (overrides = {}) => {
  const c = computeCommission({ rule: milestoneRule, sale, sharePct: 100 });
  return {
    _id: 'rec-1', organization: 'dev-org', sale: 'sale-1', channelPartner: 'cp-shadow-1',
    sharePct: 100, grossAmount: c.grossAmount, tdsAmount: c.tdsAmount, netAmount: c.netAmount,
    rateSource: c.rateSource, rateUsed: c.rateUsed,
    payouts: c.payouts, payments: [], history: [], status: 'accrued', ...overrides,
  };
};
const makeInvoice = (base, overrides = {}) => ({
  _id: 'inv-1', invoiceNumber: 'CP-INV-2026-27-0001', status: 'approved',
  baseAmount: base, gstAmount: base * 0.18, tdsAmount: base * 0.05, netPayable: base * 1.13,
  payments: [], history: [], ...overrides,
});

// Replace model query methods for one test, and put them back after.
const originals = [];
const stub = (model, name, impl) => {
  originals.push([model, name, model[name]]);
  model[name] = jest.fn(impl);
  return model[name];
};
afterEach(() => {
  while (originals.length) {
    const [model, name, fn] = originals.pop();
    model[name] = fn;
  }
  jest.clearAllMocks();
});

// ─── 1. The CP's view of the developer's commission entry ───────────────────

describe('1. the channel partner sees the rate and part payments on the commission entry', () => {
  const record = () => {
    const r = makeRecord({ _id: oid(), commissionRule: oid(), partnership: oid(), agent: oid(), createdAt: NOW });
    applyPaymentToRecord(r, { amount: 77000, paidAt: NOW, method: 'upi', reference: 'U1', userId: oid(), now: NOW });
    r.history.push({ by: oid(), action: 'recalculated', note: 'internal: rate cut after dispute' });
    return r;
  };

  test('where the rate came from and what it was', () => {
    const view = cpCommissionRecordView(record());
    expect(view.rateSource).toBe('commission_rule');
    expect(view.rateUsed).toEqual({
      method: 'percentage',
      value: 2,
      basis: 'sale_price',
      label: '2% of the booking price, from the commission rule "Standard 2%"',
    });
    // The price the percentage was applied to, the TDS rate and the rule's own
    // fields stay with the developer.
    expect(Object.keys(view.rateUsed)).toEqual([...CP_COMMISSION_RATE_FIELDS]);
    expect(JSON.stringify(view.rateUsed)).not.toMatch(/basisAmount|tdsPercent|ruleName|10000000/);
  });

  test('each part shows what has been paid so far', () => {
    const view = cpCommissionRecordView(record());
    expect(view.payouts.map((p) => [p.label, p.amount, p.paidAmount, p.status])).toEqual([
      ['On booking', 57000, 57000, 'paid'],
      ['On agreement', 57000, 20000, 'pending'],
      ['On registration', 76000, 0, 'pending'],
    ]);
    // A part marked paid before part payment existed carries no paidAmount: it reads as paid in full.
    const old = cpCommissionRecordView({ payouts: [{ label: 'Full commission', amount: 5000, status: 'paid' }] });
    expect(old.payouts[0].paidAmount).toBe(5000);
  });

  test('a fixed amount, terms agreed with the channel partner, and an entry made before the rate was kept', () => {
    const flat = computeCommission({ rule: null, partnershipTerms: { type: 'flat', value: 50000 }, sale, sharePct: 100 });
    const view = cpCommissionRecordView({ ...flat, _id: oid() });
    expect(view.rateSource).toBe('partnership_terms');
    expect(view.rateUsed).toEqual({ method: 'flat', value: 50000, basis: null, label: '₹50,000 fixed, as agreed with this channel partner' });

    const older = cpCommissionRecordView({ _id: oid(), grossAmount: 1000, rateUsed: { method: null, value: null, basis: null, label: '' } });
    expect(older.rateSource).toBeNull();
    expect(older.rateUsed).toBeNull();
    expect(cpCommissionRecordView(null)).toBeNull();
  });

  test('it is still an allow-list: only the chosen fields, whatever is on the record', () => {
    const view = cpCommissionRecordView({ ...record(), someNewField: 'leak-me', payouts: [{ label: 'A', amount: 1, paidBy: oid(), secret: 'leak-me' }] });
    expect(Object.keys(view).sort()).toEqual([...CP_COMMISSION_RECORD_VIEW_FIELDS].sort());
    expect(Object.keys(view.payouts[0]).sort()).toEqual([...CP_COMMISSION_PAYOUT_FIELDS].sort());
    expect(JSON.stringify(view)).not.toMatch(/leak-me|internal|paidBy|history|commissionRule|partnership"|"sale"|"agent"|payments"/);
    expect(CP_COMMISSION_RECORD_VIEW_FIELDS).toEqual(
      ['_id', 'status', 'sharePct', 'grossAmount', 'tdsAmount', 'netAmount', 'rateSource', 'rateUsed', 'payouts', 'createdAt']
    );
    expect(CP_COMMISSION_PAYOUT_FIELDS).toEqual(['label', 'amount', 'paidAmount', 'trigger', 'status', 'dueOn', 'paidOn']);
  });
});

// ─── 2. The old handler ──────────────────────────────────────────────────────

describe('2. the old "mark payout paid" handler is gone', () => {
  test('nothing defines, exports, imports or routes it', () => {
    for (const file of ['controllers/channelPartnerController.js', 'routes/channelPartnerRoutes.js', 'controllers/commissionPaymentController.js']) {
      expect(read(file)).not.toMatch(/markPayoutPaid/);
    }
    // The route still exists and goes to the handler that needs mode and reference.
    const routes = read('routes/channelPartnerRoutes.js');
    expect(routes).toMatch(/'\/commission-records\/:id\/payouts\/:index\/pay'[\s\S]{0,400}payPayout/);
    // Nothing in the controller marks a part paid on its own any more.
    expect(read('controllers/channelPartnerController.js')).not.toMatch(/payout\.status = 'paid'/);
  });
});

// ─── 3. Notices on a shared lead ─────────────────────────────────────────────

describe('3. every channel partner on a shared lead is told', () => {
  const cpA = oid(); const cpB = oid(); const cpOff = oid();
  const orgA = oid(); const orgB = oid();
  const agentA = oid(); const agentB = oid();
  const records = [
    { _id: cpA, channelPartnerOrg: orgA },
    { _id: cpB, channelPartnerOrg: orgB },
    { _id: cpOff, channelPartnerOrg: null }, // a firm not on the platform
  ];

  test('one entry per channel partner organisation, each with its own agent', () => {
    const targets = cpNotifyTargets(
      [{ channelPartner: cpA, agentUser: agentA }, { channelPartner: cpB, agentUser: agentB }, { channelPartner: cpOff, agentUser: null }],
      records
    );
    expect(targets).toEqual([
      { cpOrgId: orgA, agentUserIds: [agentA] },
      { cpOrgId: orgB, agentUserIds: [agentB] },
    ]);
  });

  test('the same firm twice is told once; a partner with no agent still has its firm told; odd input is safe', () => {
    const twice = cpNotifyTargets(
      [{ channelPartner: cpA, agentUser: agentA }, { channelPartner: { _id: cpA }, agentUser: agentA }, { channelPartner: cpB }],
      records
    );
    expect(twice).toEqual([{ cpOrgId: orgA, agentUserIds: [agentA] }, { cpOrgId: orgB, agentUserIds: [] }]);
    expect(cpNotifyTargets(null, null)).toEqual([]);
    expect(cpNotifyTargets([{ channelPartner: oid() }, null, {}], records)).toEqual([]);
  });

  test('the status-change and registration notices use every attributed channel partner, not the first', () => {
    const ctrl = read('controllers/leadController.js');
    const statusChange = fnBody(ctrl, 'async function handleLeadStatusChangeSideEffects');
    const registration = fnBody(ctrl, 'const decideLeadRegistration = asyncHandler');
    for (const body of [statusChange, registration]) {
      expect(body).toMatch(/attributedCpTargets\(lead\)/);
      expect(body).toMatch(/notifyAttributedCps\(targets, \{/);
      expect(body).not.toMatch(/partners\?\.\[0\]/);
    }
    const send = fnBody(ctrl, 'async function notifyAttributedCps');
    expect(send).toMatch(/for \(const \{ cpOrgId, agentUserIds \} of targets\)/);
    expect(send).toMatch(/createNotification\(\{ \.\.\.props, organization: cpOrgId, recipient: agentUserId \}\)/);
    expect(send).toMatch(/excludeUserIds: agentUserIds/);
    expect(fnBody(ctrl, 'async function attributedCpTargets')).toMatch(/cpNotifyTargets\(partners, cpRecords\)/);
  });
});

// ─── 4. Commission invoice reads ─────────────────────────────────────────────

describe('4. commission invoices are shaped for the side reading them', () => {
  const cpOrgId = oid(); const devOrgId = oid();
  const devApprover = { _id: oid(), firstName: 'Dev', lastName: 'Approver-Staff' };
  const devPayer = { _id: oid(), firstName: 'Dev', lastName: 'Payer-Staff' };
  const cpUser = { _id: oid(), firstName: 'Meera', lastName: 'Shah' };
  const prospect = { _id: oid(), firstName: 'Asha', lastName: 'Rao', phone: '9812345678', email: 'asha@example.com', assignedAgent: cpUser._id, commissionAgreement: { type: 'percentage' } };
  const fullInvoice = (overrides = {}) => ({
    _id: oid(), invoiceNumber: 'CP-INV-2026-27-0007', invoicePrefix: 'CP-INV', financialYear: '2026-27',
    status: 'approved', currency: 'INR',
    baseAmount: 200000, gstPct: 18, gstAmount: 36000, tdsPct: 5, tdsAmount: 10000, netPayable: 226000,
    amountPaid: 100000, outstandingAmount: 126000, paymentStatus: 'partly_paid',
    cpOrg: { _id: cpOrgId, name: 'Shah Realty', type: 'channel_partner', city: 'Pune', internalRating: 'leak-me' },
    developerOrg: { _id: devOrgId, name: 'Skyline Developers', type: 'builder', city: 'Mumbai' },
    partnership: { _id: oid(), developerOrg: devOrgId, channelPartnerOrg: cpOrgId, status: 'active' },
    prospect,
    // The developer's copy of the lead, with everything a careless populate could bring.
    lead: {
      _id: oid(), firstName: 'Asha (dev copy)', lastName: 'Rao', phone: '9000000000', email: 'dev-copy@example.com',
      status: 'Booked', project: oid(), score: 87, budget: { min: 1, max: 2 }, notes: 'leak-me: wants a discount',
      assignedTo: oid(),
    },
    sale: {
      _id: oid(), salePrice: 10000000, bookingDate: new Date('2026-11-20'),
      project: { _id: oid(), name: 'Skyline Heights', internalCode: 'leak-me' },
      unit: { _id: oid(), unitNumber: 'B-1204', basePrice: 9000000 },
      discountAmount: 250000, costSheetSnapshot: { basePrice: 9000000 }, salesPerson: oid(),
      paymentPlan: oid(), internalRemarks: 'leak-me',
    },
    commissionRecord: makeRecord({ _id: oid(), commissionRule: oid(), history: [{ note: 'leak-me internal' }] }),
    cpParty: {
      legalName: 'Shah Realty LLP', gstin: '27ABCDE1234F1Z5', pan: 'ABCDE1234F',
      bankAccountName: 'Shah Realty LLP', bankAccountNumber: '123456789012', bankIfsc: 'HDFC0001234', bankName: 'HDFC Bank', address: 'Pune',
    },
    notes: 'Please pay by month end', decisionNote: 'Approved — terms verified',
    createdBy: cpUser, submittedBy: cpUser, decidedBy: devApprover, paidBy: devPayer,
    createdAt: new Date('2026-11-25'), updatedAt: NOW, submittedAt: new Date('2026-11-26'), decidedAt: new Date('2026-11-28'),
    paidAt: new Date('2026-12-05'), paymentReference: 'UTR-A', paymentMethod: 'bank_transfer',
    payments: [{ amount: 100000, paidAt: new Date('2026-12-05'), method: 'bank_transfer', reference: 'UTR-A', note: 'leak-me: paid late on purpose', recordedBy: devPayer._id, recordedAt: NOW }],
    history: [
      { at: new Date('2026-11-25'), by: cpUser._id, byOrg: cpOrgId, action: 'created', note: 'Draft invoice created' },
      { at: new Date('2026-11-28'), by: devApprover._id, byOrg: devOrgId, action: 'approved', note: 'Approved — terms verified' },
    ],
    someNewField: 'leak-me',
    ...overrides,
  });

  describe('channel partner side', () => {
    test('an allow-list: only the chosen fields go out', () => {
      const view = cpInvoiceView(fullInvoice());
      expect(Object.keys(view).sort()).toEqual([...CP_INVOICE_VIEW_FIELDS].sort());
      expect(JSON.stringify(view)).not.toMatch(/leak-me/);
    });

    test('the client is the name and phone the channel partner gave — not the developer\'s copy of the lead', () => {
      const inv = fullInvoice();
      const view = cpInvoiceView(inv);
      expect(view.client).toEqual({ firstName: 'Asha', lastName: 'Rao', phone: '9812345678' });
      expect(view.lead).toEqual({ _id: inv.lead._id });
      expect(view.prospect).toEqual({
        _id: prospect._id, firstName: 'Asha', lastName: 'Rao', phone: '9812345678', email: 'asha@example.com', assignedAgent: cpUser._id,
      });
      expect(JSON.stringify(view)).not.toMatch(/dev copy|9000000000|dev-copy@|"score"|"budget"|assignedTo|wants a discount|Booked/);
    });

    test('a lead the developer tagged to the channel partner: the developer\'s name and phone, nothing else', () => {
      const inv = fullInvoice({ prospect: null });
      const view = cpInvoiceView(inv);
      expect(view.prospect).toBeNull();
      expect(view.client).toEqual({ firstName: 'Asha (dev copy)', lastName: 'Rao', phone: '9000000000' });
      expect(view.client).toEqual(cpClientFor(inv.lead, null));
      expect(JSON.stringify(view)).not.toMatch(/dev-copy@|"score"|"budget"|wants a discount/);
    });

    test('the project name, the unit number and the booking date — none of the booking\'s other fields', () => {
      const inv = fullInvoice();
      const view = cpInvoiceView(inv);
      expect(view.project).toEqual({ _id: inv.sale.project._id, name: 'Skyline Heights' });
      expect(view.unit).toEqual({ _id: inv.sale.unit._id, unitNumber: 'B-1204' });
      expect(Object.keys(view.sale)).toEqual(['_id', 'bookingDate', 'salePrice']);
      expect(view.sale.bookingDate).toEqual(new Date('2026-11-20'));
      expect(JSON.stringify(view)).not.toMatch(/discountAmount|costSheetSnapshot|salesPerson|paymentPlan|internalRemarks|9000000\b/);
    });

    test('the booking price goes out only when the commission is a percentage of it', () => {
      // 2% of the booking price: the channel partner needs the price to check the figure.
      expect(cpInvoiceView(fullInvoice()).sale.salePrice).toBe(10000000);

      const flat = { ...computeCommission({ rule: null, partnershipTerms: { type: 'flat', value: 50000 }, sale, sharePct: 100 }), _id: oid() };
      expect(cpInvoiceView(fullInvoice({ commissionRecord: flat })).sale.salePrice).toBeNull();

      const basePriceRule = { ...milestoneRule, rate: { method: 'percentage', percentage: 2, basis: 'base_price' } };
      const onBase = { ...computeCommission({ rule: basePriceRule, sale, sharePct: 100 }), _id: oid() };
      expect(cpInvoiceView(fullInvoice({ commissionRecord: onBase })).sale.salePrice).toBeNull();

      const noRate = { ...computeCommission({ rule: null, sale, sharePct: 100 }), _id: oid() };
      expect(noRate.rateSource).toBe('none');
      expect(cpInvoiceView(fullInvoice({ commissionRecord: noRate })).sale.salePrice).toBeNull();

      // An entry made before the rate was kept (or none yet): what the channel
      // partner itself entered for the client decides.
      const older = { _id: oid(), grossAmount: 200000, rateSource: null };
      expect(cpInvoiceView(fullInvoice({ commissionRecord: older })).sale.salePrice).toBe(10000000);
      expect(cpInvoiceView(fullInvoice({ commissionRecord: null })).sale.salePrice).toBe(10000000);
      const flatAgreed = { ...prospect, commissionAgreement: { type: 'flat' } };
      expect(cpInvoiceView(fullInvoice({ commissionRecord: older, prospect: flatAgreed })).sale.salePrice).toBeNull();
      expect(cpInvoiceView(fullInvoice({ commissionRecord: null, prospect: null })).sale.salePrice).toBeNull();

      expect(commissionIsPercentOfBookingPrice(null, null)).toBe(false);
      expect(commissionIsPercentOfBookingPrice(oid(), oid())).toBe(false); // ids, not loaded
    });

    test('who on the developer\'s staff approved or paid is not sent', () => {
      const view = cpInvoiceView(fullInvoice());
      expect(view).not.toHaveProperty('decidedBy');
      expect(view).not.toHaveProperty('paidBy');
      expect(JSON.stringify(view)).not.toMatch(/Approver-Staff|Payer-Staff|recordedBy/);
      expect(JSON.stringify(view)).not.toContain(String(devApprover._id));
      expect(JSON.stringify(view)).not.toContain(String(devPayer._id));
      // Its own people are.
      expect(view.createdBy).toEqual({ _id: cpUser._id, firstName: 'Meera', lastName: 'Shah' });
      expect(view.submittedBy).toEqual({ _id: cpUser._id, firstName: 'Meera', lastName: 'Shah' });
      // The history says what happened and when, and which side did it — not who.
      expect(view.history).toEqual([
        { at: new Date('2026-11-25'), action: 'created', note: 'Draft invoice created', byChannelPartner: true },
        { at: new Date('2026-11-28'), action: 'approved', note: 'Approved — terms verified', byChannelPartner: false },
      ]);
    });

    test('amounts, dates and payments are all there, and its own bank details in full', () => {
      const view = cpInvoiceView(fullInvoice());
      expect(view).toMatchObject({
        invoiceNumber: 'CP-INV-2026-27-0007', status: 'approved', currency: 'INR',
        baseAmount: 200000, gstPct: 18, gstAmount: 36000, tdsPct: 5, tdsAmount: 10000, netPayable: 226000,
        amountPaid: 100000, outstandingAmount: 126000, paymentStatus: 'partly_paid',
        decisionNote: 'Approved — terms verified', notes: 'Please pay by month end',
        paymentReference: 'UTR-A', paymentMethod: 'bank_transfer',
      });
      expect(view.payments).toEqual([{ amount: 100000, paidAt: new Date('2026-12-05'), method: 'bank_transfer', reference: 'UTR-A' }]);
      expect(view.cpParty).toMatchObject({ pan: 'ABCDE1234F', bankAccountNumber: '123456789012', gstin: '27ABCDE1234F1Z5' });
      expect(view).not.toHaveProperty('payoutDetailsHidden');
      expect(view.developerOrg).toEqual({ _id: devOrgId, name: 'Skyline Developers', type: 'builder', city: 'Mumbai' });
      // The developer's figure for this commission goes through its own allow-list.
      expect(Object.keys(view.commissionRecord).sort()).toEqual([...CP_COMMISSION_RECORD_VIEW_FIELDS].sort());
      expect(view.commissionRecord.rateUsed.label).toBe('2% of the booking price, from the commission rule "Standard 2%"');
    });

    test('an invoice whose links are not loaded (ids only) still comes out in the same shape', () => {
      const leadId = oid(); const saleId = oid(); const prospectId = oid();
      const view = cpInvoiceView(fullInvoice({
        lead: leadId, sale: saleId, prospect: prospectId, commissionRecord: oid(), cpOrg: cpOrgId, developerOrg: devOrgId,
        createdBy: cpUser._id, submittedBy: null,
      }));
      expect(Object.keys(view).sort()).toEqual([...CP_INVOICE_VIEW_FIELDS].sort());
      expect(view.lead).toEqual({ _id: leadId });
      expect(view.sale).toEqual({ _id: saleId, bookingDate: null, salePrice: null });
      expect(view.prospect).toEqual(prospectId);
      expect(view.client).toBeNull();
      expect(view.project).toBeNull();
      expect(view.commissionRecord).toBeNull();
      expect(view.createdBy).toEqual({ _id: cpUser._id });
      expect(view.history[0].byChannelPartner).toBe(true);
    });
  });

  describe('developer side', () => {
    test('the bank account number and PAN are hidden unless the reader pays commission', () => {
      const inv = fullInvoice();
      const hidden = developerInvoiceView(inv);
      expect(hidden.cpParty.bankAccountNumber).toBe('XXXXXXXX9012');
      expect(hidden.cpParty.pan).toBe('XXXXXX234F');
      expect(hidden.payoutDetailsHidden).toBe(true);
      // The rest of the party details, and the rest of the invoice, are as they were.
      expect(hidden.cpParty).toMatchObject({ legalName: 'Shah Realty LLP', bankAccountName: 'Shah Realty LLP', bankIfsc: 'HDFC0001234', bankName: 'HDFC Bank' });
      // A GSTIN holds the PAN, so its middle is hidden too.
      expect(hidden.cpParty.gstin).toBe('27XXXXXXXXXX1Z5');
      expect(hidden.lead).toBe(inv.lead);
      expect(hidden.decidedBy).toBe(devApprover);
      expect(JSON.stringify(hidden)).not.toMatch(/123456789012|ABCDE1234F"/);
      // The invoice passed in is not changed.
      expect(inv.cpParty.bankAccountNumber).toBe('123456789012');

      const full = developerInvoiceView(inv, { full: true });
      expect(full.cpParty.bankAccountNumber).toBe('123456789012');
      expect(full.cpParty.pan).toBe('ABCDE1234F');
      expect(full.payoutDetailsHidden).toBe(false);
    });

    test('an invoice with no bank details yet, and odd input', () => {
      const draft = developerInvoiceView(fullInvoice({ cpParty: { legalName: '', pan: '', bankAccountNumber: '' } }));
      expect(draft.cpParty).toMatchObject({ pan: '', bankAccountNumber: '' });
      expect(draft.payoutDetailsHidden).toBe(true);
      expect(developerInvoiceView({ _id: 'x' })).toEqual({ _id: 'x', payoutDetailsHidden: true });
      expect(developerInvoiceView(null)).toBeNull();
    });

    test('who pays commission: the owner, or someone who may manage commission or pay commission invoices', () => {
      expect(canSeeFullPayoutDetails({ isOwner: true, userPermissions: [] })).toBe(true);
      expect(canSeeFullPayoutDetails({ userPermissions: [PERMISSIONS.COMMISSION_INVOICES.PAY] })).toBe(true);
      expect(canSeeFullPayoutDetails({ userPermissions: [PERMISSIONS.CHANNEL_PARTNERS.MANAGE_COMMISSIONS] })).toBe(true);
      expect(canSeeFullPayoutDetails({ userPermissions: [PERMISSIONS.COMMISSION_INVOICES.VIEW, PERMISSIONS.COMMISSION_INVOICES.APPROVE] })).toBe(false);
    });

    test('every developer handler passes the reader\'s permission to the service', () => {
      const ctrl = read('controllers/devCommissionInvoiceController.js');
      expect(ctrl).toMatch(/fullPayoutDetails: canSeeFullPayoutDetails\(req\)/);
      for (const call of [
        'svc.list(req.query, req.user, viewOpts(req))',
        'svc.get(req.params.id, req.user, viewOpts(req))',
        "svc.decide(req.params.id, 'approve', note, req.user, viewOpts(req))",
        "svc.decide(req.params.id, 'reject', note, req.user, viewOpts(req))",
        'svc.recordPayment(req.params.id, req.body || {}, req.user, viewOpts(req))',
      ]) expect(ctrl).toContain(call);
    });
  });

  describe('the service sends each side its own view', () => {
    const cpCaller = { _id: cpUser._id, organization: cpOrgId, roleRef: { name: 'CP Owner', slug: 'cp-owner' } };
    const devCaller = { _id: oid(), organization: devOrgId, roleRef: { name: 'Sales Manager' } };
    let stored;
    let populated;
    beforeEach(() => {
      stored = fullInvoice();
      populated = [];
      const query = (value) => {
        const q = chain(value);
        q.populate = (spec) => { populated.push(spec); return q; };
        return q;
      };
      stub(CommissionInvoice, 'findById', () => query({ ...stored, cpOrg: stored.cpOrg, developerOrg: stored.developerOrg }));
      stub(CommissionInvoice, 'find', () => query([stored]));
      stub(Prospect, 'find', () => chain([]));
    });
    // The first read (which side is asking) sees ids, as the database returns them.
    const withPartyIds = () => {
      CommissionInvoice.findById = jest.fn((id) => {
        const first = CommissionInvoice.findById.mock.calls.length === 1;
        const q = chain(first ? { _id: id, cpOrg: cpOrgId, developerOrg: devOrgId } : stored);
        q.populate = (spec) => { populated.push(spec); return q; };
        return q;
      });
    };

    test('get: a channel partner gets the allow-list view, loaded without the developer\'s staff or the lead\'s other fields', async () => {
      withPartyIds();
      const out = await invoiceService.get(stored._id, cpCaller);
      expect(Object.keys(out).sort()).toEqual([...CP_INVOICE_VIEW_FIELDS].sort());
      expect(JSON.stringify(out)).not.toMatch(/leak-me|Approver-Staff|Payer-Staff|dev copy/);
      const paths = Object.fromEntries(populated[0].map((p) => [p.path, p.select]));
      expect(paths.lead).toBe('firstName lastName phone');
      expect(paths.sale).toBe('salePrice bookingDate project unit');
      expect(paths).not.toHaveProperty('decidedBy');
      expect(paths).not.toHaveProperty('paidBy');
    });

    test('get: a developer user gets the invoice with the bank account number and PAN hidden, or in full when they pay commission', async () => {
      withPartyIds();
      const hidden = await invoiceService.get(stored._id, devCaller);
      expect(hidden.payoutDetailsHidden).toBe(true);
      expect(hidden.cpParty).toMatchObject({ bankAccountNumber: 'XXXXXXXX9012', pan: 'XXXXXX234F' });
      expect(hidden.lead.firstName).toBe('Asha (dev copy)'); // the developer's own lead, as before
      expect(hidden.outstandingAmount).toBe(126000);

      withPartyIds();
      const full = await invoiceService.get(stored._id, devCaller, { fullPayoutDetails: true });
      expect(full.payoutDetailsHidden).toBe(false);
      expect(full.cpParty).toMatchObject({ bankAccountNumber: '123456789012', pan: 'ABCDE1234F' });
    });

    test('get: someone from neither side is told it was not found', async () => {
      withPartyIds();
      const err = await rejection(invoiceService.get(stored._id, { _id: oid(), organization: oid() }));
      expect(err.statusCode).toBe(404);
      expect(populated).toHaveLength(0); // nothing more was loaded
    });

    test('list: each side its own view', async () => {
      stub(Organization, 'findById', () => chain({ type: 'channel_partner' }));
      const forCp = await invoiceService.list({}, cpCaller, { fullPayoutDetails: true });
      expect(Object.keys(forCp[0]).sort()).toEqual([...CP_INVOICE_VIEW_FIELDS].sort());
      expect(CommissionInvoice.find).toHaveBeenLastCalledWith({ cpOrg: cpOrgId });

      Organization.findById = jest.fn(() => chain({ type: 'builder' }));
      const forDev = await invoiceService.list({}, devCaller);
      expect(forDev[0].payoutDetailsHidden).toBe(true);
      expect(forDev[0].cpParty.bankAccountNumber).toBe('XXXXXXXX9012');
      const forPayer = await invoiceService.list({}, devCaller, { fullPayoutDetails: true });
      expect(forPayer[0].cpParty.bankAccountNumber).toBe('123456789012');
      expect(forPayer[0].payoutDetailsHidden).toBe(false);
    });

    test('what a channel partner gets back after creating or changing an invoice goes through the same view', () => {
      const svc = read('services/commissionInvoiceService.js');
      for (const marker of ['export async function createDraft', 'export async function update', 'export async function submit', 'export async function cancel']) {
        const body = fnBody(svc, marker);
        expect(body).toMatch(/return forChannelPartner\(/);
        expect(body).not.toMatch(/return (doc|inv)\.toObject\(\)/);
      }
      const helper = fnBody(svc, 'async function forChannelPartner');
      expect(helper).toMatch(/await get\(doc\._id, user\)/);
      expect(helper).toMatch(/cpInvoiceView\(presentInvoice\(doc\.toObject\(\)\)\)/);
      // And what a developer gets back after approving, rejecting or paying is masked the same way as a read.
      for (const marker of ['export async function decide', 'export async function recordPayment']) {
        expect(fnBody(svc, marker)).toMatch(/return developerInvoiceView\(presentInvoice\(/);
      }
    });
  });
});

// ─── 5. Encryption of the invoice's bank account number and PAN ─────────────

describe('5. the invoice\'s bank account number and PAN are encrypted in the database', () => {
  const hooks = CommissionInvoice.schema.s.hooks;
  const runPreSave = (doc) => new Promise((resolve, reject) => hooks.execPre('save', doc, [], (err) => (err ? reject(err) : resolve())));
  const runPostFind = (docs) => new Promise((resolve, reject) => hooks.execPost('find', null, [docs], (err) => (err ? reject(err) : resolve())));
  const runPostFindOne = (doc) => new Promise((resolve, reject) => hooks.execPost('findOne', null, [doc], (err) => (err ? reject(err) : resolve())));
  const newInvoice = (cpParty) => new CommissionInvoice({
    cpOrg: oid(), developerOrg: oid(), partnership: oid(), lead: oid(), sale: oid(), createdBy: oid(), baseAmount: 200000, cpParty,
  });

  test('the same plugin the channel partner record uses, on these two fields', () => {
    expect(COMMISSION_INVOICE_ENCRYPTED_FIELDS).toEqual(['cpParty.bankAccountNumber', 'cpParty.pan']);
    const model = read('models/commissionInvoiceModel.js');
    expect(model).toMatch(/import encryptionPlugin from '\.\.\/utils\/encryptionPlugin\.js'/);
    expect(model).toMatch(/commissionInvoiceSchema\.plugin\(encryptionPlugin, \{\s*fields: \[\.\.\.COMMISSION_INVOICE_ENCRYPTED_FIELDS\]/);
    expect(read('models/channelPartnerModel.js')).toMatch(/channelPartnerSchema\.plugin\(encryptionPlugin/);
  });

  test('saving encrypts both; reading gives them back in plain text', async () => {
    const doc = newInvoice({ legalName: 'Shah Realty LLP', pan: 'abcde1234f', bankAccountNumber: '123456789012', bankIfsc: 'hdfc0001234' });
    await runPreSave(doc);
    const storedAs = doc.toObject().cpParty;
    expect(isEncrypted(storedAs.bankAccountNumber)).toBe(true);
    expect(isEncrypted(storedAs.pan)).toBe(true);
    expect(JSON.stringify(storedAs)).not.toMatch(/123456789012|ABCDE1234F/i);
    // Other party details are not encrypted.
    expect(storedAs).toMatchObject({ legalName: 'Shah Realty LLP', bankIfsc: 'HDFC0001234' });
    // The money is still worked out on save.
    expect(doc.netPayable).toBe(226000);

    // What a read returns (a plain row, as .lean() gives it).
    const rows = [{ _id: oid(), cpParty: { ...storedAs } }];
    await runPostFind(rows);
    expect(rows[0].cpParty.bankAccountNumber).toBe('123456789012');
    // The PAN field is saved in capitals, so its encrypted form is too — it must still read.
    expect(rows[0].cpParty.pan).toBe('ABCDE1234F');

    const one = { _id: oid(), cpParty: { ...storedAs } };
    await runPostFindOne(one);
    expect(one.cpParty).toMatchObject({ bankAccountNumber: '123456789012', pan: 'ABCDE1234F' });
  });

  test('an invoice saved before encryption still reads, and is encrypted the next time it is saved', async () => {
    const oldRows = [
      { _id: oid(), cpParty: { pan: 'OLDPL1234N', bankAccountNumber: '000111222333' } },
      { _id: oid(), cpParty: { pan: '', bankAccountNumber: '' } },
      { _id: oid() }, // no party details at all
    ];
    await runPostFind(oldRows);
    expect(oldRows[0].cpParty).toEqual({ pan: 'OLDPL1234N', bankAccountNumber: '000111222333' });
    expect(oldRows[1].cpParty).toEqual({ pan: '', bankAccountNumber: '' });
    expect(decrypt('000111222333')).toBe('000111222333');
    await expect(runPostFindOne(null)).resolves.toBeUndefined();

    const doc = newInvoice({ pan: 'OLDPL1234N', bankAccountNumber: '000111222333' });
    await runPreSave(doc);
    expect(isEncrypted(doc.cpParty.bankAccountNumber)).toBe(true);
    expect(decrypt(doc.cpParty.bankAccountNumber)).toBe('000111222333');
    // Saving again does not encrypt what is already encrypted.
    const once = doc.cpParty.bankAccountNumber;
    await runPreSave(doc);
    expect(doc.cpParty.bankAccountNumber).toBe(once);
  });

  test('a draft with no bank details saves without needing the key', async () => {
    const key = process.env.ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;
    try {
      const doc = newInvoice({});
      await expect(runPreSave(doc)).resolves.toBeUndefined();
      expect(doc.cpParty.bankAccountNumber).toBe('');
    } finally {
      process.env.ENCRYPTION_KEY = key;
    }
  });

  describe('the one-off script for invoices already saved', () => {
    test('plans only the fields that hold a plain value, and writes only if the value is unchanged', () => {
      const id = oid();
      const plan = planInvoiceEncryption({ _id: id, cpParty: { pan: 'OLDPL1234N', bankAccountNumber: '000111222333', bankIfsc: 'HDFC0001234' } });
      expect(Object.keys(plan.set).sort()).toEqual(['cpParty.bankAccountNumber', 'cpParty.pan']);
      expect(plan.filter).toEqual({ _id: id, 'cpParty.pan': 'OLDPL1234N', 'cpParty.bankAccountNumber': '000111222333' });
      expect(isEncrypted(plan.set['cpParty.pan'])).toBe(true);
      expect(decrypt(plan.set['cpParty.pan'])).toBe('OLDPL1234N');
      expect(decrypt(plan.set['cpParty.bankAccountNumber'])).toBe('000111222333');
      expect(plan.originals).toEqual({ 'cpParty.pan': 'OLDPL1234N', 'cpParty.bankAccountNumber': '000111222333' });
    });

    test('skips what is empty or already encrypted, so it is safe to run again', () => {
      const already = encrypt('000111222333');
      const mixed = planInvoiceEncryption({ _id: oid(), cpParty: { pan: 'OLDPL1234N', bankAccountNumber: already } });
      expect(Object.keys(mixed.set)).toEqual(['cpParty.pan']);
      expect(planInvoiceEncryption({ _id: oid(), cpParty: { pan: encrypt('OLDPL1234N'), bankAccountNumber: already } })).toBeNull();
      expect(planInvoiceEncryption({ _id: oid(), cpParty: { pan: '', bankAccountNumber: '' } })).toBeNull();
      expect(planInvoiceEncryption({ _id: oid() })).toBeNull();
    });

    test('it is a dry run unless --apply is given, and prints no bank details', () => {
      const script = read('scripts/encryptCommissionInvoicePartyDetails.js');
      expect(script).toMatch(/const APPLY = process\.argv\.includes\('--apply'\)/);
      expect(script).toMatch(/if \(!APPLY\) continue;/);
      // Every write comes after that line; nothing is written before it.
      const writes = [...script.matchAll(/collection\.updateOne\(/g)].map((m) => m.index);
      expect(writes.length).toBeGreaterThan(0);
      expect(Math.min(...writes)).toBeGreaterThan(script.indexOf('if (!APPLY) continue;'));
      // Runs only when started directly, so importing it here did nothing.
      expect(script).toMatch(/if \(startedDirectly\) \{\s*main\(\)/);
      for (const line of script.split('\n').filter((l) => l.includes('console.log'))) {
        // Nothing printed is built from a stored or decrypted value.
        expect(line).not.toMatch(/\$\{[^}]*(stored|original|plan\.|decrypt|after)/);
      }
    });
  });
});

// ─── 6. A draft invoice does not block a direct payment ─────────────────────

describe('6. a draft invoice does not lock the developer out of paying directly', () => {
  const user = { _id: 'dev-user', organization: 'dev-org' };
  let record;
  let invoices;
  beforeEach(() => {
    record = { ...makeRecord(), increment: jest.fn(), save: jest.fn(async () => {}) };
    invoices = [];
    stub(CommissionRecord, 'findOne', async () => record);
    stub(CommissionRecord, 'findById', async () => record);
    stub(ChannelPartner, 'findById', () => chain({ channelPartnerOrg: 'cp-org' }));
    stub(ChannelPartner, 'findOne', () => chain(null));
    // Answers like the database would: only invoices in the statuses asked for.
    stub(CommissionInvoice, 'find', (filter) => chain(invoices.filter((inv) => filter.status.$in.includes(inv.status))));
    stub(Lead, 'findById', () => chain(null));
    stub(Prospect, 'findById', async () => null);
    const { default: Sale } = { default: mongoose.model('Sale') };
    stub(Sale, 'findById', () => chain(null));
  });

  test('only a sent or approved invoice blocks', () => {
    expect(paymentService.INVOICE_STATUSES_BLOCKING_DIRECT_PAYMENT).toEqual(['submitted', 'approved']);
  });

  test('with only a draft (made automatically, never sent) the commission can be paid directly', async () => {
    invoices = [{ _id: 'inv-1', status: 'draft', invoiceNumber: null }];
    const out = await paymentService.payCommissionPayout('rec-1', 0, { method: 'bank_transfer', reference: 'UTR-DIRECT-1' }, user);
    expect(out.record.payouts[0]).toMatchObject({ status: 'paid', paidAmount: 57000 });
    expect(out.payment).toMatchObject({ amount: 57000, paid: 57000, outstanding: 133000 });
    expect(record.save).toHaveBeenCalledTimes(1);
    expect(CommissionInvoice.find).toHaveBeenCalledWith({
      $or: [{ commissionRecord: 'rec-1' }, { sale: 'sale-1', cpOrg: 'cp-org' }],
      status: { $in: ['submitted', 'approved'] },
    });
  });

  test('once the channel partner has sent the invoice, or it is approved, a direct payment is refused', async () => {
    for (const status of ['submitted', 'approved']) {
      invoices = [{ _id: 'inv-1', status, invoiceNumber: 'CP-INV-2026-27-0001' }];
      const err = await rejection(paymentService.payCommissionPayout('rec-1', 0, { method: 'upi', reference: 'U1' }, user));
      expect(err.statusCode).toBe(409);
      expect(err.message).toBe('The channel partner has sent an invoice for this commission. Record the payment on that invoice so it is not paid twice.');
      expect(readsPlain(err.message)).toBe(true);
    }
    expect(record.save).not.toHaveBeenCalled();
    // Rejected, cancelled and paid invoices never blocked, and still do not.
    invoices = [{ _id: 'a', status: 'rejected' }, { _id: 'b', status: 'cancelled' }, { _id: 'c', status: 'paid' }];
    await expect(paymentService.payCommissionPayout('rec-1', 0, { method: 'upi', reference: 'U2' }, user)).resolves.toBeTruthy();
  });

  describe('paid directly while the invoice was a draft, then the draft is sent and approved', () => {
    let invoice;
    beforeEach(() => {
      invoice = {
        ...makeInvoice(200000, { status: 'draft', invoiceNumber: null }),
        developerOrg: 'dev-org', cpOrg: 'cp-org', sale: 'sale-1', lead: 'lead-1', prospect: null, commissionRecord: 'rec-1',
      };
      invoices = [invoice];
      stub(CommissionInvoice, 'findById', async () => invoice);
      stub(CommissionInvoice, 'findOneAndUpdate', async (filter, update) => {
        invoice = { ...invoice, ...update.$set, payments: [...invoice.payments, update.$push.payments], history: [...invoice.history, update.$push.history] };
        return { ...invoice, toObject: () => ({ ...invoice }) };
      });
    });
    const sendAndApprove = () => { invoice.status = 'approved'; invoice.invoiceNumber = 'CP-INV-2026-27-0001'; };

    test('the whole commission was paid directly: the invoice cannot be paid at all', async () => {
      for (const [index, reference] of [[0, 'D1'], [1, 'D2'], [2, 'D3']]) {
        await paymentService.payCommissionPayout('rec-1', index, { method: 'bank_transfer', reference }, user);
      }
      expect(record.status).toBe('paid');
      expect(recordPaymentFigures(record)).toMatchObject({ paid: 190000, outstanding: 0 });

      sendAndApprove();
      // The guard itself…
      const guard = thrown(() => paymentService.assertInvoicePaymentFitsRecord(record, invoice, invoice.netPayable));
      expect(guard.statusCode).toBe(409);
      expect(guard.message).toContain('Only ₹0 of commission is still unpaid');
      expect(thrown(() => paymentService.assertInvoicePaymentFitsRecord(record, invoice, 1000)).statusCode).toBe(409);
      // …and the real path: nothing is saved on the invoice or the record.
      const savesBefore = record.save.mock.calls.length;
      for (const body of [{ reference: 'UTR-X' }, { amount: 5000, method: 'upi', reference: 'UTR-Y' }]) {
        const err = await rejection(invoiceService.recordPayment('inv-1', body, user));
        expect(err.statusCode).toBe(409);
        expect(err.message).toMatch(/^Part of this commission was already paid outside this invoice\./);
      }
      expect(CommissionInvoice.findOneAndUpdate).not.toHaveBeenCalled();
      expect(record.save.mock.calls.length).toBe(savesBefore);
      expect(recordPaymentFigures(record).paid).toBe(190000); // never above the commission
    });

    test('part was paid directly: the invoice can be paid only up to what is still unpaid', async () => {
      await paymentService.payCommissionPayout('rec-1', 0, { method: 'bank_transfer', reference: 'D1' }, user); // ₹57,000 of ₹1,90,000
      sendAndApprove();

      const whole = await rejection(invoiceService.recordPayment('inv-1', { reference: 'UTR-ALL' }, user));
      expect(whole.statusCode).toBe(409);
      expect(whole.message).toContain('Only ₹1,33,000 of commission is still unpaid');
      expect(CommissionInvoice.findOneAndUpdate).not.toHaveBeenCalled();

      // ₹1,58,200 of the ₹2,26,000 invoice is 70% of it — exactly the ₹1,33,000 still unpaid.
      const fits = await invoiceService.recordPayment('inv-1', { amount: 158200, method: 'bank_transfer', reference: 'UTR-PART' }, user);
      expect(fits).toMatchObject({ status: 'approved', paymentStatus: 'partly_paid', amountPaid: 158200 });
      expect(recordPaymentFigures(record)).toMatchObject({ paid: 190000, outstanding: 0 });
      expect(record.status).toBe('paid');

      // Any more on the invoice would be paying the same commission twice.
      const more = await rejection(invoiceService.recordPayment('inv-1', { amount: 1000, method: 'upi', reference: 'UTR-MORE' }, user));
      expect(more.statusCode).toBe(409);
      expect(recordPaymentFigures(record).paid).toBe(190000);
      expect(checkCommissionConsistency(record, []).issues.map((i) => i.code)).not.toContain('overpaid');
    });
  });
});

// ─── 7. Removed from a booking after being paid ──────────────────────────────

describe('7. a channel partner removed from a booking after being paid', () => {
  const paidRecord = (amount = 57000) => {
    const r = makeRecord({ _id: 'rec-a', channelPartner: 'cp-a' });
    applyPaymentToRecord(r, { amount, paidAt: NOW, method: 'upi', reference: 'U1', now: NOW });
    return r;
  };

  test('the record: what is unpaid is cancelled and the paid amount is flagged, as for a cancelled booking', () => {
    const rec = paidRecord();
    expect(applyAttributionRemovalToCommissionRecord(rec, { actorId: 'dev-user' })).toBe('flagged');
    expect(rec.status).toBe('cancelled');
    const note = rec.history.at(-1);
    expect(note).toMatchObject({ by: 'dev-user', action: 'attribution_removed' });
    expect(note.note).toBe('Channel partner removed from the booking after ₹57,000 of commission was paid. The unpaid part is cancelled and the paid amount is listed to recover.');
    expect(note.note).not.toMatch(/manual reconciliation/);
    // Same outcome as the cancellation path gives the same record.
    expect(applySaleCancellationToCommissionRecord(paidRecord(), { actorId: 'dev-user' })).toBe('flagged');

    // Nothing paid: simply cancelled. Already cancelled: left alone, no second note.
    const unpaid = makeRecord();
    expect(applyAttributionRemovalToCommissionRecord(unpaid, { actorId: 'dev-user' })).toBe('cancelled');
    expect(unpaid.history.at(-1)).toMatchObject({ action: 'cancelled', note: 'CP removed from the booking attribution.' });
    const notes = rec.history.length;
    expect(applyAttributionRemovalToCommissionRecord(rec, { actorId: 'dev-user' })).toBe('unchanged');
    expect(rec.history).toHaveLength(notes);
  });

  test('the entry: the amount paid, "to recover", and why — the booking itself is not cancelled', () => {
    const entry = buildRecoveryEntry({ record: paidRecord(), sale, cpOrgId: 'cp-org-a', prospectId: 'p-1', actorId: 'dev-user', cause: 'attribution_removed', now: NOW });
    expect(entry).toMatchObject({
      organization: 'dev-org', channelPartner: 'cp-a', cpOrg: 'cp-org-a', sale: 'sale-1', commissionRecord: 'rec-a', prospect: 'p-1',
      amount: 57000, amountRecovered: 0, status: 'to_recover',
      cause: 'attribution_removed',
      reason: 'Channel partner removed from the booking after commission was paid',
      bookingCancelledAt: null,
    });
    expect(entry.history[0].note).toBe('₹57,000 of paid commission to recover.');
    // The cancellation entry is as it was, now with its cause named.
    const cancelled = buildRecoveryEntry({ record: paidRecord(), sale: { ...sale, cancelledAt: NOW }, reason: 'Buyer withdrew', now: NOW });
    expect(cancelled).toMatchObject({ cause: 'booking_cancelled', reason: 'Booking cancelled: Buyer withdrew', bookingCancelledAt: NOW });
    expect(buildRecoveryEntry({ record: makeRecord(), sale, cause: 'attribution_removed' })).toBeNull(); // nothing paid

    // The model keeps the cause, and a null cancellation date.
    expect(RECOVERY_CAUSES).toEqual(['booking_cancelled', 'attribution_removed']);
    const doc = new CommissionRecovery({ ...entry, organization: oid(), channelPartner: oid(), sale: oid(), commissionRecord: oid(), cpOrg: null, prospect: null, createdBy: null, history: [] });
    expect(doc.validateSync()).toBeUndefined();
    expect(doc.cause).toBe('attribution_removed');
    expect(doc.bookingCancelledAt).toBeNull();
    expect(new CommissionRecovery({}).cause).toBe('booking_cancelled'); // entries made before this
  });

  describe('listing it and telling both sides', () => {
    const makeDeps = () => {
      const created = [];
      return {
        created,
        ChannelPartner: { findById: jest.fn(() => chain({ channelPartnerOrg: 'cp-org-a', firmName: 'Shah Realty' })) },
        Lead: { findById: jest.fn(() => chain({ sourceProspect: 'p-1' })) },
        Prospect: { findOne: jest.fn(() => chain({ _id: 'p-1' })) },
        CommissionRecovery: { create: jest.fn(async (entry) => { created.push(entry); return { ...entry, _id: 'recov-1' }; }) },
        notifyUsersWithPermission: jest.fn(async () => {}),
      };
    };
    const args = () => ({ record: paidRecord(), sale, cause: 'attribution_removed', actorId: 'dev-user', actorOrgId: 'dev-org' });

    test('a "to recover" entry is created for the paid amount and both sides are told in plain words', async () => {
      const deps = makeDeps();
      const created = await listPaidCommissionToRecover(args(), deps);
      expect(created).toMatchObject({ _id: 'recov-1', amount: 57000, status: 'to_recover', cause: 'attribution_removed', cpOrg: 'cp-org-a', prospect: 'p-1' });
      expect(deps.created).toHaveLength(1);
      const notices = deps.notifyUsersWithPermission.mock.calls.map((c) => c[0]);
      expect(notices.map((n) => [n.organizationId, n.permission, n.type])).toEqual([
        ['dev-org', 'channel_partners:manage_commissions', 'commission_recovery_created'],
        ['cp-org-a', 'cp_commission_invoices:view', 'commission_recovery_created'],
      ]);
      expect(notices[0].message).toBe('A channel partner was removed from a booking after ₹57,000 of commission was paid to them. It is now listed under commission to recover.');
      expect(notices[1].message).toBe('You were removed from a booking after ₹57,000 of commission was paid to you. The developer has marked this amount to recover.');
      for (const n of notices) {
        expect(n.title).toBe('Commission to recover');
        expect(n.message).not.toMatch(/cancelled/); // the booking was not cancelled
        expect(readsPlain(n.message)).toBe(true);
      }
    });

    test('asked again (every later change to the booking asks): nothing new is listed and nobody is told twice', async () => {
      const deps = makeDeps();
      deps.CommissionRecovery.create = jest.fn(async () => { throw Object.assign(new Error('duplicate key'), { code: 11000 }); });
      await expect(listPaidCommissionToRecover(args(), deps)).resolves.toBeNull();
      expect(deps.notifyUsersWithPermission).not.toHaveBeenCalled();
    });

    test('nothing paid, or a failure on the way: nothing is created and the caller is not interrupted', async () => {
      const deps = makeDeps();
      await expect(listPaidCommissionToRecover({ ...args(), record: makeRecord() }, deps)).resolves.toBeNull();
      expect(deps.CommissionRecovery.create).not.toHaveBeenCalled();

      const broken = makeDeps();
      broken.ChannelPartner.findById = jest.fn(() => { throw new Error('database unavailable'); });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      await expect(listPaidCommissionToRecover(args(), broken)).resolves.toBeNull();
      warn.mockRestore();
    });

    test('a firm that is not on the platform: listed for the developer, with nobody on the other side to tell', async () => {
      const deps = makeDeps();
      deps.ChannelPartner.findById = jest.fn(() => chain({ channelPartnerOrg: null }));
      const created = await listPaidCommissionToRecover(args(), deps);
      expect(created).toMatchObject({ cpOrg: null, prospect: null, amount: 57000 });
      expect(deps.notifyUsersWithPermission).toHaveBeenCalledTimes(1);
    });
  });

  test('later notices about the entry say which kind of booking it was', () => {
    const removed = { amount: 57000, cause: 'attribution_removed', cpOrg: 'cp-org-a', organization: 'dev-org', sale: 'sale-1' };
    expect(buildRecoveryNotification({ entry: removed, forCp: true, event: 'recovered' }).message)
      .toBe('The developer recorded a recovery against the ₹57,000 of commission on a booking you were removed from.');
    expect(buildRecoveryNotification({ entry: removed, forCp: false, event: 'written_off' }).message)
      .toBe('The ₹57,000 of commission to recover on a booking the channel partner was removed from was written off.');
    // Entries from a cancelled booking (and those made before the cause was kept) read as before.
    const cancelled = { ...removed, cause: undefined };
    expect(buildRecoveryNotification({ entry: cancelled, forCp: true, event: 'created' }).message)
      .toBe('A booking was cancelled after ₹57,000 of commission was paid to you. The developer has marked this amount to recover.');
    expect(buildRecoveryNotification({ entry: cancelled, forCp: false, event: 'recovered' }).message)
      .toBe('A recovery was recorded against the ₹57,000 of commission on a cancelled booking.');
  });

  test('the commission engine does this when a channel partner is taken off a booking', () => {
    const engine = read('services/commissionService.js');
    const body = fnBody(engine, 'const syncCommissionForSale = async');
    expect(body).toMatch(/applyAttributionRemovalToCommissionRecord\(rec, \{ actorId: userId \}\)/);
    expect(body).toMatch(/listPaidCommissionToRecover\(\{[\s\S]{0,200}cause: 'attribution_removed'/);
    expect(engine).not.toMatch(/needs manual reconciliation/);
    // The cancellation path uses the same function, so the two cannot drift apart.
    const cancel = read('services/saleCancellationService.js');
    expect(fnBody(cancel, 'export const cleanUpCommissionAfterSaleCancellation = async')).toMatch(/listPaidCommissionToRecover\(\s*\{ record: rec, sale, reason, cause: 'booking_cancelled'/);
    // The channel partner's list says why.
    expect(read('services/commissionRecoveryService.js')).toMatch(/cause: e\.cause \|\| 'booking_cancelled'/);
  });
});
