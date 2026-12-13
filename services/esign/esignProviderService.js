// File: services/esign/esignProviderService.js
// Aadhaar e-sign and e-stamp through the company's OWN provider account
// (Leegality or Digio). PropVantage has no provider account of its own.
//
//   connect     — the owner pastes their keys; they are tested first and
//                 stored encrypted only if the provider accepts them
//   send        — the document goes to the provider with the signers, each
//                 signer's method (Aadhaar / DSC / electronic) and, if asked,
//                 an e-stamp of the state and value the company chose
//   updates     — the provider calls the company's private web address; every
//                 call is recorded (received / accepted / duplicate / rejected)
//                 and PropVantage then asks the provider directly for the true
//                 state, so a forged call can never mark anything signed
//   signed file — downloaded from the provider exactly as it is (its digital
//                 signatures stay valid), fingerprinted, stored and filed.
//
// Keys never leave the server: screens see only the last 4 characters, and
// nothing here logs them.

import EsignProviderConnection from '../../models/esignProviderConnectionModel.js';
import EsignRequest from '../../models/esignRequestModel.js';
import EsignInboundRecord from '../../models/esignInboundRecordModel.js';
import { encrypt, decrypt } from '../../utils/encryption.js';
import { getProvider } from './providers/index.js';
import { ProviderError } from './providers/providerError.js';
import { newToken, hashToken, looksLikeToken, sha256, maskEmail } from './esignTokens.js';
import { formatIST } from './esignEvidence.js';
import { putPdf, fileSignedCopy } from './esignStorage.js';
import { isPdfBuffer } from './esignPdf.js';
import { SignError } from './esignService.js';

export const MAX_CALLBACK_BYTES = 1024 * 1024; // 1 MB

export const callbackBase = () =>
  (process.env.PUBLIC_API_BASE_URL || 'https://api.prop-vantage.com').trim().replace(/\/+$/, '');

export const callbackUrlFor = (token) => `${callbackBase()}/api/public/esign/callback/${token}`;

const last4 = (v) => {
  const s = String(v || '');
  return s.length > 4 ? s.slice(-4) : '';
};

// ─── Connection ──────────────────────────────────────────────────────────────

/** Decrypted keys and settings for talking to the provider. */
export const contextFor = (connection, extra = {}) => {
  const stored = connection.credentials || {};
  const credentials = Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, decrypt(String(v))]));
  return {
    mode: connection.mode,
    credentials,
    settings: { profileId: connection.defaults?.profileId || '' },
    ...extra,
  };
};

/** What the owner's screen may see. Never any key; the private address only when asked. */
export const presentConnection = (c, { callbackUrl = null } = {}) => {
  if (!c) return null;
  const provider = getProvider(c.provider);
  return {
    id: String(c._id),
    provider: c.provider,
    providerName: provider?.name || c.provider,
    verified: Boolean(provider?.verified) || Boolean(c.provenAt),
    provenAt: c.provenAt || null,
    mode: c.mode,
    status: c.status,
    credentialHint: c.credentialHint || '',
    defaults: {
      signMethod: c.defaults?.signMethod || 'aadhaar',
      stampState: c.defaults?.stampState || '',
      stampSeries: c.defaults?.stampSeries || '',
      profileId: c.defaults?.profileId || '',
    },
    hasUpdateCheck: Boolean(c.updateCheck),
    callbackUrl,
    callbackIssuedAt: c.callbackIssuedAt || null,
    callbackHelp: provider?.callbackHelp || '',
    lastTestedAt: c.lastTestedAt || null,
    lastTestOk: c.lastTestOk ?? null,
    lastTestMessage: c.lastTestMessage || '',
    connectedAt: c.createdAt || null,
  };
};

/** Splits what the owner typed into secret keys (encrypted) and plain settings. */
export const readCredentialInput = (provider, input = {}) => {
  const secrets = {};
  const plain = {};
  for (const field of provider.credentialFields) {
    const raw = typeof input[field.key] === 'string' ? input[field.key].trim() : '';
    if (!raw) {
      if (field.required) throw new SignError(`${field.label} is needed.`);
      continue;
    }
    if (raw.length > 1024 || /\s/.test(raw)) throw new SignError(`${field.label} does not look right. Paste it exactly as shown, with no spaces.`);
    if (field.secret) secrets[field.key] = raw;
    else plain[field.key] = raw;
  }
  return { secrets, plain };
};

