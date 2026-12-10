// File: controllers/passwordResetController.js
// Description: Forgot-password / reset-password flow.
//   POST /api/auth/forgot-password  { email }            → emails a one-time link
//   POST /api/auth/reset-password   { token, password }  → sets the new password
//
// Security notes:
//   - forgot-password always answers with the same generic message, whether or
//     not the email exists, so it cannot be used to enumerate accounts.
//   - Only the SHA-256 hash of the token is stored; the raw token lives only in
//     the emailed link and is single-use.
//   - A successful reset revokes every refresh token for the user, so all
//     existing sessions are signed out.

import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import asyncHandler from 'express-async-handler';
import User from '../models/userModel.js';
import RefreshToken from '../models/refreshTokenModel.js';
import { sendEmail } from '../utils/emailService.js';
import { logAuditEvent } from '../utils/auditLogger.js';

export const RESET_TOKEN_TTL_MINUTES = 30;

const GENERIC_RESPONSE = {
  success: true,
  message:
    'If an account exists for that email, a password reset link has been sent.',
};

const escapeHtml = (s = '') =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export const buildResetUrl = (token) => {
  const baseUrl = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
  return `${baseUrl}/reset-password?token=${token}`;
};

const buildResetEmail = ({ firstName, resetUrl }) => {
  const name = escapeHtml(firstName || 'there');
  const html = `
  <div style="font-family: Arial, Helvetica, sans-serif; max-width: 560px; margin: 0 auto; color: #1f2937;">
    <h2 style="color: #111827;">Reset your PropVantage AI password</h2>
    <p>Hi ${name},</p>
    <p>We received a request to reset the password for your account. Click the button below to choose a new one.</p>
    <p style="margin: 28px 0;">
      <a href="${resetUrl}" style="background: #1976d2; color: #ffffff; padding: 12px 22px; border-radius: 6px; text-decoration: none; font-weight: bold;">Reset password</a>
    </p>
    <p>This link expires in ${RESET_TOKEN_TTL_MINUTES} minutes and can be used once.</p>
    <p>If the button does not work, copy this link into your browser:<br>
      <a href="${resetUrl}">${resetUrl}</a></p>
    <p style="color: #6b7280; font-size: 13px;">If you did not ask for this, you can ignore this email. Your password will not change.</p>
  </div>`;
  const text =
    `Hi ${firstName || 'there'},\n\n` +
    `We received a request to reset your PropVantage AI password.\n` +
    `Open this link to choose a new one (expires in ${RESET_TOKEN_TTL_MINUTES} minutes, single use):\n\n` +
    `${resetUrl}\n\n` +
    `If you did not ask for this, you can ignore this email.`;
  return { html, text };
};

/**
 * @desc    Request a password reset link
 * @route   POST /api/auth/forgot-password
 * @access  Public (rate limited)
 */
