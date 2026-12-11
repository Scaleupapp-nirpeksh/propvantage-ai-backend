// tests/unit/serverFaultFixes.test.js
// DB-free tests for the small pure helpers behind the server-fault fixes:
// cancellation title, invoice GST on discounted value, duplicate-phone
// matching, workspace module permission gate, own-leads scoping, and
// empty-project-access handling on the leadership dashboard.
import { describe, test, expect } from '@jest/globals';
import mongoose from 'mongoose';

import { buildCancellationApprovalTitle } from '../../utils/saleCancellation.js';
import { buildInvoiceFigures } from '../../utils/invoiceFigures.js';
import { phoneKey, samePhone, phoneMatchPattern } from '../../utils/phoneMatch.js';
import { canViewModule, MODULE_VIEW_PERMISSION } from '../../services/workspace/moduleAccess.js';
import { listCatalogModules } from '../../services/workspace/catalogs/index.js';
import { leadsCatalog } from '../../services/workspace/catalogs/leadsCatalog.js';
import { buildProjectFilter } from '../../services/leadershipDashboardService.js';
import { resolveComparisonProjectIds } from '../../controllers/leadershipDashboardController.js';
import Sale from '../../models/salesModel.js';

describe('Sale status enum', () => {
  test("'Cancelled' is valid and lowercase 'cancelled' is not", () => {
    const values = Sale.schema.path('status').enumValues;
    expect(values).toContain('Cancelled');
    expect(values).not.toContain('cancelled');
  });
});

describe('buildCancellationApprovalTitle', () => {
  test('uses the unit number and buyer name', () => {
    expect(buildCancellationApprovalTitle({ unitNumber: 'A-1203', buyerName: 'Asha  Rao' }))
      .toBe('Cancel booking for unit A-1203 (Asha Rao)');
  });
  test('falls back cleanly when parts are missing, never printing an id', () => {
    expect(buildCancellationApprovalTitle({ unitNumber: 'A-1203' })).toBe('Cancel booking for unit A-1203');
    expect(buildCancellationApprovalTitle({ buyerName: 'Asha Rao' })).toBe('Cancel booking (Asha Rao)');
    expect(buildCancellationApprovalTitle({})).toBe('Cancel booking');
    expect(buildCancellationApprovalTitle()).toBe('Cancel booking');
  });
});

describe('buildInvoiceFigures — GST on the discounted value', () => {
  test('uses the per-line GST stored on the cost sheet (discount already spread)', () => {
    // Booking screen: 1,00,00,000 at 5% with 10,00,000 off → GST 4,50,000.
    const components = [
      { name: 'Base Price', amount: 9000000, category: 'base_price', taxable: true, gstRate: 5, gstAmount: 405000 },
      { name: 'Parking', amount: 1000000, category: 'parking_charges', taxable: true, gstRate: 5, gstAmount: 45000 },
    ];
    const f = buildInvoiceFigures(components, 1000000);
    expect(f.totalGstAmount).toBe(450000);       // was 5,00,000 before the fix
    // Lines stay at the price before discount (never negative); the discount
    // is held in the summary: subtotal - discount + GST = total.
    expect(f.subtotal).toBe(10000000);
    expect(f.discountAmount).toBe(1000000);
    expect(f.taxableAmount).toBe(9000000);
    expect(f.totalAmount).toBe(9450000);         // equals the booking price
    expect(f.lineItems.map((l) => l.gstAmount)).toEqual([405000, 45000]);
    expect(f.lineItems.map((l) => l.totalPrice)).toEqual([9000000, 1000000]);
    expect(f.lineItems.some((l) => l.category === 'discounts')).toBe(false);
  });

  test('older cost sheets with no stored GST: discount is spread over taxable lines', () => {
    const components = [
      { name: 'Base Price', amount: 9000000, gstRate: 5 },
      { name: 'Parking', amount: 1000000, gstRate: 5 },
      { name: 'Legal', amount: 50000, taxable: false, gstRate: 0 },
    ];
    const f = buildInvoiceFigures(components, 1000000);
    expect(f.totalGstAmount).toBeCloseTo(450000, 6);
    expect(f.taxableAmount).toBe(9000000);
    expect(f.subtotal).toBe(10050000);
    expect(f.discountAmount).toBe(1000000);
    expect(f.totalAmount).toBeCloseTo(9500000, 6);
  });

  test('no discount: unchanged from before (amount × rate), no discount line', () => {
    const f = buildInvoiceFigures([{ name: 'Base Price', amount: 1000000, gstRate: 5 }], 0);
    expect(f.lineItems).toHaveLength(1);
    expect(f.totalGstAmount).toBe(50000);
    expect(f.taxableAmount).toBe(1000000);
    expect(f.totalAmount).toBe(1050000);
  });

  test('lines - discount + GST always add up to the total (the accounting connector checks this)', () => {
    const f = buildInvoiceFigures([{ name: 'Base', amount: 700000, gstRate: 12 }, { name: 'Club', amount: 300000, gstRate: 18 }], 123456);
    const linesTotal = f.lineItems.reduce((s, l) => s + l.totalPrice, 0);
    expect(linesTotal - f.discountAmount + f.totalGstAmount).toBeCloseTo(f.totalAmount, 6);
  });

  test('missing components and a discount larger than the taxable value do not go negative on GST', () => {
    expect(buildInvoiceFigures(undefined, 0)).toMatchObject({ lineItems: [], subtotal: 0, totalGstAmount: 0, totalAmount: 0 });
    const f = buildInvoiceFigures([{ name: 'Base', amount: 100, gstRate: 5 }], 500);
    expect(f.totalGstAmount).toBe(0);
    expect(f.taxableAmount).toBe(0);
  });
});