/**
 * Connects (or replaces) the organisation's provider account. The keys are
 * tested first; nothing is saved unless the provider accepts them.
 */
export const connectProvider = async ({ organization, userId, providerId, mode, credentials, http }) => {
  const provider = getProvider(providerId);
  if (!provider) throw new SignError('Please choose Leegality or Digio.');
  const { secrets, plain } = readCredentialInput(provider, credentials);
  const useMode = mode === 'live' ? 'live' : 'sandbox';
  const ctx = { mode: useMode, credentials: { ...secrets, ...plain }, settings: { profileId: plain.profileId || '' }, http };

  let message;
  try {
    ({ message } = await provider.testConnection(ctx));
  } catch (err) {
    if (err instanceof ProviderError) throw new SignError(err.message, 400);
    throw err;
  }

  const token = newToken();
  const firstSecret = secrets[provider.credentialFields.find((f) => f.secret)?.key];
  const update = {
    organization,
    provider: provider.id,
    mode: useMode,
    status: 'connected',
    credentials: Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, encrypt(v)])),
    credentialHint: last4(firstSecret),
    updateCheck: Boolean(secrets.privateSalt || secrets.webhookSecret),
    callbackTokenHash: hashToken(token),
    callbackTokenEnc: encrypt(token),
    callbackIssuedAt: new Date(),
    'defaults.profileId': plain.profileId || '',
    lastTestedAt: new Date(),
    lastTestOk: true,
    lastTestMessage: message,
    provenAt: null,
    connectedBy: userId,
  };
  const connection = await EsignProviderConnection.findOneAndUpdate(
    { organization },
    { $set: update },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return { connection, callbackUrl: callbackUrlFor(token), message };
};

export const loadConnection = (organization, { secrets = false } = {}) => {
  const q = EsignProviderConnection.findOne({ organization });
  return secrets ? q.select('+credentials +callbackTokenEnc') : q;
};

export const callbackUrlOf = (connection) => {
  try {
    const token = decrypt(connection.callbackTokenEnc);
    return looksLikeToken(token) ? callbackUrlFor(token) : null;
  } catch {
    return null;
  }
};

/** Tests the saved keys again and records the result. */
export const testSavedConnection = async (organization, { http } = {}) => {
  const c = await loadConnection(organization, { secrets: true });
  if (!c) throw new SignError('No provider is connected yet.', 404);
  const provider = getProvider(c.provider);
  const now = new Date();
  try {
    const { message } = await provider.testConnection(contextFor(c, { http }));
    c.status = 'connected';
    c.lastTestOk = true;
    c.lastTestMessage = message;
  } catch (err) {
    c.status = 'error';
    c.lastTestOk = false;
    c.lastTestMessage = err instanceof ProviderError ? err.message : 'The test could not be completed. Please try again.';
  }
  c.lastTestedAt = now;
  await c.save();
  return c;
};

/** A new private address; the old one stops working at once. */
export const regenerateCallback = async (organization) => {
  const c = await loadConnection(organization, { secrets: true });
  if (!c) throw new SignError('No provider is connected yet.', 404);
  const token = newToken();
  c.callbackTokenHash = hashToken(token);
  c.callbackTokenEnc = encrypt(token);
  c.callbackIssuedAt = new Date();
  await c.save();
  return { connection: c, callbackUrl: callbackUrlFor(token) };
};

export const saveProviderDefaults = async (organization, input = {}) => {
  const c = await loadConnection(organization);
  if (!c) throw new SignError('No provider is connected yet.', 404);
  if (input.signMethod !== undefined) {
    if (!['aadhaar', 'dsc', 'virtual'].includes(input.signMethod)) throw new SignError('Please choose how people sign.');
    c.defaults.signMethod = input.signMethod;
  }
  for (const key of ['stampState', 'stampSeries', 'profileId']) {
    if (input[key] !== undefined) {
      const v = String(input[key] || '').trim();
      if (v.length > 100) throw new SignError('That value is too long.');
      c.defaults[key] = v;
    }
  }
  await c.save();
  return c;
};

