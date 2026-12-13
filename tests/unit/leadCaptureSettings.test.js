// tests/unit/leadCaptureSettings.test.js
// Lead sources: setting a source up (private address made and kept encrypted,
// default person and project), "Make a new address", settings checks, and the
// Meta key — stored encrypted, shown as its last four characters only.
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import crypto from 'crypto';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const { decrypt, isEncrypted } = await import('../../utils/encryption.js');
const { hashToken, looksLikeToken } = await import('../../services/leadcapture/tokens.js');

const findChain = (v) => { const o = { select: () => o, lean: () => Promise.resolve(v), sort: () => o, limit: () => o, then: (a, b) => Promise.resolve(v).then(a, b) }; return o; };

let stored = null;
class MockSource {
  constructor(doc) { Object.assign(this, doc); }
  async save() { stored = this; return this; }
  toObject() { return { ...this }; }
  static findOne() { return findChain(stored); }
}
jest.unstable_mockModule('../../models/leadCaptureSourceModel.js', () => ({
  default: MockSource, SOURCE_KINDS: ['website', 'google_ads', 'connector', 'portal_email', 'portal_push'],
}));
const mockProjectFind = jest.fn(() => findChain([{ _id: 'p1' }]));
const mockProjectExists = jest.fn(async () => true);
jest.unstable_mockModule('../../models/projectModel.js', () => ({ default: { find: mockProjectFind, exists: mockProjectExists } }));
jest.unstable_mockModule('../../models/organizationModel.js', () => ({ default: { findById: () => findChain({ name: 'Acme' }) } }));
jest.unstable_mockModule('../../models/leadCaptureItemModel.js', () => ({ default: {} }));
const mockActive = jest.fn(async (org, ids) => ids.filter((id) => id !== 'gone'));
jest.unstable_mockModule('../../services/leadcapture/assignment.js', () => ({ activePeople: mockActive }));

let adDoc = null;
const realAd = await import('../../models/leadCaptureAdSettingsModel.js');
jest.unstable_mockModule('../../models/leadCaptureAdSettingsModel.js', () => ({
  ...realAd,
  default: {
    findOne: () => { const o = { select: () => Promise.resolve(adDoc), then: (a, b) => Promise.resolve(adDoc).then(a, b) }; return o; },
    create: async () => {
      adDoc = {
        google: { enabled: false, stages: { qualified: { on: true, name: 'Q' }, site_visit: { on: true, name: 'V' }, booked: { on: true, name: 'B' } } },
        meta: { enabled: false, stages: { qualified: { on: true, eventName: 'Qualified' }, site_visit: { on: true, eventName: 'Visit' }, booked: { on: true, eventName: 'Booked' } } },
        save: async () => adDoc,
        toObject: () => JSON.parse(JSON.stringify({ google: adDoc.google, meta: adDoc.meta })),
      };
      return adDoc;
    },
  },
}));

const svc = await import('../../services/leadcapture/sourceService.js');
const USER = { _id: 'u1' };

beforeEach(() => { stored = null; adDoc = null; jest.clearAllMocks(); });

