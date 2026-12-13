// tests/unit/whatsappTemplates.test.js
// The starting message texts, how a company's changes are laid on top, the
// checks on texts people type, and the new permission with its default roles.
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const rows = [];
const mockFind = jest.fn(() => ({ lean: async () => rows }));
const mockFindOneAndUpdate = jest.fn(async () => ({}));
const mockDeleteMany = jest.fn(async () => ({ deletedCount: 1 }));
const mockCount = jest.fn(async () => 0);
const mockCreate = jest.fn(async () => ({}));
jest.unstable_mockModule('../../models/whatsappTemplateModel.js', () => ({
  default: {
    find: mockFind,
    findOneAndUpdate: mockFindOneAndUpdate,
    deleteMany: mockDeleteMany,
    countDocuments: mockCount,
    create: mockCreate,
  },
}));
const mockSettingsFindOne = jest.fn(() => ({ lean: async () => null }));
const mockSettingsUpsert = jest.fn(async () => ({}));
jest.unstable_mockModule('../../models/whatsappSettingsModel.js', () => ({
  default: { findOne: mockSettingsFindOne, findOneAndUpdate: mockSettingsUpsert },
  DEFAULT_LINK_VALIDITY_DAYS: 30,
}));

const {
  DEFAULT_TEMPLATES, PLACEHOLDER_KEYS, CONTEXT_KEYS,
} = await import('../../services/whatsapp/defaultTemplates.js');
const {
  mergeTemplates, pickBody, checkBody, saveTemplate, resetTemplate, createCustomTemplate,
  deleteCustomTemplate, getSettings, saveSettings,
} = await import('../../services/whatsapp/templateStore.js');
const { placeholdersIn } = await import('../../services/whatsapp/text.js');
const { PERMISSIONS, ALL_PERMISSIONS } = await import('../../config/permissions.js');
const { DEFAULT_ROLES } = await import('../../data/defaultRoles.js');

beforeEach(() => {
  rows.length = 0;
  jest.clearAllMocks();
});

describe('starting texts', () => {
  test('every situation the owner asked for is there', () => {
    const keys = DEFAULT_TEMPLATES.map((t) => t.key);
    expect(keys).toEqual(expect.arrayContaining([
      'lead_first_reply', 'site_visit_confirmation', 'site_visit_reminder', 'site_visit_thanks',
      'cost_sheet_share', 'payment_reminder', 'payment_received', 'booking_congrats', 'document_request',
      'cp_registration_accepted', 'cp_registration_refused', 'brokerage_invoice_approved', 'brokerage_invoice_paid',
    ]));
    expect(new Set(keys).size).toBe(keys.length);
  });

  test.each(DEFAULT_TEMPLATES.map((t) => [t.key, t]))('%s has English and Hindi, known words only', (_key, t) => {
    expect(t.en.trim().length).toBeGreaterThan(20);
    expect(t.hi.trim().length).toBeGreaterThan(20);
    expect(t.hi).toMatch(/[ऀ-ॿ]/); // Devanagari
    for (const w of placeholdersIn(`${t.en}\n${t.hi}`)) expect(PLACEHOLDER_KEYS).toContain(w);
    for (const c of t.contexts) expect(CONTEXT_KEYS).toContain(c);
    if (t.linkDocument) {
      expect(t.en).toContain('{link}');
      expect(t.hi).toContain('{link}');
    }
    // Both languages fill the same words, so switching language never loses a value.
    expect(new Set(placeholdersIn(t.hi))).toEqual(new Set(placeholdersIn(t.en)));
  });

  test('site visit confirmation carries date, time, project and location link', () => {
    const t = DEFAULT_TEMPLATES.find((x) => x.key === 'site_visit_confirmation');
    expect(placeholdersIn(t.en)).toEqual(expect.arrayContaining(['visit_date', 'visit_time', 'project', 'location_link']));
  });

  test('payment reminder carries instalment, amount and due date', () => {
    const t = DEFAULT_TEMPLATES.find((x) => x.key === 'payment_reminder');
    expect(placeholdersIn(t.en)).toEqual(expect.arrayContaining(['instalment', 'amount', 'due_date']));
  });
});

