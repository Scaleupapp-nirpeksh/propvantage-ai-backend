// tests/unit/whatsappShareLink.test.js
// Public document links: random addresses, expiry / switch-off, link-preview
// fetches not counted, and the public page showing one document and nothing else.
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

process.env.ENCRYPTION_KEY = 'a'.repeat(64);

const mockLinkFindOne = jest.fn();
const mockLinkFindOneAndUpdate = jest.fn();
const mockLinkUpdateOne = jest.fn(async () => ({ matchedCount: 1 }));
const mockLinkCreate = jest.fn(async (doc) => ({ _id: 'link1', ...doc }));
jest.unstable_mockModule('../../models/shareLinkModel.js', () => ({
  default: {
    findOne: mockLinkFindOne,
    findOneAndUpdate: mockLinkFindOneAndUpdate,
    updateOne: mockLinkUpdateOne,
    create: mockLinkCreate,
  },
  SHARE_LINK_KINDS: ['cost_sheet', 'payment_schedule', 'receipt', 'invoice', 'brochure'],
}));
const mockInteractionCreate = jest.fn(async () => ({ _id: 'int1' }));
const mockInteractionUpdate = jest.fn(async () => ({ matchedCount: 1 }));
jest.unstable_mockModule('../../models/interactionModel.js', () => ({
  default: { create: mockInteractionCreate, updateOne: mockInteractionUpdate, deleteOne: jest.fn() },
}));
jest.unstable_mockModule('../../models/whatsappSettingsModel.js', () => ({
  default: { findOne: () => ({ lean: async () => ({ linkValidityDays: 10 }) }) },
  DEFAULT_LINK_VALIDITY_DAYS: 30,
}));
jest.unstable_mockModule('../../models/organizationModel.js', () => ({
  default: { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Skyline <Developers>' }) }) }) },
}));
const mockRender = jest.fn();
jest.unstable_mockModule('../../services/whatsapp/documents.js', () => ({
  renderDocument: mockRender,
}));
jest.unstable_mockModule('../../services/s3Service.js', () => ({
  getPresignedDownloadUrl: jest.fn(async () => 'https://s3.example/file?sig=1'),
}));
jest.unstable_mockModule('../../models/fileModel.js', () => ({
  default: { findOne: jest.fn() },
}));

const links = await import('../../services/whatsapp/shareLinks.js');
const { encrypt } = await import('../../utils/encryption.js');
const { documentPage, problemPage, escapeHtml } = await import('../../services/whatsapp/publicPage.js');
const { viewSharedDocument, getSharedDocumentFile } = await import('../../controllers/publicDocController.js');

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const WHATSAPP_PREVIEW = 'WhatsApp/2.24.10.78 A';

const makeRes = () => {
  const res = { statusCode: 200, headers: {} };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.set = jest.fn((k, v) => { if (typeof k === 'object') Object.assign(res.headers, k); else res.headers[k] = v; return res; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  res.end = jest.fn((b) => { res.body = b; return res; });
  res.redirect = jest.fn((code, url) => { res.statusCode = code; res.location = url; return res; });
  return res;
};
const makeReq = (token, ua = IPHONE, query = {}) => ({
  params: { token }, query, method: 'GET', get: (h) => (h.toLowerCase() === 'user-agent' ? ua : undefined),
});
const run = async (handler, req, res) => handler(req, res, (err) => { if (err) throw err; });

const goodToken = links.newToken();
const makeLink = (over = {}) => ({
  _id: 'link1',
  organization: 'org1',
  kind: 'cost_sheet',
  sale: 'sale1',
  lead: 'lead1',
  label: 'Cost sheet – Unit A-1203, Skyline Heights',
  active: true,
  expiresAt: new Date(Date.now() + 86400000),
  tokenEnc: encrypt(goodToken),
  tokenEnd: goodToken.slice(-4),
  openCount: 0,
  createdBy: 'u1',
  ...over,
});

beforeEach(() => jest.clearAllMocks());

describe('link addresses', () => {
  test('32 random bytes, 43 characters, different each time', () => {
    const a = links.newToken();
    const b = links.newToken();
    expect(a).toMatch(links.TOKEN_PATTERN);
    expect(a).not.toBe(b);
    expect(Buffer.from(a, 'base64url')).toHaveLength(32);
  });

  test('only a hash is used to look a link up', async () => {
    mockLinkFindOne.mockResolvedValueOnce(null);
    await links.findByToken(goodToken);
    expect(mockLinkFindOne).toHaveBeenCalledWith({ tokenHash: links.hashToken(goodToken) });
    expect(links.hashToken(goodToken)).not.toContain(goodToken);
  });

  test('badly formed addresses never reach the database', async () => {
    expect(await links.findByToken('short')).toBeNull();
    expect(await links.findByToken("x' OR 1=1")).toBeNull();
    expect(mockLinkFindOne).not.toHaveBeenCalled();
  });

  test('the address in the message carries nothing but the random part', () => {
    const url = links.shareUrl(goodToken);
    expect(url).toBe(`https://api.prop-vantage.com/api/public/doc/${goodToken}`);
  });

  test('a new link uses the company’s days and stores the address encrypted', async () => {
    mockLinkFindOne.mockReturnValueOnce({ sort: async () => null });
    const before = Date.now();
    const link = await links.getOrCreateLink({ organization: 'org1', kind: 'receipt', refs: { transaction: 't1', lead: 'l1' }, userId: 'u1' });
    expect(link.tokenEnc).not.toMatch(links.TOKEN_PATTERN);
    expect(new Date(link.expiresAt).getTime() - before).toBeGreaterThanOrEqual(10 * 86400000 - 1000);
    expect(link.transaction).toBe('t1');
    expect(links.linkView(link).url).toMatch(/\/api\/public\/doc\/[A-Za-z0-9_-]{43}$/);
  });

  test('renewing gives a new address and the old one stops matching', async () => {
    const link = makeLink({ save: jest.fn(async () => {}) });
    const oldHash = links.hashToken(goodToken);
    link.tokenHash = oldHash;
    await links.renew(link);
    expect(link.tokenHash).not.toBe(oldHash);
    expect(link.active).toBe(true);
    expect(link.save).toHaveBeenCalled();
  });
});

describe('who counts as opening the link', () => {
  test.each([
    [WHATSAPP_PREVIEW, true],
    ['facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)', true],
    ['TelegramBot (like TwitterBot)', true],
    ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', true],
    ['', true],
    [IPHONE, false],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36', false],
  ])('%s → preview %s', (ua, bot) => {
    expect(links.isPreviewBot(ua)).toBe(bot);
  });

  test('state: switched off, expired, fine', () => {
    expect(links.linkState(makeLink({ active: false })).reason).toBe('switched_off');
    expect(links.linkState(makeLink({ expiresAt: new Date(Date.now() - 1000) })).reason).toBe('expired');
    expect(links.linkState(makeLink()).ok).toBe(true);
  });

  test('share-link addresses are never repeated on timelines', () => {
    const text = `Cost sheet: ${links.shareUrl(goodToken)}\nThanks`;
    expect(links.hideShareLinks(text)).toBe('Cost sheet: [document link]\nThanks');
    expect(links.hideShareLinks('https://maps.google.com/x')).toBe('https://maps.google.com/x');
  });

  test('timeline wording', () => {
    expect(links.openedSummary('cost_sheet', 1)).toBe('Opened the cost sheet link once');
    expect(links.openedSummary('cost_sheet', 2)).toBe('Opened the cost sheet link, 2 times');
    expect(links.openedSummary('receipt', 0)).toBe('The payment receipt link has not been opened yet');
  });
});

describe('public page', () => {
  test('escapes everything and shows only the document', () => {
    const { status, html } = documentPage({ orgName: 'A&B <Homes>', label: '<script>x</script>', token: goodToken, expiresAt: new Date('2027-01-12T10:00:00Z') });
    expect(status).toBe(200);
    expect(html).toContain('A&amp;B &lt;Homes&gt;');
    expect(html).not.toContain('<script>x');
    expect(html).toContain(`/api/public/doc/${goodToken}/file`);
    expect(html).toContain('12 January 2027');
    expect(html).toContain('noindex');
    expect(html).not.toMatch(/<script/i);
    expect(escapeHtml(`"'`)).toBe('&quot;&#39;');
  });

  test('problem pages are plain and do not reveal whether a link existed', () => {
    expect(problemPage('unknown').status).toBe(404);
    expect(problemPage('expired', 'Skyline').status).toBe(410);
    expect(problemPage('switched_off', 'Skyline').html).toContain('no longer available');
    expect(problemPage('busy').status).toBe(429);
  });

  test('unknown address → "not valid" page', async () => {
    mockLinkFindOne.mockResolvedValueOnce(null);
    const res = makeRes();
    await run(viewSharedDocument, makeReq(goodToken), res);
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('This link is not valid');
  });

  test('expired link → plain page, and the try is recorded on the link', async () => {
    mockLinkFindOne.mockResolvedValueOnce(makeLink({ expiresAt: new Date(Date.now() - 1000) }));
    mockLinkFindOneAndUpdate.mockResolvedValueOnce({});
    const res = makeRes();
    await run(viewSharedDocument, makeReq(goodToken), res);
    expect(res.statusCode).toBe(410);
    expect(res.body).toContain('This link has expired');
    const update = mockLinkFindOneAndUpdate.mock.calls[0][1];
    expect(update.$inc).toEqual({ refusedCount: 1 });
  });

  test('a person opening the page is counted and noted on the lead timeline', async () => {
    mockLinkFindOne.mockResolvedValueOnce(makeLink());
    mockLinkFindOneAndUpdate.mockResolvedValueOnce(makeLink({ openCount: 2, lastOpenedAt: new Date(), timelineInteraction: 'int9' }));
    const res = makeRes();
    await run(viewSharedDocument, makeReq(goodToken), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Cost sheet – Unit A-1203, Skyline Heights');
    expect(mockLinkFindOneAndUpdate.mock.calls[0][1].$inc).toEqual({ openCount: 1 });
    expect(mockInteractionUpdate).toHaveBeenCalledWith(
      { _id: 'int9' },
      { $set: expect.objectContaining({ content: 'Opened the cost sheet link, 2 times' }) }
    );
  });

  test('the first open adds one line to the lead timeline', async () => {
    mockLinkFindOne.mockResolvedValueOnce(makeLink());
    mockLinkFindOneAndUpdate.mockResolvedValueOnce(makeLink({ openCount: 1, lastOpenedAt: new Date(), timelineInteraction: null }));
    await run(viewSharedDocument, makeReq(goodToken), makeRes());
    expect(mockInteractionCreate).toHaveBeenCalledWith(expect.objectContaining({
      lead: 'lead1', type: 'WhatsApp', direction: 'Inbound', content: 'Opened the cost sheet link once',
    }));
  });

  test("WhatsApp's link preview is not counted", async () => {
    mockLinkFindOne.mockResolvedValueOnce(makeLink());
    const res = makeRes();
    await run(viewSharedDocument, makeReq(goodToken, WHATSAPP_PREVIEW), res);
    expect(res.statusCode).toBe(200);
    expect(mockLinkFindOneAndUpdate).not.toHaveBeenCalled();
  });

  test('the file is the one document, inline or as a download', async () => {
    mockLinkFindOne.mockResolvedValue(makeLink());
    mockLinkFindOneAndUpdate.mockResolvedValue(makeLink({ openCount: 0 }));
    mockRender.mockResolvedValue({ buffer: Buffer.from('%PDF-1.4'), fileName: 'Cost-Sheet-SAL-1.pdf' });
    const res = makeRes();
    await run(getSharedDocumentFile, makeReq(goodToken, IPHONE, { download: '1' }), res);
    expect(mockRender).toHaveBeenCalledWith('org1', 'cost_sheet', 'sale1');
    expect(res.headers['Content-Type']).toBe('application/pdf');
    expect(res.headers['Content-Disposition']).toBe('attachment; filename="Cost-Sheet-SAL-1.pdf"');
    expect(mockLinkFindOneAndUpdate.mock.calls[0][1].$inc).toEqual({ downloadCount: 1 });
    mockLinkFindOne.mockReset();
    mockLinkFindOneAndUpdate.mockReset();
  });

  test('a document that can no longer be made (e.g. bounced payment) shows a plain page', async () => {
    mockLinkFindOne.mockResolvedValueOnce(makeLink({ kind: 'receipt', transaction: 't1' }));
    const err = new Error('A receipt cannot be given for a bounced payment.');
    err.statusCode = 400;
    mockRender.mockRejectedValueOnce(err);
    const res = makeRes();
    await run(getSharedDocumentFile, makeReq(goodToken), res);
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain('not available');
  });
});
