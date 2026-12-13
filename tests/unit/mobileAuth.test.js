// tests/unit/mobileAuth.test.js
// Sign-in that keeps a phone signed in. No database: the models are mocked.
//   - the website's login answer is unchanged; a phone app also gets the
//     refresh token (header X-Client-Platform: ios | android)
//   - POST /api/auth/mobile/refresh uses the SAME rotation as the cookie refresh
//   - POST /api/auth/mobile/logout revokes the token and always answers 200
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-secret';

const userFindOne = jest.fn();
const userFindById = jest.fn();
const orgFindById = jest.fn();
const tokenFindOne = jest.fn();
const tokenCreate = jest.fn();
const tokenUpdateMany = jest.fn();
const logAuditEvent = jest.fn();

jest.unstable_mockModule('../../models/userModel.js', () => ({
  default: { findOne: userFindOne, findById: userFindById },
}));
jest.unstable_mockModule('../../models/organizationModel.js', () => ({
  default: { findById: orgFindById, findOne: jest.fn() },
}));
jest.unstable_mockModule('../../models/refreshTokenModel.js', () => ({
  default: { findOne: tokenFindOne, create: tokenCreate, updateMany: tokenUpdateMany },
}));
jest.unstable_mockModule('../../utils/auditLogger.js', () => ({ logAuditEvent }));
// Pulled in by the register handler only; not under test here.
jest.unstable_mockModule('../../data/defaultRoles.js', () => ({ seedDefaultRoles: jest.fn() }));
jest.unstable_mockModule('../../data/defaultChannelPartnerRoles.js', () => ({ seedChannelPartnerRoles: jest.fn() }));
jest.unstable_mockModule('../../services/externalDeveloperService.js', () => ({ claimExternalDeveloper: jest.fn() }));

const { loginUser } = await import('../../controllers/authController.js');
const {
  refreshTokenHandler,
  mobileRefreshHandler,
  mobileLogoutHandler,
  logoutUser,
  rotateRefreshToken,
} = await import('../../controllers/tokenController.js');
const { mobilePlatform, mobileTokenFields, authUserView } = await import('../../utils/mobileAuth.js');
const { DEACTIVATED_MESSAGE } = await import('../../utils/accountStatus.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const ROLE = {
  _id: 'role1', name: 'Sales Executive', slug: 'sales-executive', level: 5,
  permissions: ['leads:view'], isOwnerRole: false,
};
const ORG = { _id: 'org1', name: 'Skyline Developers', type: 'builder' };

const makeUser = (extra = {}) => ({
  _id: 'user1', firstName: 'Rohan', lastName: 'Mehta', email: 'rohan@example.com',
  role: 'Sales Executive', roleRef: ROLE, organization: 'org1', isActive: true, isLocked: false,
  matchPassword: jest.fn().mockResolvedValue(true),
  save: jest.fn().mockResolvedValue(undefined),
  ...extra,
});

const makeReq = ({ headers = {}, body = {}, cookies = {} } = {}) => {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { body, cookies, headers: lower, ip: '127.0.0.1', get: (name) => lower[String(name).toLowerCase()] };
};

const run = async (handler, reqInit) => {
  const req = makeReq(reqInit);
  const res = {
    statusCode: 200,
    cookies: {},
    cleared: [],
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    cookie(name, value) { this.cookies[name] = value; return this; },
    clearCookie(name) { this.cleared.push(name); return this; },
  };
  let error = null;
  await handler(req, res, (err) => { error = err || null; });
  return { req, res, error };
};

// A stored refresh token the way the model returns it.
const storedToken = (extra = {}) => ({
  token: 'old-token', user: 'user1', organization: 'org1', family: 'family-1',
  isRevoked: false, expiresAt: new Date(Date.now() + 60_000),
  save: jest.fn().mockResolvedValue(undefined),
  ...extra,
});

const ownerLookup = (value) => ({ select: () => ({ lean: () => Promise.resolve(value), populate: () => Promise.resolve(value) }) });

beforeEach(() => {
  [userFindOne, userFindById, orgFindById, tokenFindOne, tokenCreate, tokenUpdateMany, logAuditEvent]
    .forEach((m) => m.mockReset());
  tokenCreate.mockResolvedValue({});
  tokenUpdateMany.mockResolvedValue({ modifiedCount: 1 });
  orgFindById.mockReturnValue({ select: () => Promise.resolve(ORG) });
  userFindById.mockReturnValue(ownerLookup(makeUser()));
});

