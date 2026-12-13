// tests/unit/esignSigning.test.js
// The one-time-code signing flow end to end, with the database, file storage
// and email replaced by fakes: link checks, expiry, turn order, the 5-try
// lock, a complete audit record, and the final PDF with its certificate.
import { jest, describe, test, expect, beforeAll, beforeEach } from '@jest/globals';

process.env.ENCRYPTION_KEY = 'b'.repeat(64);

const stored = { original: null, final: null };
const mockPutPdf = jest.fn(async ({ buffer, folder }) => {
  if (folder === 'signed') stored.final = buffer;
  return { s3Key: `esign/${folder}/file.pdf`, url: 'https://bucket/file.pdf' };
});
const mockGetPdf = jest.fn(async () => stored.original);
const mockFileSignedCopy = jest.fn(async () => '64b000000000000000000099');
jest.unstable_mockModule('../../services/esign/esignStorage.js', () => ({
  putPdf: mockPutPdf, getPdf: mockGetPdf, fileSignedCopy: mockFileSignedCopy, default: {},
}));
const mockSendEmail = jest.fn(async () => ({ success: true }));
jest.unstable_mockModule('../../utils/emailService.js', () => ({ sendEmail: mockSendEmail, default: { sendEmail: mockSendEmail } }));
const mockNotify = jest.fn(async () => null);
jest.unstable_mockModule('../../services/notificationService.js', () => ({ createNotification: mockNotify }));

const { default: EsignRequest } = await import('../../models/esignRequestModel.js');
const { default: Organization } = await import('../../models/organizationModel.js');
const { default: User } = await import('../../models/userModel.js');
const { renderTemplatePdf } = await import('../../services/pdf/pdfService.js');
const { sha256, hashToken } = await import('../../services/esign/esignTokens.js');
const { missingEvidence } = await import('../../services/esign/esignEvidence.js');
const { pageCountOf } = await import('../../services/esign/esignPdf.js');
const svc = await import('../../services/esign/esignService.js');

const ORG = '64b000000000000000000001';
const USER = '64b000000000000000000002';

/** A query result usable both awaited directly and as .select().lean(). */
const q = (value, leanValue = value?.toObject ? value.toObject() : value) => {
  const p = Promise.resolve(value);
  p.select = () => p;
  p.lean = () => Promise.resolve(leanValue);
  return p;
};

const fakeReq = (ip = '49.36.10.20', ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1') => ({
  ip, get: (h) => (h === 'User-Agent' ? ua : undefined),
});

/** The last code emailed to an address (read from the email subject). */
const lastCodeTo = (email) => {
  const call = [...mockSendEmail.mock.calls].reverse().find(([m]) => m.to === email && /is your code/.test(m.subject));
  return call ? call[0].subject.slice(0, 6) : null;
};

let current;
const makeRequest = ({ order = 'sequential', expiresAt = new Date(Date.now() + 7 * 86400000), signers } = {}) => {
  const r = new EsignRequest({
    organization: ORG,
    reference: 'SIGN-TEST22',
    title: 'Cost sheet acceptance',
    documentKind: 'cost_sheet',
    linkedKind: 'sale',
    linkedId: '64b000000000000000000010',
    method: 'otp',
    signingOrder: order,
    expiresAt,
    status: 'in_progress',
    original: { s3Key: 'esign/originals/x.pdf', fileName: 'Cost-sheet.pdf', size: stored.original.length, sha256: sha256(stored.original), pageCount: 1, source: 'generated' },
    signers: (signers || [
      { name: 'Ravi Kumar', email: 'ravi@example.com', role: 'buyer', order: 1 },
      { name: 'Meera Kumar', email: 'meera@example.com', role: 'co_applicant', order: order === 'parallel' ? 1 : 2 },
    ]).map((s) => ({ ...s, status: 'waiting' })),
    events: [],
    createdBy: USER,
    createdByName: 'Asha Mehta',
  });
  const activated = svc.activateDue(r);
  jest.spyOn(r, 'save').mockImplementation(async () => r);
  current = r;
  const tokens = Object.fromEntries(activated.map(({ signer, token }) => [signer.email, token]));
  return { r, tokens };
};