export const forgotPassword = asyncHandler(async (req, res) => {
  const { email } = req.body;

  const user = await User.findOne({ email }).select('+passwordResetToken');

  // Unknown email, deactivated account, or an invitee who has not yet set a
  // password: answer generically and do nothing.
  if (!user || user.isActive === false || user.invitationStatus === 'pending') {
    logAuditEvent({
      action: 'PASSWORD_RESET_REQUESTED',
      severity: 'warn',
      message: `Password reset requested for an email with no eligible account: ${email}`,
      actor: { email },
      req,
    });
    return res.json(GENERIC_RESPONSE);
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');
  const expires = new Date(Date.now() + RESET_TOKEN_TTL_MINUTES * 60 * 1000);

  // updateOne (not save) so unrelated schema validators/hooks cannot block a reset.
  await User.updateOne(
    { _id: user._id },
    { $set: { passwordResetToken: hashedToken, passwordResetExpires: expires } }
  );

  const { html, text } = buildResetEmail({
    firstName: user.firstName,
    resetUrl: buildResetUrl(rawToken),
  });

  // Send in the background and answer immediately. Waiting for SMTP (or
  // returning an error only when the account exists) would let a caller tell
  // real accounts from unknown ones by timing or status code.
  sendEmail({
    to: user.email,
    subject: 'Reset your PropVantage AI password',
    html,
    text,
  })
    .then(() => {
      logAuditEvent({
        action: 'PASSWORD_RESET_REQUESTED',
        severity: 'info',
        message: 'Password reset link emailed',
        actor: { userId: user._id, email: user.email },
        organization: user.organization,
        req,
      });
    })
    .catch(async (err) => {
      console.error('[passwordReset] Failed to send reset email:', err.message);
      // Do not leave a live token behind if the email never went out.
      await User.updateOne(
        { _id: user._id, passwordResetToken: hashedToken },
        { $set: { passwordResetToken: null, passwordResetExpires: null } }
      ).catch(() => {});
      logAuditEvent({
        action: 'PASSWORD_RESET_REQUESTED',
        severity: 'error',
        message: `Password reset email could not be sent: ${err.message}`,
        actor: { userId: user._id, email: user.email },
        organization: user.organization,
        req,
      });
    });

  res.json(GENERIC_RESPONSE);
});

/**
 * @desc    Set a new password using a reset token
 * @route   POST /api/auth/reset-password
 * @access  Public (rate limited)
 */
export const resetPassword = asyncHandler(async (req, res) => {
  const { token, password } = req.body;

  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

  const user = await User.findOne({
    passwordResetToken: hashedToken,
    passwordResetExpires: { $gt: new Date() },
  }).select('_id email organization isActive');

  if (!user || user.isActive === false) {
    res.status(400);
    throw new Error(
      'This reset link is invalid or has expired. Please request a new one.'
    );
  }

  // Hash here and write with updateOne (not save) so unrelated schema hooks on
  // legacy user documents cannot block a reset. Mirrors the pre-save hook:
  // bcrypt cost 12, passwordChangedAt backdated 1s so new JWTs are valid.
  const salt = await bcrypt.genSalt(12);
  const hashedPassword = await bcrypt.hash(password, salt);

  // Match on the token again so two concurrent requests cannot both succeed.
  const result = await User.updateOne(
    { _id: user._id, passwordResetToken: hashedToken },
    {
      $set: {
        password: hashedPassword,
        passwordChangedAt: new Date(Date.now() - 1000),
        passwordResetToken: null,
        passwordResetExpires: null,
        loginAttempts: 0,
        lockUntil: null,
      },
    }
  );
  if (result.modifiedCount !== 1) {
    res.status(400);
    throw new Error(
      'This reset link is invalid or has expired. Please request a new one.'
    );
  }

  // Sign out every existing session.
  await RefreshToken.updateMany(
    { user: user._id, isRevoked: false },
    { isRevoked: true, revokedAt: new Date() }
  );

  logAuditEvent({
    action: 'PASSWORD_RESET_COMPLETED',
    severity: 'info',
    message: 'Password reset completed; all sessions revoked',
    actor: { userId: user._id, email: user.email },
    organization: user.organization,
    req,
  });

  res.json({
    success: true,
    message: 'Your password has been reset. You can now sign in.',
  });
});

/**
 * @desc    Change the signed-in user's password
 * @route   POST /api/auth/change-password
 * @access  Private
 *
 * Requires the current password. Every session is signed out afterwards, so
 * the user (and anyone else holding a session) must log in with the new one.
 */
export const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  const user = await User.findById(req.user._id).select('+password');
  if (!user) {
    res.status(404);
    throw new Error('User not found');
  }

  const matches = await user.matchPassword(currentPassword);
  if (!matches) {
    logAuditEvent({
      action: 'PASSWORD_CHANGE_FAILED',
      severity: 'warning',
      message: 'Password change rejected: current password incorrect',
      actor: { userId: user._id, email: user.email },
      organization: user.organization,
      req,
    });
    res.status(400);
    throw new Error('Current password is incorrect');
  }

  if (currentPassword === newPassword) {
    res.status(400);
    throw new Error('New password must be different from the current password');
  }

  const hashedPassword = await bcrypt.hash(newPassword, 12);
  // updateOne (not save) so legacy schema hooks cannot block the change.
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        password: hashedPassword,
        passwordChangedAt: new Date(Date.now() - 1000),
        passwordResetToken: null,
        passwordResetExpires: null,
      },
    }
  );

  await RefreshToken.updateMany(
    { user: user._id, isRevoked: false },
    { isRevoked: true, revokedAt: new Date() }
  );

  logAuditEvent({
    action: 'PASSWORD_CHANGED',
    severity: 'info',
    message: 'Password changed by the signed-in user',
    actor: { userId: user._id, email: user.email },
    organization: user.organization,
    req,
  });

  res.json({
    success: true,
    message: 'Password changed. Please sign in again with your new password.',
  });
});
