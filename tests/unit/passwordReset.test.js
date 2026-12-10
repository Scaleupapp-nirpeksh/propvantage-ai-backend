// tests/unit/passwordReset.test.js
// Forgot/reset password controller. Security-critical: no account enumeration,
// only the token hash is stored, tokens are single-use and expire, and a reset
// signs out every session. ESM mocking pattern; no database.
import { jest } from '@jest/globals';
import crypto from 'crypto';

const findOne = jest.fn();
const findById = jest.fn();
const updateOne = jest.fn();
const refreshUpdateMany = jest.fn();
const sendEmail = jest.fn();
const logAuditEvent = jest.fn();

jest.unstable_mockModule('../../models/userModel.js', () => ({ default: { findOne, findById, updateOne } }));
jest.unstable_mockModule('../../models/refreshTokenModel.js', () => ({ default: { updateMany: refreshUpdateMany } }));
jest.unstable_mockModule('../../utils/emailService.js', () => ({ sendEmail }));
jest.unstable_mockModule('../../utils/auditLogger.js', () => ({ logAuditEvent }));

const { forgotPassword, resetPassword, changePassword, RESET_TOKEN_TTL_MINUTES } = await import(
  '../../controllers/passwordResetController.js'
);
const bcrypt = (await import('bcryptjs')).default;

const selectable = (value) => ({ select: () => Promise.resolve(value) });

const run = async (handler, body, user) => {
  const req = { body, user, get: () => 'jest', ip: '127.0.0.1', headers: {} };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  let error = null;
  await handler(req, res, (err) => { error = err || null; });
  return { res, error };
};

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

beforeEach(() => {
  [findOne, findById, updateOne, refreshUpdateMany, sendEmail, logAuditEvent].forEach((m) => m.mockReset());
  updateOne.mockResolvedValue({ modifiedCount: 1 });
  refreshUpdateMany.mockResolvedValue({ modifiedCount: 2 });
  sendEmail.mockResolvedValue({ success: true });
  process.env.FRONTEND_URL = 'https://app.example.com/';
});

