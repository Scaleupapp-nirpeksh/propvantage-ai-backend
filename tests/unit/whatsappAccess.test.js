// tests/unit/whatsappAccess.test.js
// Who may do what: editing message texts needs messages:manage_templates;
// sending follows the record's own view permission and project access; a
// document link needs the document's permission. Runs the real routes and
// services over mocked models (no database).
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';

process.env.ENCRYPTION_KEY = 'b'.repeat(64);

// ─── Chainable query mock ────────────────────────────────────────────────────
const chain = (value) => {
  const q = {
    select: () => q, populate: () => q, sort: () => q, limit: () => q, lean: () => q,
    then: (res, rej) => Promise.resolve(typeof value === 'function' ? value() : value).then(res, rej),
  };
  return q;
};

// ─── Auth: the real permission checks, with the person set by a test header ─
jest.unstable_mockModule('../../middleware/authMiddleware.js', () => {
  const protect = (req, res, next) => {
    const who = JSON.parse(req.headers['x-test-user'] || '{}');
    req.user = {
      _id: who._id || 'u1', organization: 'org1', firstName: 'Priya', lastName: 'Sharma',
      phoneNumber: '+919820012345', role: who.role,
    };
    req.userPermissions = who.permissions || [];
    req.isOwner = !!who.isOwner;
    req.hasFullProjectAccess = who.full !== false;
    req.accessibleProjectIds = who.projects || [];
    next();
  };
  const hasPermission = (...perms) => (req, res, next) => {
    if (req.isOwner || perms.every((p) => req.userPermissions.includes(p))) return next();
    res.status(403);
    next(new Error('You do not have permission to do this. Ask your administrator if you need it.'));
  };
  return { protect, hasPermission, hasAnyPermission: hasPermission, authorize: () => (r, s, n) => n(), checkProjectAccess: () => (r, s, n) => n(), requireOrgType: () => (r, s, n) => n() };
});

// ─── Models ──────────────────────────────────────────────────────────────────
const P1 = '64b000000000000000000001';
const P2 = '64b000000000000000000002';
const LEAD = '64a000000000000000000001';
const SALE = '64c000000000000000000001';
const INST = '64d000000000000000000001';

const state = {};
const mockLeadFindOne = jest.fn(() => chain(state.lead));
const mockLeadUpdateOne = jest.fn(async () => ({}));
jest.unstable_mockModule('../../models/leadModel.js', () => ({ default: { findOne: mockLeadFindOne, updateOne: mockLeadUpdateOne } }));
const mockInstFindOne = jest.fn(() => chain(state.installment));
jest.unstable_mockModule('../../models/installmentModel.js', () => ({
  default: { findOne: mockInstFindOne, find: jest.fn(() => chain([])), countDocuments: jest.fn(async () => 3) },
}));
jest.unstable_mockModule('../../models/channelPartnerModel.js', () => ({ default: { findOne: jest.fn(() => chain(null)) } }));
jest.unstable_mockModule('../../models/commissionInvoiceModel.js', () => ({ default: { findOne: jest.fn(() => chain(null)) } }));
jest.unstable_mockModule('../../models/organizationModel.js', () => ({ default: { findById: jest.fn(() => chain({ name: 'Skyline Developers' })) } }));
jest.unstable_mockModule('../../models/userModel.js', () => ({ default: { findById: jest.fn(() => chain(null)) } }));
jest.unstable_mockModule('../../models/fileModel.js', () => ({ default: { find: jest.fn(() => chain([])), findOne: jest.fn(() => chain(null)) } }));
jest.unstable_mockModule('../../models/paymentPlanModel.js', () => ({ default: { findById: jest.fn(() => chain(null)) } }));
jest.unstable_mockModule('../../models/projectModel.js', () => ({ default: { find: jest.fn(() => chain([])) } }));
const mockInteractionCreate = jest.fn(async (d) => ({ _id: 'int1', ...d }));
jest.unstable_mockModule('../../models/interactionModel.js', () => ({
  default: { create: mockInteractionCreate, updateOne: jest.fn(), deleteOne: jest.fn() },
}));
const mockLinkFindOne = jest.fn(() => ({ sort: async () => null, select: () => ({ lean: async () => null }) }));
const mockLinkCreate = jest.fn(async (d) => ({ _id: '64e000000000000000000001', active: true, ...d }));
jest.unstable_mockModule('../../models/shareLinkModel.js', () => ({
  default: { findOne: mockLinkFindOne, create: mockLinkCreate, find: jest.fn(() => chain([])) },
  SHARE_LINK_KINDS: ['cost_sheet', 'payment_schedule', 'receipt', 'invoice', 'brochure'],
}));
const mockLogCreate = jest.fn(async (d) => ({ _id: 'log1', ...d }));
jest.unstable_mockModule('../../models/whatsappMessageLogModel.js', () => ({
  default: { create: mockLogCreate, find: jest.fn(() => chain([])), aggregate: jest.fn(async () => []) },
}));
const mockTemplateUpsert = jest.fn(async () => ({}));
jest.unstable_mockModule('../../models/whatsappTemplateModel.js', () => ({
  default: { find: jest.fn(() => chain([])), findOneAndUpdate: mockTemplateUpsert, deleteMany: jest.fn(async () => ({ deletedCount: 1 })), countDocuments: jest.fn(async () => 0), create: jest.fn() },
}));
const mockSettingsUpsert = jest.fn(async () => ({}));
jest.unstable_mockModule('../../models/whatsappSettingsModel.js', () => ({
  default: { findOne: jest.fn(() => chain(null)), findOneAndUpdate: mockSettingsUpsert },
  DEFAULT_LINK_VALIDITY_DAYS: 30,
}));
const mockRender = jest.fn(async () => ({ buffer: Buffer.from('%PDF-1.4 test'), fileName: 'Cost-Sheet-SAL-000001.pdf' }));
jest.unstable_mockModule('../../services/whatsapp/documents.js', () => ({
  PDF_KINDS: ['cost_sheet', 'payment_schedule', 'receipt', 'invoice'],
  loadSaleForDocs: jest.fn(async () => state.sale),
  loadTransactionForDocs: jest.fn(async () => null),
  loadInvoiceForDocs: jest.fn(async () => null),
  unitAndSaleOfTransaction: jest.fn(async () => ({ unit: null, sale: null })),
  pdfFileName: (kind, ref) => `${kind}-${ref}.pdf`,
  renderDocument: mockRender,
}));
jest.unstable_mockModule('../../services/s3Service.js', () => ({ getPresignedDownloadUrl: jest.fn() }));