export const disconnectProvider = async (organization) => {
  const res = await EsignProviderConnection.deleteOne({ organization });
  return res.deletedCount > 0;
};

// ─── Sending through the provider ────────────────────────────────────────────

/**
 * Stamp details as the company entered them. The value is never worked out
 * by PropVantage; it must be the amount the company has decided on.
 */
export const readStampInput = (input, defaults = {}) => {
  let s = input;
  if (typeof s === 'string') {
    try { s = JSON.parse(s); } catch { s = null; }
  }
  if (!s || !(s.wanted === true || s.wanted === 'true')) return { wanted: false };
  const state = String(s.state || defaults.stampState || '').trim().slice(0, 60);
  if (!state) throw new SignError('Please choose the state for the e-stamp.');
  const value = Number(s.value);
  if (!Number.isFinite(value) || value < 0 || value > 1e9) throw new SignError('Please enter the stamp value you have decided on, in rupees.');
  const clip = (v, n = 200) => String(v || '').trim().slice(0, n);
  return {
    wanted: true,
    state,
    value: Math.round(value * 100) / 100,
    articleCode: clip(s.articleCode, 60),
    description: clip(s.description),
    firstParty: clip(s.firstParty, 120),
    secondParty: clip(s.secondParty, 120),
    paidBy: clip(s.paidBy, 120),
    series: clip(s.series || defaults.stampSeries, 60),
  };
};

/** Used by esignService.createRequest for method 'provider'. Mutates request. */
export const startProviderRequest = async ({ request, buffer, fileName, stampInput, expiresInDays, http }) => {
  const c = await loadConnection(request.organization, { secrets: true });
  if (!c) throw new SignError('Connect your Leegality or Digio account first (Settings → Sign documents).', 400);
  const provider = getProvider(c.provider);
  const stamp = readStampInput(stampInput, c.defaults || {});
  if (stamp.wanted && !provider.supportsStamp) throw new SignError(`${provider.name} e-stamp is not available here.`);

  let result;
  try {
    result = await provider.createRequest(contextFor(c, { http }), {
      fileName,
      pdfBase64: buffer.toString('base64'),
      title: request.title,
      reference: request.reference,
      signers: request.signers.map((s) => ({ name: s.name, email: s.email, phone: s.phone, signMethod: s.providerSignMethod || c.defaults?.signMethod || 'aadhaar', order: s.order })),
      sequential: request.signingOrder === 'sequential',
      expiresInDays,
      stamp,
    });
  } catch (err) {
    if (err instanceof ProviderError) throw new SignError(err.message, 502);
    throw err;
  }
  if (!result?.providerRequestId) throw new SignError(`${provider.name} did not accept the document. Please try again.`, 502);

  const now = new Date();
  request.provider = provider.id;
  request.providerRequestId = result.providerRequestId;
  request.providerStatus = result.status || 'in_progress';
  request.stamp = { ...stamp, series: undefined };
  for (const s of request.signers) {
    const match = (result.signers || []).find((x) => x.email === s.email);
    s.status = 'sent';
    s.sentAt = now;
    s.providerSignUrl = match?.signUrl || '';
    s.providerSignerId = match?.providerSignerId || '';
  }
  request.events.push({ at: now, type: 'sent', note: `Sent to ${provider.name}${stamp.wanted ? ` with an e-stamp (${stamp.state}, Rs. ${stamp.value})` : ''}` });
  return request;
};

// ─── Updates from the provider ───────────────────────────────────────────────

const record = (data) => EsignInboundRecord.create(data).catch(() => null);

/**
 * Applies the provider's own view of a request. Returns 'completed' |
 * 'updated' | 'unchanged'. Downloads and files the signed copy once complete.
 */
