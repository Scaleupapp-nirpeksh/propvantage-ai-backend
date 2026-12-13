// tests/unit/leadCaptureIntake.test.js
// Lead sources: the one path every outside lead goes through — new lead,
// already a lead, tests, bad phones, no project, sent twice, files, and
// "Make this a lead". Models and lead making are mocked; no database.
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const chain = (value) => {
  const q = { select: () => q, lean: () => Promise.resolve(value), sort: () => q, limit: () => q, then: (r, j) => Promise.resolve(value).then(r, j) };
  return q;
};

const mockItemCreate = jest.fn();
const mockItemFindOne = jest.fn();
const mockItemCount = jest.fn();
jest.unstable_mockModule('../../models/leadCaptureItemModel.js', () => ({
  default: { create: mockItemCreate, findOne: mockItemFindOne, countDocuments: mockItemCount },
  ITEM_STATUSES: ['accepted', 'duplicate', 'rejected', 'review', 'test', 'dismissed'],
  ITEM_KINDS: ['website', 'google_ads', 'connector', 'portal_email', 'portal_push', 'file'],
}));
const mockSourceUpdate = jest.fn(() => Promise.resolve());
const mockSourceFindOne = jest.fn();
jest.unstable_mockModule('../../models/leadCaptureSourceModel.js', () => ({
  default: { updateOne: mockSourceUpdate, findOne: mockSourceFindOne },
  SOURCE_KINDS: ['website', 'google_ads', 'connector', 'portal_email', 'portal_push'],
}));
const mockProjectFind = jest.fn();
const mockProjectFindOne = jest.fn();
jest.unstable_mockModule('../../models/projectModel.js', () => ({ default: { find: mockProjectFind, findOne: mockProjectFindOne } }));
jest.unstable_mockModule('../../models/leadModel.js', () => ({ default: { find: jest.fn(() => chain([])) } }));

const mockNotify = jest.fn();
const mockNotifyPerm = jest.fn();
jest.unstable_mockModule('../../services/notificationService.js', () => ({
  createNotification: mockNotify,
  notifyUsersWithPermission: mockNotifyPerm,
}));

const mockFindByPhone = jest.fn();
const mockCreateLead = jest.fn();
const mockNoteAgain = jest.fn();
jest.unstable_mockModule('../../services/leadcapture/leadMaker.js', () => ({
  findLeadByPhone: mockFindByPhone,
  createCapturedLead: mockCreateLead,
  noteEnquiredAgain: mockNoteAgain,
}));
const mockChoose = jest.fn();
jest.unstable_mockModule('../../services/leadcapture/assignment.js', () => ({ chooseAssignee: mockChoose }));

const { takeIn, makeLeadFromItem } = await import('../../services/leadcapture/intake.js');

const ORG = '64a000000000000000000001';
const P1 = { _id: '64b000000000000000000001', name: 'Skyline Heights' };
const P2 = { _id: '64b000000000000000000002', name: 'Green Acres' };
const SOURCE = { _id: 'src1', kind: 'portal_email', defaultProject: null, assignment: { mode: 'one', users: ['u1'] } };

beforeEach(() => {
  jest.clearAllMocks();
  mockItemCreate.mockImplementation(async (doc) => ({ _id: 'item1', ...doc }));
  mockItemFindOne.mockReturnValue(chain(null));
  mockItemCount.mockResolvedValue(0);
  mockProjectFind.mockReturnValue(chain([P1, P2]));
  mockFindByPhone.mockResolvedValue(null);
  mockCreateLead.mockImplementation(async (p) => ({ _id: 'lead1', firstName: p.firstName, lastName: p.lastName }));
  mockChoose.mockResolvedValue('u1');
});

const lastItem = () => mockItemCreate.mock.calls.at(-1)[0];

describe('a new enquiry', () => {
  test('becomes a lead for the chosen person, with source and campaign, and that person is told', async () => {
    const r = await takeIn({
      organization: ORG, source: SOURCE, kind: 'portal_email', channelHint: '99acres',
      fields: { name: 'Rahul Sharma', phone: '+91-98765 01234', email: 'Rahul@Example.com', projectText: '3 BHK in Skyline Heights', message: 'Call after 6' },
    });
    expect(r.status).toBe('accepted');
    expect(r.assignee).toBe('u1');
    const made = mockCreateLead.mock.calls[0][0];
    expect(made).toMatchObject({
      organization: ORG, project: P1._id, assignedTo: 'u1', firstName: 'Rahul', lastName: 'Sharma',
      email: 'rahul@example.com', phone: '+919876501234', requirements: { unitType: '3 BHK' },
      attribution: expect.objectContaining({ source: '99acres', medium: 'portal' }),
      sourceDetailText: '99acres', channel: '99acres',
    });
    expect(made.notes).toContain('Call after 6');
    expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ recipient: 'u1', type: 'lead_captured', actionUrl: '/leads/lead1' }));
    expect(lastItem()).toMatchObject({ status: 'accepted', lead: 'lead1', channel: '99acres', kind: 'portal_email' });
    expect(mockSourceUpdate).toHaveBeenCalled();
  });

  test('the website form\'s project id is used, and the Google click id is kept on the item', async () => {
    await takeIn({
      organization: ORG, source: { ...SOURCE, kind: 'website' }, kind: 'website',
      fields: { name: 'Priya', phone: '9820012345', project: P2._id, gclid: 'Cj0-click', utmCampaign: 'Diwali' },
      projectId: P2._id,
    });
    expect(mockCreateLead.mock.calls[0][0]).toMatchObject({ project: P2._id, sourceDetailText: 'Website · Diwali' });
    expect(lastItem().details).toMatchObject({ gclid: 'Cj0-click', project: P2._id });
  });

  test('no name: the lead is still made, named so people can see it', async () => {
    await takeIn({ organization: ORG, source: SOURCE, kind: 'connector', fields: { phone: '9820012345', project: 'Green Acres' } });
    expect(mockCreateLead.mock.calls[0][0].firstName).toBe('Name not given');
  });
});