const { default: router } = await import('../../routes/whatsappRoutes.js');
const { errorHandler } = await import('../../middleware/errorMiddleware.js');

const app = express();
app.use(express.json());
app.use('/api/whatsapp', router);
app.use(errorHandler);

const as = (who) => ({ 'x-test-user': JSON.stringify(who) });
const SALES_EXEC = ['leads:view', 'sales:view', 'sales:documents', 'payments:view'];

beforeEach(() => {
  jest.clearAllMocks();
  state.lead = {
    _id: LEAD, firstName: 'Rahul', lastName: 'Verma', phone: '98765 43210', status: 'New',
    project: { _id: P1, name: 'Skyline Heights', location: { area: 'Baner', city: 'Pune' } },
    assignedTo: 'u1',
    followUpSchedule: { nextFollowUpDate: new Date('2026-12-20T05:30:00Z'), followUpType: 'Site Visit' },
  };
  state.sale = {
    _id: SALE, saleNumber: 'SAL-000001', status: 'Booked', salePrice: 8500000,
    project: { _id: P1, name: 'Skyline Heights' }, unit: { unitNumber: 'A-1203' },
    lead: { _id: LEAD, firstName: 'Rahul', lastName: 'Verma', phone: '+91 98765 43210' },
    paymentPlanSnapshot: { schedule: [{ description: 'On booking', amount: 850000 }] },
  };
  state.installment = {
    _id: INST, status: 'overdue', description: 'On completion of 5th slab', installmentNumber: 3,
    currentAmount: 250000, paidAmount: 0, pendingAmount: 250000, currentDueDate: new Date('2026-11-01T00:00:00Z'),
    project: { _id: P1, name: 'Skyline Heights' }, customer: { _id: LEAD, firstName: 'Rahul', lastName: 'Verma', phone: '9876543210' },
    sale: { _id: SALE, status: 'Booked', unit: { unitNumber: 'A-1203' } },
  };
});