describe('a company changes its texts', () => {
  test('with no changes, the starting texts apply and nothing is marked edited', () => {
    const list = mergeTemplates([]);
    const t = list.find((x) => x.key === 'payment_reminder');
    expect(t.en.isEdited).toBe(false);
    expect(t.hi.enabled).toBe(true);
    expect(t.en.body).toBe(t.en.defaultBody);
  });

  test('a changed English text and a switched-off Hindi version', () => {
    const list = mergeTemplates([
      { key: 'payment_reminder', language: 'en', body: 'Hi {buyer_name}, {amount} due {due_date}', updatedAt: new Date('2026-12-01') },
      { key: 'payment_reminder', language: 'hi', body: '', enabled: false },
    ]);
    const t = list.find((x) => x.key === 'payment_reminder');
    expect(t.en.body).toBe('Hi {buyer_name}, {amount} due {due_date}');
    expect(t.en.isEdited).toBe(true);
    expect(t.hi.enabled).toBe(false);
    expect(pickBody(t, 'hi')).toEqual({ body: t.en.body, language: 'en' });
    expect(pickBody(t, 'en').language).toBe('en');
  });

  test('own messages appear after the built-in ones', () => {
    const list = mergeTemplates([
      { key: 'custom_abc', language: 'en', body: 'Happy Diwali {buyer_name}!', title: 'Diwali', contexts: ['lead', 'bogus'], isCustom: true },
    ]);
    const own = list[list.length - 1];
    expect(own).toMatchObject({ key: 'custom_abc', title: 'Diwali', isCustom: true, contexts: ['lead'] });
    expect(own.hi.enabled).toBe(false);
  });

  test('typed texts are checked in plain words', () => {
    expect(() => checkBody('   ')).toThrow('cannot be empty');
    expect(() => checkBody('Hi {nickname}')).toThrow('We do not know these fill-in words: {nickname}');
    expect(() => checkBody('x'.repeat(1501))).toThrow('too long');
    expect(checkBody('Price &lt; 1 Cr for {buyer_name}')).toBe('Price < 1 Cr for {buyer_name}');
  });

  test('saving the starting text stores no change of our own', async () => {
    const d = DEFAULT_TEMPLATES.find((x) => x.key === 'site_visit_thanks');
    await saveTemplate('org1', 'site_visit_thanks', { en: { body: d.en } }, 'u1');
    expect(mockFindOneAndUpdate).toHaveBeenCalledWith(
      { organization: 'org1', key: 'site_visit_thanks', language: 'en' },
      expect.objectContaining({ $set: expect.objectContaining({ body: '' }) }),
      expect.any(Object)
    );
  });

  test('switching Hindi off', async () => {
    await saveTemplate('org1', 'booking_congrats', { hi: { enabled: false } }, 'u1');
    expect(mockFindOneAndUpdate).toHaveBeenCalledWith(
      { organization: 'org1', key: 'booking_congrats', language: 'hi' },
      expect.objectContaining({ $set: expect.objectContaining({ enabled: false }) }),
      expect.any(Object)
    );
  });

  test('unknown message → 404; reset only for built-in ones', async () => {
    await expect(saveTemplate('org1', 'custom_missing', { en: { body: 'x' } }, 'u1')).rejects.toMatchObject({ statusCode: 404 });
    await expect(resetTemplate('org1', 'custom_x')).rejects.toMatchObject({ statusCode: 400 });
    await resetTemplate('org1', 'payment_overdue', 'hi');
    expect(mockDeleteMany).toHaveBeenCalledWith({ organization: 'org1', key: 'payment_overdue', language: { $in: ['hi'] } });
  });

  test('adding an own message needs a name and where it is used', async () => {
    await expect(createCustomTemplate('org1', { contexts: ['lead'], en: { body: 'Hi' } }, 'u1')).rejects.toThrow('give the message a name');
    await expect(createCustomTemplate('org1', { title: 'X', contexts: ['nowhere'], en: { body: 'Hi' } }, 'u1')).rejects.toThrow('where this message is used');
    await createCustomTemplate('org1', { title: 'Diwali', contexts: ['lead'], en: { body: 'Happy Diwali {buyer_name}' } }, 'u1');
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
      organization: 'org1', language: 'en', isCustom: true, title: 'Diwali', key: expect.stringMatching(/^custom_[a-f0-9]{12}$/),
    }));
  });

  test('built-in messages cannot be removed', async () => {
    await expect(deleteCustomTemplate('org1', 'payment_reminder')).rejects.toThrow('cannot be removed');
  });
});

describe('settings', () => {
  test('defaults: 30 days, English', async () => {
    expect(await getSettings('org1')).toEqual({ linkValidityDays: 30, defaultLanguage: 'en', projectLocations: [] });
  });

  test('days must be 1 to 365; location links must be web addresses', async () => {
    await expect(saveSettings('org1', { linkValidityDays: 0 }, 'u1')).rejects.toThrow('1 to 365 days');
    await expect(saveSettings('org1', { linkValidityDays: 400 }, 'u1')).rejects.toThrow('1 to 365 days');
    await expect(saveSettings('org1', {
      projectLocations: [{ project: 'a'.repeat(24), link: 'javascript:alert(1)' }],
    }, 'u1', { validProjectIds: new Set(['a'.repeat(24)]) })).rejects.toThrow('https://');
  });

  test('projects of other companies are dropped', async () => {
    await saveSettings('org1', {
      linkValidityDays: 7,
      projectLocations: [
        { project: 'a'.repeat(24), link: 'https://maps.app.goo.gl/abc' },
        { project: 'b'.repeat(24), link: 'https://maps.app.goo.gl/other' },
      ],
    }, 'u1', { validProjectIds: new Set(['a'.repeat(24)]) });
    const set = mockSettingsUpsert.mock.calls[0][1].$set;
    expect(set.linkValidityDays).toBe(7);
    expect(set.projectLocations).toEqual([{ project: 'a'.repeat(24), link: 'https://maps.app.goo.gl/abc' }]);
  });
});

describe('permission to edit message texts', () => {
  const byName = (name) => DEFAULT_ROLES.find((r) => r.name === name).permissions;

  test('is in the catalog', () => {
    expect(PERMISSIONS.MESSAGES.MANAGE_TEMPLATES).toBe('messages:manage_templates');
    expect(ALL_PERMISSIONS).toContain('messages:manage_templates');
  });

  test.each(['Organization Owner', 'Business Head', 'Sales Head', 'Marketing Head'])('%s has it', (role) => {
    expect(byName(role)).toContain('messages:manage_templates');
  });

  test.each(['Project Director', 'Finance Head', 'Sales Manager', 'Finance Manager', 'Sales Executive'])(
    '%s does not have it',
    (role) => {
      expect(byName(role)).not.toContain('messages:manage_templates');
    }
  );
});
