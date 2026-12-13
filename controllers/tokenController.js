// File: controllers/tokenController.js
// Description: Handles refresh token rotation, logout, and token revocation.

import crypto from 'crypto';
import asyncHandler from 'express-async-handler';
import RefreshToken from '../models/refreshTokenModel.js';
import User from '../models/userModel.js';
import Organization from '../models/organizationModel.js';
import {
  generateAccessToken,
  generateRefreshTokenValue,
  setRefreshCookie,
  clearRefreshCookie,
} from '../utils/generateToken.js';
import { logAuditEvent } from '../utils/auditLogger.js';
import { isDeactivatedUser, DEACTIVATED_MESSAGE } from '../utils/accountStatus.js';
import { authUserView, mobilePlatform } from '../utils/mobileAuth.js';

const REFRESH_TOKEN_EXPIRY_DAYS = 7;

/**
 * The one place a refresh token is checked and rotated. Used by the website's
 * cookie refresh and by the phone apps' body refresh, so both get the same
 * rotation, reuse detection, family revocation, deactivated-account check and
 * audit trail. Tokens are stored and looked up by their raw value.
 *
 * Never throws for a bad token: returns { ok: false, reason, message }.
 *   reason: 'missing' | 'invalid' | 'reused' | 'expired' | 'deactivated'
 * On success: { ok: true, accessToken, refreshToken, refreshTokenExpiresAt,
 *               userId, organization }
 *
 * @param {string} incomingToken
 * @param {import('express').Request} req  for the audit trail (IP, device)
 */
const rotateRefreshToken = async (incomingToken, req) => {
  if (!incomingToken || typeof incomingToken !== 'string') {
    return { ok: false, reason: 'missing', message: 'No refresh token provided' };
  }

  const storedToken = await RefreshToken.findOne({ token: incomingToken });

  if (!storedToken) {
    return { ok: false, reason: 'invalid', message: 'Invalid refresh token' };
  }

  // Token reuse detection: if a revoked token is presented, an attacker
  // may have stolen the previous token. Revoke the entire family.
  if (storedToken.isRevoked) {
    await RefreshToken.updateMany(
      { family: storedToken.family },
      { isRevoked: true, revokedAt: new Date() }
    );

    logAuditEvent({
      action: 'SUSPICIOUS_ACTIVITY',
      severity: 'critical',
      message: `Refresh token reuse detected for user ${storedToken.user}. Entire token family revoked.`,
      actor: { userId: storedToken.user },
      organization: storedToken.organization,
      metadata: { family: storedToken.family },
      req,
    });

    return {
      ok: false,
      reason: 'reused',
      message: 'Refresh token reuse detected. Please log in again.',
    };
  }

  // Check expiry
  if (storedToken.expiresAt < new Date()) {
    return { ok: false, reason: 'expired', message: 'Refresh token expired' };
  }

  // A deactivated account gets no new access token; end its sessions.
  const tokenOwner = await User.findById(storedToken.user).select('isActive').lean();
  if (isDeactivatedUser(tokenOwner)) {
    await RefreshToken.updateMany(
      { family: storedToken.family },
      { isRevoked: true, revokedAt: new Date() }
    );
    return { ok: false, reason: 'deactivated', message: DEACTIVATED_MESSAGE };
  }

  // Rotate: revoke old token, create new one in the same family
  const newRefreshTokenValue = generateRefreshTokenValue();
  const refreshTokenExpiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);

  storedToken.isRevoked = true;
  storedToken.revokedAt = new Date();
  storedToken.replacedByToken = newRefreshTokenValue;
  await storedToken.save();

  await RefreshToken.create({
    token: newRefreshTokenValue,
    user: storedToken.user,
    organization: storedToken.organization,
    family: storedToken.family,
    expiresAt: refreshTokenExpiresAt,
    userAgent: req.get('User-Agent'),
    ipAddress: req.ip,
  });

  const accessToken = generateAccessToken(storedToken.user);

  logAuditEvent({
    action: 'TOKEN_REFRESHED',
    severity: 'info',
    message: 'Access token refreshed via rotation',
    actor: { userId: storedToken.user },
    organization: storedToken.organization,
    req,
  });

  return {
    ok: true,
    accessToken,
    refreshToken: newRefreshTokenValue,
    refreshTokenExpiresAt,
    userId: storedToken.user,
    organization: storedToken.organization,
  };
};

/**
 * Revoke one refresh token (sign out of one device). Shared by the website's
 * cookie logout and the phone apps' logout. Quietly does nothing for a token
 * that is unknown or already revoked.
 * @returns {Promise<boolean>} true when a token was revoked by this call
 */
const revokeRefreshToken = async (incomingToken, req) => {
  if (!incomingToken || typeof incomingToken !== 'string') return false;

  const storedToken = await RefreshToken.findOne({ token: incomingToken });
  if (!storedToken || storedToken.isRevoked) return false;

  storedToken.isRevoked = true;
  storedToken.revokedAt = new Date();
  await storedToken.save();

  logAuditEvent({
    action: 'LOGOUT',
    severity: 'info',
    message: 'User logged out',
    actor: { userId: storedToken.user },
    organization: storedToken.organization,
    req,
  });
  return true;
};