describe('message texts', () => {
  test('anyone signed in can read them; only some may edit', async () => {
    const res = await request(app).get('/api/whatsapp/templates').set(as({ permissions: ['leads:view'] }));
    expect(res.status).toBe(200);
    expect(res.body.data.canManage).toBe(false);
    expect(res.body.data.sampleValues.company).toBe('Skyline Developers');
    expect(res.body.data.templates.length).toBeGreaterThanOrEqual(18);
  });

  test('editing without messages:manage_templates is refused', async () => {
    const res = await request(app).put('/api/whatsapp/templates/payment_reminder')
      .set(as({ permissions: SALES_EXEC })).send({ en: { body: 'Hi {buyer_name}' } });
    expect(res.status).toBe(403);
    expect(mockTemplateUpsert).not.toHaveBeenCalled();
  });

  test('editing with the permission works', async () => {
    const res = await request(app).put('/api/whatsapp/templates/payment_reminder')
      .set(as({ permissions: ['messages:manage_templates'] })).send({ en: { body: 'Hi {buyer_name}, {amount} is due.' } });
    expect(res.status).toBe(200);
    expect(mockTemplateUpsert).toHaveBeenCalled();
  });

  test('settings: anyone reads, only managers change', async () => {
    expect((await request(app).get('/api/whatsapp/settings').set(as({}))).status).toBe(200);
    const denied = await request(app).put('/api/whatsapp/settings').set(as({ permissions: SALES_EXEC })).send({ linkValidityDays: 7 });
    expect(denied.status).toBe(403);
    const okRes = await request(app).put('/api/whatsapp/settings').set(as({ isOwner: true })).send({ linkValidityDays: 7 });
    expect(okRes.status).toBe(200);
  });
});

describe('sending follows the record’s own permission', () => {
  test('no leads:view → cannot message about a lead', async () => {
    const res = await request(app).get(`/api/whatsapp/options?type=lead&id=${LEAD}`).set(as({ permissions: ['sales:view'] }));
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/cannot see this record/);
  });

  test('a lead in a project the person cannot open is refused', async () => {
    const res = await request(app).get(`/api/whatsapp/options?type=lead&id=${LEAD}`)
      .set(as({ permissions: ['leads:view'], full: false, projects: [P2] }));
    expect(res.status).toBe(403);
  });

  test("a sales executive cannot message someone else's lead", async () => {
    state.lead.assignedTo = 'someone-else';
    const res = await request(app).get(`/api/whatsapp/options?type=lead&id=${LEAD}`)
      .set(as({ permissions: SALES_EXEC, role: 'Sales Executive' }));
    expect(res.status).toBe(403);
  });

  test('lead options: number made ready for WhatsApp, visit date prefilled, brochure explained', async () => {
    const res = await request(app).get(`/api/whatsapp/options?type=lead&id=${LEAD}`).set(as({ permissions: ['leads:view', 'documents:view'] }));
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.recipient).toEqual({ name: 'Rahul Verma', kind: 'buyer', phone: '919876543210', phoneDisplay: '+91 98765 43210', hasPhone: true });
    expect(d.suggested).toBe('lead_first_reply');
    const visit = d.templates.find((t) => t.key === 'site_visit_confirmation');
    expect(visit.asks).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'visit_date', value: '2026-12-20' }),
      expect.objectContaining({ key: 'visit_time', value: '11:00' }),
    ]));
    const brochure = d.templates.find((t) => t.key === 'brochure_share');
    expect(brochure.available).toBe(false);
    expect(brochure.reason).toMatch(/No brochure/);
    expect(d.templates.find((t) => t.key === 'cost_sheet_share')).toBeUndefined();
  });

  test('compose a site visit confirmation with the location link and the wa.me address', async () => {
    const res = await request(app).post('/api/whatsapp/compose').set(as({ permissions: ['leads:view'] }))
      .send({ type: 'lead', id: LEAD, templateKey: 'site_visit_confirmation', language: 'en', extra: { visit_date: '2026-12-20', visit_time: '11:00' } });
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.text).toContain('Dear Rahul Verma');
    expect(d.text).toContain('Sun, 20 Dec 2026 at 11:00 am');
    expect(d.text).toContain('https://www.google.com/maps/search/?api=1&query=Skyline%20Heights%2C%20Baner%2C%20Pune');
    expect(d.text).toContain('Priya Sharma, Skyline Developers');
    expect(d.missing).toEqual([]);
    expect(d.waUrl.startsWith('https://wa.me/919876543210?text=')).toBe(true);
    expect(decodeURIComponent(d.waUrl.split('?text=')[1])).toBe(d.text);
  });

  test('Hindi version comes back in Hindi', async () => {
    const res = await request(app).post('/api/whatsapp/compose').set(as({ permissions: ['leads:view'] }))
      .send({ type: 'lead', id: LEAD, templateKey: 'lead_first_reply', language: 'hi' });
    expect(res.body.data.language).toBe('hi');
    expect(res.body.data.text).toMatch(/नमस्ते Rahul Verma जी/);
  });

  test('a cost sheet link needs sales:documents', async () => {
    const res = await request(app).post('/api/whatsapp/compose').set(as({ permissions: ['sales:view'] }))
      .send({ type: 'sale', id: SALE, templateKey: 'cost_sheet_share' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/permission to share the cost sheet/);
    expect(mockLinkCreate).not.toHaveBeenCalled();
  });

  test('with sales:documents the message carries a fresh share link', async () => {
    const res = await request(app).post('/api/whatsapp/compose').set(as({ permissions: ['sales:view', 'sales:documents'] }))
      .send({ type: 'sale', id: SALE, templateKey: 'cost_sheet_share' });
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.link.url).toMatch(/^https:\/\/api\.prop-vantage\.com\/api\/public\/doc\/[A-Za-z0-9_-]{43}$/);
    expect(d.text).toContain(d.link.url);
    expect(d.text).toContain('₹85,00,000');
    expect(mockLinkCreate).toHaveBeenCalledWith(expect.objectContaining({ kind: 'cost_sheet', sale: SALE, lead: LEAD, organization: 'org1' }));
    // Nothing personal in the address.
    expect(d.link.url).not.toMatch(/Rahul|9876/);
  });

  test('a reminder for an instalment needs payments:view', async () => {
    const res = await request(app).get(`/api/whatsapp/options?type=installment&id=${INST}`).set(as({ permissions: ['leads:view'] }));
    expect(res.status).toBe(403);
  });

  test('an overdue instalment suggests the overdue reminder', async () => {
    const res = await request(app).get(`/api/whatsapp/options?type=installment&id=${INST}`).set(as({ permissions: ['payments:view'] }));
    expect(res.status).toBe(200);
    expect(res.body.data.suggested).toBe('payment_overdue');
  });

  test('bulk reminders need payments:view', async () => {
    const res = await request(app).get('/api/whatsapp/reminders?kind=overdue').set(as({ permissions: ['leads:view'] }));
    expect(res.status).toBe(403);
  });

  test('the PDF for the phone share sheet needs the document permission', async () => {
    const denied = await request(app).get(`/api/whatsapp/documents/cost_sheet/${SALE}/pdf`).set(as({ permissions: ['sales:view'] }));
    expect(denied.status).toBe(403);
    expect(mockRender).not.toHaveBeenCalled();
    const okRes = await request(app).get(`/api/whatsapp/documents/cost_sheet/${SALE}/pdf`).set(as({ permissions: ['sales:documents'] }));
    expect(okRes.status).toBe(200);
    expect(okRes.headers['content-type']).toBe('application/pdf');
  });

  test('another company’s link cannot be switched off', async () => {
    mockLinkFindOne.mockReturnValueOnce(Promise.resolve(null));
    const res = await request(app).post('/api/whatsapp/links/64e000000000000000000009/off').set(as({ isOwner: true }));
    expect(res.status).toBe(404);
  });
});

