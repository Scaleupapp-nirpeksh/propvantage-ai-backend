// File: services/kyc/providers/karza.js
// Karza (karza.in, now part of Perfios) — PAN and GST number checks.
//
// NOT YET TRIED WITH A REAL KARZA ACCOUNT. Written from the best available
// knowledge of Karza's API; addresses, field names and status codes may need
// small changes the first time a real key is used.
//   live:  https://api.karza.in      test: https://testapi.karza.in
//   key:   "x-karza-key: <key>"
//   PAN:         POST /v2/pan                    { pan, consent: "Y" }
//                → "status-code": "101" found · "102" not valid · "103" no record
//   GST number:  POST /gst/insight/api/search/v2 { gstin, consent: "Y" }
//                → GST portal fields (lgnm, tradeNam, sts, pradr.adr, rgdt, ctb)
// PAN–Aadhaar link: Karza's link-status check (as far as known) needs the
// full Aadhaar number, which PropVantage never keeps, so it is not offered.

import { callProvider, pick, addressLine } from './http.js';

const BASE = {
  live: 'https://api.karza.in',
  test: 'https://testapi.karza.in',
};

const request = (ctx, path, data) => ({
  url: `${BASE[ctx.environment] || BASE.live}${path}`,
  headers: { 'x-karza-key': ctx.credentials.key, 'Content-Type': 'application/json' },
  data,
});

const ANSWER = [200, 400, 404, 422];

const statusCode = (data) => String(pick(data, 'status-code', 'statusCode', 'status_code') ?? '');

export default {
  id: 'karza',
  name: 'Karza',
  website: 'https://karza.in',
  verified: false,
  credentialFields: [{ key: 'key', label: 'Your key from Karza', help: 'From your Karza (Perfios) account manager.', secret: true }],
  environments: ['live', 'test'],
  supports: { pan: true, gstin: true, panAadhaarLink: false },

  async testConnection(ctx) {
    await callProvider(ctx, request(ctx, '/v2/pan', { pan: 'TEST', consent: 'Y' }), { okStatuses: ANSWER });
    return { message: 'Karza accepted your key.' };
  },

  async verifyPan(ctx, pan) {
    const { status, data } = await callProvider(ctx, request(ctx, '/v2/pan', { pan, consent: 'Y' }), { okStatuses: ANSWER });
    if (status !== 200 || statusCode(data) !== '101') return { found: false };
    return {
      found: true,
      name: pick(data, 'result.name', 'result.fullName') || null,
      category: null,
      status: null,
      aadhaarLinked: null,
    };
  },

  async verifyGstin(ctx, gstin) {
    const { status, data } = await callProvider(
      ctx, request(ctx, '/gst/insight/api/search/v2', { gstin, consent: 'Y' }), { okStatuses: ANSWER }
    );
    const code = statusCode(data);
    if (status !== 200 || (code && code !== '101')) return { found: false };
    const r = data?.result?.result || data?.result || {};
    const legalName = pick(r, 'lgnm', 'legalName');
    if (!legalName && !pick(r, 'tradeNam', 'tradeName')) return { found: false };
    return {
      found: true,
      legalName: legalName || null,
      tradeName: pick(r, 'tradeNam', 'tradeName') || null,
      status: pick(r, 'sts', 'status') || null,
      address: addressLine(pick(r, 'pradr.adr', 'pradr.addr', 'pradr')),
      registeredOn: pick(r, 'rgdt', 'registrationDate') || null,
      constitution: pick(r, 'ctb', 'constitutionOfBusiness') || null,
    };
  },
};
