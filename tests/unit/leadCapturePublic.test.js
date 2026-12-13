// tests/unit/leadCapturePublic.test.js
// Lead sources: the public private addresses — unknown addresses, the Google
// Ads key, the hidden spam box, listed websites, switched-off sources, website
// visitors, any-site access, body caps, and the Google conversions file.
import { jest, describe, test, expect, beforeEach, beforeAll } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const { encrypt } = await import('../../utils/encryption.js');
const { newToken, hashToken } = await import('../../services/leadcapture/tokens.js');

const lean = (v) => ({ select: () => ({ lean: () => Promise.resolve(v) }), lean: () => Promise.resolve(v) });

const mockSourceFindOne = jest.fn();
jest.unstable_mockModule('../../models/leadCaptureSourceModel.js', () => ({ default: { findOne: mockSourceFindOne } }));
const mockSettingsFindOne = jest.fn();
const mockSettingsUpdate = jest.fn(() => Promise.resolve());
jest.unstable_mockModule('../../models/leadCaptureAdSettingsModel.js', () => ({
  default: { findOne: mockSettingsFindOne, updateOne: mockSettingsUpdate },
}));
const mockTakeIn = jest.fn();
jest.unstable_mockModule('../../services/leadcapture/intake.js', () => ({
  takeIn: mockTakeIn,
  REASONS: { off: 'Arrived while this lead source was switched off. Not added.', spam: 'Looked like spam.' },
}));
const mockFile = jest.fn();
jest.unstable_mockModule('../../services/leadcapture/adReporting/googleConversions.js', () => ({ googleConversionsFile: mockFile }));

const { default: router } = await import('../../routes/leadCapturePublicRoutes.js');

const app = express();
app.set('trust proxy', 1);
app.use('/api/public/lead-sources', router);

const TOKEN = newToken();
const URL = `/api/public/lead-sources/${TOKEN}`;
const ORG = 'org1';
let source;

beforeAll(() => {
  source = { _id: 's1', organization: ORG, kind: 'website', enabled: true, allowedSites: [], thankYouUrl: '' };
});

beforeEach(() => {
  jest.clearAllMocks();
  mockSourceFindOne.mockImplementation((q) => lean(q.tokenHash === hashToken(TOKEN) ? source : null));
  mockTakeIn.mockResolvedValue({ status: 'accepted', reason: 'Added as a new lead.', item: {} });
});

const as = (over) => { source = { _id: 's1', organization: ORG, kind: 'website', enabled: true, allowedSites: [], thankYouUrl: '', ...over }; };

describe('addresses', () => {
  test('an unknown or malformed address is not in use', async () => {
    as({});
    const r1 = await request(app).post(`/api/public/lead-sources/${newToken()}`).send({ name: 'a' });
    expect(r1.status).toBe(404);
    expect(r1.body.message).toBe('This address is not in use.');
    const r2 = await request(app).post('/api/public/lead-sources/not-a-token').send({});
    expect(r2.status).toBe(404);
    expect(mockTakeIn).not.toHaveBeenCalled();
  });

  test('any website may call it, without cookies (and the preflight is answered)', async () => {
    as({});
    const pre = await request(app).options(URL).set('Origin', 'https://www.skyline-homes.in').set('Access-Control-Request-Method', 'POST');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('*');
    expect(pre.headers['access-control-allow-credentials']).toBeUndefined();
  });

  test('opening the address in a browser says whether it works', async () => {
    as({});
    const r = await request(app).get(URL);
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/working/);
  });

  test('bodies over 64 KB and unreadable bodies get plain answers', async () => {
    as({});
    const big = await request(app).post(URL).send({ message: 'x'.repeat(70 * 1024) });
    expect(big.status).toBe(413);
    expect(big.body.message).toMatch(/Too much was sent/);
    const bad = await request(app).post(URL).set('Content-Type', 'application/json').send('{"name":');
    expect(bad.status).toBe(400);
    expect(bad.body.message).toMatch(/could not be read/);
  });
});

