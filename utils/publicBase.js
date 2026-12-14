// File: utils/publicBase.js
// Where this server is reached from outside, without a trailing "/api".
//
// PUBLIC_API_BASE_URL is meant to be the bare host (https://api.prop-vantage.com),
// but people often set it with "/api" on the end. Every public address the
// server hands out (lead-source addresses, calendar links, signing callbacks,
// share links) goes through here so both spellings give the same, working link.

export const DEFAULT_PUBLIC_HOST = 'https://api.prop-vantage.com';

/** The public host with no trailing slash and no trailing "/api". */
export const publicHost = (...preferred) => {
  const raw = [...preferred, process.env.PUBLIC_API_BASE_URL, DEFAULT_PUBLIC_HOST]
    .find((v) => typeof v === 'string' && v.trim() !== '');
  return String(raw).trim().replace(/\/+$/, '').replace(/\/api$/i, '');
};

/** The public host followed by "/api". */
export const publicApiRoot = (...preferred) => `${publicHost(...preferred)}/api`;
