// File: utils/mobileAuth.js
// Description: Small pure helpers for signing in from the phone apps.
//
//   A native app has no cookie jar the browser way and sends no Origin header,
//   so it cannot use the cookie-based refresh the website uses. An app says who
//   it is with the header `X-Client-Platform: ios` (or `android`); only then is
//   the refresh token handed over in the response body. The website never sends
//   that header, so what the website receives does not change.

export const MOBILE_PLATFORM_HEADER = 'X-Client-Platform';
export const MOBILE_PLATFORMS = Object.freeze(['ios', 'android']);

/**
 * Which phone app is calling, or null for the website and anything else.
 * @param {import('express').Request} req
 * @returns {'ios'|'android'|null}
 */
export const mobilePlatform = (req) => {
  const raw = typeof req?.get === 'function'
    ? req.get(MOBILE_PLATFORM_HEADER)
    : req?.headers?.[MOBILE_PLATFORM_HEADER.toLowerCase()];
  const value = String(raw || '').trim().toLowerCase();
  return MOBILE_PLATFORMS.includes(value) ? value : null;
};

/**
 * The extra sign-in fields a phone app gets. {} for the website, so spreading
 * this into a response leaves the website's answer exactly as it was.
 * @param {import('express').Request} req
 * @param {string} refreshToken
 * @param {Date} expiresAt
 */
export const mobileTokenFields = (req, refreshToken, expiresAt) => {
  if (!mobilePlatform(req)) return {};
  return {
    refreshToken,
    refreshTokenExpiresAt: new Date(expiresAt).toISOString(),
  };
};

/**
 * The signed-in person as sign-in returns them. Used by login and by the phone
 * refresh, so an app picks up a changed role or permission on every refresh.
 * @param {object} user  User with roleRef populated
 * @param {object} org   Organization ({ _id, name, type })
 */
export const authUserView = (user, org) => ({
  _id: user._id,
  firstName: user.firstName,
  lastName: user.lastName,
  email: user.email,
  role: user.roleRef?.name || user.role,
  roleRef: user.roleRef
    ? {
        _id: user.roleRef._id,
        name: user.roleRef.name,
        slug: user.roleRef.slug,
        level: user.roleRef.level,
        permissions: user.roleRef.permissions,
        isOwnerRole: user.roleRef.isOwnerRole,
      }
    : null,
  organization: { _id: org._id, name: org.name, type: org.type },
});
