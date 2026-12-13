// tests/unit/esignProvider.test.js
// Aadhaar e-sign through the company's own Leegality / Digio account:
// update-address secret checks, the update log, keys never shown, stamp
// values never worked out.
import crypto from 'crypto';
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

process.env.ENCRYPTION_KEY = 'c'.repeat(64);

const mockPutPdf = jest.fn(async () => ({ s3Key: 'esign/signed/x.pdf', url: 'https://bucket/x.pdf' }));
const mockFileSignedCopy = jest.fn(async () => null);
jest.unstable_mockModule('../../services/esign/esignStorage.js', () => ({
  putPdf: mockPutPdf, getPdf: jest.fn(), fileSignedCopy: mockFileSignedCopy, default: {},
}));
jest.unstable_mockModule('../../utils/emailService.js', () => ({ sendEmail: jest.fn(async () => ({})), default: {} }));
jest.unstable_mockModule('../../services/notificationService.js', () => ({ createNotification: jest.fn(async () => null) }));

const { default: EsignProviderConnection } = await import('../../models/esignProviderConnectionModel.js');
const { default: EsignRequest } = await import('../../models/esignRequestModel.js');
const { default: EsignInboundRecord } = await import('../../models/esignInboundRecordModel.js');
const { encrypt } = await import('../../utils/encryption.js');
const { newToken, hashToken } = await import('../../services/esign/esignTokens.js');
const leegality = (await import('../../services/esign/providers/leegality.js')).default;
const digio = (await import('../../services/esign/providers/digio.js')).default;
const { listProviders } = await import('../../services/esign/providers/index.js');
const ps = await import('../../services/esign/esignProviderService.js');

const ORG = '64b000000000000000000001';

const q = (value) => {
  const p = Promise.resolve(value);
  p.select = () => p;
  p.lean = () => Promise.resolve(value?.toObject ? value.toObject() : value);
  return p;
};

describe('update checks (the provider\'s own secret)', () => {
  test('Leegality: mac must be HMAC-SHA1(private salt, documentId)', () => {
    const ctx = { credentials: { privateSalt: 'salt-123' } };
    const mac = crypto.createHmac('sha1', 'salt-123').update('DOC1').digest('hex');
    expect(leegality.verifyCallback(ctx, { body: { documentId: 'DOC1', mac } })).toEqual({ ok: true, checked: true });
    expect(leegality.verifyCallback(ctx, { body: { documentId: 'DOC1', mac: mac.replace(/.$/, '0') === mac ? mac.replace(/.$/, '1') : mac.replace(/.$/, '0') } }).ok).toBe(false);
    expect(leegality.verifyCallback(ctx, { body: { documentId: 'DOC2', mac } }).ok).toBe(false);
    expect(leegality.verifyCallback(ctx, { body: { documentId: 'DOC1' } }).ok).toBe(false);
    // No salt saved: the private address itself is the secret.
    expect(leegality.verifyCallback({ credentials: {} }, { body: {} })).toEqual({ ok: true, checked: false });
  });

  test('Digio: X-Digio-Checksum must be HMAC-SHA256(secret, exact body bytes)', () => {
    const ctx = { credentials: { webhookSecret: 'wh-secret' } };
    const raw = Buffer.from(JSON.stringify({ id: 'E1', event: 'doc.completed', payload: { document: { id: 'DID1' } } }));
    const sum = crypto.createHmac('sha256', 'wh-secret').update(raw).digest('hex');
    expect(digio.verifyCallback(ctx, { rawBody: raw, headers: { 'x-digio-checksum': sum } })).toEqual({ ok: true, checked: true });
    const tampered = Buffer.from(raw.toString().replace('completed', 'signed'));
    expect(digio.verifyCallback(ctx, { rawBody: tampered, headers: { 'x-digio-checksum': sum } }).ok).toBe(false);
    expect(digio.verifyCallback(ctx, { rawBody: raw, headers: {} }).ok).toBe(false);
  });

  test('updates are read into one shape', () => {
    expect(digio.parseCallback({ id: 'E9', event: 'doc.signed', payload: { document: { id: 'DID9', agreement_status: 'requested', signing_parties: [{ identifier: 'A@X.COM', status: 'signed' }] } } }))
      .toMatchObject({ eventKey: 'E9', providerRequestId: 'DID9', status: 'signed', signerUpdates: [{ email: 'a@x.com', status: 'signed' }] });
    expect(leegality.parseCallback({ documentId: 'L1', webhookType: 'Rejected', request: { email: 'b@x.com', rejectionReason: 'No' } }))
      .toMatchObject({ providerRequestId: 'L1', status: 'declined', signerUpdates: [{ email: 'b@x.com', status: 'declined' }] });
  });

  test('both adapters are marked "not yet tried with a real account"', () => {
    expect(listProviders().map((p) => [p.id, p.verified])).toEqual([['leegality', false], ['digio', false]]);
  });
});

