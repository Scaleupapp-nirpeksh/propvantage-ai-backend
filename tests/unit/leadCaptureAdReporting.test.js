// tests/unit/leadCaptureAdReporting.test.js
// Lead sources: telling the ads what became a booking — Google's conversion
// file and Meta's Conversions API (hashing, event shape, test event, errors,
// and the scheduled sender's switch-on / 7-day / retry rules). No database,
// no network: models and the HTTP client are stand-ins.
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import crypto from 'crypto';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const { encrypt } = await import('../../utils/encryption.js');

const q = (v) => {
  const o = { select: () => o, sort: () => o, limit: () => o, populate: () => o, lean: () => Promise.resolve(v), then: (a, b) => Promise.resolve(v).then(a, b) };
  return o;
};

const mockSettingsFind = jest.fn();
const mockSettingsUpdate = jest.fn(() => Promise.resolve());
const realSettings = await import('../../models/leadCaptureAdSettingsModel.js');
jest.unstable_mockModule('../../models/leadCaptureAdSettingsModel.js', () => ({
  ...realSettings, default: { find: mockSettingsFind, updateOne: mockSettingsUpdate },
}));
const mockEventFind = jest.fn();
const mockEventCreate = jest.fn();
jest.unstable_mockModule('../../models/leadCaptureAdEventModel.js', () => ({ default: { find: mockEventFind, create: mockEventCreate, findOne: jest.fn() } }));
const mockItemFind = jest.fn();
jest.unstable_mockModule('../../models/leadCaptureItemModel.js', () => ({ default: { find: mockItemFind } }));
const mockLeadFind = jest.fn();
jest.unstable_mockModule('../../models/leadModel.js', () => ({ default: { find: mockLeadFind } }));
jest.unstable_mockModule('../../models/salesModel.js', () => ({ default: { find: jest.fn(() => q([])) } }));

const meta = await import('../../services/leadcapture/adReporting/metaConversions.js');
const google = await import('../../services/leadcapture/adReporting/googleConversions.js');
const { stageReachedAt, formatIndiaTime } = await import('../../services/leadcapture/adReporting/stages.js');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const DAY = 86400000;

describe('when a stage was reached', () => {
  const lead = {
    status: 'Booked',
    statusHistory: [
      { status: 'New', changedAt: '2026-12-01T05:00:00Z' },
      { status: 'Site Visit Completed', changedAt: '2026-12-05T05:00:00Z' },
      { status: 'Booked', changedAt: '2026-12-09T05:00:00Z' },
    ],
  };
  test('a skipped stage counts as reached at the first later stage', () => {
    expect(stageReachedAt(lead, 'Qualified').toISOString()).toBe('2026-12-05T05:00:00.000Z');
    expect(stageReachedAt(lead, 'Site Visit Completed').toISOString()).toBe('2026-12-05T05:00:00.000Z');
    expect(stageReachedAt(lead, 'Booked').toISOString()).toBe('2026-12-09T05:00:00.000Z');
    expect(stageReachedAt({ status: 'New', statusHistory: [] }, 'Qualified')).toBeNull();
    expect(stageReachedAt({ status: 'Qualified', statusChangedAt: '2026-12-02T00:00:00Z' }, 'Qualified').toISOString()).toBe('2026-12-02T00:00:00.000Z');
  });
  test('India time for Google', () => {
    expect(formatIndiaTime('2026-12-09T05:00:00Z')).toBe('2026-12-09 10:30:00');
  });
});

