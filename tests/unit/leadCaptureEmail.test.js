// tests/unit/leadCaptureEmail.test.js
// Lead sources: portal emails arriving through the support inbound webhook.
// The support controller must hand leads-…@ mail to lead sources (never open a
// ticket for it), and the email intake must sort what arrived.
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const { newToken, emailAddressFor, hashToken } = await import('../../services/leadcapture/tokens.js');

// ─── Support controller dependencies (as in supportInbound.test.js) ─────────
const mockInboxFindOne = jest.fn();
jest.unstable_mockModule('../../models/supportInboxModel.js', () => ({ default: { findOne: mockInboxFindOne } }));
const mockTicketFindOne = jest.fn();
jest.unstable_mockModule('../../models/supportTicketModel.js', () => ({
  default: { findOne: mockTicketFindOne }, TICKET_STATUSES: [], TICKET_PRIORITIES: [], TICKET_CATEGORIES: [],
}));
const mockCreateTicket = jest.fn();
jest.unstable_mockModule('../../services/support/supportService.js', () => ({
  createTicketFromMessage: mockCreateTicket, replyToClient: jest.fn(), addInternalNote: jest.fn(),
  appendInboundReply: jest.fn(), updateTicketStatus: jest.fn(),
}));
jest.unstable_mockModule('axios', () => ({ default: { get: jest.fn(), post: jest.fn() } }));

// ─── Lead sources ──────────────────────────────────────────────────────────
const lean = (v) => ({ lean: () => Promise.resolve(v), select: () => ({ lean: () => Promise.resolve(v) }) });
const mockSourceFindOne = jest.fn();
jest.unstable_mockModule('../../models/leadCaptureSourceModel.js', () => ({ default: { findOne: mockSourceFindOne } }));
const mockItemExists = jest.fn();
jest.unstable_mockModule('../../models/leadCaptureItemModel.js', () => ({ default: { exists: mockItemExists } }));
const mockTakeIn = jest.fn();
jest.unstable_mockModule('../../services/leadcapture/intake.js', () => ({
  takeIn: mockTakeIn, REASONS: { off: 'Arrived while this lead source was switched off. Not added.' },
}));

const { inboundEmail } = await import('../../controllers/supportController.js');
const { handleLeadCaptureEmail } = await import('../../services/leadcapture/emailIntake.js');

const TOKEN = newToken();
const LEADS_ADDRESS = emailAddressFor(TOKEN);
const SOURCE = { _id: 's1', organization: 'org1', kind: 'portal_email', enabled: true };

const makeRes = () => {
  const res = { statusCode: 200 };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.NODE_ENV;
  mockSourceFindOne.mockImplementation((q) => lean(q.tokenHash === hashToken(TOKEN) ? SOURCE : null));
  mockItemExists.mockResolvedValue(null);
  mockTakeIn.mockResolvedValue({ status: 'accepted' });
});

describe('support inbound webhook hands lead emails over', () => {
  test('an auto-forwarded portal email (original To header) becomes a lead, not a ticket', async () => {
    const req = {
      params: { provider: 'test' },
      get: () => undefined,
      body: {
        to: 'sales@developer.in',
        recipients: [LEADS_ADDRESS],
        from: 'responses@99acres.com',
        subject: 'New response on 99acres',
        text: 'Name: Rahul Sharma\nMobile: 9876501234\nEmail: rahul@example.com',
        messageId: '<m1@99acres.com>',
      },
    };
    const res = makeRes();
    await inboundEmail(req, res, (err) => { if (err) throw err; });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, leadSource: 'accepted' });
    expect(mockCreateTicket).not.toHaveBeenCalled();
    expect(mockInboxFindOne).not.toHaveBeenCalled();
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({
      organization: 'org1', kind: 'portal_email', channelHint: '99acres', externalId: '<m1@99acres.com>',
      fields: expect.objectContaining({ name: 'Rahul Sharma', phone: '9876501234', email: 'rahul@example.com' }),
    }));
  });

  test('a normal helpdesk email still goes to support', async () => {
    mockInboxFindOne.mockResolvedValue(null);
    const req = { params: { provider: 'test' }, get: () => undefined, body: { to: '25south@helpdesk.prop-vantage.com', from: 'a@b.com', subject: 'Hi' } };
    const res = makeRes();
    await inboundEmail(req, res, (err) => { if (err) throw err; });
    expect(mockInboxFindOne).toHaveBeenCalled();
    expect(mockTakeIn).not.toHaveBeenCalled();
  });
});

describe('sorting lead emails', () => {
  const msg = (over = {}) => ({ to: LEADS_ADDRESS, from: 'responses@99acres.com', subject: 'New response', text: 'Name: A B\nMobile: 9876501234', messageId: 'm1', ...over });

  test('an old (replaced) address goes nowhere', async () => {
    const r = await handleLeadCaptureEmail(msg({ to: emailAddressFor(newToken()) }));
    expect(r.status).toBe('unrouted');
    expect(mockTakeIn).not.toHaveBeenCalled();
  });

  test('the same email delivered twice is taken once', async () => {
    mockItemExists.mockResolvedValue({ _id: 'x' });
    expect((await handleLeadCaptureEmail(msg())).status).toBe('already_received');
    expect(mockTakeIn).not.toHaveBeenCalled();
  });

  test('Gmail asking to confirm forwarding waits at the top with its code', async () => {
    await handleLeadCaptureEmail(msg({
      from: 'forwarding-noreply@google.com',
      subject: '(#987654321) Gmail Forwarding Confirmation - Receive Mail from sales@developer.in',
      text: 'Confirmation code: 987654321',
    }));
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({
      forceStatus: 'review', forceCode: 'confirm_forwarding', forwardingConfirmation: expect.objectContaining({ code: '987654321' }),
    }));
    expect(mockTakeIn.mock.calls[0][0].forceReason).toMatch(/Enter code 987654321 in Gmail/);
  });

  test('automatic replies are recorded and not added', async () => {
    await handleLeadCaptureEmail(msg({ subject: 'Automatic reply: on leave' }));
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({ forceStatus: 'rejected', forceCode: 'auto_reply' }));
  });

  test('switched off: recorded, not added', async () => {
    mockSourceFindOne.mockImplementation(() => lean({ ...SOURCE, enabled: false }));
    await handleLeadCaptureEmail(msg());
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({ forceStatus: 'rejected', forceCode: 'off' }));
  });

  test('nothing readable waits for a person', async () => {
    await handleLeadCaptureEmail(msg({ text: 'Your listing expires next week. Renew now.' }));
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({ forceStatus: 'review', forceCode: 'unreadable' }));
  });

  test('a hidden phone number is passed on as hidden, so the reason says so', async () => {
    await handleLeadCaptureEmail(msg({ text: 'Name: Rohit\nView phone number on 99acres' }));
    expect(mockTakeIn.mock.calls[0][0].fields.phone).toBe('XXXXXXXX');
  });
});