// ─── Small helpers ────────────────────────────────────────────────────────────
describe('mobile sign-in helpers', () => {
  test('only ios and android count as a phone app', () => {
    expect(mobilePlatform(makeReq({ headers: { 'X-Client-Platform': 'ios' } }))).toBe('ios');
    expect(mobilePlatform(makeReq({ headers: { 'X-Client-Platform': ' Android ' } }))).toBe('android');
    expect(mobilePlatform(makeReq({ headers: { 'X-Client-Platform': 'web' } }))).toBeNull();
    expect(mobilePlatform(makeReq())).toBeNull();
    expect(mobilePlatform(undefined)).toBeNull();
  });

  test('the refresh token is handed over only to a phone app', () => {
    const expires = new Date('2026-12-20T10:00:00.000Z');
    expect(mobileTokenFields(makeReq(), 'secret', expires)).toEqual({});
    expect(mobileTokenFields(makeReq({ headers: { 'x-client-platform': 'ios' } }), 'secret', expires)).toEqual({
      refreshToken: 'secret',
      refreshTokenExpiresAt: '2026-12-20T10:00:00.000Z',
    });
  });

  test('the person is described the same way for login and refresh', () => {
    expect(authUserView(makeUser(), ORG)).toEqual({
      _id: 'user1', firstName: 'Rohan', lastName: 'Mehta', email: 'rohan@example.com',
      role: 'Sales Executive',
      roleRef: { ...ROLE },
      organization: { _id: 'org1', name: 'Skyline Developers', type: 'builder' },
    });
    expect(authUserView({ ...makeUser(), roleRef: null }, ORG).roleRef).toBeNull();
  });
});

// ─── Login ────────────────────────────────────────────────────────────────────
describe('POST /api/auth/login', () => {
  const WEBSITE_KEYS = ['_id', 'firstName', 'lastName', 'email', 'role', 'roleRef', 'organization', 'token'];

  beforeEach(() => {
    userFindOne.mockReturnValue({ select: () => ({ populate: () => Promise.resolve(makeUser()) }) });
  });

  test('the website gets exactly what it got before — no refresh token in the answer', async () => {
    const { res, error } = await run(loginUser, { body: { email: 'rohan@example.com', password: 'x' } });
    expect(error).toBeNull();
    expect(Object.keys(res.body)).toEqual(WEBSITE_KEYS);
    expect(res.body).not.toHaveProperty('refreshToken');
    expect(res.body).not.toHaveProperty('refreshTokenExpiresAt');
    expect(res.body.organization).toEqual({ _id: 'org1', name: 'Skyline Developers', type: 'builder' });
    expect(res.body.roleRef).toEqual(ROLE);
    // The cookie is still how the website keeps its refresh token.
    expect(res.cookies.refreshToken).toBe(tokenCreate.mock.calls[0][0].token);
  });

  test('an unknown platform value is treated as the website', async () => {
    const { res } = await run(loginUser, {
      headers: { 'X-Client-Platform': 'desktop' }, body: { email: 'rohan@example.com', password: 'x' },
    });
    expect(Object.keys(res.body)).toEqual(WEBSITE_KEYS);
  });

  test.each(['ios', 'android'])('a %s app also gets the raw refresh token and when it ends', async (platform) => {
    const { res, error } = await run(loginUser, {
      headers: { 'X-Client-Platform': platform }, body: { email: 'rohan@example.com', password: 'x' },
    });
    expect(error).toBeNull();
    expect(Object.keys(res.body)).toEqual([...WEBSITE_KEYS, 'refreshToken', 'refreshTokenExpiresAt']);
    const saved = tokenCreate.mock.calls[0][0];
    // Stored and returned as the same raw value — the way every lookup finds it.
    expect(res.body.refreshToken).toBe(saved.token);
    expect(res.body.refreshToken).toMatch(/^[a-f0-9]{80}$/);
    expect(res.body.refreshTokenExpiresAt).toBe(saved.expiresAt.toISOString());
  });
});