beforeAll(async () => {
  stored.original = await renderTemplatePdf({ title: 'Cost sheet', sections: [{ label: 'Booking', fields: [['Unit', 'A-1203']] }] });
});

beforeEach(() => {
  jest.restoreAllMocks();
  mockSendEmail.mockClear();
  mockPutPdf.mockClear();
  mockNotify.mockClear();
  stored.final = null;
  jest.spyOn(EsignRequest, 'findOne').mockImplementation(() => q(current));
  jest.spyOn(EsignRequest, 'findById').mockImplementation(() => q(current));
  jest.spyOn(EsignRequest, 'findOneAndUpdate').mockImplementation(async () => current);
  jest.spyOn(EsignRequest, 'updateOne').mockImplementation(async () => ({ modifiedCount: 1 }));
  jest.spyOn(Organization, 'findById').mockImplementation(() => q({ name: 'Hubtown' }));
  jest.spyOn(User, 'findById').mockImplementation(() => q({ firstName: 'Asha', email: 'asha@hubtown.example' }));
});

const signerFlow = async (token, email, name, { req = fakeReq() } = {}) => {
  await svc.openLink(token, req);
  await svc.documentForSigner(token, req);
  await svc.sendCode(token, req);
  const code = lastCodeTo(email);
  return svc.signDocument(token, req, { typedName: name, agree: true, code });
};

describe('private links', () => {
  test('a malformed link is refused without touching the database', async () => {
    await expect(svc.openLink('not-a-token', fakeReq())).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(EsignRequest.findOne).not.toHaveBeenCalled();
  });

  test('an unknown link gets the same answer as a malformed one', async () => {
    makeRequest();
    EsignRequest.findOne.mockImplementation(() => q(null));
    await expect(svc.openLink('A'.repeat(43), fakeReq())).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });

  test('an expired request closes every open link', async () => {
    const { r, tokens } = makeRequest({ expiresAt: new Date(Date.now() - 1000) });
    const view = await svc.openLink(tokens['ravi@example.com'], fakeReq());
    expect(view.canSign).toBe(false);
    expect(view.blocked.code).toBe('expired');
    expect(r.status).toBe('expired');
    expect(r.signers.every((s) => s.status === 'expired')).toBe(true);
    await expect(svc.sendCode(tokens['ravi@example.com'], fakeReq())).rejects.toMatchObject({ code: 'expired' });
  });

  test('in order: the second signer has no link until the first has signed', () => {
    const { r, tokens } = makeRequest();
    expect(Object.keys(tokens)).toEqual(['ravi@example.com']);
    expect(r.signers[1].status).toBe('waiting');
    expect(r.signers[1].tokenHash).toBeUndefined();
  });

  test('all at once: everyone gets a link straight away', () => {
    const { tokens } = makeRequest({ order: 'parallel' });
    expect(Object.keys(tokens).sort()).toEqual(['meera@example.com', 'ravi@example.com']);
  });

  test('the public page shows masked contact details only', async () => {
    const { tokens } = makeRequest();
    const view = await svc.openLink(tokens['ravi@example.com'], fakeReq());
    expect(view.signer.email).toBe('ra***@example.com');
    expect(JSON.stringify(view)).not.toContain('ravi@example.com');
    expect(JSON.stringify(view)).not.toMatch(/tokenHash|codeHash|salt/);
    expect(view.canSign).toBe(true);
  });
});

