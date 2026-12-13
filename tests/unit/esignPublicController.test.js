// tests/unit/esignPublicController.test.js
// The public signing endpoints answer in plain words with the right status,
// never cache, and pass only the expected fields to the service.
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

class SignError extends Error {
  constructor(message, status = 400, code = '') { super(message); this.status = status; this.code = code; }
}
const mockSign = jest.fn();
const mockOpen = jest.fn();
jest.unstable_mockModule('../../services/esign/esignService.js', () => ({
  SignError,
  openLink: mockOpen,
  documentForSigner: jest.fn(),
  sendCode: jest.fn(),
  signDocument: mockSign,
  declineDocument: jest.fn(),
  signedCopyForSigner: jest.fn(),
  verifyFile: jest.fn(async () => ({ result: 'no_match' })),
}));
jest.unstable_mockModule('../../services/esign/esignProviderService.js', () => ({ handleCallback: jest.fn() }));

const ctrl = await import('../../controllers/esignPublicController.js');

const res = () => {
  const r = { statusCode: 200, headers: {} };
  r.status = jest.fn((c) => { r.statusCode = c; return r; });
  r.json = jest.fn((b) => { r.body = b; return r; });
  r.set = jest.fn((h) => { Object.assign(r.headers, h); return r; });
  return r;
};
const run = (fn, req, r) => fn(req, r, (err) => { if (err) throw err; });

beforeEach(() => { mockSign.mockReset(); mockOpen.mockReset(); });

describe('public signing endpoints', () => {
  test('an unknown link gets 404 with a plain message and no caching', async () => {
    mockOpen.mockRejectedValue(new SignError('This link is not valid. Please check the link, or ask the sender for a new one.', 404, 'not_found'));
    const r = res();
    await run(ctrl.getSigningPage, { params: { token: 'x' } }, r);
    expect(r.statusCode).toBe(404);
    expect(r.body).toEqual({ success: false, message: expect.stringMatching(/not valid/), code: 'not_found' });
    expect(r.headers['Cache-Control']).toBe('no-store');
  });

  test('a locked link answers 423', async () => {
    mockSign.mockRejectedValue(new SignError('locked', 423, 'locked'));
    const r = res();
    await run(ctrl.submitSignature, { params: { token: 't' }, body: { typedName: 'A B', agree: true, code: '123456' } }, r);
    expect(r.statusCode).toBe(423);
    expect(r.body.code).toBe('locked');
  });

  test('only the expected fields reach the signing step', async () => {
    mockSign.mockResolvedValue({ ok: 1 });
    const r = res();
    await run(ctrl.submitSignature, {
      params: { token: 't' },
      body: { typedName: 'Ravi', agree: 'true', code: 123456, signatureImage: 42, status: 'signed', $where: 'x' },
    }, r);
    expect(mockSign.mock.calls[0][2]).toEqual({ typedName: 'Ravi', agree: true, code: '123456', signatureImage: null });
    expect(r.body).toMatchObject({ success: true, data: { ok: 1 } });
  });

  test('checking a file needs a PDF', async () => {
    const r = res();
    await run(ctrl.verifySignedFile, { file: { buffer: Buffer.from('hello') } }, r);
    expect(r.statusCode).toBe(400);
    const r2 = res();
    await run(ctrl.verifySignedFile, { file: { buffer: Buffer.from('%PDF-1.7 x') } }, r2);
    expect(r2.body).toEqual({ success: true, data: { result: 'no_match' } });
  });
});