/**
 * @desc    Issue a new access token using a valid refresh token (from httpOnly cookie).
 *          Implements token rotation: old refresh token is revoked, new one issued.
 *          Detects token reuse attacks by checking if a revoked token is presented.
 * @route   POST /api/auth/refresh
 * @access  Public (cookie-based)
 */
const refreshTokenHandler = asyncHandler(async (req, res) => {
  const result = await rotateRefreshToken(req.cookies?.refreshToken, req);

  if (!result.ok) {
    // A cookie that did not work is cleared (there is none to clear when
    // the request came without one).
    if (result.reason !== 'missing') clearRefreshCookie(res);
    res.status(401);
    throw new Error(result.message);
  }

  setRefreshCookie(res, result.refreshToken);
  res.json({ token: result.accessToken });
});

// What a phone app is told when its sign-in can no longer be renewed.
const MOBILE_SIGN_IN_ENDED = 'Your sign-in has ended. Please sign in again.';

/**
 * @desc    Phone apps: get a new access token using the refresh token sent in
 *          the request body. Same rotation as the website (rotateRefreshToken).
 *
 *          No cookie is read or set here, so the Origin check the cookie
 *          endpoints use (verifyCsrfOrigin) does not apply: cross-site request
 *          forgery works by making a browser attach a cookie on its own, and
 *          this endpoint only accepts a token the caller already holds and puts
 *          in the body itself. A native app also has no Origin to send.
 * @route   POST /api/auth/mobile/refresh
 * @access  Public (refresh token in body, header X-Client-Platform: ios | android)
 */
const mobileRefreshHandler = asyncHandler(async (req, res) => {
  if (!mobilePlatform(req)) {
    res.status(400);
    throw new Error('This way of staying signed in is only for the phone app.');
  }

  const result = await rotateRefreshToken(req.body?.refreshToken, req);
  if (!result.ok) {
    res.status(401);
    throw new Error(result.reason === 'deactivated' ? result.message : MOBILE_SIGN_IN_ENDED);
  }

  // The same person fields sign-in returns, read fresh, so the app picks up a
  // changed role or permission every time it refreshes.
  const user = await User.findById(result.userId)
    .select('-password')
    .populate('roleRef', 'name slug level permissions isOwnerRole');
  const org = user ? await Organization.findById(user.organization).select('name type') : null;
  if (!user || !org) {
    await RefreshToken.updateMany(
      { user: result.userId, isRevoked: false },
      { isRevoked: true, revokedAt: new Date() }
    );
    res.status(401);
    throw new Error(MOBILE_SIGN_IN_ENDED);
  }

  res.json({
    token: result.accessToken,
    refreshToken: result.refreshToken,
    refreshTokenExpiresAt: result.refreshTokenExpiresAt.toISOString(),
    user: authUserView(user, org),
  });
});

/**
 * @desc    Logout — revoke the refresh token and clear the cookie.
 *          Does not require JWT auth (only needs the cookie).
 * @route   POST /api/auth/logout
 * @access  Public (cookie-based)
 */
const logoutUser = asyncHandler(async (req, res) => {
  await revokeRefreshToken(req.cookies?.refreshToken, req);

  clearRefreshCookie(res);
  res.json({ message: 'Logged out successfully' });
});

/**
 * @desc    Phone apps: sign out of this device — revoke the refresh token sent
 *          in the body. No cookie, so no Origin check (see mobileRefreshHandler).
 *          Always answers 200, even for a token that is unknown or already
 *          ended, so signing out on the phone never fails.
 * @route   POST /api/auth/mobile/logout
 * @access  Public (refresh token in body)
 */
const mobileLogoutHandler = asyncHandler(async (req, res) => {
  try {
    await revokeRefreshToken(req.body?.refreshToken, req);
  } catch (error) {
    console.error('[mobileLogout] could not end the session (still answering 200):', error?.message);
  }
  res.json({ message: 'Signed out' });
});

/**
 * @desc    Logout from all devices — revoke ALL refresh tokens for this user.
 *          Requires JWT auth so we know which user is making the request.
 * @route   POST /api/auth/logout-all
 * @access  Private
 */
const logoutAllDevices = asyncHandler(async (req, res) => {
  const result = await RefreshToken.updateMany(
    { user: req.user._id, isRevoked: false },
    { isRevoked: true, revokedAt: new Date() }
  );

  clearRefreshCookie(res);

  logAuditEvent({
    action: 'LOGOUT',
    severity: 'info',
    message: `User logged out from all devices. ${result.modifiedCount} token(s) revoked.`,
    actor: { userId: req.user._id, email: req.user.email },
    organization: req.user.organization,
    metadata: { allDevices: true, tokensRevoked: result.modifiedCount },
    req,
  });

  res.json({ message: 'Logged out from all devices successfully' });
});

export {
  refreshTokenHandler,
  logoutUser,
  logoutAllDevices,
  mobileRefreshHandler,
  mobileLogoutHandler,
  rotateRefreshToken,
  revokeRefreshToken,
};