// ─── Refresh ──────────────────────────────────────────────────────────────────
describe('POST /api/auth/mobile/refresh', () => {
  const ios = { 'X-Client-Platform': 'ios' };

  test('needs the phone app header', async () => {
    const { res, error } = await run(mobileRefreshHandler, { body: { refreshToken: 'old-token' } });
    expect(res.statusCode).toBe(400);
    expect(error.message).toBe('This way of staying signed in is only for the phone app.');
    expect(tokenFindOne).not.toHaveBeenCalled();
  });

  test('rotates the token and returns the new pair with the person', async () => {
    const stored = storedToken();
    tokenFindOne.mockResolvedValue(stored);

    const { res, error } = await run(mobileRefreshHandler, { headers: ios, body: { refreshToken: 'old-token' } });

    expect(error).toBeNull();
    expect(tokenFindOne).toHaveBeenCalledWith({ token: 'old-token' });
    expect(Object.keys(res.body)).toEqual(['token', 'refreshToken', 'refreshTokenExpiresAt', 'user']);
    expect(typeof res.body.token).toBe('string');

    // Old token ended and points at its replacement; the new one stays in the family.
    const created = tokenCreate.mock.calls[0][0];
    expect(stored.isRevoked).toBe(true);
    expect(stored.replacedByToken).toBe(created.token);
    expect(stored.save).toHaveBeenCalled();
    expect(created).toMatchObject({ user: 'user1', organization: 'org1', family: 'family-1' });
    expect(res.body.refreshToken).toBe(created.token);
    expect(res.body.refreshToken).not.toBe('old-token');
    expect(res.body.refreshTokenExpiresAt).toBe(created.expiresAt.toISOString());

    // The same person fields login returns, so role changes reach the app.
    expect(res.body.user).toEqual(authUserView(makeUser(), ORG));

    // No cookie is involved on this path.
    expect(res.cookies).toEqual({});
    expect(res.cleared).toEqual([]);
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'TOKEN_REFRESHED' }));
  });

  test('a token that was already used ends every session in its family', async () => {
    tokenFindOne.mockResolvedValue(storedToken({ isRevoked: true }));

    const { res, error } = await run(mobileRefreshHandler, { headers: ios, body: { refreshToken: 'old-token' } });

    expect(res.statusCode).toBe(401);
    expect(error.message).toBe('Your sign-in has ended. Please sign in again.');
    expect(tokenUpdateMany).toHaveBeenCalledWith(
      { family: 'family-1' },
      expect.objectContaining({ isRevoked: true }),
    );
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'SUSPICIOUS_ACTIVITY', severity: 'critical' }));
    expect(tokenCreate).not.toHaveBeenCalled();
  });

  test.each([
    ['no token', undefined],
    ['a token that is not text', { $gt: '' }],
  ])('%s: 401 without touching the database', async (_label, value) => {
    const { res, error } = await run(mobileRefreshHandler, { headers: ios, body: { refreshToken: value } });
    expect(res.statusCode).toBe(401);
    expect(error.message).toBe('Your sign-in has ended. Please sign in again.');
    expect(tokenFindOne).not.toHaveBeenCalled();
  });

  test('unknown and expired tokens: 401 in plain words, nothing issued', async () => {
    tokenFindOne.mockResolvedValueOnce(null);
    const unknown = await run(mobileRefreshHandler, { headers: ios, body: { refreshToken: 'nope' } });
    tokenFindOne.mockResolvedValueOnce(storedToken({ expiresAt: new Date(Date.now() - 1000) }));
    const expired = await run(mobileRefreshHandler, { headers: ios, body: { refreshToken: 'old-token' } });

    for (const { res, error } of [unknown, expired]) {
      expect(res.statusCode).toBe(401);
      expect(error.message).toBe('Your sign-in has ended. Please sign in again.');
      expect(error.message).not.toMatch(/token|refresh|invalid|expired/i);
    }
    expect(tokenCreate).not.toHaveBeenCalled();
  });

  test('a deactivated account gets no new token and loses its sessions', async () => {
    tokenFindOne.mockResolvedValue(storedToken());
    userFindById.mockReturnValue(ownerLookup({ isActive: false }));

    const { res, error } = await run(mobileRefreshHandler, { headers: ios, body: { refreshToken: 'old-token' } });

    expect(res.statusCode).toBe(401);
    expect(error.message).toBe(DEACTIVATED_MESSAGE);
    expect(tokenUpdateMany).toHaveBeenCalledWith({ family: 'family-1' }, expect.objectContaining({ isRevoked: true }));
    expect(tokenCreate).not.toHaveBeenCalled();
  });
});

