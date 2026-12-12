// tests/unit/moneyPathFixes.test.js
// DB-free tests for the money-path fixes: amount in words, invoice lines from
// whatever cost sheet a booking stores, discount held in the summary (stored
// figures, the PDF and the NetSuite body must agree), real error statuses,
// shared after-cancel steps, empty project access on payment reports, and the
// project filter for channel-partner commission.
import { describe, test, expect, jest } from '@jest/globals';
import crypto from 'crypto';
import mongoose from 'mongoose';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { rupeesInWords } = await import('../../utils/rupeesInWords.js');
const { buildInvoiceFigures, readCostSheetForInvoice } = await import('../../utils/invoiceFigures.js');
const { httpErrorStatus } = await import('../../utils/httpErrorStatus.js');
const { accessibleProjectSet } = await import('../../utils/accessibleProjectSet.js');
const { buildCommissionProjectStages, buildProjectFilter } = await import('../../services/leadershipDashboardService.js');
const {
  LEAD_STATUS_AFTER_CANCELLATION,
  reopenLeadAfterSaleCancellation,
  readCpAttribution,
  markCommissionInvoiceCancelled,
  applySaleCancellationToCommissionRecord,
  buildSaleCancelledNotification,
  cleanUpCommissionAfterSaleCancellation,
} = await import('../../services/saleCancellationService.js');
const { default: Invoice } = await import('../../models/invoiceModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: CommissionRecord } = await import('../../models/commissionRecordModel.js');
const { buildInvoiceBody } = await import('../../services/accounting/providers/netsuite/index.js');
const { renderInvoicePdf } = await import('../../services/pdf/pdfService.js');

const oid = () => new mongoose.Types.ObjectId();

// ─── 1(a) amount in words ────────────────────────────────────────────────────

describe('rupeesInWords — Indian numbering', () => {
  test('lakh and crore', () => {
    expect(rupeesInWords(9450000)).toBe('Ninety Four Lakh Fifty Thousand Rupees Only');
    expect(rupeesInWords(10000000)).toBe('One Crore Rupees Only');
    expect(rupeesInWords(12345678)).toBe('One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Rupees Only');
    expect(rupeesInWords(100000)).toBe('One Lakh Rupees Only');
    expect(rupeesInWords(250000000)).toBe('Twenty Five Crore Rupees Only');
  });
  test('small amounts, teens and round hundreds', () => {
    expect(rupeesInWords(1)).toBe('One Rupees Only');
    expect(rupeesInWords(15)).toBe('Fifteen Rupees Only');
    expect(rupeesInWords(1000)).toBe('One Thousand Rupees Only');
    expect(rupeesInWords(1005)).toBe('One Thousand Five Rupees Only');
    expect(rupeesInWords(999)).toBe('Nine Hundred Ninety Nine Rupees Only');
    expect(rupeesInWords(110)).toBe('One Hundred Ten Rupees Only');
  });
  test('zero and junk', () => {
    expect(rupeesInWords(0)).toBe('Zero Rupees Only');
    expect(rupeesInWords(undefined)).toBe('Zero Rupees Only');
    expect(rupeesInWords('abc')).toBe('Zero Rupees Only');
  });
  test('paise, rounded to the nearest paisa', () => {
    expect(rupeesInWords(1250.5)).toBe('One Thousand Two Hundred Fifty Rupees and Fifty Paise Only');
    expect(rupeesInWords(0.05)).toBe('Zero Rupees and Five Paise Only');
    expect(rupeesInWords(99.999)).toBe('One Hundred Rupees Only');
    expect(rupeesInWords(472500.25)).toBe('Four Lakh Seventy Two Thousand Five Hundred Rupees and Twenty Five Paise Only');
  });
  test('more than 999 crore does not break', () => {
    expect(rupeesInWords(10000000000)).toBe('One Thousand Crore Rupees Only');
  });
});

// ─── 1(c) lines from whatever the booking stores ─────────────────────────────

describe('readCostSheetForInvoice', () => {
  // Shape returned by services/pricingService.js generateCostSheetForUnit.
  const serverSheet = {
    unitDetails: { unitNumber: 'A-1203' },
    costBreakdown: [
      { item: 'Base Price', amount: 9000000 },
      { item: 'Floor Rise Charges', amount: 600000 },
      { item: 'PLC (Park Facing)', amount: 400000 },
      { item: 'Sub-Total', amount: 10000000, isBold: true },
      { item: 'Discount (10%)', amount: -1000000 },
      { item: 'GST (5%)', amount: 450000 },
    ],
    finalPayableAmount: 9450000,
  };

  test('server cost sheet (costBreakdown): charges become lines; sub-total, discount and GST rows do not', () => {
    const sheet = readCostSheetForInvoice(serverSheet, 0);
    expect(sheet.source).toBe('costBreakdown');
    expect(sheet.components).toEqual([
      { name: 'Base Price', amount: 9000000, category: 'base_price', taxable: true, gstRate: 5 },
      { name: 'Floor Rise Charges', amount: 600000, category: 'other_charges', taxable: true, gstRate: 5 },
      { name: 'PLC (Park Facing)', amount: 400000, category: 'other_charges', taxable: true, gstRate: 5 },
    ]);
    expect(sheet.discountAmount).toBe(1000000); // read from the sheet itself
  });

  test('server cost sheet: the invoice total equals the sheet\'s final payable amount', () => {
    const sheet = readCostSheetForInvoice(serverSheet, 123); // sale.discountAmount is not used for this shape
    const f = buildInvoiceFigures(sheet.components, sheet.discountAmount);
    expect(f.lineItems).toHaveLength(3);
    expect(f.subtotal).toBe(10000000);
    expect(f.totalGstAmount).toBeCloseTo(450000, 6);
    expect(f.totalAmount).toBeCloseTo(serverSheet.finalPayableAmount, 6);
  });

  test('server cost sheet with no discount and no GST row', () => {
    const sheet = readCostSheetForInvoice({
      costBreakdown: [{ item: 'Base Price', amount: 5000000 }, { item: 'Sub-Total', amount: 5000000, isBold: true }],
      finalPayableAmount: 5000000,
    }, 0);
    const f = buildInvoiceFigures(sheet.components, sheet.discountAmount);
    expect(f).toMatchObject({ subtotal: 5000000, discountAmount: 0, totalGstAmount: 0, totalAmount: 5000000 });
  });

  test('booking screen (components): passed through, discount is the booking\'s own', () => {
    const components = [{ name: 'Base price', amount: 100, category: 'base_price', taxable: true, gstRate: 5, gstAmount: 4 }];
    const sheet = readCostSheetForInvoice({ components, costBreakdown: [{ item: 'ignored', amount: 1 }] }, 20);
    expect(sheet).toEqual({ source: 'components', components, discountAmount: 20 });
  });

  test('nothing itemised (imported bookings, plain price fields, empty): no lines', () => {
    expect(readCostSheetForInvoice({ agreementValue: 9000000, source: 'import' }, 0)).toEqual({ source: 'none', components: [], discountAmount: 0 });
    expect(readCostSheetForInvoice({ basePrice: 5000000, gst: 250000 }, 0).components).toEqual([]);
    expect(readCostSheetForInvoice({}, 500).components).toEqual([]);
    expect(readCostSheetForInvoice(undefined).components).toEqual([]);
    expect(readCostSheetForInvoice({ components: [] }, 0).source).toBe('none');
  });
});

// ─── 1(b) discounted booking: stored figures, PDF and NetSuite body agree ────

describe('discounted invoice — stored totals, PDF and NetSuite body agree', () => {
  // The booking screen: 1,00,00,000 of charges at 5% GST, 10,00,000 off, plus a
  // 50,000 added charge that carries no GST. Booking price 95,00,000.
  const components = [
    { name: 'Base price', amount: 9000000, category: 'base_price', taxable: true, gstRate: 5, gstAmount: 405000 },
    { name: 'Floor rise charges', amount: 1000000, category: 'other_charges', taxable: true, gstRate: 5, gstAmount: 45000 },
    { name: 'Society deposit', amount: 50000, category: 'other_charges', taxable: false, gstRate: 0, gstAmount: 0 },
  ];
  const DISCOUNT = 1000000;
  const BOOKING_PRICE = 9500000;

  const figures = buildInvoiceFigures(components, DISCOUNT);
  // Exactly what controllers/invoiceController.js createInvoiceFromSale stores.
  const invoice = {
    organization: oid(), sale: oid(), project: oid(), unit: oid(), customer: oid(), generatedBy: oid(),
    financialYear: '2026-27', invoiceNumber: 'INV-TEST-1', type: 'booking_invoice', status: 'generated',
    invoiceDate: new Date('2026-12-01'), dueDate: new Date('2026-12-31'),
    lineItems: figures.lineItems,
    financialSummary: {
      subtotal: figures.subtotal,
      discountAmount: figures.discountAmount,
      taxableAmount: figures.taxableAmount,
      cgstAmount: figures.totalGstAmount / 2,
      sgstAmount: figures.totalGstAmount / 2,
      igstAmount: 0,
      totalGstAmount: figures.totalGstAmount,
      totalAmount: figures.totalAmount,
      amountInWords: rupeesInWords(figures.totalAmount),
    },
    paymentDetails: { totalPaid: 0, pendingAmount: figures.totalAmount },
  };
  const fs = invoice.financialSummary;

  test('stored figures: the invoice passes the model\'s rules (no negative line) and equals the booking price', () => {
    expect(new Invoice(invoice).validateSync()).toBeUndefined();
    expect(invoice.lineItems.every((l) => l.unitPrice >= 0 && l.totalPrice >= 0)).toBe(true);
    expect(invoice.lineItems.some((l) => l.category === 'discounts')).toBe(false);
    expect(fs.subtotal).toBe(10050000);
    expect(fs.discountAmount).toBe(DISCOUNT);
    expect(fs.taxableAmount).toBe(9000000);
    expect(fs.totalGstAmount).toBe(450000);
    expect(fs.totalAmount).toBe(BOOKING_PRICE);
    expect(fs.amountInWords).toBe('Ninety Five Lakh Rupees Only');
  });

  test('the old way (a negative discount line) is what the model refuses', () => {
    const withNegativeLine = {
      ...invoice,
      lineItems: [...invoice.lineItems, { description: 'Discount Applied', category: 'discounts', unitPrice: -DISCOUNT, totalPrice: -DISCOUNT }],
    };
    const error = new Invoice(withNegativeLine).validateSync();
    expect(Object.keys(error.errors)).toEqual(expect.arrayContaining(['lineItems.3.unitPrice', 'lineItems.3.totalPrice']));
  });

  test('PDF: the rows it prints (services/pdf/pdfService.js renderInvoicePdf) add up top to bottom', async () => {
    // Particulars table prints each line's totalPrice; the totals block prints
    // Subtotal, -Discount, Taxable amount, CGST, SGST, Total from the summary.
    const particulars = invoice.lineItems.reduce((s, l) => s + l.totalPrice, 0);
    expect(particulars).toBe(fs.subtotal);                                   // table == "Subtotal"
    expect(fs.subtotal - fs.discountAmount + fs.cgstAmount + fs.sgstAmount + fs.igstAmount).toBe(fs.totalAmount); // == "Total"
    const gstColumn = invoice.lineItems.reduce((s, l) => s + l.gstAmount, 0);
    expect(gstColumn).toBe(fs.cgstAmount + fs.sgstAmount);                   // GST column == CGST + SGST
    const taxableLines = invoice.lineItems.filter((l) => l.taxable).reduce((s, l) => s + l.totalPrice, 0);
    expect(taxableLines - fs.discountAmount).toBe(fs.taxableAmount);         // "Taxable amount"

    const buffer = await renderInvoicePdf(
      { ...invoice, customer: { firstName: 'Asha', lastName: 'Rao' }, project: { name: 'Skyline' }, unit: { unitNumber: 'A-1203' } },
      { name: 'Acme Developers' }
    );
    expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  const MAPPING = {
    subsidiary: '1', taxMode: 'separate_line', gstItem: '509',
    items: { default: '501', base_price: '502', discounts: '510' },
    deposit: { default: 'undeposited' }, segmentType: 'none', projects: {},
  };

  test('NetSuite: the body\'s lines add up to the same total, with the discount as one negative line', () => {
    const { body, expectedTotal } = buildInvoiceBody(MAPPING, invoice, '77', 'PV-INV-1');
    expect(expectedTotal).toBe(fs.totalAmount);
    expect(body.item.items.map((l) => [l.item.id, l.amount])).toEqual([
      ['502', 9000000], ['501', 1000000], ['501', 50000], ['510', -1000000], ['509', 450000],
    ]);
    expect(body.item.items.reduce((s, l) => s + l.amount, 0)).toBe(fs.totalAmount);
  });

  test('NetSuite: when NetSuite works out GST itself the body is lines less discount, with no GST line', () => {
    const { body } = buildInvoiceBody({ ...MAPPING, taxMode: 'provider_calculates', gstItem: null }, invoice, '77', 'PV-INV-1');
    expect(body.item.items.reduce((s, l) => s + l.amount, 0)).toBe(fs.totalAmount - fs.totalGstAmount);
    expect(body.item.items.filter((l) => l.amount < 0)).toHaveLength(1);
  });

  test('NetSuite: an invoice that already carries its discount as a line is sent as before (not taken off twice)', () => {
    const legacy = {
      invoiceNumber: 'INV-OLD', invoiceDate: new Date('2026-12-01'),
      lineItems: [
        { description: 'Base price', category: 'base_price', totalPrice: 1000000 },
        { description: 'Discount Applied', category: 'discounts', totalPrice: -20000 },
      ],
      financialSummary: { subtotal: 980000, discountAmount: 20000, totalGstAmount: 49000, totalAmount: 1029000 },
    };
    const { body } = buildInvoiceBody(MAPPING, legacy, '77', 'PV-INV-2');
    expect(body.item.items.map((l) => l.amount)).toEqual([1000000, -20000, 49000]);
  });

  test('NetSuite: an invoice whose lines and GST already equal its total is sent unchanged, and one that fits neither way is refused', () => {
    const addsUp = {
      invoiceNumber: 'INV-A', invoiceDate: new Date('2026-12-01'),
      lineItems: [{ description: 'Base price', category: 'base_price', totalPrice: 1000 }],
      financialSummary: { discountAmount: 100, totalGstAmount: 50, totalAmount: 1050 },
    };
    expect(buildInvoiceBody(MAPPING, addsUp, '77', 'X').body.item.items.map((l) => l.amount)).toEqual([1000, 50]);
    const broken = { ...addsUp, financialSummary: { discountAmount: 100, totalGstAmount: 50, totalAmount: 5000 } };
    expect(() => buildInvoiceBody(MAPPING, broken, '77', 'X')).toThrow(/does not add up/);
  });

  test('no discount: nothing changes', () => {
    const f = buildInvoiceFigures([{ name: 'Base', amount: 1000000, category: 'base_price', gstRate: 5 }], 0);
    expect(f).toMatchObject({ subtotal: 1000000, discountAmount: 0, totalGstAmount: 50000, totalAmount: 1050000 });
    const plain = {
      invoiceNumber: 'INV-P', invoiceDate: new Date('2026-12-01'), lineItems: f.lineItems,
      financialSummary: { subtotal: f.subtotal, discountAmount: 0, totalGstAmount: f.totalGstAmount, totalAmount: f.totalAmount },
    };
    expect(buildInvoiceBody(MAPPING, plain, '77', 'X').body.item.items.map((l) => l.amount)).toEqual([1000000, 50000]);
  });
});

// ─── 1(d) the real status survives the catch ─────────────────────────────────

describe('httpErrorStatus', () => {
  test('a status already set on the response is kept', () => {
    expect(httpErrorStatus(new Error('Sale not found'), 404)).toBe(404);
    expect(httpErrorStatus(new Error('No access'), 403)).toBe(403);
    expect(httpErrorStatus(new Error('Already exists'), 400)).toBe(400);
  });
  test('nothing set: validation is 400, a carried 4xx is used, anything else is 500', () => {
    const validation = new Error('bad'); validation.name = 'ValidationError';
    expect(httpErrorStatus(validation, 200)).toBe(400);
    const carried = new Error('conflict'); carried.statusCode = 409;
    expect(httpErrorStatus(carried, 200)).toBe(409);
    expect(httpErrorStatus(new Error('database is down'), 200)).toBe(500);
    const upstream = new Error('upstream'); upstream.statusCode = 502;
    expect(httpErrorStatus(upstream, 200)).toBe(500);
    expect(httpErrorStatus(undefined, undefined)).toBe(500);
  });
});

// ─── 2 shared after-cancel steps ─────────────────────────────────────────────

describe('after a booking is cancelled (both the direct and the approved path)', () => {
  test("the lead goes back to a real Lead status ('Negotiating'), never 'Active'", async () => {
    const statuses = Lead.schema.path('status').enumValues;
    expect(statuses).toContain(LEAD_STATUS_AFTER_CANCELLATION);
    expect(statuses).not.toContain('Active');
    expect(LEAD_STATUS_AFTER_CANCELLATION).toBe('Negotiating');

    const lead = { status: 'Booked', save: jest.fn(async () => {}) };
    const session = { id: 'txn' };
    const sessionFn = jest.fn(async () => lead);
    const FakeLead = { findById: jest.fn(() => ({ session: sessionFn })) };
    await reopenLeadAfterSaleCancellation(FakeLead, 'lead-1', session);
    expect(sessionFn).toHaveBeenCalledWith(session);
    expect(lead.status).toBe('Negotiating');
    expect(lead.save).toHaveBeenCalledWith({ session });

    // Without a transaction (approval path), and with no lead at all.
    const lead2 = { status: 'Booked', save: jest.fn(async () => {}) };
    await reopenLeadAfterSaleCancellation({ findById: () => Promise.resolve(lead2) }, 'lead-2');
    expect(lead2.status).toBe('Negotiating');
    expect(await reopenLeadAfterSaleCancellation({ findById: () => Promise.resolve(null) }, 'gone')).toBeNull();
    expect(await reopenLeadAfterSaleCancellation(FakeLead, null)).toBeNull();
  });

  test('readCpAttribution copies the partners', () => {
    const partners = [{ channelPartner: 'cp1', agentUser: 'u1' }];
    const read = readCpAttribution({ channelPartnerAttribution: { viaChannelPartner: true, partners } });
    expect(read.wasCpAttributed).toBe(true);
    expect(read.cpPartners).toEqual(partners);
    expect(read.cpPartners).not.toBe(partners);
    expect(readCpAttribution({})).toEqual({ wasCpAttributed: false, cpPartners: [] });
    expect(readCpAttribution({ channelPartnerAttribution: { viaChannelPartner: false, partners } }).wasCpAttributed).toBe(false);
  });

  test('commission invoice and record changes', () => {
    const inv = markCommissionInvoiceCancelled({ status: 'approved', history: [] }, { actorId: 'u', actorOrgId: 'o' });
    expect(inv.status).toBe('cancelled');
    expect(inv.history[0]).toMatchObject({ by: 'u', byOrg: 'o', action: 'cancelled' });

    const unpaid = { status: 'accrued', payouts: [{ status: 'pending' }], history: [] };
    expect(applySaleCancellationToCommissionRecord(unpaid, { actorId: 'u' })).toBe('cancelled');
    expect(unpaid.status).toBe('cancelled');
    expect(CommissionRecord.schema.path('status').enumValues).toContain('cancelled');

    const paid = { status: 'partially_paid', payouts: [{ status: 'paid' }, { status: 'pending' }], history: [] };
    expect(applySaleCancellationToCommissionRecord(paid, { actorId: 'u' })).toBe('flagged');
    // The unpaid part is cancelled; the paid amount goes to "to recover"
    // (tests/unit/cpMoneyFaults.test.js).
    expect(paid.status).toBe('cancelled');
    expect(paid.history[0].action).toBe('sale_cancelled_paid_commission_to_recover');

    const already = { status: 'cancelled', payouts: [], history: [] };
    expect(applySaleCancellationToCommissionRecord(already, { actorId: 'u' })).toBe('unchanged');
    expect(already.history).toHaveLength(0);
  });

  const makeDeps = () => {
    const invoices = [
      { status: 'draft', history: [], save: jest.fn(async () => {}) },
      { status: 'approved', history: [], save: jest.fn(async () => {}) },
    ];
    const records = [
      { status: 'accrued', payouts: [], history: [], save: jest.fn(async () => {}) },
      { status: 'partially_paid', payouts: [{ status: 'paid' }], history: [], save: jest.fn(async () => {}) },
    ];
    return {
      invoices, records,
      CommissionInvoice: { find: jest.fn(async () => invoices) },
      CommissionRecord: { find: jest.fn(async () => records) },
      ChannelPartner: { findById: jest.fn(() => ({ select: () => ({ lean: async () => ({ channelPartnerOrg: 'cp-org' }) }) })) },
      createNotification: jest.fn(async () => {}),
      notifyUsersWithPermission: jest.fn(async () => {}),
    };
  };
  const sale = { _id: 'sale-1', salePrice: 9450000, organization: 'dev-org' };

  test('channel-partner booking: open invoices and unpaid records are cancelled and the partner is told', async () => {
    const deps = makeDeps();
    const outcome = await cleanUpCommissionAfterSaleCancellation({
      sale, wasCpAttributed: true, cpPartners: [{ channelPartner: 'cp1', agentUser: 'agent-1' }],
      actorId: 'approver', actorOrgId: 'dev-org', reason: 'Buyer withdrew',
    }, deps);

    expect(outcome).toEqual({ invoicesCancelled: 2, recordsCancelled: 1, recordsFlagged: 1, recoveriesCreated: 0, notified: true });
    expect(deps.CommissionInvoice.find).toHaveBeenCalledWith({ sale: 'sale-1', status: { $in: ['draft', 'submitted', 'approved'] } });
    expect(deps.invoices.map((i) => i.status)).toEqual(['cancelled', 'cancelled']);
    expect(deps.invoices[0].history[0]).toMatchObject({ by: 'approver', byOrg: 'dev-org' });
    expect(deps.records.map((r) => r.status)).toEqual(['cancelled', 'cancelled']);
    deps.records.forEach((r) => expect(r.save).toHaveBeenCalledTimes(1));

    expect(deps.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      recipient: 'agent-1', organization: 'cp-org', type: 'sale_cancelled', actor: 'approver',
    }));
    expect(deps.notifyUsersWithPermission).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'cp-org', permission: 'cp_commission_invoices:manage', excludeUserIds: ['agent-1'],
    }));
    expect(deps.createNotification.mock.calls[0][0].message).toContain('Reason: Buyer withdrew.');
  });

  test('direct booking (no channel partner): nothing is touched', async () => {
    const deps = makeDeps();
    const outcome = await cleanUpCommissionAfterSaleCancellation({ sale, wasCpAttributed: false, cpPartners: [], actorId: 'u', actorOrgId: 'o' }, deps);
    expect(outcome).toEqual({ invoicesCancelled: 0, recordsCancelled: 0, recordsFlagged: 0, recoveriesCreated: 0, notified: false });
    expect(deps.CommissionInvoice.find).not.toHaveBeenCalled();
    expect(deps.CommissionRecord.find).not.toHaveBeenCalled();
    expect(deps.notifyUsersWithPermission).not.toHaveBeenCalled();
  });

  test('one failing step does not stop the others', async () => {
    const deps = makeDeps();
    deps.CommissionInvoice.find = jest.fn(async () => { throw new Error('boom'); });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome = await cleanUpCommissionAfterSaleCancellation({
      sale, wasCpAttributed: true, cpPartners: [{ channelPartner: 'cp1' }], actorId: 'u', actorOrgId: 'o',
    }, deps);
    warn.mockRestore();
    expect(outcome).toMatchObject({ invoicesCancelled: 0, recordsCancelled: 1, notified: true });
    expect(deps.createNotification).not.toHaveBeenCalled(); // no agent on the booking
  });

  test('notification text', () => {
    const n = buildSaleCancelledNotification({ sale, cpOrgId: 'cp-org', reason: undefined, actorId: 'u' });
    expect(n).toMatchObject({ organization: 'cp-org', type: 'sale_cancelled', relatedEntity: { type: 'Sale', id: 'sale-1' }, priority: 'high' });
    expect(n.message).not.toContain('Reason');
  });
});

