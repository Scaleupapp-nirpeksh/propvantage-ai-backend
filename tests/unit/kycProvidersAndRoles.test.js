// tests/unit/kycProvidersAndRoles.test.js
// Provider adapters read their answers into one shape (fake replies; the real
// services have not been tried yet), plain errors, and who gets the new permissions.
import surepass from '../../services/kyc/providers/surepass.js';
import signzy from '../../services/kyc/providers/signzy.js';
import karza from '../../services/kyc/providers/karza.js';
import { listKycProviders } from '../../services/kyc/providers/index.js';
import { PERMISSIONS, CP_PERMISSIONS, ALL_PERMISSIONS, ALL_CP_PERMISSIONS } from '../../config/permissions.js';
import { DEFAULT_ROLES } from '../../data/defaultRoles.js';

const ctxWith = (provider, reply) => {
  const calls = [];
  return {
    calls,
    ctx: { credentials: { key: 'k-1234' }, environment: 'live', providerName: provider.name, http: async (c) => { calls.push(c); return reply(c); } },
  };
};

describe('adapters', () => {
  test('Surepass PAN and GST answers', async () => {
    const { ctx, calls } = ctxWith(surepass, (c) => (c.url.endsWith('/pan/pan')
      ? { status: 200, data: { success: true, data: { full_name: 'RAJESH SHARMA', category: 'person' } } }
      : { status: 200, data: { success: true, data: { legal_name: 'FAST TRACK ESTATES', business_name: 'Fast Track', gstin_status: 'Active', address: 'Pune' } } }));
    expect(await surepass.verifyPan(ctx, 'ABCPS1234K')).toEqual(expect.objectContaining({ found: true, name: 'RAJESH SHARMA' }));
    expect(await surepass.verifyGstin(ctx, '27AAPFU0939F1ZV')).toEqual(expect.objectContaining({ found: true, legalName: 'FAST TRACK ESTATES', status: 'Active', address: 'Pune' }));
    expect(calls[0].url).toBe('https://kyc-api.surepass.io/api/v1/pan/pan');
    expect(calls[0].headers.Authorization).toBe('Bearer k-1234');
  });

  test('"no such number" is an answer, not an error', async () => {
    const { ctx } = ctxWith(surepass, () => ({ status: 422, data: { success: false, message: 'Invalid PAN' } }));
    expect((await surepass.verifyPan(ctx, 'ABCPS1234K')).found).toBe(false);
  });

  test('Signzy PAN with Aadhaar seeding, and GST', async () => {
    const { ctx, calls } = ctxWith(signzy, (c) => (c.url.endsWith('/pan/fetchV2')
      ? { status: 200, data: { result: { name: 'RAJESH SHARMA', isValid: true, aadhaarSeedingStatusCode: 'Y' } } }
      : { status: 200, data: { result: { gstnDetailed: { legalNameOfBusiness: 'FAST TRACK ESTATES', gstinStatus: 'Active', principalPlaceAddress: { address: 'Pune' } } } } }));
    expect(await signzy.verifyPan(ctx, 'ABCPS1234K')).toEqual(expect.objectContaining({ found: true, aadhaarLinked: true }));
    expect((await signzy.panAadhaarLink(ctx, 'ABCPS1234K')).linked).toBe(true);
    expect((await signzy.verifyGstin(ctx, '27AAPFU0939F1ZV')).legalName).toBe('FAST TRACK ESTATES');
    expect(calls[0].headers.Authorization).toBe('k-1234');
  });

  test('Karza status codes and GST portal field names', async () => {
    const { ctx, calls } = ctxWith(karza, (c) => (c.url.endsWith('/v2/pan')
      ? { status: 200, data: { 'status-code': '101', result: { name: 'RAJESH SHARMA' } } }
      : { status: 200, data: { 'status-code': '101', result: { lgnm: 'FAST TRACK ESTATES', tradeNam: 'Fast Track', sts: 'Cancelled', pradr: { adr: 'Pune' } } } }));
    expect((await karza.verifyPan(ctx, 'ABCPS1234K')).name).toBe('RAJESH SHARMA');
    expect(await karza.verifyGstin(ctx, '27AAPFU0939F1ZV')).toEqual(expect.objectContaining({ legalName: 'FAST TRACK ESTATES', status: 'Cancelled', address: 'Pune' }));
    expect(calls[0].headers['x-karza-key']).toBe('k-1234');
    const { ctx: none } = ctxWith(karza, () => ({ status: 200, data: { 'status-code': '102' } }));
    expect((await karza.verifyPan(none, 'ABCPS1234K')).found).toBe(false);
  });

  test('errors are plain words; the key never appears in them', async () => {
    const { ctx } = ctxWith(surepass, () => ({ status: 401, data: {} }));
    await expect(surepass.verifyPan(ctx, 'ABCPS1234K')).rejects.toThrow('Surepass did not accept your key. Please check it in Settings → Identity checks.');
    const { ctx: broke } = ctxWith(surepass, () => ({ status: 402, data: {} }));
    await expect(surepass.verifyPan(broke, 'ABCPS1234K')).rejects.toThrow(/no checks left/);
    const { ctx: down } = ctxWith(surepass, () => { throw new Error('socket hang up k-1234'); });
    const err = await surepass.verifyPan(down, 'ABCPS1234K').catch((e) => e);
    expect(err.message).toBe('We could not reach Surepass. Please try again in a minute.');
  });

  test('every adapter is marked as not yet tried with a real account', () => {
    expect(listKycProviders().map((p) => [p.id, p.tried])).toEqual([['surepass', false], ['signzy', false], ['karza', false]]);
    expect(listKycProviders().find((p) => p.id === 'karza').supports.panAadhaarLink).toBe(false);
  });
});

describe('permissions', () => {
  const role = (name) => DEFAULT_ROLES.find((r) => r.name === name);

  test('kyc:check and kyc:manage_provider are in the catalog', () => {
    expect(PERMISSIONS.KYC).toEqual({ CHECK: 'kyc:check', MANAGE_PROVIDER: 'kyc:manage_provider' });
    expect(ALL_PERMISSIONS).toEqual(expect.arrayContaining(['kyc:check', 'kyc:manage_provider']));
    expect(CP_PERMISSIONS.KYC.CHECK).toBe('cp_kyc:check');
    expect(ALL_PERMISSIONS).not.toContain('cp_kyc:check');
    expect(ALL_CP_PERMISSIONS).toContain('cp_kyc:check'); // so the CP Owner role has it
  });

  test.each(['Sales Head', 'Sales Manager', 'Finance Head', 'Finance Manager', 'Business Head'])('%s may run checks', (name) => {
    expect(role(name).permissions).toContain('kyc:check');
  });

  test.each(['Sales Executive', 'Marketing Head', 'Project Director'])('%s may not run checks by default', (name) => {
    expect(role(name).permissions).not.toContain('kyc:check');
  });

  test('only the owner connects the paid service', () => {
    expect(role('Organization Owner').permissions).toContain('kyc:manage_provider');
    for (const r of DEFAULT_ROLES.filter((x) => x.name !== 'Organization Owner')) {
      expect(r.permissions).not.toContain('kyc:manage_provider');
    }
  });
});
