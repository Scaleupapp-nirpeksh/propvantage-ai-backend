// File: services/esign/providers/leegality.js
// Leegality adapter — Aadhaar eSign, DSC and virtual signatures, with e-stamp.
//
// NOT YET TRIED WITH A REAL ACCOUNT. Written from Leegality's public API
// (v3.0) as best known: create a signing request with invitees, read the
// document's details, download the signed file, and receive updates on a
// web address the company registers in its Leegality dashboard.
// Every request/response shape lives in this one file so it can be corrected
// quickly once tried against a real account.
//
//   Base:      https://app1.leegality.com/api/v3.0   (live)
//              https://sandbox.leegality.com/api/v3.0 (sandbox)
//   Auth:      header X-Auth-Token: <auth token>
//   Create:    POST /sign/request
//   Details:   GET  /document/details?documentId=<id>
//   Updates:   POST to our private address; body carries documentId and a
//              "mac" = HMAC-SHA1(private salt, documentId)

import crypto from 'crypto';
import axios from 'axios';
import { ProviderError, fromHttpError } from './providerError.js';

const NAME = 'Leegality';
const BASE = {
  live: 'https://app1.leegality.com/api/v3.0',
  sandbox: 'https://sandbox.leegality.com/api/v3.0',
};

const http = (ctx) => ctx.http || axios;
const headers = (ctx) => ({ 'X-Auth-Token': ctx.credentials.authToken, 'Content-Type': 'application/json' });
const base = (ctx) => BASE[ctx.mode === 'live' ? 'live' : 'sandbox'];

const SIGN_TYPE = { aadhaar: 'AADHAAR', dsc: 'DSC', virtual: 'VIRTUAL' };

/** Leegality answers 200 with { status: 0, messages: [...] } on failure. */
const unwrap = (res) => {
  const body = res?.data || {};
  if (body.status === 1 || body.status === '1') return body.data || {};
  const msg = Array.isArray(body.messages) && body.messages.length ? body.messages.map((m) => m.message || m).join(' ') : '';
  throw new ProviderError(`${NAME} could not do this${msg ? `: ${String(msg).slice(0, 200)}` : '.'}`, { detail: msg });
};