describe('already a lead', () => {
  test('a note goes on the existing lead and its salesperson is told; no second lead', async () => {
    mockFindByPhone.mockResolvedValue({ _id: 'old1', firstName: 'Rahul', lastName: 'S', assignedTo: 'u9' });
    const r = await takeIn({ organization: ORG, source: SOURCE, kind: 'google_ads', fields: { name: 'Rahul', phone: '9876501234', campaign: 'Launch' } });
    expect(r.status).toBe('duplicate');
    expect(mockCreateLead).not.toHaveBeenCalled();
    expect(mockNoteAgain).toHaveBeenCalledWith(expect.objectContaining({ _id: 'old1' }), expect.objectContaining({ channel: 'Google Ads' }));
    expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ recipient: 'u9', type: 'lead_enquired_again' }));
    expect(lastItem()).toMatchObject({ status: 'duplicate', duplicateOf: 'old1', reasonCode: 'already_lead' });
    expect(lastItem().reason).toMatch(/Already a lead \(Rahul S\)/);
  });

  test('the same lead sent again by the sender is recorded, not added', async () => {
    mockItemFindOne.mockReturnValue(chain({ lead: 'lead7' }));
    const r = await takeIn({ organization: ORG, source: SOURCE, kind: 'google_ads', externalId: 'G-1', fields: { phone: '9876501234' } });
    expect(r.status).toBe('duplicate');
    expect(lastItem()).toMatchObject({ reasonCode: 'resent', duplicateOf: 'lead7', externalId: 'G-1' });
    expect(mockFindByPhone).not.toHaveBeenCalled();
  });

  test('a phone twice in one file: only the first is used', async () => {
    const seen = new Set();
    await takeIn({ organization: ORG, source: SOURCE, kind: 'file', fields: { phone: '9876501234', project: 'Green Acres' }, seenPhones: seen, notify: false });
    const r = await takeIn({ organization: ORG, source: SOURCE, kind: 'file', fields: { phone: '+91 98765 01234' }, seenPhones: seen, notify: false });
    expect(r.status).toBe('duplicate');
    expect(r.reasonCode).toBe('twice_in_file');
    expect(mockCreateLead).toHaveBeenCalledTimes(1);
  });
});