export const applyProviderState = async ({ request: r, connection, http }) => {
  const provider = getProvider(connection.provider);
  const ctx = contextFor(connection, { http });
  const state = await provider.fetchStatus(ctx, r.providerRequestId);
  const now = new Date();
  let changed = false;

  for (const s of r.signers) {
    const theirs = (state.signers || []).find((x) => x.email === s.email);
    if (!theirs || theirs.status === s.status || s.status === 'signed') continue;
    if (theirs.status === 'signed') {
      s.status = 'signed';
      s.signedAt = theirs.at ? new Date(theirs.at) : now;
      s.evidence = {
        email: s.email,
        method: `provider:${provider.id}:${s.providerSignMethod || 'aadhaar'}`,
        signedAt: s.signedAt,
        signedAtIST: formatIST(s.signedAt),
        documentHashBefore: r.original?.sha256,
        providerReference: s.providerSignerId || '',
      };
      r.events.push({ at: now, type: 'signed', signer: s._id, note: `Signed through ${provider.name}` });
      changed = true;
    } else if (theirs.status === 'declined' && s.status !== 'declined') {
      s.status = 'declined';
      s.declinedAt = now;
      r.events.push({ at: now, type: 'declined', signer: s._id, note: `Declined on ${provider.name}` });
      changed = true;
    } else if (theirs.status === 'expired' && !['expired', 'declined'].includes(s.status)) {
      s.status = 'expired';
      changed = true;
    }
  }

  if (state.status === 'declined' && r.status === 'in_progress') { r.status = 'declined'; changed = true; }
  if (state.status === 'expired' && r.status === 'in_progress') { r.status = 'expired'; changed = true; }
  r.providerStatus = state.status;

  if (state.status === 'completed' && !r.signed?.s3Key) {
    const file = await provider.downloadSigned(ctx, r.providerRequestId, state);
    if (!isPdfBuffer(file)) throw new ProviderError(`${provider.name} sent back a file that is not a PDF.`);
    const after = sha256(file);
    const fileName = `${r.reference}-signed.pdf`;
    const stored = await putPdf({ organization: r.organization, folder: 'signed', fileName, buffer: file });
    let fileId = null;
    try {
      fileId = await fileSignedCopy({ request: r, s3Key: stored.s3Key, url: stored.url, size: file.length, sha256: after, fileName });
    } catch (err) {
      console.error('[esign] filing the provider copy failed:', err.message);
    }
    for (const s of r.signers) {
      if (s.status !== 'signed') {
        s.status = 'signed';
        s.signedAt = s.signedAt || now;
        s.evidence = { email: s.email, method: `provider:${provider.id}:${s.providerSignMethod || 'aadhaar'}`, signedAt: s.signedAt, signedAtIST: formatIST(s.signedAt), documentHashBefore: r.original?.sha256 };
      }
      s.evidence = { ...(s.evidence?.toObject ? s.evidence.toObject() : s.evidence || {}), documentHashAfter: after };
    }
    r.signed = { s3Key: stored.s3Key, fileName, size: file.length, sha256: after, source: 'provider', fileId };
    r.status = 'completed';
    r.completedAt = now;
    r.events.push({ at: now, type: 'completed', note: `Signed copy received from ${provider.name}` });
    await r.save();
    if (!connection.provenAt) {
      await EsignProviderConnection.updateOne({ _id: connection._id }, { $set: { provenAt: now } });
    }
    return 'completed';
  }
  if (changed) {
    r.events.push({ at: now, type: 'provider_update', note: `${provider.name}: ${state.status}` });
    await r.save();
    return 'updated';
  }
  return 'unchanged';
};

/** "Check now" from the sender's screen, for provider requests. */
export const refreshProviderRequest = async (r, { http } = {}) => {
  if (r.method !== 'provider') throw new SignError('Only Aadhaar e-sign requests are checked with a provider.', 400);
  const c = await loadConnection(r.organization, { secrets: true });
  if (!c || c.provider !== r.provider) throw new SignError('The provider account used for this request is no longer connected.', 409);
  try {
    return await applyProviderState({ request: r, connection: c, http });
  } catch (err) {
    if (err instanceof ProviderError) throw new SignError(err.message, 502);
    throw err;
  }
};

/**
 * Handles one call to a company's private address. Always records what
 * arrived. Returns { status, body } for the HTTP reply.
 */