describe('signing with a code', () => {
  test('the document must be opened before signing', async () => {
    const { tokens } = makeRequest();
    const t = tokens['ravi@example.com'];
    await svc.sendCode(t, fakeReq());
    await expect(svc.signDocument(t, fakeReq(), { typedName: 'Ravi Kumar', agree: true, code: lastCodeTo('ravi@example.com') }))
      .rejects.toMatchObject({ code: 'not_viewed' });
  });

  test('"I agree" and a typed name are required', async () => {
    const { tokens } = makeRequest();
    const t = tokens['ravi@example.com'];
    await svc.documentForSigner(t, fakeReq());
    await expect(svc.signDocument(t, fakeReq(), { typedName: 'Ravi Kumar', agree: false, code: '123456' })).rejects.toMatchObject({ code: 'consent_missing' });
    await expect(svc.signDocument(t, fakeReq(), { typedName: ' ', agree: true, code: '123456' })).rejects.toMatchObject({ code: 'name_missing' });
  });

  test('5 wrong codes lock the link; then even the right code is refused', async () => {
    const { r, tokens } = makeRequest();
    const t = tokens['ravi@example.com'];
    await svc.documentForSigner(t, fakeReq());
    await svc.sendCode(t, fakeReq());
    const right = lastCodeTo('ravi@example.com');
    const wrong = right === '000000' ? '111111' : '000000';
    for (let left = 4; left >= 1; left--) {
      await expect(svc.signDocument(t, fakeReq(), { typedName: 'Ravi Kumar', agree: true, code: wrong }))
        .rejects.toMatchObject({ code: 'code_wrong', message: expect.stringContaining(`${left} ${left === 1 ? 'try' : 'tries'} left`) });
    }
    await expect(svc.signDocument(t, fakeReq(), { typedName: 'Ravi Kumar', agree: true, code: wrong })).rejects.toMatchObject({ status: 423, code: 'locked' });
    await expect(svc.signDocument(t, fakeReq(), { typedName: 'Ravi Kumar', agree: true, code: right })).rejects.toMatchObject({ status: 423, code: 'locked' });
    await expect(svc.sendCode(t, fakeReq())).rejects.toMatchObject({ code: 'locked' });
    expect(r.signers[0].status).not.toBe('signed');
    expect(r.events.map((e) => e.type)).toContain('locked');
  });

  test('a fresh link from the sender clears the lock, and the old link stops working', async () => {
    const { r, tokens } = makeRequest();
    const old = tokens['ravi@example.com'];
    r.signers[0].otp = { failedAttempts: 5, lockedAt: new Date() };
    const { token } = await svc.renewLink(r, { _id: USER }, r.signers[0]._id, { send: false });
    expect(token).not.toBe(old);
    expect(r.signers[0].tokenHash).toBe(hashToken(token));
    expect(r.signers[0].otp.lockedAt).toBeNull();
    await expect(svc.openLink(old, fakeReq())).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.openLink(token, fakeReq())).resolves.toMatchObject({ canSign: true });
  });

  test('a changed stored document cannot be signed', async () => {
    const { r, tokens } = makeRequest();
    const t = tokens['ravi@example.com'];
    await svc.documentForSigner(t, fakeReq());
    await svc.sendCode(t, fakeReq());
    mockGetPdf.mockImplementationOnce(async () => Buffer.concat([stored.original, Buffer.from('tampered')]));
    await expect(svc.signDocument(t, fakeReq(), { typedName: 'Ravi Kumar', agree: true, code: lastCodeTo('ravi@example.com') }))
      .rejects.toMatchObject({ code: 'document_changed' });
    expect(r.status).toBe('failed');
  });
});