describe('Google conversion file', () => {
  const settings = {
    currency: 'INR',
    stages: {
      qualified: { on: true, name: 'PV - Qualified', value: null },
      site_visit: { on: false, name: 'PV - Visit', value: 0 },
      booked: { on: true, name: 'PV - Booking', value: 500000, useBookingValue: true },
    },
  };
  const leads = new Map([['L1', { status: 'Booked', statusHistory: [{ status: 'Qualified', changedAt: '2026-12-03T00:00:00Z' }, { status: 'Booked', changedAt: '2026-12-10T00:00:00Z' }] }]]);

  test("rows follow Google's layout: time-zone line, header, one row per click and stage", () => {
    const rows = google.conversionRows([{ gclid: 'Cj0,abc', clickedAt: '2026-12-01T00:00:00Z', leadId: 'L1' }], leads, settings, new Map([['L1', 12500000]]));
    expect(rows.map((r) => r.name)).toEqual(['PV - Qualified', 'PV - Booking']);
    const csv = google.buildGoogleCsv(rows);
    expect(csv.split('\n')).toEqual([
      'Parameters:TimeZone=Asia/Calcutta',
      'Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency',
      '"Cj0,abc",PV - Qualified,2026-12-03 05:30:00,,',
      '"Cj0,abc",PV - Booking,2026-12-10 05:30:00,12500000,INR',
      '',
    ]);
  });

  test('stages before the click or more than 90 days after it are left out', () => {
    expect(google.conversionRows([{ gclid: 'g', clickedAt: '2026-12-05T00:00:00Z', leadId: 'L1' }], leads, settings).map((r) => r.name)).toEqual(['PV - Booking']);
    expect(google.conversionRows([{ gclid: 'g', clickedAt: '2026-08-01T00:00:00Z', leadId: 'L1' }], leads, settings)).toEqual([]);
  });

  test('text that a spreadsheet would run as a formula is made harmless', () => {
    expect(google.csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(google.csvCell('-5')).toBe('-5');
  });
});

describe('Meta hashing and events', () => {
  test('email and phone are normalised the way Meta asks, then hashed', () => {
    expect(meta.hashEmail('  Rahul@Example.COM ')).toBe(sha('rahul@example.com'));
    expect(meta.hashPhone('+91 98765 01234')).toBe(sha('919876501234'));
    expect(meta.hashPhone('9876501234')).toBe(sha('919876501234'));
    expect(meta.hashPhone('098765-01234')).toBe(sha('919876501234'));
    expect(meta.hashEmail('nope')).toBeNull();
    expect(meta.hashPhone('12')).toBeNull();
  });

  test('a CRM stage event: system generated, the lead id as given, nothing in clear', () => {
    const ev = meta.buildMetaEvent({ eventName: 'Booked', eventTime: '2026-12-10T00:00:00Z', metaLeadId: '1234567890123456', email: 'a@b.com', phone: '9876501234' });
    expect(ev).toEqual({
      event_name: 'Booked',
      event_time: 1796860800,
      action_source: 'system_generated',
      custom_data: { event_source: 'crm', lead_event_source: 'PropVantage' },
      user_data: { lead_id: '1234567890123456', em: [sha('a@b.com')], ph: [sha('919876501234')] },
    });
    expect(JSON.stringify(ev)).not.toContain('9876501234');
  });

  test("Meta's refusals in plain words, never with the key", () => {
    const err = (code, message) => ({ response: { data: { error: { code, message, type: code === 190 ? 'OAuthException' : 'x' } } } });
    expect(meta.metaErrorWords(err(190, 'Invalid OAuth access token'))).toMatch(/not valid or has expired/);
    expect(meta.metaErrorWords(err(4, 'Too many calls'))).toMatch(/slow down/);
    expect(meta.metaErrorWords(err(100, 'Bad param access_token=EAAB123secret'))).not.toContain('EAAB123secret');
    expect(meta.metaErrorWords({ code: 'ECONNABORTED' })).toMatch(/did not answer in time/);
  });
});

describe('Send a test event', () => {
  const settings = (over = {}) => ({ meta: { datasetId: '123456789012345', accessTokenEnc: encrypt('EAAB-secret-key-1234567890'), testEventCode: 'TEST123', stages: { qualified: { eventName: 'Qualified' } }, ...over } });

  test('needs the dataset id, the key and a test code, so a test is never counted as real', async () => {
    expect((await meta.sendMetaTest(settings({ datasetId: '' }))).ok).toBe(false);
    expect((await meta.sendMetaTest(settings({ accessTokenEnc: '' }))).message).toMatch(/access key/);
    expect((await meta.sendMetaTest(settings({ testEventCode: '' }))).message).toMatch(/test code/);
  });

  test('sends one event with the test code to the dataset, the key in the body only', async () => {
    const http = { post: jest.fn(async () => ({ data: { events_received: 1, fbtrace_id: 't1' } })) };
    const r = await meta.sendMetaTest(settings(), { http });
    expect(r.ok).toBe(true);
    const [url, body] = http.post.mock.calls[0];
    expect(url).toMatch(/^https:\/\/graph\.facebook\.com\/v\d+\.\d+\/123456789012345\/events$/);
    expect(url).not.toContain('EAAB');
    expect(body).toMatchObject({ test_event_code: 'TEST123', access_token: 'EAAB-secret-key-1234567890' });
    expect(body.data[0].event_name).toBe('Qualified');
  });
});

describe('the scheduled sender', () => {
  const now = new Date('2026-12-13T06:00:00Z');
  const enabled = {
    _id: 'set1', organization: 'org1',
    meta: {
      enabled: true, enabledAt: new Date(now - 2 * DAY), datasetId: '123456789012345', accessTokenEnc: encrypt('EAAB-secret-key-1234567890'),
      stages: { qualified: { on: true, eventName: 'Qualified' }, site_visit: { on: true, eventName: 'Site Visit Completed' }, booked: { on: false, eventName: 'Booked' } },
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockEventCreate.mockResolvedValue({});
  });

  test('nothing is sent for companies that did not switch it on', async () => {
    mockSettingsFind.mockReturnValue(q([]));
    const r = await meta.runMetaSender({ now, http: { post: jest.fn() } });
    expect(r.companies).toBe(0);
    expect(mockSettingsFind).toHaveBeenCalledWith({ 'meta.enabled': true });
  });

  test('queues only stages switched on and reached after switching on, then sends and records them', async () => {
    mockSettingsFind.mockReturnValue(q([enabled]));
    mockItemFind
      .mockReturnValueOnce(q([{ _id: 'i1', lead: 'L1' }]))                     // Meta leads
      .mockReturnValueOnce(q([{ _id: 'i1', details: { metaLeadId: '1234567890123456' } }])); // for sending
    mockLeadFind
      .mockReturnValueOnce(q([{ _id: 'L1', status: 'Site Visit Completed', statusChangedAt: new Date(now - DAY), statusHistory: [
        { status: 'Qualified', changedAt: new Date(now - 5 * DAY) },          // before it was switched on
        { status: 'Site Visit Completed', changedAt: new Date(now - DAY) },
      ] }]))
      .mockReturnValueOnce(q([{ _id: 'L1', email: 'a@b.com', phone: '+919876501234' }]));
    const saved = [];
    const ev = { _id: 'e1', lead: 'L1', item: 'i1', eventName: 'Site Visit Completed', eventTime: new Date(now - DAY), attempts: 0, save: jest.fn(async function save() { saved.push({ ...this }); }) };
    mockEventFind.mockReturnValueOnce(q([])).mockReturnValueOnce(q([ev]));
    const http = { post: jest.fn(async () => ({ data: { events_received: 1, fbtrace_id: 'tr' } })) };

    const r = await meta.runMetaSender({ now, http });

    expect(mockEventCreate).toHaveBeenCalledTimes(1);
    expect(mockEventCreate.mock.calls[0][0]).toMatchObject({ stage: 'site_visit', eventName: 'Site Visit Completed', lead: 'L1' });
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(http.post.mock.calls[0][1].data[0].user_data.lead_id).toBe('1234567890123456');
    expect(ev.status).toBe('sent');
    expect(r).toMatchObject({ companies: 1, queued: 1, sent: 1, failed: 0 });
  });

  test('a failure waits and is tried again; events older than 7 days are given up', async () => {
    mockSettingsFind.mockReturnValue(q([enabled]));
    mockItemFind.mockReturnValueOnce(q([])).mockReturnValueOnce(q([]));
    const fresh = { lead: 'L1', eventName: 'Qualified', eventTime: new Date(now - DAY), attempts: 0, save: jest.fn() };
    const old = { lead: 'L2', eventName: 'Qualified', eventTime: new Date(now - 8 * DAY), attempts: 1, save: jest.fn() };
    mockEventFind.mockReturnValueOnce(q([fresh, old]));
    mockLeadFind.mockReturnValue(q([]));
    const http = { post: jest.fn(async () => { throw { response: { data: { error: { code: 190, type: 'OAuthException', message: 'bad' } } } }; }) };

    await meta.runMetaSender({ now, http });

    expect(old.status).toBe('given_up');
    expect(fresh.status).toBe('failed');
    expect(fresh.attempts).toBe(1);
    expect(fresh.nextAttemptAt.getTime()).toBe(now.getTime() + 15 * 60000);
    expect(fresh.lastError).toMatch(/access key/);
    expect(mockSettingsUpdate).toHaveBeenCalledWith({ _id: 'set1' }, { $set: expect.objectContaining({ 'meta.lastError': expect.stringMatching(/access key/) }) });
  });
});
