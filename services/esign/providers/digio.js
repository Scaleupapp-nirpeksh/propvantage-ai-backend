// File: services/esign/providers/digio.js
// Digio adapter — Aadhaar eSign, DSC and electronic signatures, with e-stamp.
//
// NOT YET TRIED WITH A REAL ACCOUNT. Written from Digio's public document
// signing API as best known. Every request/response shape lives in this file
// so it can be corrected quickly once tried against a real account.
//
//   Base:      https://api.digio.in        (live)
//              https://ext.digio.in:444    (sandbox)
//   Auth:      HTTP Basic, client id : client secret
//   Create:    POST /v2/client/document/uploadpdf
//   Details:   GET  /v2/client/document/<id>
//   Download:  GET  /v2/client/document/download?document_id=<id>
//   Updates:   POST to our private address; header X-Digio-Checksum =
//              HMAC-SHA256(webhook secret, raw body), hex

import crypto from 'crypto';
import axios from 'axios';
import { ProviderError, fromHttpError } from './providerError.js';

const NAME = 'Digio';
const BASE = {
  live: 'https://api.digio.in',
  sandbox: 'https://ext.digio.in:444',
};

const http = (ctx) => ctx.http || axios;
const base = (ctx) => BASE[ctx.mode === 'live' ? 'live' : 'sandbox'];
const headers = (ctx) => ({
  Authorization: `Basic ${Buffer.from(`${ctx.credentials.clientId}:${ctx.credentials.clientSecret}`).toString('base64')}`,
  'Content-Type': 'application/json',
});

const SIGN_TYPE = { aadhaar: 'aadhaar', dsc: 'dsc', virtual: 'electronic' };

const mapPartyStatus = (s) => {
  const v = String(s || '').toLowerCase();
  if (v === 'signed') return 'signed';
  if (v === 'rejected' || v === 'declined') return 'declined';
  if (v === 'expired') return 'expired';
  return 'sent';
};

const mapDocStatus = (s) => {
  const v = String(s || '').toLowerCase();
  if (v === 'completed') return 'completed';
  if (v === 'expired') return 'expired';
  if (v === 'rejected' || v === 'declined') return 'declined';
  return 'in_progress';
};