describe('a complete signing', () => {
  test('records a full audit trail, sends the next link, and builds the signed copy with a certificate', async () => {
    const { r, tokens } = makeRequest();

    const first = await signerFlow(tokens['ravi@example.com'], 'ravi@example.com', 'Ravi Kumar', { req: fakeReq('49.36.10.20') });
    expect(first.signer.status).toBe('signed');
    const ravi = r.signers[0];
    expect(missingEvidence(ravi.evidence.toObject ? ravi.evidence.toObject() : ravi.evidence)).toEqual([]);
    expect(ravi.evidence).toMatchObject({
      typedName: 'Ravi Kumar', email: 'ravi@example.com', method: 'email_code', codeVerified: true,
      ipAddress: '49.36.10.20', device: 'iPhone · Safari', documentHashBefore: sha256(stored.original),
    });
    expect(ravi.evidence.signedAtIST).toMatch(/IST$/);

    // The second signer's turn: they now have a live link, emailed to them.
    const meera = r.signers[1];
    expect(meera.status).toBe('sent');
    await new Promise((res) => setImmediate(res));
    const invite = mockSendEmail.mock.calls.find(([m]) => m.to === 'meera@example.com' && /Please sign/.test(m.subject));
    expect(invite).toBeTruthy();
    const link = invite[0].text.match(/\/sign\/([A-Za-z0-9_-]{43})/)[1];
    expect(hashToken(link)).toBe(meera.tokenHash);

    await signerFlow(link, 'meera@example.com', 'Meera Kumar', { req: fakeReq('49.36.10.21', 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0 Mobile Safari/537.36') });

    // Everyone signed → finished.
    expect(r.status).toBe('completed');
    expect(stored.final).toBeTruthy();
    expect(await pageCountOf(stored.final)).toBe(2); // 1 original page + certificate
    const after = sha256(stored.final);
    expect(r.signed.sha256).toBe(after);
    for (const s of r.signers) {
      const e = s.evidence.toObject ? s.evidence.toObject() : s.evidence;
      expect(missingEvidence(e, { includeAfter: true })).toEqual([]);
      expect(e.documentHashAfter).toBe(after);
    }
    expect(mockFileSignedCopy).toHaveBeenCalled();
    expect(mockNotify.mock.calls.map(([n]) => n.type)).toEqual(expect.arrayContaining(['esign_signed', 'esign_completed']));
  });

  test('a signer can decline with a reason, which closes the request', async () => {
    const { r, tokens } = makeRequest();
    const t = tokens['ravi@example.com'];
    await expect(svc.declineDocument(t, fakeReq(), { reason: '' })).rejects.toMatchObject({ code: 'reason_missing' });
    const view = await svc.declineDocument(t, fakeReq(), { reason: 'Price is different from what was agreed' });
    expect(view.blocked.code).toBe('declined');
    expect(r.status).toBe('declined');
    expect(r.signers[0].declineReason).toBe('Price is different from what was agreed');
    expect(mockNotify.mock.calls[0][0].type).toBe('esign_declined');
  });

  test('the sender can withdraw; live links stop working', async () => {
    const { r, tokens } = makeRequest();
    await svc.cancel(r, { _id: USER }, 'Wrong unit');
    const view = await svc.openLink(tokens['ravi@example.com'], fakeReq());
    expect(view.blocked.code).toBe('cancelled');
    await expect(svc.sendCode(tokens['ravi@example.com'], fakeReq())).rejects.toMatchObject({ code: 'cancelled' });
  });
});

describe('checking a file', () => {
  test('a genuine signed copy matches by fingerprint; anything else does not', async () => {
    const signedBytes = Buffer.from('%PDF-1.7 signed copy bytes');
    const doc = {
      reference: 'SIGN-TEST22', title: 'Cost sheet acceptance', organization: ORG, completedAt: new Date('2026-12-02T06:00:00Z'),
      signers: [{ name: 'Ravi Kumar', signedAt: new Date('2026-12-02T05:59:00Z'), evidence: { method: 'email_code' } }],
    };
    EsignRequest.findOne.mockImplementation((filter) => q(filter['signed.sha256'] === sha256(signedBytes) ? doc : null));
    const good = await svc.verifyFile(signedBytes);
    expect(good.result).toBe('genuine');
    expect(good.document.signers[0]).toMatchObject({ name: 'Ravi Kumar', method: 'Email one-time code' });
    expect(JSON.stringify(good)).not.toMatch(/@|ipAddress/);

    const changed = await svc.verifyFile(Buffer.concat([signedBytes, Buffer.from(' ')]));
    expect(changed.result).toBe('no_match');
  });
});