describe('noting a prepared message', () => {
  test('on the lead timeline, with the message', async () => {
    const res = await request(app).post('/api/whatsapp/log').set(as({ permissions: ['leads:view'] }))
      .send({ type: 'lead', id: LEAD, templateKey: 'lead_first_reply', language: 'en', text: 'Namaste Rahul, &lt;3 from us', method: 'text' });
    expect(res.status).toBe(201);
    expect(res.body.data.summary).toBe('WhatsApp message prepared by Priya Sharma');
    expect(mockInteractionCreate).toHaveBeenCalledWith(expect.objectContaining({
      lead: LEAD, type: 'WhatsApp', direction: 'Outbound', outcome: 'Prepared',
      content: 'WhatsApp message prepared by Priya Sharma — First reply to a new lead\n\nNamaste Rahul, <3 from us',
    }));
    expect(mockLogCreate).toHaveBeenCalledWith(expect.objectContaining({ phoneLast4: '3210', templateTitle: 'First reply to a new lead' }));
    expect(mockLeadUpdateOne).toHaveBeenCalled();
  });

  test('a payment reminder goes on the timeline without the amounts', async () => {
    const res = await request(app).post('/api/whatsapp/log').set(as({ permissions: ['payments:view'] }))
      .send({ type: 'installment', id: INST, templateKey: 'payment_overdue', language: 'hi', text: 'Rs 2,50,000 pending', bulk: true });
    expect(res.status).toBe(201);
    const content = mockInteractionCreate.mock.calls[0][0].content;
    expect(content).toBe('WhatsApp message prepared by Priya Sharma — Overdue payment reminder (Hindi)');
    expect(mockLogCreate).toHaveBeenCalledWith(expect.objectContaining({ bulk: true, installment: INST, sale: SALE, text: 'Rs 2,50,000 pending' }));
  });

  test('an empty message is refused in plain words', async () => {
    const res = await request(app).post('/api/whatsapp/log').set(as({ permissions: ['leads:view'] }))
      .send({ type: 'lead', id: LEAD, text: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/message is empty/);
  });
});