const digio = {
  id: 'digio',
  name: NAME,
  verified: false,
  description: 'Aadhaar e-sign, digital signature (DSC) and e-stamp through your own Digio account.',
  credentialFields: [
    { key: 'clientId', label: 'Your client id from Digio', help: 'Digio dashboard → Developer settings → API keys.', secret: true, required: true },
    { key: 'clientSecret', label: 'Your client secret from Digio', help: 'Shown next to the client id in Digio.', secret: true, required: true },
    { key: 'webhookSecret', label: 'Update check secret from Digio', help: 'Used to check that updates really come from Digio. Digio dashboard → Webhooks → secret.', secret: true, required: false },
  ],
  signMethods: ['aadhaar', 'dsc', 'virtual'],
  supportsStamp: true,
  callbackHelp: 'In your Digio dashboard, open Webhooks, add this private address, and choose the document events (signed, completed, rejected, expired).',

  async testConnection(ctx) {
    try {
      const res = await http(ctx).get(`${base(ctx)}/v2/client/document/DID-PROPVANTAGE-CONNECTION-TEST`, {
        headers: headers(ctx),
        timeout: 20000,
        validateStatus: (s) => s < 500,
      });
      if (res.status === 401 || res.status === 403) throw fromHttpError({ response: { status: res.status } }, NAME);
      return { message: `${NAME} accepted your keys.` };
    } catch (err) {
      throw fromHttpError(err, NAME);
    }
  },

  async createRequest(ctx, { fileName, pdfBase64, title, signers, sequential, expiresInDays, stamp }) {
    const body = {
      signers: signers.map((s) => ({
        identifier: s.email,
        name: s.name,
        reason: String(title || 'Signature').slice(0, 100),
        sign_type: SIGN_TYPE[s.signMethod] || 'aadhaar',
      })),
      expire_in_days: expiresInDays,
      display_on_page: 'last',
      notify_signers: true,
      send_sign_link: true,
      sequential: Boolean(sequential),
      file_name: String(fileName || 'document.pdf').slice(0, 100),
      file_data: pdfBase64,
    };
    if (stamp?.wanted) {
      // The stamp group is the company's own (set up in their Digio account);
      // the value is exactly what they entered. Nothing is worked out here.
      const series = stamp.series || `${String(stamp.state || '').toUpperCase()}-${stamp.value}`;
      body.estamp_request = {
        tags: { [series]: 1 },
        sign_on_page: 'ALL',
        note_content: [stamp.description, stamp.firstParty && `First party: ${stamp.firstParty}`, stamp.secondParty && `Second party: ${stamp.secondParty}`]
          .filter(Boolean).join(' · ').slice(0, 300) || undefined,
        note_on_page: 'FIRST',
      };
    }
    let data;
    try {
      const res = await http(ctx).post(`${base(ctx)}/v2/client/document/uploadpdf`, body, { headers: headers(ctx), timeout: 60000 });
      data = res.data || {};
    } catch (err) {
      throw fromHttpError(err, NAME);
    }
    if (!data.id) throw new ProviderError('Digio did not return a document number. Please try again.');
    return {
      providerRequestId: String(data.id),
      status: mapDocStatus(data.agreement_status),
      // Digio emails each signer their own link.
      signers: (data.signing_parties || []).map((p) => ({ email: String(p.identifier || '').toLowerCase(), signUrl: '', providerSignerId: p.identifier || '' })),
    };
  },

  /** With a webhook secret saved, the update must carry a matching X-Digio-Checksum. */
  verifyCallback(ctx, { rawBody, headers: h = {} }) {
    const secret = ctx.credentials?.webhookSecret;
    if (!secret) return { ok: true, checked: false };
    const given = String(h['x-digio-checksum'] || h['X-Digio-Checksum'] || '').toLowerCase();
    if (!given) return { ok: false, reason: 'The update had no Digio check code.' };
    const expected = crypto.createHmac('sha256', secret).update(rawBody || Buffer.alloc(0)).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(given);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'The update\'s Digio check code did not match.' };
    return { ok: true, checked: true };
  },

  parseCallback(body = {}) {
    const doc = body?.payload?.document || body?.payload?.esign || body?.document || {};
    const providerRequestId = String(doc.id || body.document_id || '');
    const event = String(body.event || '').toLowerCase();
    let status = mapDocStatus(doc.agreement_status);
    if (status === 'in_progress') {
      if (/completed/.test(event)) status = 'completed';
      else if (/signed/.test(event)) status = 'signed';
      else if (/reject|declin/.test(event)) status = 'declined';
      else if (/expir/.test(event)) status = 'expired';
    }
    const signerUpdates = (doc.signing_parties || []).map((p) => ({
      email: String(p.identifier || '').toLowerCase(),
      name: p.name || '',
      status: mapPartyStatus(p.status),
      reason: p.reason || '',
      at: p.updated_at || null,
    }));
    return {
      eventKey: String(body.id || `${providerRequestId}:${event}:${doc.agreement_status || ''}`),
      providerRequestId,
      status,
      rawStatus: event || doc.agreement_status || '',
      signerUpdates,
      summary: `${NAME}: ${event || doc.agreement_status || 'update'}`,
    };
  },

  async fetchStatus(ctx, providerRequestId) {
    let data;
    try {
      const res = await http(ctx).get(`${base(ctx)}/v2/client/document/${encodeURIComponent(providerRequestId)}`, { headers: headers(ctx), timeout: 30000 });
      data = res.data || {};
    } catch (err) {
      throw fromHttpError(err, NAME);
    }
    return {
      status: mapDocStatus(data.agreement_status),
      signers: (data.signing_parties || []).map((p) => ({ email: String(p.identifier || '').toLowerCase(), status: mapPartyStatus(p.status), at: p.updated_at || null })),
      files: [],
    };
  },

  async downloadSigned(ctx, providerRequestId) {
    try {
      const res = await http(ctx).get(`${base(ctx)}/v2/client/document/download`, {
        headers: headers(ctx),
        params: { document_id: providerRequestId },
        responseType: 'arraybuffer',
        timeout: 60000,
      });
      return Buffer.from(res.data);
    } catch (err) {
      throw fromHttpError(err, NAME);
    }
  },
};

export default digio;
