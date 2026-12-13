// File: services/kyc/providers/http.js
// One way for every identity-check provider to call out: a time limit, no
// retries on its own (each call is paid), and errors turned into plain words.
// The key is sent only in the request header and never written to any log.

import axios from 'axios';
import { KycError } from '../kycError.js';

const TIMEOUT_MS = 20000;

/** The real caller. Tests pass their own `http` in the context instead. */
export const defaultHttp = (config) =>
  axios({
    timeout: TIMEOUT_MS,
    maxContentLength: 2 * 1024 * 1024,
    maxRedirects: 0,
    validateStatus: () => true,
    ...config,
  });

/**
 * Call a provider and sort out the answer.
 * @param {object} ctx      { http?, providerName }
 * @param {object} config   axios-style { method, url, headers, data }
 * @param {object} [opts]
 * @param {number[]} [opts.okStatuses=[200]]  statuses that carry an answer (e.g. 422 "no such PAN")
 * @returns {Promise<{ status: number, data: any }>}
 * @throws {KycError}
 */
export const callProvider = async (ctx, config, { okStatuses = [200] } = {}) => {
  const http = ctx.http || defaultHttp;
  const name = ctx.providerName || 'The checking service';
  let res;
  try {
    res = await http({ method: 'post', ...config });
  } catch (err) {
    throw new KycError(`We could not reach ${name}. Please try again in a minute.`, {
      status: 502, code: 'unreachable', retryable: true, detail: err?.code || err?.message,
    });
  }
  const status = Number(res?.status) || 0;
  if (okStatuses.includes(status)) return { status, data: res.data };
  if (status === 401 || status === 403) {
    throw new KycError(`${name} did not accept your key. Please check it in Settings → Identity checks.`, {
      status: 400, code: 'key_refused', auth: true, detail: `HTTP ${status}`,
    });
  }
  if (status === 402) {
    throw new KycError(`Your ${name} account has no checks left. Please top it up with ${name}.`, {
      status: 400, code: 'no_balance', detail: 'HTTP 402',
    });
  }
  if (status === 429) {
    throw new KycError(`${name} is busy. Please try again in a minute.`, {
      status: 503, code: 'busy', retryable: true, detail: 'HTTP 429',
    });
  }
  if (status >= 500) {
    throw new KycError(`${name} is having trouble right now. Please try again later.`, {
      status: 502, code: 'provider_down', retryable: true, detail: `HTTP ${status}`,
    });
  }
  throw new KycError(`${name} could not do this check. Please try again later.`, {
    status: 502, code: 'provider_refused', detail: `HTTP ${status}`,
  });
};

/** First non-empty value among several possible field names. */
export const pick = (obj, ...paths) => {
  for (const p of paths) {
    const v = p.split('.').reduce((cur, k) => (cur == null ? undefined : cur[k]), obj);
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return null;
};

/** Read a yes/no that providers write many ways. */
export const yesNo = (v) => {
  if (v === true || v === false) return v;
  const s = String(v ?? '').trim().toUpperCase();
  if (!s) return null;
  if (['Y', 'YES', 'TRUE', 'LINKED', 'SUCCESSFUL', 'SUCCESS', 'AADHAAR LINKED'].includes(s)) return true;
  if (['N', 'NO', 'FALSE', 'NOT LINKED', 'NOTLINKED', 'UNLINKED'].includes(s)) return false;
  if (/NOT\s*LINKED|NOT\s*SEEDED/.test(s)) return false;
  if (/LINKED|SEEDED/.test(s)) return true;
  return null;
};

/** Turn a GST portal style address object (or a string) into one line. */
export const addressLine = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'object') {
    const parts = ['bno', 'bnm', 'flno', 'st', 'loc', 'city', 'dst', 'stcd', 'pncd',
      'building_name', 'building_number', 'floor', 'street', 'location', 'city', 'district', 'state', 'pincode']
      .map((k) => v[k]).filter((x) => x && String(x).trim());
    if (parts.length) return [...new Set(parts.map(String))].join(', ');
    if (v.address) return addressLine(v.address);
    if (v.adr) return addressLine(v.adr);
  }
  return null;
};