// ─── 3 empty project access on the payment reports ───────────────────────────

describe('accessibleProjectSet', () => {
  test('owner (null / undefined): no filter', () => {
    expect(accessibleProjectSet(null)).toBeNull();
    expect(accessibleProjectSet(undefined)).toBeNull();
  });
  test('an empty list means no projects — every row is filtered out, never "no filter"', () => {
    const set = accessibleProjectSet([]);
    expect(set).toBeInstanceOf(Set);
    expect(set.size).toBe(0);
    const rows = [{ project: { _id: oid() } }, { project: { _id: oid() } }];
    expect(rows.filter((r) => r.project && set.has(r.project._id?.toString()))).toEqual([]);
  });
  test('a list keeps only those projects (ids compared as text)', () => {
    const mine = oid();
    const set = accessibleProjectSet([mine.toString()]);
    const rows = [{ project: { _id: mine } }, { project: { _id: oid() } }, { project: null }];
    expect(rows.filter((r) => r.project && set.has(r.project._id?.toString()))).toEqual([rows[0]]);
    expect(accessibleProjectSet([mine]).has(mine.toString())).toBe(true);
  });
});

// ─── 4 channel-partner commission for project-limited users ──────────────────

describe('buildCommissionProjectStages', () => {
  test('CommissionRecord has no project field of its own, but does point at its booking', () => {
    expect(CommissionRecord.schema.path('project')).toBeUndefined();
    expect(CommissionRecord.schema.path('sale')).toBeDefined();
  });
  test('no project limit (owner): no extra stages', () => {
    expect(buildCommissionProjectStages(buildProjectFilter(null).pf)).toEqual([]);
    expect(buildCommissionProjectStages({})).toEqual([]);
    expect(buildCommissionProjectStages()).toEqual([]);
  });
  test('project limit: filters through the booking\'s project', () => {
    const id = oid();
    const { pf } = buildProjectFilter([id.toString()]);
    const stages = buildCommissionProjectStages(pf);
    expect(stages[0]).toEqual({ $lookup: { from: 'sales', localField: 'sale', foreignField: '_id', as: '_scopeSale' } });
    expect(stages[1]).toEqual({ $match: { '_scopeSale.project': pf.project } });
    expect(stages[1].$match['_scopeSale.project'].$in.map(String)).toEqual([String(id)]);
    expect(stages[2]).toEqual({ $project: { _scopeSale: 0 } });
    // No stage filters on a `project` field of the commission record itself.
    expect(stages.some((s) => s.$match && 'project' in s.$match)).toBe(false);
  });
  test('access to no projects: still filtered (matches nothing), never unfiltered', () => {
    const stages = buildCommissionProjectStages(buildProjectFilter([]).pf);
    expect(stages[1]).toEqual({ $match: { '_scopeSale.project': { $in: [] } } });
  });
});