describe('phone matching', () => {
  test('phoneKey keeps the last 10 digits', () => {
    expect(phoneKey('+91 98765 43210')).toBe('9876543210');
    expect(phoneKey('098765-43210')).toBe('9876543210');
    expect(phoneKey('(987) 654 3210')).toBe('9876543210');
    expect(phoneKey('12345')).toBe('12345');
    expect(phoneKey('')).toBe('');
    expect(phoneKey(null)).toBe('');
  });
  test('samePhone ignores spaces, dashes and +91', () => {
    expect(samePhone('+91 98765 43210', '9876543210')).toBe(true);
    expect(samePhone('919876543210', '98765-43210')).toBe(true);
    expect(samePhone('9876543210', '9876543211')).toBe(false);
    expect(samePhone('', '')).toBe(false);
    expect(samePhone('n/a', 'n/a')).toBe(false);
  });
  test('phoneMatchPattern finds every written form of the same number, and nothing else', () => {
    const re = new RegExp(phoneMatchPattern('+91-98765 43210'));
    ['9876543210', '+91 98765 43210', '098765-43210', '(98765) 43210 ', '919876543210'].forEach((v) => {
      expect(re.test(v)).toBe(true);
    });
    ['9876543211', '98765432100', '876543210', ''].forEach((v) => {
      expect(re.test(v)).toBe(false);
    });
  });
  test('a short number must match whole, and no digits means no pattern', () => {
    const re = new RegExp(phoneMatchPattern('12345'));
    expect(re.test('12-345')).toBe(true);
    expect(re.test('9812345')).toBe(false);
    expect(phoneMatchPattern('abc')).toBeNull();
    expect(phoneMatchPattern(undefined)).toBeNull();
  });
});

describe('workspace module permission gate', () => {
  test('every registered module has an entry (a new module cannot slip through ungated)', () => {
    listCatalogModules().forEach((m) => expect(Object.keys(MODULE_VIEW_PERMISSION)).toContain(m));
  });
  test('needs the module view permission', () => {
    expect(canViewModule('leads', { permissions: ['sales:view'] })).toBe(false);
    expect(canViewModule('leads', { permissions: ['leads:view'] })).toBe(true);
    expect(canViewModule('payments', { permissions: ['leads:view'] })).toBe(false);
    expect(canViewModule('payments', { permissions: ['payments:view'] })).toBe(true);
    expect(canViewModule('channelPartners', { permissions: ['channel_partners:view'] })).toBe(true);
    expect(canViewModule('leads', {})).toBe(false);
  });
  test('owner always may; unknown module never', () => {
    expect(canViewModule('leads', { isOwner: true, permissions: [] })).toBe(true);
    expect(canViewModule('bogus', { isOwner: true, permissions: [] })).toBe(false);
    expect(canViewModule('constructor', { isOwner: true })).toBe(false);
  });
  test('support tickets have no permission gate (same as their own routes)', () => {
    expect(canViewModule('supportTickets', { permissions: [] })).toBe(true);
  });
});

describe('leads catalog scope — own leads only for a Sales Executive', () => {
  const org = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const proj = new mongoose.Types.ObjectId();
  test('Sales Executive is limited to leads assigned to them', () => {
    const match = leadsCatalog.scope({ organization: org, userId, accessibleProjectIds: [proj.toString()], isOwner: false, role: 'Sales Executive' });
    expect(String(match.assignedTo)).toBe(String(userId));
    expect(match.project.$in.map(String)).toEqual([String(proj)]);
  });
  test('other roles and owners are not limited by assignee', () => {
    expect(leadsCatalog.scope({ organization: org, userId, accessibleProjectIds: [], isOwner: false, role: 'Sales Manager' }).assignedTo).toBeUndefined();
    expect(leadsCatalog.scope({ organization: org, userId, accessibleProjectIds: null, isOwner: true, role: 'Sales Executive' }).assignedTo).toBeUndefined();
    expect(leadsCatalog.scope({ organization: org, userId, accessibleProjectIds: null, isOwner: true }).assignedTo).toBeUndefined();
  });
});

describe('leadership dashboard — empty project access means empty result', () => {
  test('buildProjectFilter: null = no filter, [] = match nothing', () => {
    expect(buildProjectFilter(null)).toEqual({ pf: {}, pidf: {} });
    expect(buildProjectFilter(undefined)).toEqual({ pf: {}, pidf: {} });
    expect(buildProjectFilter([])).toEqual({ pf: { project: { $in: [] } }, pidf: { _id: { $in: [] } } });
    const id = new mongoose.Types.ObjectId();
    const { pf, pidf } = buildProjectFilter([id.toString()]);
    expect(pf.project.$in.map(String)).toEqual([String(id)]);
    expect(pidf._id.$in.map(String)).toEqual([String(id)]);
  });
  test('resolveComparisonProjectIds', () => {
    // full access
    expect(resolveComparisonProjectIds(null, true, null)).toBeNull();
    expect(resolveComparisonProjectIds(['a', 'b'], true, null)).toEqual(['a', 'b']);
    // restricted
    expect(resolveComparisonProjectIds(null, false, ['a', 'b'])).toEqual(['a', 'b']);
    expect(resolveComparisonProjectIds(['b', 'z'], false, ['a', 'b'])).toEqual(['b']);
    // no access at all, or asking only for projects you cannot see → none (never null/"all")
    expect(resolveComparisonProjectIds(null, false, [])).toEqual([]);
    expect(resolveComparisonProjectIds(['z'], false, ['a'])).toEqual([]);
    expect(resolveComparisonProjectIds(null, false, undefined)).toEqual([]);
    expect(resolveComparisonProjectIds(null, undefined, undefined)).toEqual([]);
  });
});
