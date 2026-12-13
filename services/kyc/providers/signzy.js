// File: services/kyc/providers/signzy.js
// Signzy (signzy.com) — PAN, GST number and PAN–Aadhaar link checks.
//
// NOT YET TRIED WITH A REAL SIGNZY ACCOUNT. Written from the best available
// knowledge of Signzy's API marketplace (v3); addresses and field names may
// need small changes the first time a real key is used.
//   live:  https://api.signzy.app/api/v3
//   test:  https://api-preproduction.signzy.app/api/v3
//   key:   "Authorization: <key>"
//   PAN (+ Aadhaar seeding status): POST /pan/fetchV2      { number, returnIndividualTaxComplianceInfo: "true" }
//   GST number:                     POST /gstn/gstndetailed { gstin }

import { callProvider, pick, yesNo, addressLine } from './http.js';

const BASE = {
  live: 'https://api.signzy.app/api/v3',
  test: 'https://api-preproduction.signzy.app/api/v3',
};

const request = (ctx, path, data) => ({
  url: `${BASE[ctx.environment] || BASE.live}${path}`,
  headers: { Authorization: ctx.credentials.key, 'Content-Type': 'application/json' },
  data,
});

const ANSWER = [200, 400, 404, 409, 422];

const resultOf = (status, data) => (status === 200 ? data?.result || null : null);

const readPan = (r) => {
  const valid = r.isValid === undefined ? true : yesNo(r.isValid) !== false;
  if (!valid) return { found: false };
  return {
    found: true,
    name: pick(r, 'name', 'fullName') || [r.firstName, r.middleName, r.lastName].filter(Boolean).join(' ') || null,
    category: pick(r, 'typeOfHolder') || null,
    status: pick(r, 'panStatus') || null,
    aadhaarLinked: yesNo(pick(r, 'aadhaarSeedingStatusCode', 'aadhaarSeedingStatus')),
  };
};

export default {
  id: 'signzy',
  name: 'Signzy',
  website: 'https://signzy.com',
  verified: false,
  credentialFields: [{ key: 'key', label: 'Your key from Signzy', help: 'From your Signzy account manager or the Signzy API marketplace.', secret: true }],
  environments: ['live', 'test'],
  supports: { pan: true, gstin: true, panAadhaarLink: true },

  async testConnection(ctx) {
    await callProvider(ctx, request(ctx, '/pan/fetchV2', { number: 'TEST' }), { okStatuses: ANSWER });
    return { message: 'Signzy accepted your key.' };
  },

  async verifyPan(ctx, pan) {
    const { status, data } = await callProvider(
      ctx, request(ctx, '/pan/fetchV2', { number: pan, returnIndividualTaxComplianceInfo: 'true' }), { okStatuses: ANSWER }
    );
    const r = resultOf(status, data);
    return r ? readPan(r) : { found: false };
  },

  async panAadhaarLink(ctx, pan) {
    const out = await this.verifyPan(ctx, pan);
    return { found: out.found, linked: out.found ? out.aadhaarLinked ?? null : null };
  },

  async verifyGstin(ctx, gstin) {
    const { status, data } = await callProvider(ctx, request(ctx, '/gstn/gstndetailed', { gstin }), { okStatuses: ANSWER });
    const r = resultOf(status, data);
    if (!r) return { found: false };
    const g = r.gstnDetailed || r.gstinDetails || r;
    const legalName = pick(g, 'legalNameOfBusiness', 'legalName', 'lgnm');
    if (!legalName && !pick(g, 'tradeNameOfBusiness', 'tradeName', 'tradeNam')) return { found: false };
    return {
      found: true,
      legalName: legalName || null,
      tradeName: pick(g, 'tradeNameOfBusiness', 'tradeName', 'tradeNam') || null,
      status: pick(g, 'gstinStatus', 'status', 'sts') || null,
      address: addressLine(pick(g, 'principalPlaceAddress.address', 'principalPlaceOfBusinessFields.principalPlaceOfBusinessAddress', 'pradr.adr', 'pradr.addr')),
      registeredOn: pick(g, 'registrationDate', 'rgdt') || null,
      constitution: pick(g, 'constitutionOfBusiness', 'ctb') || null,
    };
  },
};
