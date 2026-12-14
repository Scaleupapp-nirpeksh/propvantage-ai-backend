// File: routes/authRoutes.js
// Description: Defines the API routes for user authentication.

import express from 'express';
import rateLimit from 'express-rate-limit';
import { registerUser, loginUser } from '../controllers/authController.js';
import {
  refreshTokenHandler,
  logoutUser,
  logoutAllDevices,
  mobileRefreshHandler,
  mobileLogoutHandler,
} from '../controllers/tokenController.js';
import { forgotPassword, resetPassword, changePassword } from '../controllers/passwordResetController.js';
import {
  registerSchema,
  loginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
  validate,
} from '../middleware/validationSchemas.js';
import { protect } from '../middleware/authMiddleware.js';
import { verifyCsrfOrigin, verifyCsrfOriginUnlessBearer } from '../middleware/csrfProtection.js';

const router = express.Router();

// Rate limiter for login — 7 attempts per 15 minutes per IP
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 7,
  message: {
    message: 'Too many login attempts. Please try again after 15 minutes.',
  },
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true, // only count failed attempts
});

// Rate limiter for registration — 3 per hour per IP
const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  message: {
    message: 'Too many registration attempts. Please try again after 1 hour.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate limiter for token refresh — 30 FAILED attempts per 15 minutes per IP.
// Successful refreshes are not counted: a whole office behind one internet
// connection refreshes many times an hour (every app start, every website tab),
// and counting those locked everyone out with "Too many refresh attempts".
const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  skipSuccessfulRequests: true,
  message: {
    message: 'Too many refresh attempts. Please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate limiter for password reset — 5 per hour per IP (covers both the
// "send me a link" and the "set new password" steps).
const passwordResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: {
    message: 'Too many password reset attempts. Please try again after 1 hour.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate limiter for changing your own password while signed in — its own limit,
// counted per person (not per office internet connection), so it never shares
// the forgot / reset password limit. 10 tries per 15 minutes.
const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => (req.user?._id ? `user:${req.user._id}` : `ip:${req.ip}`),
  message: {
    message: 'Too many tries to change your password. Please wait 15 minutes and try again.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// @route   POST /api/auth/forgot-password
// @desc    Email a one-time password reset link
// @access  Public
router.post('/forgot-password', passwordResetLimiter, validate(forgotPasswordSchema), forgotPassword);

// @route   POST /api/auth/reset-password
// @desc    Set a new password using a reset token
// @access  Public
router.post('/reset-password', passwordResetLimiter, validate(resetPasswordSchema), resetPassword);

// @route   POST /api/auth/change-password
// @desc    Change the signed-in user's password (signs out every session)
// @access  Private
// The phone apps send a Bearer token and no cookie; such a request cannot be
// forged by another website, so it skips the Origin check (see csrfProtection.js).
router.post(
  '/change-password',
  protect,
  changePasswordLimiter,
  verifyCsrfOriginUnlessBearer,
  validate(changePasswordSchema),
  changePassword
);

// @route   POST /api/auth/register
// @desc    Register a new user and organization
// @access  Public
router.post('/register', registerLimiter, validate(registerSchema), registerUser);

// @route   POST /api/auth/login
// @desc    Authenticate a user (login)
// @access  Public
router.post('/login', loginLimiter, validate(loginSchema), loginUser);

// @route   POST /api/auth/refresh
// @desc    Get a new access token using refresh token cookie
// @access  Public (cookie-based)
router.post('/refresh', refreshLimiter, verifyCsrfOrigin, refreshTokenHandler);

// @route   POST /api/auth/logout
// @desc    Revoke refresh token and clear cookie
// @access  Public (cookie-based)
router.post('/logout', verifyCsrfOrigin, logoutUser);

// ─── Phone apps ───────────────────────────────────────────────────────────────
// These two take the refresh token in the request body and use no cookie, so
// verifyCsrfOrigin is deliberately NOT applied: the Origin check exists to stop
// a browser being tricked into sending a cookie, and there is no cookie here.
// A native app sends no Origin header at all.

// @route   POST /api/auth/mobile/refresh
// @desc    Get a new access token + refresh token (body: { refreshToken })
// @access  Public (header X-Client-Platform: ios | android)
router.post('/mobile/refresh', refreshLimiter, mobileRefreshHandler);

// @route   POST /api/auth/mobile/logout
// @desc    Revoke the refresh token sent in the body. Always 200.
// @access  Public
router.post('/mobile/logout', mobileLogoutHandler);

// @route   POST /api/auth/logout-all
// @desc    Revoke all refresh tokens for the authenticated user
// @access  Private
router.post('/logout-all', verifyCsrfOriginUnlessBearer, protect, logoutAllDevices);

export default router;