describe('website form', () => {
  test('a form post shows the visitor a thank-you page and hands the lead in with the project chosen', async () => {
    as({});
    const r = await request(app).post(URL).type('form').set('Accept', 'text/html')
      .send({ name: 'Priya Iyer', phone: '9820012345', project: 'p1', gclid: 'Cj0', website: '' });
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/Thank you/);
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({
      organization: ORG, kind: 'website', projectId: 'p1', fields: expect.objectContaining({ name: 'Priya Iyer', gclid: 'Cj0' }),
    }));
  });

  test('the company\'s own thank-you page is used when set', async () => {
    as({ thankYouUrl: 'https://www.skyline-homes.in/thanks' });
    const r = await request(app).post(URL).type('form').set('Accept', 'text/html').send({ name: 'A', phone: '9820012345' });
    expect(r.status).toBe(303);
    expect(r.headers.location).toBe('https://www.skyline-homes.in/thanks');
  });

  test('a robot filling the hidden box is told "thank you" and recorded as spam', async () => {
    as({});
    const r = await request(app).post(URL).send({ name: 'A', phone: '9820012345', website: 'http://spam' });
    expect(r.status).toBe(200);
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({ forceStatus: 'rejected', forceCode: 'spam' }));
  });

  test('only the listed websites may send, when the company listed some', async () => {
    as({ allowedSites: ['skyline-homes.in'] });
    const bad = await request(app).post(URL).set('Origin', 'https://copycat.example').send({ name: 'A', phone: '9820012345' });
    expect(bad.status).toBe(403);
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({ forceCode: 'other_site' }));
    mockTakeIn.mockClear();
    const good = await request(app).post(URL).set('Origin', 'https://www.skyline-homes.in').send({ name: 'A', phone: '9820012345' });
    expect(good.status).toBe(200);
    expect(mockTakeIn.mock.calls[0][0].forceStatus).toBeUndefined();
  });

  test('a bad mobile number: the visitor is asked to correct it', async () => {
    as({});
    mockTakeIn.mockResolvedValue({ status: 'rejected', reason: 'The phone number is too short or too long. Not added.' });
    const r = await request(app).post(URL).send({ name: 'A', phone: '123' });
    expect(r.status).toBe(422);
    expect(r.body.message).toBe('Please enter a valid mobile number and send the form again.');
  });

  test('switched off: recorded, not added', async () => {
    as({ enabled: false });
    await request(app).post(URL).send({ name: 'A', phone: '9820012345' });
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({ forceStatus: 'rejected', forceCode: 'off' }));
  });

  test('a visitor sending many enquiries is slowed down', async () => {
    as({});
    let last;
    for (let i = 0; i < 11; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      last = await request(app).post(URL).set('X-Forwarded-For', '203.0.113.9').send({ name: 'A', phone: '9820012345' });
    }
    expect(last.status).toBe(429);
  });
});

describe('Google Ads lead forms', () => {
  const lead = (key, isTest = false) => ({
    lead_id: 'L1', google_key: key, is_test: isTest, gcl_id: 'Cj0click', campaign_id: 5,
    user_column_data: [{ column_id: 'FULL_NAME', column_name: 'Full Name', string_value: 'Rahul' }, { column_id: 'PHONE_NUMBER', string_value: '+919876501234' }],
  });

  test('the right key: handed in with the click id and the test flag', async () => {
    as({ kind: 'google_ads', googleKeyEnc: encrypt('pv-right-key-123') });
    const r = await request(app).post(URL).send(lead('pv-right-key-123', true));
    expect(r.status).toBe(200);
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'google_ads', externalId: 'L1', isTest: true, fields: expect.objectContaining({ gclid: 'Cj0click', name: 'Rahul' }),
    }));
  });

  test('the wrong key: refused and recorded with a plain reason', async () => {
    as({ kind: 'google_ads', googleKeyEnc: encrypt('pv-right-key-123') });
    const r = await request(app).post(URL).send(lead('guess'));
    expect(r.status).toBe(403);
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({ forceStatus: 'rejected', forceCode: 'wrong_key' }));
  });

  test('not a Google lead: refused and recorded', async () => {
    as({ kind: 'google_ads', googleKeyEnc: encrypt('pv-right-key-123') });
    const r = await request(app).post(URL).send({ hello: 'x' });
    expect(r.status).toBe(400);
    expect(mockTakeIn).toHaveBeenCalledWith(expect.objectContaining({ forceCode: 'unreadable' }));
  });
});

describe('lead tools and portals', () => {
  test('a lead tool gets the outcome in words; the sender\'s lead id is used to spot repeats', async () => {
    as({ kind: 'connector' });
    mockTakeIn.mockResolvedValue({ status: 'duplicate', reason: 'Already a lead (Rahul).' });
    const r = await request(app).post(URL).send({ full_name: 'Rahul', phone_number: '9876501234', lead_id: '1234567890123456', platform: 'fb' });
    expect(r.status).toBe(200);
    expect(r.body.message).toBe('Already a lead (Rahul).');
    expect(mockTakeIn.mock.calls[0][0]).toMatchObject({ kind: 'connector', externalId: '1234567890123456', projectId: null });
  });

  test('the portal email address cannot be posted to', async () => {
    as({ kind: 'portal_email' });
    const r = await request(app).post(URL).send({ name: 'A' });
    expect(r.status).toBe(404);
  });
});

describe('Google conversions file', () => {
  test('served when switched on, with no caching; unknown or off links are not', async () => {
    const t = newToken();
    mockSettingsFindOne.mockImplementation((q) => lean(q['google.fileTokenHash'] === hashToken(t) ? { _id: 'a1', organization: ORG, google: { enabled: true } } : null));
    mockFile.mockResolvedValue({ csv: 'Parameters:TimeZone=Asia/Calcutta\nGoogle Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency\n', rows: 0 });
    const ok = await request(app).get(`/api/public/lead-sources/${t}/google-conversions.csv`);
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toMatch(/text\/csv/);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.text).toMatch(/^Parameters:TimeZone=Asia\/Calcutta/);
    expect(mockSettingsUpdate).toHaveBeenCalled();

    const unknown = await request(app).get(`/api/public/lead-sources/${newToken()}/google-conversions.csv`);
    expect(unknown.status).toBe(404);

    mockSettingsFindOne.mockImplementation(() => lean({ _id: 'a1', organization: ORG, google: { enabled: false } }));
    const off = await request(app).get(`/api/public/lead-sources/${t}/google-conversions.csv`);
    expect(off.status).toBe(404);
  });
});