describe('the private update address', () => {
  let connection;
  let token;
  let records;

  beforeEach(() => {
    jest.restoreAllMocks();
    records = [];
    token = newToken();
    connection = {
      _id: '64b0000000000000000000c1',
      organization: ORG,
      provider: 'digio',
      mode: 'sandbox',
      credentials: { clientId: encrypt('client-abc'), clientSecret: encrypt('secret-xyz'), webhookSecret: encrypt('wh-secret') },
      defaults: {},
      provenAt: null,
    };
    jest.spyOn(EsignInboundRecord, 'create').mockImplementation(async (d) => { records.push(d); return d; });
    jest.spyOn(EsignInboundRecord, 'findOne').mockImplementation(() => q(null));
    jest.spyOn(EsignProviderConnection, 'findOne').mockImplementation((f) => q(f.callbackTokenHash === hashToken(token) ? connection : null));
    jest.spyOn(EsignProviderConnection, 'updateOne').mockImplementation(async () => ({}));
  });

  const signedBody = (obj, secret = 'wh-secret') => {
    const raw = Buffer.from(JSON.stringify(obj));
    return { raw, sum: crypto.createHmac('sha256', secret).update(raw).digest('hex') };
  };

  test('a made-up address is refused and recorded', async () => {
    const res = await ps.handleCallback({ token: newToken(), rawBody: Buffer.from('{}'), ip: '1.2.3.4' });
    expect(res.status).toBe(404);
    expect(records[0].outcome).toBe('rejected');
    expect(records[0].organization).toBeUndefined();
  });

  test('a wrong check code is refused with 401 and recorded as rejected', async () => {
    const { raw } = signedBody({ id: 'E1', event: 'doc.completed', payload: { document: { id: 'DID1' } } });
    const res = await ps.handleCallback({ token, rawBody: raw, headers: { 'x-digio-checksum': 'f'.repeat(64) }, ip: '1.2.3.4' });
    expect(res.status).toBe(401);
    expect(records[0]).toMatchObject({ organization: ORG, outcome: 'rejected', reason: expect.stringContaining('did not match') });
  });

  test('unreadable or oversized bodies are recorded as rejected', async () => {
    expect((await ps.handleCallback({ token, rawBody: Buffer.from('not json') })).status).toBe(400);
    expect((await ps.handleCallback({ token, rawBody: Buffer.alloc(ps.MAX_CALLBACK_BYTES + 1, 32) })).status).toBe(413);
    expect(records.map((r) => r.outcome)).toEqual(['rejected', 'rejected']);
  });

  test('the same update twice is recorded as a duplicate', async () => {
    EsignInboundRecord.findOne.mockImplementation(() => q({ _id: 'x' }));
    const { raw, sum } = signedBody({ id: 'E1', event: 'doc.signed', payload: { document: { id: 'DID1' } } });
    const res = await ps.handleCallback({ token, rawBody: raw, headers: { 'x-digio-checksum': sum } });
    expect(res).toMatchObject({ status: 200, body: { duplicate: true } });
    expect(records[0].outcome).toBe('duplicate');
  });

  test('a genuine "completed" update is confirmed with Digio, and the signed file is stored as it is', async () => {
    const request = new EsignRequest({
      organization: ORG, reference: 'SIGN-PROV22', title: 'Agreement for sale', documentKind: 'other', method: 'provider',
      provider: 'digio', providerRequestId: 'DID1', expiresAt: new Date(Date.now() + 86400000), status: 'in_progress',
      original: { s3Key: 'o', sha256: 'a'.repeat(64), pageCount: 3 }, createdBy: '64b000000000000000000002',
      signers: [{ name: 'Ravi Kumar', email: 'ravi@example.com', status: 'sent', order: 1, providerSignMethod: 'aadhaar' }],
    });
    jest.spyOn(request, 'save').mockImplementation(async () => request);
    jest.spyOn(EsignRequest, 'findOne').mockImplementation(() => q(request));
    const providerPdf = Buffer.from('%PDF-1.7 provider signed file with digital signatures');
    const http = {
      get: jest.fn(async (url) => (url.includes('/download')
        ? { data: providerPdf }
        : { data: { agreement_status: 'completed', signing_parties: [{ identifier: 'ravi@example.com', status: 'signed', updated_at: '2026-12-02T06:00:00Z' }] } })),
    };
    const { raw, sum } = signedBody({ id: 'E2', event: 'doc.completed', payload: { document: { id: 'DID1' } } });
    const res = await ps.handleCallback({ token, rawBody: raw, headers: { 'x-digio-checksum': sum }, http });
    expect(res.status).toBe(200);
    expect(request.status).toBe('completed');
    expect(request.signers[0].status).toBe('signed');
    expect(request.signers[0].evidence.method).toBe('provider:digio:aadhaar');
    expect(request.signed.source).toBe('provider');
    expect(request.signed.sha256).toBe(crypto.createHash('sha256').update(providerPdf).digest('hex'));
    expect(mockPutPdf.mock.calls.at(-1)[0].buffer.equals(providerPdf)).toBe(true); // unchanged bytes
    expect(records.at(-1)).toMatchObject({ outcome: 'accepted', providerRequestId: 'DID1' });
    // Basic auth uses the company's own keys.
    expect(http.get.mock.calls[0][1].headers.Authorization).toBe(`Basic ${Buffer.from('client-abc:secret-xyz').toString('base64')}`);
  });

  test('when the provider cannot confirm, the update is kept as received and a retry is asked for', async () => {
    const request = new EsignRequest({
      organization: ORG, reference: 'SIGN-PROV23', title: 'x', documentKind: 'other', method: 'provider', provider: 'digio',
      providerRequestId: 'DID1', expiresAt: new Date(Date.now() + 86400000), original: { s3Key: 'o', sha256: 'a'.repeat(64) },
      createdBy: '64b000000000000000000002', signers: [{ name: 'Ravi Kumar', email: 'ravi@example.com', status: 'sent' }],
    });
    jest.spyOn(EsignRequest, 'findOne').mockImplementation(() => q(request));
    const http = { get: jest.fn(async () => { const e = new Error('down'); e.response = { status: 502 }; throw e; }) };
    const { raw, sum } = signedBody({ id: 'E3', event: 'doc.completed', payload: { document: { id: 'DID1' } } });
    const res = await ps.handleCallback({ token, rawBody: raw, headers: { 'x-digio-checksum': sum }, http });
    expect(res.status).toBe(503);
    expect(records.at(-1).outcome).toBe('received');
    expect(request.status).toBe('in_progress');
  });
});

