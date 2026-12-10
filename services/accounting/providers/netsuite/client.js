// File: services/accounting/providers/netsuite/client.js
// HTTP client for NetSuite SuiteTalk REST web services.
//   - logs in with OAuth 2.0 client credentials (signed assertion -> bearer token)
//   - retries when NetSuite is busy (429) or briefly unavailable (5xx)
//   - turns NetSuite's error bodies into sentences a finance person can act on
//
// The web address is always derived from the account id (or, for practice
// mode, the built-in practice system). It is never taken from user input, so
// this client cannot be pointed at an arbitrary server.

import { AccountingError } from '../../accountingError.js';
import { buildClientAssertion } from './keys.js';

const REQUEST_TIMEOUT_MS = 30000;
const MAX_TRIES = 3;
const TOKEN_PATH = '/services/rest/auth/oauth2/v1/token';
const RECORD_PATH = '/services/rest/record/v1';
const SUITEQL_PATH = '/services/rest/query/v1/suiteql';

// Tests shorten the wait between retries.
let retryBaseMs = 600;
export const setRetryBaseMs = (ms) => { retryBaseMs = ms; };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9]{3,20}(_[A-Za-z0-9]{1,10})?$/;

/** Address of the built-in practice system on this same server. */
export const demoBaseUrl = () =>
  (process.env.ACCOUNTING_DEMO_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}/api/accounting/demo-netsuite`)
    .replace(/\/+$/, '');

/** 1234567_SB1 -> https://1234567-sb1.suitetalk.api.netsuite.com */
export const baseUrlFor = (connection) => {
  if (!ACCOUNT_ID_PATTERN.test(connection.accountId || '')) {
    throw new AccountingError('The NetSuite account ID is not valid.');
  }
  if (connection.mode === 'demo') return `${demoBaseUrl()}/${connection.accountId}`;
  const host = connection.accountId.toLowerCase().replace(/_/g, '-');
  return `https://${host}.suitetalk.api.netsuite.com`;
};

// ─── Errors ─────────────────────────────────────────────────────────────────

const HINTS = [
  [/subsidiary/i, 'Check the company (subsidiary) chosen in "Match your books".'],
  [/item/i, 'Check the items chosen for invoice lines in "Match your books".'],
  [/account/i, 'Check the bank accounts chosen for receipts in "Match your books".'],
  [/entity|customer/i, 'The buyer may have been deleted or made inactive in NetSuite.'],
  [/class|department|location/i, 'Check the project matching in "Match your books".'],
  [/period|posting/i, 'The accounting period for this date may be closed in NetSuite.'],
];

const detailsOf = (body) =>
  Array.isArray(body?.['o:errorDetails'])
    ? body['o:errorDetails'].map((d) => ({
        detail: String(d.detail || '').replace(/^Error while accessing (a )?resource:\s*/i, '').trim(),
        code: d['o:errorCode'] || '',
        path: d['o:errorPath'] || '',
      }))
    : [];

const technical = (status, details, fallback) =>
  details.length
    ? details.map((d) => `[${status}${d.code ? ` ${d.code}` : ''}${d.path ? ` at ${d.path}` : ''}] ${d.detail}`).join(' | ')
    : `[${status}] ${fallback || 'no detail returned'}`;

/** Translate a NetSuite failure into an AccountingError. */
export const translateError = (status, body, rawText = '') => {
  const details = detailsOf(body);
  const detail = technical(status, details, rawText.slice(0, 300));

  if (status === 401) {
    return new AccountingError(
      'NetSuite did not accept the login. Check that the Client ID and Certificate ID are correct, that the certificate is still uploaded in NetSuite, and that the integration is enabled.',
      { detail, connection: true, status }
    );
  }
  if (status === 403) {
    return new AccountingError(
      'The NetSuite role used for this connection is not allowed to do this. Ask your NetSuite administrator to check the permissions on the role.',
      { detail, status }
    );
  }
  if (status === 429) {
    return new AccountingError(
      'NetSuite is busy with other requests right now. This will be tried again automatically.',
      { detail, retryable: true, abortRun: true, status }
    );
  }
  if (status >= 500) {
    return new AccountingError(
      'NetSuite had a temporary problem. This will be tried again automatically.',
      { detail, retryable: true, abortRun: true, status }
    );
  }
  if (status === 404) {
    return new AccountingError('NetSuite could not find the record it was asked for.', { detail, status });
  }

  const first = details[0];
  const said = first?.detail || 'The record was not accepted.';
  const hint = HINTS.find(([pattern]) => pattern.test(`${first?.path || ''} ${said}`))?.[1];
  return new AccountingError(`NetSuite did not accept this record: ${said}${hint ? ` ${hint}` : ''}`, { detail, status });
};

const networkError = (connection, err) =>
  new AccountingError(
    connection.mode === 'demo'
      ? 'The practice system could not be reached. Please try again in a moment.'
      : `Could not reach NetSuite account ${connection.accountId}. Check the account ID, and try again in a moment.`,
    { detail: err?.cause?.code || err?.name || err?.message, retryable: true, abortRun: true }
  );

// ─── Login ──────────────────────────────────────────────────────────────────

