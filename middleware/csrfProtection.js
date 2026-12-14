// File: middleware/csrfProtection.js
// Description: Origin-based CSRF protection for cookie-bearing endpoints.
// Works alongside SameSite=Strict cookie flag for defense in depth.

/**
 * Middleware that validates the Origin or Referer header against allowed origins.
 * Applied to endpoints that rely on cookies (refresh, logout) to prevent CSRF.
 * Legitimate browser requests always send at least one of these headers.
 */
const verifyCsrfOrigin = (req, res, next) => {
  const origin = req.get('Origin');
  const referer = req.get('Referer');

  // Allow requests with no origin in non-production (curl, Postman, mobile)
  if (!origin && !referer && process.env.NODE_ENV !== 'production') {
    return next();
  }

  // In production, at least one header must be present
  if (!origin && !referer) {
    res.status(403);
    throw new Error('Forbidden: Missing Origin header');
  }

  const allowedOrigins = process.env.CLIENT_URL
    ? process.env.CLIENT_URL.split(',').map((o) => o.trim())
    : ['http://localhost:3000', 'http://localhost:3001'];

  let requestOrigin;
  try {
    requestOrigin = origin || new URL(referer).origin;
  } catch {
    res.status(403);
    throw new Error('Forbidden: Invalid Origin');
  }

  if (!allowedOrigins.includes(requestOrigin)) {
    res.status(403);
    throw new Error('Forbidden: Origin not allowed');
  }

  next();
};

/**
 * For signed-in endpoints (protect reads only the Authorization header).
 * A request that carries a Bearer token and no cookie cannot be forged by
 * another website: a browser never adds an Authorization header on its own,
 * and with no cookie there is nothing ambient to ride on. That is how the
 * phone apps call (Bearer token, X-Client-Platform, no Origin header), so such
 * a request passes. Anything with a cookie still gets the Origin check.
 */
const isBearerWithoutCookie = (req) => {
  const auth = req.get('Authorization') || '';
  const cookie = req.get('Cookie');
  return /^Bearer\s+\S+/.test(auth) && !cookie;
};

const verifyCsrfOriginUnlessBearer = (req, res, next) => {
  if (isBearerWithoutCookie(req)) return next();
  return verifyCsrfOrigin(req, res, next);
};

export { verifyCsrfOrigin, verifyCsrfOriginUnlessBearer, isBearerWithoutCookie };
