// File: services/kyc/providers/surepass.js
// Surepass (surepass.io) — PAN, GST number and PAN–Aadhaar link checks.
//
// NOT YET TRIED WITH A REAL SUREPASS ACCOUNT. Written from the best available
// knowledge of Surepass's KYC API; addresses, field names and status codes
// may need small changes the first time a real key is used.
//   live:  https://kyc-api.surepass.io/api/v1
//   test:  https://sandbox.surepass.io/api/v1
//   key:   "Authorization: Bearer <token>"
//   PAN:            POST /pan/pan                 { id_number }
//   PAN + link:     POST /pan/pan-comprehensive   { id_number }  → data.aadhaar_linked
//   GST number:     POST /corporate/gstin         { id_number, filing_status_get: false }

import { callProvider, pick, yesNo, addressLine } from './http.js';

const BASE = {
  live: 'https://kyc-api.surepass.io/api/v1',
  test: 'https://sandbox.surepass.io/api/v1',
};

const request = (ctx, path, data) => ({
  url: `${BASE[ctx.environment] || BASE.live}${path}`,
  headers: { Authorization: `Bearer ${ctx.credentials.key}`, 'Content-Type': 'application/json' },
  data,
});

// 200 = found; 422 / 404 / 400 = Surepass could not find that number.
const ANSWER = [200, 400, 404, 422];

const found = (status, data) => status === 200 && data?.success !== false && data?.data;

export default {
  id: 'surepass',
  name: 'Surepass',
  website: 'https://surepass.io',
  verified: false,
  credentialFields: [{ key: 'key', label: 'Your key from Surepass', help: 'In your Surepass dashboard, under API keys / tokens.', secret: true }],
  environments: ['live', 'test'],
  supports: { pan: true, gstin: true, panAadhaarLink: true },

  async testConnection(ctx) {
    // A deliberately incomplete number: a working key gets "not valid"
    // (normally not charged); a wrong key gets "not allowed".
    await callProvider(ctx, request(ctx, '/pan/pan', { id_number: 'TEST' }), { okStatuses: ANSWER });
    return { message: 'Surepass accepted your key.' };
  },

  async verifyPan(ctx, pan) {
    const { status, data } = await callProvider(ctx, request(ctx, '/pan/pan', { id_number: pan }), { okStatuses: ANSWER });
    if (!found(status, data)) return { found: false };
    const d = data.data;
    return {
      found: true,
      name: pick(d, 'full_name', 'name') || null,
      category: pick(d, 'category') || null,
      status: pick(d, 'status', 'pan_status') || null,
      aadhaarLinked: yesNo(pick(d, 'aadhaar_linked')),
    };
  },

  async panAadhaarLink(ctx, pan) {
    const { status, data } = await callProvider(ctx, request(ctx, '/pan/pan-comprehensive', { id_number: pan }), { okStatuses: ANSWER });
    if (!found(status, data)) return { found: false, linked: null };
    // Only the link answer is read; the rest of the reply (address, phone …) is ignored.
    return { found: true, linked: yesNo(pick(data.data, 'aadhaar_linked')) };
  },

  async verifyGstin(ctx, gstin) {
    const { status, data } = await callProvider(
      ctx, request(ctx, '/corporate/gstin', { id_number: gstin, filing_status_get: false }), { okStatuses: ANSWER }
    );
    if (!found(status, data)) return { found: false };
    const d = data.data;
    return {
      found: true,
      legalName: pick(d, 'legal_name') || null,
      tradeName: pick(d, 'business_name', 'trade_name') || null,
      status: pick(d, 'gstin_status', 'status') || null,
      address: addressLine(pick(d, 'address', 'address_details.principal')),
      registeredOn: pick(d, 'date_of_registration') || null,
      constitution: pick(d, 'constitution_of_business') || null,
    };
  },
};