describe('connecting an account', () => {
  beforeEach(() => jest.restoreAllMocks());

  test('keys are tested first; a refused key saves nothing', async () => {
    const save = jest.spyOn(EsignProviderConnection, 'findOneAndUpdate');
    const http = { get: jest.fn(async () => ({ status: 401, data: {} })) };
    await expect(ps.connectProvider({ organization: ORG, providerId: 'digio', mode: 'sandbox', credentials: { clientId: 'abc1234', clientSecret: 'zzz' }, http }))
      .rejects.toThrow(/did not accept your key/);
    expect(save).not.toHaveBeenCalled();
  });

  test('accepted keys are stored encrypted and never returned; only the last 4 show', async () => {
    let saved;
    jest.spyOn(EsignProviderConnection, 'findOneAndUpdate').mockImplementation(async (_f, update) => {
      saved = update.$set;
      return { _id: 'c1', ...update.$set, defaults: { profileId: update.$set['defaults.profileId'] } };
    });
    const http = { get: jest.fn(async () => ({ status: 404, data: {} })) };
    const { connection, callbackUrl } = await ps.connectProvider({
      organization: ORG, providerId: 'leegality', mode: 'sandbox',
      credentials: { authToken: 'LEEG-TOKEN-9876', privateSalt: 'salty', profileId: 'prof-1' }, http,
    });
    expect(saved.credentials.authToken).not.toBe('LEEG-TOKEN-9876');
    expect(saved.credentials.authToken).toMatch(/^[a-f0-9]{32}:[a-f0-9]{32}:/);
    expect(saved.credentials.profileId).toBeUndefined(); // not a secret: kept as a plain setting
    expect(saved['defaults.profileId']).toBe('prof-1');
    const shown = ps.presentConnection(connection, { callbackUrl });
    expect(shown.credentialHint).toBe('9876');
    expect(JSON.stringify(shown)).not.toMatch(/LEEG-TOKEN|salty/);
    expect(shown.hasUpdateCheck).toBe(true);
    expect(callbackUrl).toMatch(/\/api\/public\/esign\/callback\/[A-Za-z0-9_-]{43}$/);
  });
});

describe('e-stamp details', () => {
  test('the value is exactly what the company entered; nothing is worked out', () => {
    expect(ps.readStampInput({ wanted: true, state: 'Maharashtra', value: '500', firstParty: 'Hubtown' }))
      .toMatchObject({ wanted: true, state: 'Maharashtra', value: 500, firstParty: 'Hubtown' });
    expect(ps.readStampInput(JSON.stringify({ wanted: true, state: 'Karnataka', value: 100.5 })).value).toBe(100.5);
    expect(() => ps.readStampInput({ wanted: true, value: 500 })).toThrow(/state/);
    expect(() => ps.readStampInput({ wanted: true, state: 'Maharashtra' })).toThrow(/stamp value/);
    expect(ps.readStampInput({ wanted: false })).toEqual({ wanted: false });
    expect(ps.readStampInput(undefined)).toEqual({ wanted: false });
  });
});