describe('not added by itself', () => {
  test('a test is recorded and never looked up or added', async () => {
    const r = await takeIn({ organization: ORG, source: SOURCE, kind: 'google_ads', isTest: true, fields: { phone: '+16505550123' } });
    expect(r.status).toBe('test');
    expect(r.reason).toMatch(/A test from Google Ads/);
    expect(mockFindByPhone).not.toHaveBeenCalled();
    expect(mockCreateLead).not.toHaveBeenCalled();
  });

  test('a website visitor with a bad number is refused', async () => {
    const r = await takeIn({ organization: ORG, source: SOURCE, kind: 'website', fields: { name: 'X', phone: '12345' } });
    expect(r.status).toBe('rejected');
    expect(mockNotifyPerm).not.toHaveBeenCalled();
  });

  test('a portal email with a hidden number waits for a person, who is told', async () => {
    const r = await takeIn({ organization: ORG, source: SOURCE, kind: 'portal_email', fields: { name: 'X', phone: '98XXXXXX10' } });
    expect(r.status).toBe('review');
    expect(r.reasonCode).toBe('phone_hidden');
    expect(mockNotifyPerm).toHaveBeenCalledWith(expect.objectContaining({ permission: 'lead_sources:view', type: 'lead_capture_needs_you' }));
  });

  test('the people who look after sources are told at most once in 30 minutes', async () => {
    mockItemCount.mockResolvedValue(3);
    await takeIn({ organization: ORG, source: SOURCE, kind: 'connector', fields: { name: 'X' } });
    expect(mockNotifyPerm).not.toHaveBeenCalled();
  });

  test('no project can be told: waits for a person', async () => {
    const r = await takeIn({ organization: ORG, source: SOURCE, kind: 'connector', fields: { name: 'X', phone: '9820012345', project: 'Lake View' } });
    expect(r.status).toBe('review');
    expect(r.reasonCode).toBe('no_project');
    expect(mockCreateLead).not.toHaveBeenCalled();
  });

  test('the default project is used when none is named; one project is used when it is the only one', async () => {
    await takeIn({ organization: ORG, source: { ...SOURCE, defaultProject: P2._id }, kind: 'connector', fields: { phone: '9820012345' } });
    expect(mockCreateLead.mock.calls[0][0].project).toBe(P2._id);
    mockProjectFind.mockReturnValue(chain([P1]));
    await takeIn({ organization: ORG, source: SOURCE, kind: 'connector', fields: { phone: '9820012346' } });
    expect(mockCreateLead.mock.calls[1][0].project).toBe(P1._id);
  });

  test('a forced outcome (spam, switched off) is recorded as given', async () => {
    const r = await takeIn({ organization: ORG, source: SOURCE, kind: 'website', fields: { phone: '9820012345' }, forceStatus: 'rejected', forceCode: 'spam', forceReason: 'Looked like spam.' });
    expect(r.status).toBe('rejected');
    expect(lastItem()).toMatchObject({ reasonCode: 'spam', reason: 'Looked like spam.' });
    expect(mockFindByPhone).not.toHaveBeenCalled();
  });

  test('a check-only run adds nothing and writes nothing', async () => {
    const r = await takeIn({ organization: ORG, source: SOURCE, kind: 'file', fields: { phone: '9820012345', project: 'Green Acres' }, dryRun: true });
    expect(r.status).toBe('accepted');
    expect(mockCreateLead).not.toHaveBeenCalled();
    expect(mockItemCreate).not.toHaveBeenCalled();
    expect(mockChoose).not.toHaveBeenCalled();
  });

  test('a failure while making the lead waits for a person instead of being lost', async () => {
    mockCreateLead.mockRejectedValue(new Error('db down'));
    const r = await takeIn({ organization: ORG, source: SOURCE, kind: 'connector', fields: { phone: '9820012345', project: 'Green Acres' } });
    expect(r.status).toBe('review');
    expect(r.reasonCode).toBe('failed');
  });

  test('raw fields are kept without keys that look like secrets', async () => {
    await takeIn({ organization: ORG, source: SOURCE, kind: 'connector', fields: {}, raw: { fields: { name: 'A', google_key: 's', 'a.b': 'x', $x: 'y' } } });
    expect(lastItem().raw.fields).toEqual({ name: 'A', a_b: 'x', _x: 'y' });
  });
});

describe('Make this a lead', () => {
  const user = { _id: 'u2', firstName: 'Meera', lastName: 'Joshi' };
  const itemDoc = (over = {}) => ({
    _id: 'item9', organization: ORG, source: 'src1', kind: 'portal_email', channel: '99acres', status: 'review', lead: null,
    details: { firstName: 'Rohit', phone: '98XXXXXX10' }, save: jest.fn(async () => {}), ...over,
  });

  test('the person fills in what was missing and the lead is made', async () => {
    const item = itemDoc();
    mockItemFindOne.mockReturnValue(item);
    mockProjectFindOne.mockReturnValue(chain(P1));
    mockSourceFindOne.mockReturnValue(chain(SOURCE));
    const r = await makeLeadFromItem({ organization: ORG, itemId: 'item9', user, edits: { phone: '9820012345', project: P1._id } });
    expect(r.ok).toBe(true);
    expect(mockCreateLead.mock.calls[0][0]).toMatchObject({ phone: '+919820012345', project: P1._id, firstName: 'Rohit', actorUserId: 'u2' });
    expect(item.status).toBe('accepted');
    expect(item.reason).toBe('Made into a lead by Meera Joshi.');
    expect(item.save).toHaveBeenCalled();
  });

  test('the same phone already a lead: asks before adding', async () => {
    mockItemFindOne.mockReturnValue(itemDoc());
    mockProjectFindOne.mockReturnValue(chain(P1));
    mockFindByPhone.mockResolvedValue({ _id: 'old', firstName: 'R', lastName: 'K' });
    const r = await makeLeadFromItem({ organization: ORG, itemId: 'item9', user, edits: { phone: '9820012345', project: P1._id } });
    expect(r).toMatchObject({ ok: false, status: 409, code: 'DUPLICATE_PHONE' });
    expect(mockCreateLead).not.toHaveBeenCalled();
  });

  test('needs a project, a valid phone, and an item that was not added', async () => {
    mockItemFindOne.mockReturnValue(itemDoc());
    expect((await makeLeadFromItem({ organization: ORG, itemId: 'item9', user, edits: { phone: '9820012345' } })).message).toBe('Choose the project.');
    expect((await makeLeadFromItem({ organization: ORG, itemId: 'item9', user, edits: { project: P1._id } })).status).toBe(400);
    mockItemFindOne.mockReturnValue(itemDoc({ status: 'accepted', lead: 'l1' }));
    expect((await makeLeadFromItem({ organization: ORG, itemId: 'item9', user, edits: {} })).status).toBe(409);
  });
});