const leegality = {
  id: 'leegality',
  name: NAME,
  verified: false,
  description: 'Aadhaar e-sign, digital signature (DSC) and e-stamp through your own Leegality account.',
  credentialFields: [
    { key: 'authToken', label: 'Your key from Leegality (Auth token)', help: 'Leegality dashboard → API settings → Auth token.', secret: true, required: true },
    { key: 'privateSalt', label: 'Private salt from Leegality', help: 'Used to check that updates really come from Leegality. Leegality dashboard → API settings → Private salt.', secret: true, required: false },
    { key: 'profileId', label: 'Workflow id (profile id)', help: 'The Leegality workflow to use: it decides the signature types, stamp series and the emails Leegality sends.', secret: false, required: true },
  ],
  signMethods: ['aadhaar', 'dsc', 'virtual'],
  supportsStamp: true,
  callbackHelp: 'In your Leegality dashboard, open API settings → Webhooks and paste this private address as the webhook address for document updates.',

  async testConnection(ctx) {
    try {
      // A lookup for a document that does not exist: a wrong key gives 401/403,
      // a working key gives "not found".
      const res = await http(ctx).get(`${base(ctx)}/document/details`, {
        headers: headers(ctx),
        params: { documentId: 'PROPVANTAGE-CONNECTION-TEST' },
        timeout: 20000,
        validateStatus: (s) => s < 500,
      });
      if (res.status === 401 || res.status === 403) throw fromHttpError({ response: { status: res.status } }, NAME);
      return { message: `${NAME} accepted your key.` };
    } catch (err) {
      throw fromHttpError(err, NAME);
    }
  },

  async createRequest(ctx, { fileName, pdfBase64, reference, signers, sequential, expiresInDays, stamp }) {
    const body = {
      profileId: ctx.settings?.profileId || ctx.credentials.profileId,
      file: { name: String(fileName || 'document').replace(/\.pdf$/i, '').slice(0, 100), file: pdfBase64 },
      irn: reference,
      invitees: signers.map((s) => ({
        name: s.name,
        email: s.email,
        phone: String(s.phone || '').replace(/\D/g, '').slice(-10) || undefined,
        signatureType: SIGN_TYPE[s.signMethod] || 'AADHAAR',
      })),
      signingOrder: sequential ? 'SEQUENTIAL' : 'PARALLEL',
      expiryDays: expiresInDays,
    };
    if (stamp?.wanted) {
      // Values are exactly what the company entered; nothing is worked out here.
      body.stamp = {
        series: stamp.series || undefined,
        state: stamp.state,
        amount: stamp.value,
        articleCode: stamp.articleCode || undefined,
        description: stamp.description || undefined,
        firstParty: stamp.firstParty || undefined,
        secondParty: stamp.secondParty || undefined,
        stampDutyPaidBy: stamp.paidBy || undefined,
      };
    }
    if (!body.profileId) throw new ProviderError('Please add your Leegality workflow id in the provider settings first.');
    let data;
    try {
      const res = await http(ctx).post(`${base(ctx)}/sign/request`, body, { headers: headers(ctx), timeout: 60000 });
      data = unwrap(res);
    } catch (err) {
      throw fromHttpError(err, NAME);
    }
    const invitees = Array.isArray(data.invitees) ? data.invitees : [];
    return {
      providerRequestId: String(data.documentId || ''),
      status: 'in_progress',
      signers: invitees.map((i) => ({ email: String(i.email || '').toLowerCase(), signUrl: i.signUrl || '', providerSignerId: i.signUrl || '' })),
    };
  },

  /**
   * Checks an update really came from Leegality. With a private salt saved,
   * the update must carry mac = HMAC-SHA1(salt, documentId).
   */
  verifyCallback(ctx, { body }) {
    const salt = ctx.credentials?.privateSalt;
    if (!salt) return { ok: true, checked: false };
    const mac = String(body?.mac || '');
    const documentId = String(body?.documentId || '');
    if (!mac || !documentId) return { ok: false, reason: 'The update had no Leegality check code.' };
    const expected = crypto.createHmac('sha1', salt).update(documentId).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(mac.toLowerCase());
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'The update\'s Leegality check code did not match.' };
    return { ok: true, checked: true };
  },

  /** Reads an update body into one shape. */
  parseCallback(body = {}) {
    const providerRequestId = String(body.documentId || body.document_id || '');
    const type = String(body.webhookType || body.action || body.status || body.event || '').toLowerCase();
    let status = 'in_progress';
    if (/complete/.test(type)) status = 'completed';
    else if (/success|sign/.test(type)) status = 'signed';
    else if (/reject|declin/.test(type)) status = 'declined';
    else if (/expir/.test(type)) status = 'expired';
    const who = body.request || body.invitee || {};
    const signerUpdates = who.email || body.email
      ? [{ email: String(who.email || body.email).toLowerCase(), name: who.name || body.name || '', status: status === 'completed' ? 'signed' : status, reason: who.rejectionReason || body.reason || '' }]
      : [];
    const eventKey = body.eventId || body.webhookId || `${providerRequestId}:${type}:${signerUpdates[0]?.email || ''}`;
    return { eventKey: String(eventKey), providerRequestId, status, rawStatus: type, signerUpdates, summary: `${NAME}: ${type || 'update'}${signerUpdates[0]?.email ? ` for ${signerUpdates[0].email}` : ''}` };
  },

  /** The provider's own view of a request — trusted over anything an update says. */
  async fetchStatus(ctx, providerRequestId) {
    let data;
    try {
      const res = await http(ctx).get(`${base(ctx)}/document/details`, { headers: headers(ctx), params: { documentId: providerRequestId }, timeout: 30000 });
      data = unwrap(res);
    } catch (err) {
      throw fromHttpError(err, NAME);
    }
    const list = data.requests || data.invitations || data.invitees || [];
    const signers = list.map((r) => ({
      email: String(r.email || '').toLowerCase(),
      status: r.signed || r.status === 'SIGNED' ? 'signed' : r.rejected || r.status === 'REJECTED' ? 'declined' : r.expired || r.status === 'EXPIRED' ? 'expired' : 'sent',
      at: r.signedAt || r.signDate || null,
    }));
    const done = String(data.status || '').toUpperCase() === 'COMPLETED' || (signers.length > 0 && signers.every((s) => s.status === 'signed'));
    return {
      status: done ? 'completed' : signers.some((s) => s.status === 'declined') ? 'declined' : 'in_progress',
      signers,
      files: Array.isArray(data.files) ? data.files : [],
    };
  },

  async downloadSigned(ctx, providerRequestId, known) {
    const state = known?.files?.length ? known : await leegality.fetchStatus(ctx, providerRequestId);
    const first = state.files?.[0];
    const b64 = typeof first === 'string' ? first : first?.file || first?.content || '';
    if (!b64) throw new ProviderError('Leegality has not made the signed file available yet.');
    return Buffer.from(b64, 'base64');
  },
};

export default leegality;