export const handleCallback = async ({ token, rawBody, headers = {}, ip = '', http }) => {
  const size = rawBody ? rawBody.length : 0;
  if (!looksLikeToken(token)) {
    await record({ outcome: 'rejected', reason: 'The address is not a PropVantage private address.', ipAddress: ip, size });
    return { status: 404, body: { success: false, message: 'Unknown address.' } };
  }
  const connection = await EsignProviderConnection.findOne({ callbackTokenHash: hashToken(token) }).select('+credentials');
  if (!connection) {
    await record({ outcome: 'rejected', reason: 'This private address is not in use (it may have been replaced).', ipAddress: ip, size });
    return { status: 404, body: { success: false, message: 'Unknown address.' } };
  }
  const base = { organization: connection.organization, provider: connection.provider, ipAddress: ip, size };
  if (size > MAX_CALLBACK_BYTES) {
    await record({ ...base, outcome: 'rejected', reason: 'The update was too large.' });
    return { status: 413, body: { success: false, message: 'Too large.' } };
  }

  let body;
  try {
    body = JSON.parse(rawBody ? rawBody.toString('utf8') : '');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
  } catch {
    await record({ ...base, outcome: 'rejected', reason: 'The update could not be read.' });
    return { status: 400, body: { success: false, message: 'Could not read the update.' } };
  }

  const provider = getProvider(connection.provider);
  const ctx = contextFor(connection, { http });
  const check = provider.verifyCallback(ctx, { rawBody, headers, body });
  if (!check.ok) {
    await record({ ...base, outcome: 'rejected', reason: check.reason });
    return { status: 401, body: { success: false, message: 'Check failed.' } };
  }

  const parsed = provider.parseCallback(body);
  const common = { ...base, eventKey: parsed.eventKey, providerRequestId: parsed.providerRequestId, providerStatus: parsed.rawStatus, summary: parsed.summary };
  if (!parsed.providerRequestId) {
    await record({ ...common, outcome: 'rejected', reason: 'The update did not say which document it is about.' });
    return { status: 400, body: { success: false, message: 'No document number.' } };
  }

  const dup = await EsignInboundRecord.findOne({ organization: connection.organization, eventKey: parsed.eventKey, outcome: 'accepted' }).select('_id').lean();
  if (dup) {
    await record({ ...common, outcome: 'duplicate', reason: 'Already received.' });
    return { status: 200, body: { success: true, duplicate: true } };
  }

  const r = await EsignRequest.findOne({ organization: connection.organization, provider: connection.provider, providerRequestId: parsed.providerRequestId });
  if (!r) {
    await record({ ...common, outcome: 'rejected', reason: 'No document sent from PropVantage has this number.' });
    return { status: 404, body: { success: false, message: 'Unknown document.' } };
  }

  try {
    const result = await applyProviderState({ request: r, connection, http });
    await record({ ...common, request: r._id, outcome: 'accepted', reason: result === 'unchanged' ? 'Nothing new.' : result === 'completed' ? 'Signed copy received and saved.' : 'Signer status updated.' });
    return { status: 200, body: { success: true } };
  } catch (err) {
    // Could not confirm with the provider: keep the record and ask them to try again.
    await record({ ...common, request: r._id, outcome: 'received', reason: `Could not confirm with ${provider.name} yet: ${err instanceof ProviderError ? err.message : 'unexpected problem'}` });
    return { status: 503, body: { success: false, message: 'Please retry.' } };
  }
};

/** The update log for the owner's screen. */
export const listInbound = async (organization, { limit = 50 } = {}) => {
  const rows = await EsignInboundRecord.find({ organization }).sort({ createdAt: -1 }).limit(Math.min(200, Math.max(1, limit))).lean();
  return rows.map((x) => ({
    id: String(x._id),
    at: x.createdAt,
    outcome: x.outcome,
    reason: x.reason,
    summary: x.summary,
    providerRequestId: x.providerRequestId,
    requestId: x.request ? String(x.request) : null,
    ipAddress: x.ipAddress,
  }));
};

export { maskEmail };

export default {
  connectProvider, testSavedConnection, regenerateCallback, saveProviderDefaults, disconnectProvider,
  startProviderRequest, refreshProviderRequest, handleCallback, listInbound, presentConnection, callbackUrlOf,
  readStampInput, readCredentialInput, contextFor,
};