describe('the cookie refresh and the phone refresh share one rotation', () => {
  test('the website path still answers { token } and moves the cookie on', async () => {
    const stored = storedToken();
    tokenFindOne.mockResolvedValue(stored);

    const { res, error } = await run(refreshTokenHandler, { cookies: { refreshToken: 'old-token' } });

    expect(error).toBeNull();
    expect(Object.keys(res.body)).toEqual(['token']);
    const created = tokenCreate.mock.calls[0][0];
    expect(res.cookies.refreshToken).toBe(created.token);
    expect(stored.replacedByToken).toBe(created.token);
    expect(created.family).toBe('family-1');
  });

  test('the website path keeps its own messages and clears a cookie that did not work', async () => {
    const missing = await run(refreshTokenHandler, {});
    expect(missing.res.statusCode).toBe(401);
    expect(missing.error.message).toBe('No refresh token provided');
    expect(missing.res.cleared).toEqual([]);

    tokenFindOne.mockResolvedValueOnce(null);
    const invalid = await run(refreshTokenHandler, { cookies: { refreshToken: 'nope' } });
    expect(invalid.error.message).toBe('Invalid refresh token');
    expect(invalid.res.cleared).toEqual(['refreshToken']);

    tokenFindOne.mockResolvedValueOnce(storedToken({ isRevoked: true }));
    const reused = await run(refreshTokenHandler, { cookies: { refreshToken: 'old-token' } });
    expect(reused.error.message).toBe('Refresh token reuse detected. Please log in again.');
    expect(reused.res.cleared).toEqual(['refreshToken']);
    expect(tokenUpdateMany).toHaveBeenCalledWith({ family: 'family-1' }, expect.objectContaining({ isRevoked: true }));

    tokenFindOne.mockResolvedValueOnce(storedToken({ expiresAt: new Date(Date.now() - 1000) }));
    const expired = await run(refreshTokenHandler, { cookies: { refreshToken: 'old-token' } });
    expect(expired.error.message).toBe('Refresh token expired');
  });

  test('rotateRefreshToken reports why it refused instead of throwing', async () => {
    const req = makeReq();
    expect(await rotateRefreshToken(undefined, req)).toMatchObject({ ok: false, reason: 'missing' });
    tokenFindOne.mockResolvedValueOnce(null);
    expect(await rotateRefreshToken('x', req)).toMatchObject({ ok: false, reason: 'invalid' });
    tokenFindOne.mockResolvedValueOnce(storedToken({ isRevoked: true }));
    expect(await rotateRefreshToken('x', req)).toMatchObject({ ok: false, reason: 'reused' });
    tokenFindOne.mockResolvedValueOnce(storedToken());
    expect(await rotateRefreshToken('x', req)).toMatchObject({ ok: true, userId: 'user1', organization: 'org1' });
  });

  test('the rotation is written once, and both handlers call it', () => {
    const source = read('controllers/tokenController.js');
    expect(source.match(/replacedByToken = /g)).toHaveLength(1);
    expect(source.match(/await rotateRefreshToken\(/g)).toHaveLength(2);
    expect(source.match(/await revokeRefreshToken\(/g)).toHaveLength(2);
  });

  test('the phone routes use the refresh limiter and skip the Origin check, and say why', () => {
    const routes = read('routes/authRoutes.js');
    expect(routes).toContain("router.post('/mobile/refresh', refreshLimiter, mobileRefreshHandler);");
    expect(routes).toContain("router.post('/mobile/logout', mobileLogoutHandler);");
    // The website's cookie routes keep their Origin check.
    expect(routes).toContain("router.post('/refresh', refreshLimiter, verifyCsrfOrigin, refreshTokenHandler);");
    expect(routes).toContain("router.post('/logout', verifyCsrfOrigin, logoutUser);");
    expect(routes).toMatch(/no cookie here/);
    expect(read('controllers/tokenController.js')).toMatch(/No cookie is read or set here/);
  });
});

// ─── Logout ───────────────────────────────────────────────────────────────────
describe('POST /api/auth/mobile/logout', () => {
  test('revokes the token it is given', async () => {
    const stored = storedToken();
    tokenFindOne.mockResolvedValue(stored);

    const { res, error } = await run(mobileLogoutHandler, { body: { refreshToken: 'old-token' } });

    expect(error).toBeNull();
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ message: 'Signed out' });
    expect(tokenFindOne).toHaveBeenCalledWith({ token: 'old-token' });
    expect(stored.isRevoked).toBe(true);
    expect(stored.save).toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'LOGOUT' }));
  });

  test('always answers 200: no token, unknown token, already ended, or the database failing', async () => {
    const none = await run(mobileLogoutHandler, {});
    tokenFindOne.mockResolvedValueOnce(null);
    const unknown = await run(mobileLogoutHandler, { body: { refreshToken: 'nope' } });
    const ended = storedToken({ isRevoked: true });
    tokenFindOne.mockResolvedValueOnce(ended);
    const already = await run(mobileLogoutHandler, { body: { refreshToken: 'old-token' } });
    tokenFindOne.mockRejectedValueOnce(new Error('database is away'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const broken = await run(mobileLogoutHandler, { body: { refreshToken: 'old-token' } });
    spy.mockRestore();

    for (const { res, error } of [none, unknown, already, broken]) {
      expect(error).toBeNull();
      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ message: 'Signed out' });
    }
    expect(ended.save).not.toHaveBeenCalled();
  });

  test('the website logout uses the same revoke and still clears its cookie', async () => {
    const stored = storedToken();
    tokenFindOne.mockResolvedValue(stored);

    const { res } = await run(logoutUser, { cookies: { refreshToken: 'old-token' } });

    expect(stored.isRevoked).toBe(true);
    expect(res.cleared).toEqual(['refreshToken']);
    expect(res.body).toEqual({ message: 'Logged out successfully' });
  });
});