const tokenCache = new Map(); // cache key -> { token, expiresAt }
const cacheKey = (ctx) => `${ctx.connection.accountId}:${ctx.credentials.clientId}:${ctx.credentials.certificateId}`;

export const clearTokenCache = () => tokenCache.clear();

const fetchToken = async (ctx) => {
  const baseUrl = baseUrlFor(ctx.connection);
  const tokenUrl = `${baseUrl}${TOKEN_PATH}`;
  const { clientId, certificateId, privateKey } = ctx.credentials;
  if (!clientId || !certificateId || !privateKey) {
    throw new AccountingError('The connection is missing its keys. Disconnect and connect again.', { connection: true });
  }

  let assertion;
  try {
    assertion = buildClientAssertion({ clientId, certificateId, privateKeyPem: privateKey, tokenUrl });
  } catch (err) {
    throw new AccountingError('The stored key for this connection cannot be used. Disconnect and connect again.', {
      detail: err.message, connection: true,
    });
  }

  let response;
  try {
    response = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: assertion,
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch (err) {
    throw networkError(ctx.connection, err);
  }

  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }

  if (!response.ok || !body?.access_token) {
    if (response.status >= 500 || response.status === 429) throw translateError(response.status, body, text);
    throw new AccountingError(
      'NetSuite did not accept the login. Check that the Client ID and Certificate ID are correct, that the certificate is still uploaded in NetSuite, and that the integration is enabled.',
      { detail: `[${response.status}] ${body?.error || ''} ${body?.error_description || text.slice(0, 200)}`.trim(), connection: true, status: response.status }
    );
  }

  const lifetime = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
  const entry = { token: body.access_token, expiresAt: Date.now() + (lifetime - 60) * 1000 };
  tokenCache.set(cacheKey(ctx), entry);
  return entry.token;
};

const getToken = async (ctx) => {
  const cached = tokenCache.get(cacheKey(ctx));
  return cached && cached.expiresAt > Date.now() ? cached.token : fetchToken(ctx);
};

// ─── Requests ───────────────────────────────────────────────────────────────

/**
 * @returns {Promise<{ status: number, body: any, location: string|null }>}
 */
export const request = async (ctx, method, path, { body, query, headers = {} } = {}) => {
  const url = new URL(`${baseUrlFor(ctx.connection)}${path}`);
  Object.entries(query || {}).forEach(([k, v]) => url.searchParams.set(k, String(v)));

  let refreshedLogin = false;
  for (let attempt = 1; ; attempt += 1) {
    const token = await getToken(ctx);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (err) {
      if (attempt < MAX_TRIES) { await sleep(retryBaseMs * 2 ** (attempt - 1) * (0.75 + Math.random() / 2)); continue; }
      throw networkError(ctx.connection, err);
    }

    const text = await response.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }

    if (response.ok) {
      return { status: response.status, body: parsed, location: response.headers.get('location') };
    }

    // The token may have expired early or been revoked: log in once more.
    if (response.status === 401 && !refreshedLogin) {
      refreshedLogin = true;
      tokenCache.delete(cacheKey(ctx));
      continue;
    }
    if ((response.status === 429 || response.status >= 500) && attempt < MAX_TRIES) {
      await sleep(retryBaseMs * 2 ** (attempt - 1) * (0.75 + Math.random() / 2));
      continue;
    }
    throw translateError(response.status, parsed, text);
  }
};

/** Run a SuiteQL query and return all rows (up to maxRows). */
export const suiteql = async (ctx, q, { maxRows = 5000 } = {}) => {
  const PAGE = 1000;
  const rows = [];
  for (let offset = 0; offset < maxRows; offset += PAGE) {
    const { body } = await request(ctx, 'POST', SUITEQL_PATH, {
      body: { q },
      query: { limit: PAGE, offset },
      headers: { Prefer: 'transient' },
    });
    rows.push(...(body?.items || []));
    if (!body?.hasMore) break;
  }
  return rows;
};

const idFromLocation = (location) => {
  const match = /\/([^/?#]+)\/?(?:[?#].*)?$/.exec(location || '');
  return match ? decodeURIComponent(match[1]) : null;
};

/** Look a record up by our own id. Returns the record, or null if NetSuite has none. */
export const findByExternalId = async (ctx, recordType, externalId) => {
  try {
    const { body } = await request(ctx, 'GET', `${RECORD_PATH}/${recordType}/eid:${encodeURIComponent(externalId)}`);
    return body || null;
  } catch (err) {
    if (err instanceof AccountingError && err.status === 404) return null;
    throw err;
  }
};

export const getRecord = async (ctx, recordType, id) => {
  const { body } = await request(ctx, 'GET', `${RECORD_PATH}/${recordType}/${encodeURIComponent(id)}`);
  return body;
};

/** Create a record and return NetSuite's id for it. */
export const createRecord = async (ctx, recordType, body) => {
  const { location } = await request(ctx, 'POST', `${RECORD_PATH}/${recordType}`, { body });
  const id = idFromLocation(location);
  if (id) return id;
  // No address came back: ask for the record by our own id instead.
  const created = body.externalId ? await findByExternalId(ctx, recordType, body.externalId) : null;
  if (created?.id) return String(created.id);
  throw new AccountingError(
    'NetSuite accepted the record but did not say which record it created. It will be checked again on the next sync.',
    { retryable: true }
  );
};