describe('forgotPassword', () => {
  const activeUser = { _id: 'u1', email: 'a@example.com', firstName: 'Asha', organization: 'o1', isActive: true, invitationStatus: 'accepted' };

  it('answers generically and sends nothing for an unknown email', async () => {
    findOne.mockReturnValue(selectable(null));
    const { res, error } = await run(forgotPassword, { email: 'nobody@example.com' });
    expect(error).toBeNull();
    expect(res.body.success).toBe(true);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('gives the identical response for a known and an unknown email', async () => {
    findOne.mockReturnValue(selectable(null));
    const unknown = await run(forgotPassword, { email: 'nobody@example.com' });
    findOne.mockReturnValue(selectable(activeUser));
    const known = await run(forgotPassword, { email: activeUser.email });
    expect(known.res.body).toEqual(unknown.res.body);
    expect(known.res.statusCode).toBe(unknown.res.statusCode);
  });

  it('does not issue a token for a deactivated or not-yet-activated account', async () => {
    findOne.mockReturnValue(selectable({ ...activeUser, isActive: false }));
    await run(forgotPassword, { email: activeUser.email });
    findOne.mockReturnValue(selectable({ ...activeUser, invitationStatus: 'pending' }));
    await run(forgotPassword, { email: activeUser.email });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('stores only the hash and emails a link carrying the raw token', async () => {
    findOne.mockReturnValue(selectable(activeUser));
    const before = Date.now();
    const { error } = await run(forgotPassword, { email: activeUser.email });
    expect(error).toBeNull();

    const stored = updateOne.mock.calls[0][1].$set;
    const mail = sendEmail.mock.calls[0][0];
    const rawToken = mail.html.match(/reset-password\?token=([a-f0-9]{64})/)[1];

    expect(mail.to).toBe(activeUser.email);
    expect(mail.html).toContain('https://app.example.com/reset-password?token=');
    expect(mail.text).toContain(rawToken);
    expect(stored.passwordResetToken).toBe(sha(rawToken));
    expect(stored.passwordResetToken).not.toBe(rawToken);
    const ttl = stored.passwordResetExpires.getTime() - before;
    expect(ttl).toBeGreaterThan((RESET_TOKEN_TTL_MINUTES - 1) * 60000);
    expect(ttl).toBeLessThanOrEqual(RESET_TOKEN_TTL_MINUTES * 60000 + 5000);
  });

  it('still answers generically and clears the token if the email cannot be sent', async () => {
    findOne.mockReturnValue(selectable(activeUser));
    sendEmail.mockRejectedValue(new Error('smtp down'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { res, error } = await run(forgotPassword, { email: activeUser.email });
    await new Promise((r) => setImmediate(r));
    errSpy.mockRestore();
    expect(error).toBeNull();
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    const [filter, update] = updateOne.mock.calls[1];
    expect(filter._id).toBe('u1');
    expect(update.$set).toEqual({ passwordResetToken: null, passwordResetExpires: null });
  });
});

describe('resetPassword', () => {
  const token = 'a'.repeat(64);
  const user = { _id: 'u1', email: 'a@example.com', organization: 'o1', isActive: true };

  it('rejects an unknown or expired token', async () => {
    findOne.mockReturnValue(selectable(null));
    const { res, error } = await run(resetPassword, { token, password: 'NewPassw0rd!' });
    expect(res.statusCode).toBe(400);
    expect(error.message).toMatch(/invalid or has expired/);
    expect(updateOne).not.toHaveBeenCalled();
    expect(refreshUpdateMany).not.toHaveBeenCalled();
  });

  it('looks the user up by token hash with an expiry check', async () => {
    findOne.mockReturnValue(selectable(null));
    await run(resetPassword, { token, password: 'NewPassw0rd!' });
    const query = findOne.mock.calls[0][0];
    expect(query.passwordResetToken).toBe(sha(token));
    expect(query.passwordResetExpires.$gt).toBeInstanceOf(Date);
  });

  it('rejects a deactivated account', async () => {
    findOne.mockReturnValue(selectable({ ...user, isActive: false }));
    const { res } = await run(resetPassword, { token, password: 'NewPassw0rd!' });
    expect(res.statusCode).toBe(400);
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('hashes the password, burns the token, unlocks the account and revokes sessions', async () => {
    findOne.mockReturnValue(selectable(user));
    const { res, error } = await run(resetPassword, { token, password: 'NewPassw0rd!' });
    expect(error).toBeNull();
    expect(res.body.success).toBe(true);

    const [filter, update] = updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: 'u1', passwordResetToken: sha(token) });
    expect(update.$set.password).not.toBe('NewPassw0rd!');
    expect(await bcrypt.compare('NewPassw0rd!', update.$set.password)).toBe(true);
    expect(update.$set.passwordResetToken).toBeNull();
    expect(update.$set.passwordResetExpires).toBeNull();
    expect(update.$set.loginAttempts).toBe(0);
    expect(update.$set.lockUntil).toBeNull();

    expect(refreshUpdateMany).toHaveBeenCalledWith(
      { user: 'u1', isRevoked: false },
      expect.objectContaining({ isRevoked: true })
    );
  });

  it('fails if the token was consumed by a concurrent request', async () => {
    findOne.mockReturnValue(selectable(user));
    updateOne.mockResolvedValue({ modifiedCount: 0 });
    const { res } = await run(resetPassword, { token, password: 'NewPassw0rd!' });
    expect(res.statusCode).toBe(400);
    expect(refreshUpdateMany).not.toHaveBeenCalled();
  });
});

describe('changePassword', () => {
  const makeUser = async () => ({
    _id: 'u1',
    email: 'a@example.com',
    organization: 'o1',
    password: await bcrypt.hash('OldPassw0rd!', 4),
    matchPassword(entered) { return bcrypt.compare(entered, this.password); },
  });

  it('rejects a wrong current password and changes nothing', async () => {
    findById.mockReturnValue(selectable(await makeUser()));
    const { res, error } = await run(
      changePassword,
      { currentPassword: 'wrong', newPassword: 'NewPassw0rd!' },
      { _id: 'u1' }
    );
    expect(res.statusCode).toBe(400);
    expect(error.message).toMatch(/current password is incorrect/i);
    expect(updateOne).not.toHaveBeenCalled();
    expect(refreshUpdateMany).not.toHaveBeenCalled();
  });

  it('rejects a new password equal to the current one', async () => {
    findById.mockReturnValue(selectable(await makeUser()));
    const { res } = await run(
      changePassword,
      { currentPassword: 'OldPassw0rd!', newPassword: 'OldPassw0rd!' },
      { _id: 'u1' }
    );
    expect(res.statusCode).toBe(400);
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('stores a hash of the new password and signs out every session', async () => {
    findById.mockReturnValue(selectable(await makeUser()));
    const { res, error } = await run(
      changePassword,
      { currentPassword: 'OldPassw0rd!', newPassword: 'NewPassw0rd!' },
      { _id: 'u1' }
    );
    expect(error).toBeNull();
    expect(res.body.success).toBe(true);

    const [filter, update] = updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: 'u1' });
    expect(await bcrypt.compare('NewPassw0rd!', update.$set.password)).toBe(true);
    expect(update.$set.passwordChangedAt).toBeInstanceOf(Date);
    expect(refreshUpdateMany).toHaveBeenCalledWith(
      { user: 'u1', isRevoked: false },
      expect.objectContaining({ isRevoked: true })
    );
  });
});