describe('setting a source up', () => {
  test('makes an unguessable address, keeps it hashed and encrypted, and gives leads to the person who set it up', async () => {
    const view = await svc.saveSource('org1', 'website', USER, {});
    const token = decrypt(stored.tokenEnc);
    expect(looksLikeToken(token)).toBe(true);
    expect(isEncrypted(stored.tokenEnc)).toBe(true);
    expect(stored.tokenHash).toBe(hashToken(token));
    expect(view.address).toBe(`https://api.prop-vantage.com/api/public/lead-sources/${token}`);
    expect(view.assignment).toEqual({ mode: 'one', users: ['u1'] });
    expect(view.defaultProject).toBe('p1'); // the company's only project
    expect(view.shareText).toContain(token);
    expect(view.steps.length).toBeGreaterThan(1);
  });

  test('the portal email source gets a leads-…@ address on the helpdesk domain', async () => {
    const view = await svc.saveSource('org1', 'portal_email', USER, {});
    expect(view.address).toMatch(/^leads-[a-z2-7]{52}@helpdesk\.prop-vantage\.com$/);
    expect(view.addressType).toBe('email');
  });

  test('Google Ads gets a key to paste next to the address', async () => {
    const view = await svc.saveSource('org1', 'google_ads', USER, {});
    expect(view.googleKey).toMatch(/^pv-[a-z2-7]{24}$/);
    expect(stored.googleKeyHint).toBe(view.googleKey.slice(-4));
    const changed = await svc.saveSource('org1', 'google_ads', USER, { googleKey: 'my-own-key-2026' });
    expect(changed.googleKey).toBe('my-own-key-2026');
    await expect(svc.saveSource('org1', 'google_ads', USER, { googleKey: 'has space' })).rejects.toMatchObject({ statusCode: 400 });
  });

  test('"Make a new address" replaces the old one', async () => {
    const first = await svc.saveSource('org1', 'connector', USER, {});
    const oldHash = stored.tokenHash;
    const next = await svc.newAddress('org1', 'connector', USER);
    expect(next.address).not.toBe(first.address);
    expect(stored.tokenHash).not.toBe(oldHash);
  });

  test('switching off, turns, listed websites and thank-you page are checked', async () => {
    await svc.saveSource('org1', 'website', USER, {});
    const v = await svc.saveSource('org1', 'website', USER, {
      enabled: false,
      assignment: { mode: 'turns', users: ['u2', 'gone', 'u3'] },
      allowedSites: 'https://www.Skyline-Homes.in/contact, skyline-homes.in other.example',
      thankYouUrl: 'https://www.skyline-homes.in/thanks',
    });
    expect(v.enabled).toBe(false);
    expect(v.assignment).toEqual({ mode: 'turns', users: ['u2', 'u3'] });
    expect(v.allowedSites).toEqual(['skyline-homes.in', 'other.example']);
    await expect(svc.saveSource('org1', 'website', USER, { assignment: { users: ['gone'] } })).rejects.toMatchObject({ statusCode: 400 });
    await expect(svc.saveSource('org1', 'website', USER, { thankYouUrl: 'javascript:alert(1)' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(svc.saveSource('org1', 'nope', USER, {})).rejects.toMatchObject({ statusCode: 404 });
  });

  test('a source not yet set up shows no address', () => {
    expect(svc.sourceView('website', null)).toMatchObject({ setUp: false, enabled: false });
  });
});

describe('telling the ads', () => {
  test('the Meta key is stored encrypted and never shown, only its last four characters', async () => {
    const view = await svc.saveMeta('org1', USER, { datasetId: '123456789012345', accessToken: 'EAAB-this-is-a-long-meta-key-WXYZ' });
    expect(isEncrypted(adDoc.meta.accessTokenEnc)).toBe(true);
    expect(decrypt(adDoc.meta.accessTokenEnc)).toBe('EAAB-this-is-a-long-meta-key-WXYZ');
    expect(view.meta).toMatchObject({ keySaved: true, keyHint: 'WXYZ', datasetId: '123456789012345' });
    expect(JSON.stringify(view)).not.toContain('EAAB-this');
  });

  test('cannot switch Meta on without a dataset id and key; bad ids are refused', async () => {
    await expect(svc.saveMeta('org1', USER, { enabled: true })).rejects.toMatchObject({ statusCode: 400 });
    await expect(svc.saveMeta('org1', USER, { datasetId: 'abc' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(svc.saveMeta('org1', USER, { accessToken: 'short' })).rejects.toMatchObject({ statusCode: 400 });
  });

  test('switching Google on makes the private file link', async () => {
    const view = await svc.saveGoogle('org1', USER, { enabled: true, stages: { booked: { value: 250000, useBookingValue: true } } });
    expect(view.google.enabled).toBe(true);
    expect(view.google.fileAddress).toMatch(/\/public\/lead-sources\/[a-z2-7]{52}\/google-conversions\.csv$/);
    expect(view.google.stages.booked).toMatchObject({ value: 250000, useBookingValue: true, status: 'Booked' });
    await expect(svc.saveGoogle('org1', USER, { stages: { qualified: { on: true, name: '' } } })).rejects.toMatchObject({ statusCode: 400 });
  });

  test('forgetting the Meta key switches reporting off', async () => {
    await svc.saveMeta('org1', USER, { datasetId: '123456789012345', accessToken: 'EAAB-this-is-a-long-meta-key-WXYZ', enabled: true });
    expect(adDoc.meta.enabled).toBe(true);
    const view = await svc.forgetMetaKey('org1', USER);
    expect(view.meta).toMatchObject({ enabled: false, keySaved: false });
  });
});
