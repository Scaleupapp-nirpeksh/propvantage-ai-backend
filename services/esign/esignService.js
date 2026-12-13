// File: services/esign/esignService.js
// "Sign documents" — the whole signing flow for PropVantage's own one-time-code
// signing, plus the shared pieces (links, presentation, expiry, finishing).
//
//   create → each signer gets a private link (in order, or all at once)
//   signer opens link → reads the document → asks for a code (email)
//   → types name, ticks "I agree", enters the code → signed
//   everyone signed → final PDF with certificate is built, stored, filed with
//   the record, and everyone gets the signed copy.
//
// Every side effect that is not the signature itself (emails, notifications)
// is best-effort: a failed email never loses a signature.

import mongoose from 'mongoose';
import EsignRequest from '../../models/esignRequestModel.js';
import Organization from '../../models/organizationModel.js';
import User from '../../models/userModel.js';
import { encrypt, decrypt } from '../../utils/encryption.js';
import { sendEmail } from '../../utils/emailService.js';
import { createNotification } from '../notificationService.js';
import {
  newToken, hashToken, looksLikeToken, sha256, issueCode, canSendCode, checkCode,
  expiryFrom, clampExpiryDays, isPast, maskEmail, maskPhone, newReference, SIGNED_COPY_DAYS, MAX_CODE_ATTEMPTS,
} from './esignTokens.js';
import {
  LEGAL_NOTE, LEGAL_NOTE_POINTS, consentText, formatIST, buildEvidence, cleanSignatureImage, clientIp,
  ROLE_LABELS, KIND_LABELS, methodLabel, missingEvidence,
} from './esignEvidence.js';
import { inspectPdf, buildSignedPdf, PdfProblem } from './esignPdf.js';
import { putPdf, getPdf, fileSignedCopy } from './esignStorage.js';
import { inviteEmail, codeEmail, signedCopyEmail, senderUpdateEmail, cancelledEmail } from './esignEmails.js';
import { sendSigningCodeBySms, smsAvailable } from './esignSms.js';
import { loadLinkedRecord, buildDocument, SourceProblem } from './esignDocuments.js';
import { DOCUMENT_KINDS, SIGNER_ROLES } from '../../models/esignRequestModel.js';

export { LEGAL_NOTE, LEGAL_NOTE_POINTS };

/** Errors with a plain message and an HTTP status, shown to the person as-is. */
export class SignError extends Error {
  constructor(message, status = 400, code = '') {
    super(message);
    this.name = 'SignError';
    this.status = status;
    this.code = code;
  }
}

export const MAX_SIGNERS = 10;
const OPEN_SIGNER = ['sent', 'opened'];

// ─── Links ───────────────────────────────────────────────────────────────────

export const publicBase = () =>
  (process.env.PUBLIC_SIGN_BASE_URL || process.env.FRONTEND_URL || (process.env.CLIENT_URL || '').split(',')[0] || 'http://localhost:3000')
    .trim()
    .replace(/\/+$/, '');

export const signLink = (token) => `${publicBase()}/sign/${token}`;
export const verifyLink = () => `${publicBase()}/verify-document`;
export const senderLink = (requestId) => `${publicBase()}/documents/signing/${requestId}`;

// ─── Presentation ────────────────────────────────────────────────────────────

const signerView = (s, { detail = false } = {}) => {
  const e = s.evidence || {};
  const out = {
    id: String(s._id),
    name: s.name,
    email: s.email,
    phone: s.phone || '',
    role: s.role,
    roleLabel: ROLE_LABELS[s.role] || 'Signer',
    order: s.order,
    status: s.status,
    sentAt: s.sentAt || null,
    firstOpenedAt: s.firstOpenedAt || null,
    lastOpenedAt: s.lastOpenedAt || null,
    signedAt: s.signedAt || null,
    declinedAt: s.declinedAt || null,
    declineReason: s.declineReason || '',
    reminderCount: s.reminderCount || 0,
    lastReminderAt: s.lastReminderAt || null,
    locked: Boolean(s.otp?.lockedAt),
    providerSignMethod: s.providerSignMethod,
    providerSignUrl: s.providerSignUrl || '',
  };
  if (detail) {
    out.audit = {
      typedName: e.typedName || '',
      email: e.email || '',
      method: e.method || '',
      methodLabel: e.method ? methodLabel(e.method) : '',
      codeVerified: Boolean(e.codeVerified),
      codeVerifiedAt: e.codeVerifiedAt || null,
      signedAtIST: e.signedAtIST || '',
      ipAddress: e.ipAddress || '',
      device: e.device || '',
      userAgent: e.userAgent || '',
      documentViewedAt: e.documentViewedAt || null,
      documentHashBefore: e.documentHashBefore || '',
      documentHashAfter: e.documentHashAfter || '',
      inPerson: Boolean(e.inPerson),
      hasDrawnSignature: Boolean(e.signatureImage),
      consentText: e.consentText || '',
    };
  }
  return out;
};

/** What the sender's screens see. Never includes link tokens or code hashes. */
export const presentRequest = (doc, { detail = false } = {}) => {
  const r = doc?.toObject ? doc.toObject() : doc;
  const signers = (r.signers || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  const signed = signers.filter((s) => s.status === 'signed').length;
  const out = {
    id: String(r._id),
    reference: r.reference,
    title: r.title,
    message: r.message || '',
    documentKind: r.documentKind,
    documentKindLabel: KIND_LABELS[r.documentKind] || 'Document',
    linkedKind: r.linkedKind,
    linkedId: r.linkedId ? String(r.linkedId) : null,
    linkedLabel: r.linkedLabel || '',
    method: r.method,
    methodLabel: r.method === 'provider' ? `Aadhaar e-sign through ${r.provider === 'digio' ? 'Digio' : r.provider === 'leegality' ? 'Leegality' : 'your provider'}` : 'One-time code by email',
    provider: r.provider || '',
    signingOrder: r.signingOrder,
    status: r.status,
    expiresAt: r.expiresAt,
    createdAt: r.createdAt,
    createdByName: r.createdByName || '',
    completedAt: r.completedAt || null,
    cancelledAt: r.cancelledAt || null,
    cancelReason: r.cancelReason || '',
    failureReason: r.failureReason || '',
    progress: { signed, total: signers.length },
    hasSignedCopy: Boolean(r.signed?.s3Key),
    pageCount: r.original?.pageCount || null,
    signers: signers.map((s) => signerView(s, { detail })),
  };
  if (detail) {
    out.original = { fileName: r.original?.fileName || '', sha256: r.original?.sha256 || '', pageCount: r.original?.pageCount || null, source: r.original?.source || '' };
    out.signedFile = r.signed?.s3Key ? { fileName: r.signed.fileName, sha256: r.signed.sha256, size: r.signed.size, fileId: r.signed.fileId ? String(r.signed.fileId) : null } : null;
    out.stamp = r.stamp?.wanted ? { ...r.stamp } : null;
    out.providerStatus = r.providerStatus || '';
    out.events = (r.events || []).slice(-100).map((ev) => ({
      at: ev.at,
      type: ev.type,
      signerId: ev.signer ? String(ev.signer) : null,
      note: ev.note || '',
    }));
    out.legalNote = LEGAL_NOTE;
  }
  return out;
};

// ─── Expiry ──────────────────────────────────────────────────────────────────

/** Marks an overdue request expired (in memory). Returns true if it changed. */
export const expireIfDue = (r, now = new Date()) => {
  if (r.status !== 'in_progress' || !isPast(r.expiresAt, now)) return false;
  r.status = 'expired';
  for (const s of r.signers || []) {
    if (['waiting', 'sent', 'opened'].includes(s.status)) s.status = 'expired';
  }
  r.events.push({ at: now, type: 'expired', note: 'The signing period ended.' });
  return true;
};

/** Expires every overdue request of an organisation in two quick updates. */
export const expireOverdue = async (organization, now = new Date()) => {
  const overdue = { organization, status: 'in_progress', expiresAt: { $lte: now } };
  const ids = await EsignRequest.find(overdue).select('_id').limit(500).lean();
  if (!ids.length) return 0;
  const _ids = ids.map((d) => d._id);
  await EsignRequest.updateMany(
    { _id: { $in: _ids }, status: 'in_progress' },
    {
      $set: { status: 'expired', 'signers.$[s].status': 'expired' },
      $push: { events: { at: now, type: 'expired', note: 'The signing period ended.' } },
    },
    { arrayFilters: [{ 's.status': { $in: ['waiting', 'sent', 'opened'] } }] }
  );
  return _ids.length;
};

// ─── Validation of what the sender typed ─────────────────────────────────────

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Cleans and checks the signer list. Throws SignError with a plain message. */
export const normaliseSigners = (raw, { method = 'otp' } = {}) => {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { throw new SignError('The list of signers could not be read. Please try again.'); }
  }
  if (!Array.isArray(list) || list.length === 0) throw new SignError('Add at least one person to sign.');
  if (list.length > MAX_SIGNERS) throw new SignError(`At most ${MAX_SIGNERS} people can sign one document.`);
  const seen = new Set();
  return list.map((s, i) => {
    const name = String(s?.name || '').replace(/\s+/g, ' ').trim();
    const email = String(s?.email || '').trim().toLowerCase();
    const phone = String(s?.phone || '').replace(/[^\d+]/g, '').slice(0, 15);
    if (name.length < 2 || name.length > 120) throw new SignError(`Please enter the full name of signer ${i + 1}.`);
    if (!EMAIL_RE.test(email) || email.length > 200) throw new SignError(`Please enter a correct email for ${name}. The signing code is sent there.`);
    if (seen.has(email)) throw new SignError(`${email} is listed twice. Each signer needs their own email.`);
    seen.add(email);
    const role = SIGNER_ROLES.includes(s?.role) ? s.role : 'other';
    const order = Number.isInteger(Number(s?.order)) && Number(s.order) >= 1 ? Number(s.order) : i + 1;
    // Provider signing only. Aadhaar's own code goes to the number linked with
    // Aadhaar, so a phone here is optional.
    const wanted = s?.signMethod || s?.providerSignMethod;
    const providerSignMethod = method === 'provider' && ['aadhaar', 'dsc', 'virtual'].includes(wanted) ? wanted : 'aadhaar';
    return { name, email, phone, role, order, providerSignMethod };
  });
};

/** Orders: sequential → 1..n in the given order; parallel → everyone 1. */
export const applyOrder = (signers, signingOrder) =>
  signers.map((s, i) => ({ ...s, order: signingOrder === 'parallel' ? 1 : i + 1 }));

/** Which signers should hold a live link now: the lowest unsigned order group. */
export const dueSigners = (r) => {
  const pending = (r.signers || []).filter((s) => s.status === 'waiting');
  if (!pending.length) return [];
  const anyOpen = (r.signers || []).some((s) => OPEN_SIGNER.includes(s.status));
  if (r.signingOrder === 'parallel') return pending;
  if (anyOpen) {
    // In order: wait for everyone in the current group.
    const currentOrder = Math.min(...(r.signers || []).filter((s) => OPEN_SIGNER.includes(s.status)).map((s) => s.order));
    return pending.filter((s) => s.order === currentOrder);
  }
  const next = Math.min(...pending.map((s) => s.order));
  return pending.filter((s) => s.order === next);
};

// ─── Small helpers ───────────────────────────────────────────────────────────

const orgNameOf = async (organization) => (await Organization.findById(organization).select('name').lean())?.name || '';

const safeSend = async (mail, to) => {
  try {
    await sendEmail({ to, subject: mail.subject, html: mail.html, text: mail.text });
    return true;
  } catch (err) {
    console.error('[esign] email failed:', err.message);
    return false;
  }
};

const notify = (r, type, title, message, priority = 'medium') =>
  createNotification({
    organization: r.organization,
    recipient: r.createdBy,
    type,
    title,
    message,
    actionUrl: `/documents/signing/${r._id}`,
    relatedEntity: { entityType: 'EsignRequest', entityId: r._id, displayLabel: r.title },
    priority,
  }).catch(() => null);

const tokenOf = (signer) => {
  try {
    const t = decrypt(signer.tokenEnc);
    return looksLikeToken(t) ? t : null;
  } catch {
    return null;
  }
};

const giveToken = (signer, now = new Date()) => {
  const token = newToken();
  signer.tokenHash = hashToken(token);
  signer.tokenEnc = encrypt(token);
  signer.tokenIssuedAt = now;
  return token;
};

/**
 * Gives each due signer a live link. Mutates r (the caller saves); returns
 * [{ signer, token }] to email once the save has worked, so no email ever
 * carries a link the server does not know.
 */
export const activateDue = (r, now = new Date()) => {
  const due = dueSigners(r);
  return due.map((s) => {
    const token = tokenOf(s) || giveToken(s, now);
    s.status = 'sent';
    s.sentAt = now;
    r.events.push({ at: now, type: 'sent', signer: s._id, note: `Link sent to ${maskEmail(s.email)}` });
    return { signer: s, token };
  });
};

/** Emails the links handed out by activateDue. Best-effort; never throws. */
export const emailInvites = (r, activated, { orgName, senderName } = {}) => {
  if (r.method !== 'otp') return Promise.resolve();
  return Promise.all(activated.map(({ signer: s, token }) => safeSend(inviteEmail({
    signerName: s.name, orgName, senderName, title: r.title, message: r.message,
    link: signLink(token), expiresText: formatIST(r.expiresAt),
  }), s.email)));
};

// ─── Create ──────────────────────────────────────────────────────────────────

/**
 * Creates and sends a signing request.
 * @param {object} p
 * @param {object} p.user        req.user
 * @param {string} p.orgType     'builder' | 'channel_partner'
 * @param {Function} p.checkProject  throws if the user may not see a project
 * @param {object} p.body        fields from the form
 * @param {Buffer} [p.upload]    an uploaded PDF
 * @param {string} [p.uploadName]
 * @param {Function} [p.startProvider] provider path (services/esign/esignProviderService)
 */
export const createRequest = async ({ user, orgType, checkProject, body = {}, upload, uploadName, startProvider }) => {
  const organization = user.organization;
  const method = body.method === 'provider' ? 'provider' : 'otp';
  const documentKind = DOCUMENT_KINDS.includes(body.documentKind) ? body.documentKind : 'other';
  const linkedKind = body.linkedKind || 'none';
  const signingOrder = body.signingOrder === 'parallel' ? 'parallel' : 'sequential';

  let linked;
  try {
    linked = await loadLinkedRecord({ organization, orgType, checkProject }, linkedKind, body.linkedId);
  } catch (err) {
    if (err instanceof SourceProblem) throw new SignError(err.message, err.status);
    throw err;
  }

  // The document: an upload always wins; otherwise make it from the record.
  let buffer;
  let fileName;
  let source;
  if (upload) {
    buffer = upload;
    fileName = String(uploadName || 'document.pdf').replace(/[^\w .()-]+/g, '').slice(0, 120) || 'document.pdf';
    if (!/\.pdf$/i.test(fileName)) fileName += '.pdf';
    source = 'uploaded';
  } else {
    if (documentKind === 'other') throw new SignError('Please upload the PDF to send.');
    try {
      ({ buffer, fileName } = await buildDocument({ kind: documentKind, linkedKind, record: linked.record, organization, sourceId: body.sourceId }));
    } catch (err) {
      if (err instanceof SourceProblem) throw new SignError(err.message, err.status);
      throw err;
    }
    source = 'generated';
  }

  let pageCount;
  try {
    ({ pageCount } = await inspectPdf(buffer));
  } catch (err) {
    if (err instanceof PdfProblem) throw new SignError(err.message);
    throw err;
  }

  const signers = applyOrder(normaliseSigners(body.signers, { method }), signingOrder);
  const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    || [KIND_LABELS[documentKind], linked.label].filter(Boolean).join(' - ').slice(0, 200)
    || 'Document';
  const message = String(body.message || '').trim().slice(0, 1000);
  const now = new Date();
  const expiresAt = expiryFrom(body.expiresInDays, now);

  const fingerprint = sha256(buffer);
  const stored = await putPdf({ organization, folder: 'originals', fileName, buffer });
  const senderName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.email || '';

  const r = new EsignRequest({
    organization,
    reference: newReference(),
    title,
    message,
    documentKind,
    linkedKind,
    linkedId: linkedKind === 'none' ? null : body.linkedId,
    linkedLabel: linked.label,
    project: linked.project || null,
    method,
    signingOrder,
    expiresAt,
    status: 'in_progress',
    original: { s3Key: stored.s3Key, fileName, size: buffer.length, sha256: fingerprint, pageCount, source },
    signers: signers.map((s) => ({ ...s, status: 'waiting' })),
    events: [{ at: now, type: 'created', by: user._id, note: `${KIND_LABELS[documentKind]} sent by ${senderName}` }],
    createdBy: user._id,
    createdByName: senderName,
  });

  const orgName = await orgNameOf(organization);

  if (method === 'provider') {
    if (typeof startProvider !== 'function') throw new SignError('Aadhaar e-sign is not available.', 400);
    await startProvider({ request: r, buffer, fileName, stampInput: body.stamp, expiresInDays: clampExpiryDays(body.expiresInDays) });
    await r.save();
    return r;
  }
  const activated = activateDue(r, now);
  await r.save();
  emailInvites(r, activated, { orgName, senderName }).catch(() => null);
  return r;
};

// ─── Finding a signer by their private link ──────────────────────────────────

/**
 * Looks up a link. Unknown or malformed links give the same answer, so a
 * stranger cannot tell a real link from a made-up one.
 */
export const findByToken = async (token) => {
  if (!looksLikeToken(token)) throw new SignError('This link is not valid. Please check the link, or ask the sender for a new one.', 404, 'not_found');
  const tokenHash = hashToken(token);
  const r = await EsignRequest.findOne({ 'signers.tokenHash': tokenHash });
  if (!r) throw new SignError('This link is not valid. Please check the link, or ask the sender for a new one.', 404, 'not_found');
  const signer = r.signers.find((s) => s.tokenHash === tokenHash);
  if (!signer) throw new SignError('This link is not valid. Please check the link, or ask the sender for a new one.', 404, 'not_found');
  if (expireIfDue(r)) await r.save();
  return { request: r, signer };
};

/** Why a signer cannot act right now, in plain words (null = they can). */
export const blockedReason = (r, s) => {
  if (r.method !== 'otp') return { code: 'provider', message: 'This document is signed through your Aadhaar e-sign link from the provider, not here.' };
  if (r.status === 'cancelled') return { code: 'cancelled', message: 'The sender has withdrawn this document. You do not need to sign it.' };
  if (r.status === 'expired' || s.status === 'expired') return { code: 'expired', message: 'This link has expired. Please ask the sender to send it again.' };
  if (r.status === 'declined' && s.status !== 'declined') return { code: 'declined_by_other', message: 'Another signer declined this document, so it is closed.' };
  if (s.status === 'declined') return { code: 'declined', message: 'You declined to sign this document.' };
  if (s.status === 'signed') return { code: 'signed', message: 'You have signed this document. Thank you.' };
  if (r.status === 'completed') return { code: 'completed', message: 'Everyone has signed this document.' };
  if (r.status === 'failed') return { code: 'failed', message: 'Something went wrong finishing this document. The sender has been told.' };
  if (s.status === 'waiting') return { code: 'waiting', message: 'It is not your turn to sign yet. We will email you when it is.' };
  if (s.otp?.lockedAt) return { code: 'locked', message: `The code was entered wrongly ${MAX_CODE_ATTEMPTS} times, so this link is locked. Please ask the sender for a fresh link.` };
  return null;
};

const blockedError = (b) => new SignError(b.message, b.code === 'locked' ? 423 : 409, b.code);

/** The signer's page: public-safe facts only. */
export const presentForSigner = (r, s, orgName) => {
  const blocked = blockedReason(r, s);
  const signedCopyUntil = r.completedAt ? new Date(new Date(r.completedAt).getTime() + SIGNED_COPY_DAYS * 86400000) : null;
  const waitingOn = r.signingOrder === 'sequential' && s.status === 'waiting'
    ? (r.signers || []).filter((x) => OPEN_SIGNER.includes(x.status)).map((x) => x.name.split(' ')[0])
    : [];
  return {
    reference: r.reference,
    title: r.title,
    message: r.message || '',
    documentKindLabel: KIND_LABELS[r.documentKind] || 'Document',
    orgName,
    senderName: r.createdByName || '',
    signer: {
      name: s.name,
      email: maskEmail(s.email),
      phone: s.phone ? maskPhone(s.phone) : '',
      roleLabel: ROLE_LABELS[s.role] || 'Signer',
      status: s.status,
      signedAt: s.signedAt || null,
      viewedDocument: Boolean(s.evidence?.documentViewedAt),
      codeSentTo: s.otp?.sentTo || '',
      codeActive: Boolean(s.otp?.codeHash && s.otp?.expiresAt && !isPast(s.otp.expiresAt)),
      attemptsLeft: Math.max(0, MAX_CODE_ATTEMPTS - (s.otp?.failedAttempts || 0)),
    },
    status: r.status,
    canSign: !blocked,
    blocked,
    waitingOn,
    expiresAt: r.expiresAt,
    pageCount: r.original?.pageCount || null,
    documentFingerprint: r.original?.sha256 || '',
    consentText: consentText({ title: r.title, orgName }),
    signedCopyAvailable: Boolean(r.signed?.s3Key) && (!signedCopyUntil || signedCopyUntil > new Date()) && s.status === 'signed',
    progress: { signed: (r.signers || []).filter((x) => x.status === 'signed').length, total: (r.signers || []).length },
    smsAvailable: smsAvailable() && Boolean(s.phone),
  };
};

// ─── Signer actions ──────────────────────────────────────────────────────────

const pushEvent = (r, type, s, req, note = '') =>
  r.events.push({ at: new Date(), type, signer: s?._id || null, note, ipAddress: req ? clientIp(req) : '' });

/** Opening the link. Marks the first and latest open. */
const openLinkOnce = async (token, req) => {
  const { request: r, signer: s } = await findByToken(token);
  const now = new Date();
  s.openCount = (s.openCount || 0) + 1;
  s.lastOpenedAt = now;
  if (!s.firstOpenedAt) {
    s.firstOpenedAt = now;
    pushEvent(r, 'opened', s, req, 'Opened the signing link');
  }
  if (s.status === 'sent' && r.status === 'in_progress') s.status = 'opened';
  await r.save();
  const orgName = await orgNameOf(r.organization);
  return presentForSigner(r, s, orgName);
};

/** The document the signer must read. Records that they opened it. */
const documentForSignerOnce = async (token, req) => {
  const { request: r, signer: s } = await findByToken(token);
  if (r.method !== 'otp') throw new SignError('This document is signed through the provider\'s own page.', 400);
  if (['cancelled'].includes(r.status)) throw new SignError('The sender has withdrawn this document.', 410, 'cancelled');
  const buffer = await getPdf(r.original.s3Key);
  if (!s.evidence?.documentViewedAt && OPEN_SIGNER.includes(s.status)) {
    s.evidence = { ...(s.evidence?.toObject ? s.evidence.toObject() : s.evidence || {}), documentViewedAt: new Date() };
    pushEvent(r, 'viewed', s, req, 'Opened the document');
    await r.save();
  }
  return { buffer, fileName: r.original.fileName || 'document.pdf' };
};

/** Sends a fresh 6-digit code to the signer's email (and SMS if the company has a gateway). */
const sendCodeOnce = async (token, req, { channel = 'email' } = {}) => {
  const { request: r, signer: s } = await findByToken(token);
  const blocked = blockedReason(r, s);
  if (blocked) throw blockedError(blocked);
  const gate = canSendCode(s.otp || {});
  if (!gate.ok) {
    if (gate.reason === 'too_soon') throw new SignError(`Please wait ${gate.waitSeconds} seconds before asking for another code.`, 429, 'too_soon');
    if (gate.reason === 'too_many_codes') throw new SignError('Too many codes were asked for on this link. Please ask the sender for a fresh link.', 429, 'too_many_codes');
    throw new SignError('This link is locked. Please ask the sender for a fresh link.', 423, 'locked');
  }
  const now = new Date();
  const current = s.otp?.toObject ? s.otp.toObject() : (s.otp || {});
  const { code, otp } = issueCode(current, now);
  const orgName = await orgNameOf(r.organization);

  // SMS only when the company has connected its own gateway; email otherwise.
  const wantSms = channel === 'sms' && Boolean(s.phone) && smsAvailable();
  const usedChannel = wantSms ? 'sms' : 'email';
  const sentTo = wantSms ? maskPhone(s.phone) : maskEmail(s.email);

  // Save first, then send: a code is never delivered that the server does not know.
  s.otp = { ...otp, sentTo, channel: usedChannel };
  if (s.status === 'sent') s.status = 'opened';
  pushEvent(r, 'code_sent', s, req, `Code sent to ${sentTo}`);
  await r.save();

  if (wantSms) {
    const sms = await sendSigningCodeBySms({ organization: r.organization, phone: s.phone, code, title: r.title, orgName });
    if (sms.sent) return { sentTo, channel: 'sms', expiresInMinutes: 10 };
    // Gateway refused: fall back to email with the same code.
    await EsignRequest.updateOne({ _id: r._id, 'signers._id': s._id }, { $set: { 'signers.$.otp.channel': 'email', 'signers.$.otp.sentTo': maskEmail(s.email) } });
  }
  const ok = await safeSend(codeEmail({ signerName: s.name, orgName, title: r.title, code }), s.email);
  if (!ok) throw new SignError('We could not send the code just now. Please try again in a minute.', 503, 'email_failed');
  return { sentTo: maskEmail(s.email), channel: 'email', expiresInMinutes: 10 };
};

/**
 * The signature. Checks, in order: link usable → agreed → name typed →
 * document opened → document unchanged → code. A wrong code counts toward
 * the 5-try lock. On success the full audit record is stored.
 */
const signDocumentOnce = async (token, req, { typedName, agree, code, signatureImage } = {}) => {
  const { request: r, signer: s } = await findByToken(token);
  const blocked = blockedReason(r, s);
  if (blocked) throw blockedError(blocked);

  const name = String(typedName || '').replace(/\s+/g, ' ').trim();
  if (agree !== true && agree !== 'true') throw new SignError('Please tick "I agree" to sign.', 400, 'consent_missing');
  if (name.length < 2 || name.length > 120) throw new SignError('Please type your full name.', 400, 'name_missing');
  if (!s.evidence?.documentViewedAt) throw new SignError('Please open and read the document before signing.', 400, 'not_viewed');

  const verdict = checkCode(s.otp?.toObject ? s.otp.toObject() : (s.otp || {}), code);
  if (!verdict.ok) {
    s.otp = verdict.otp;
    if (verdict.reason === 'wrong') {
      pushEvent(r, verdict.locked ? 'locked' : 'code_failed', s, req, verdict.locked ? 'Link locked after 5 wrong codes' : `Wrong code (${verdict.attemptsLeft} tries left)`);
    }
    await r.save();
    if (verdict.reason === 'locked' || verdict.locked) {
      throw new SignError(`The code was entered wrongly ${MAX_CODE_ATTEMPTS} times, so this link is locked. Please ask the sender for a fresh link.`, 423, 'locked');
    }
    if (verdict.reason === 'expired') throw new SignError('This code has expired. Please ask for a new code.', 400, 'code_expired');
    if (verdict.reason === 'no_code') throw new SignError('Please ask for a code first.', 400, 'no_code');
    throw new SignError(`That code is not right. ${verdict.attemptsLeft} ${verdict.attemptsLeft === 1 ? 'try' : 'tries'} left.`, 400, 'code_wrong');
  }

  // The document must be exactly the one they were shown.
  const buffer = await getPdf(r.original.s3Key);
  const before = sha256(buffer);
  if (before !== r.original.sha256) {
    r.status = 'failed';
    r.failureReason = 'The stored document no longer matches its fingerprint.';
    pushEvent(r, 'failed', s, req, r.failureReason);
    await r.save();
    throw new SignError('This document could not be checked, so it cannot be signed. The sender has been told.', 409, 'document_changed');
  }

  const orgName = await orgNameOf(r.organization);
  const now = new Date();
  const prior = s.evidence?.toObject ? s.evidence.toObject() : (s.evidence || {});
  s.otp = verdict.otp;
  s.evidence = buildEvidence({
    signer: s,
    typedName: name,
    title: r.title,
    orgName,
    req,
    now,
    documentHashBefore: before,
    documentViewedAt: prior.documentViewedAt,
    signatureImage: cleanSignatureImage(signatureImage),
    channel: s.otp?.channel || 'email',
  });
  s.status = 'signed';
  s.signedAt = now;
  pushEvent(r, 'signed', s, req, `Signed as "${name}"`);

  const missing = missingEvidence(s.evidence);
  if (missing.length) {
    // Should never happen; refuse rather than keep an incomplete record.
    throw new SignError('We could not record your signature completely. Please try again.', 500, 'evidence_incomplete');
  }

  const allSigned = r.signers.every((x) => x.status === 'signed');
  // Signing in order: the next person's link goes out now.
  const activated = allSigned ? [] : activateDue(r, now);
  await r.save();
  emailInvites(r, activated, { orgName, senderName: r.createdByName }).catch(() => null);

  notify(r, 'esign_signed', `${s.name} signed`, `${s.name} signed "${r.title}".`);

  if (allSigned) {
    try {
      await finishRequest(r._id);
    } catch (err) {
      console.error('[esign] finishing failed:', err.message);
    }
  }
  const fresh = await EsignRequest.findById(r._id);
  return presentForSigner(fresh || r, (fresh || r).signers.id(s._id) || s, orgName);
};

/** The signer says no, with a reason. Closes the request for everyone. */
const declineDocumentOnce = async (token, req, { reason } = {}) => {
  const { request: r, signer: s } = await findByToken(token);
  const blocked = blockedReason(r, s);
  if (blocked && blocked.code !== 'locked') throw blockedError(blocked);
  const why = String(reason || '').replace(/\s+/g, ' ').trim();
  if (why.length < 3) throw new SignError('Please tell the sender why you are not signing.', 400, 'reason_missing');
  if (why.length > 500) throw new SignError('Please keep the reason under 500 characters.', 400, 'reason_long');
  const now = new Date();
  s.status = 'declined';
  s.declinedAt = now;
  s.declineReason = why;
  r.status = 'declined';
  pushEvent(r, 'declined', s, req, why);
  await r.save();

  notify(r, 'esign_declined', `${s.name} declined to sign`, `${s.name} declined "${r.title}": ${why}`, 'high');
  const sender = await User.findById(r.createdBy).select('firstName email').lean();
  if (sender?.email) {
    const orgName = await orgNameOf(r.organization);
    safeSend(senderUpdateEmail({
      senderName: sender.firstName || '', orgName, title: r.title, reference: r.reference,
      headline: `${s.name} declined to sign`, detail: `Reason: ${why}`, link: senderLink(r._id),
    }), sender.email);
  }
  return presentForSigner(r, s, await orgNameOf(r.organization));
};

/** The signed copy for a signer, for 30 days after completion. */
export const signedCopyForSigner = async (token) => {
  const { request: r, signer: s } = await findByToken(token);
  if (s.status !== 'signed' || !r.signed?.s3Key) throw new SignError('The signed copy is not ready yet.', 404, 'not_ready');
  const until = new Date(new Date(r.completedAt).getTime() + SIGNED_COPY_DAYS * 86400000);
  if (until <= new Date()) throw new SignError('This link to the signed copy has expired. Please ask the sender for a copy.', 410, 'copy_expired');
  return { buffer: await getPdf(r.signed.s3Key), fileName: r.signed.fileName };
};

// Two signers saving the same request at the same moment: the later save is
// refused by Mongoose's version check, so the action simply runs again on fresh data.
export const withRetry = async (fn, tries = 3) => {
  for (let i = 1; ; i += 1) {
    try {
      return await fn();
    } catch (err) {
      if (err?.name !== 'VersionError' || i >= tries) throw err;
    }
  }
};

export const openLink = (token, req) => withRetry(() => openLinkOnce(token, req));
export const documentForSigner = (token, req) => withRetry(() => documentForSignerOnce(token, req));
export const sendCode = (token, req, opts) => withRetry(() => sendCodeOnce(token, req, opts));
export const signDocument = (token, req, input) => withRetry(() => signDocumentOnce(token, req, input));
export const declineDocument = (token, req, input) => withRetry(() => declineDocumentOnce(token, req, input));

// ─── Finishing ───────────────────────────────────────────────────────────────

/**
 * Builds the final signed PDF once everyone has signed. Safe to call twice:
 * only one caller wins the claim; a failure leaves the request in progress
 * so the sender can try again.
 */
export const finishRequest = async (requestId) => {
  const now = new Date();
  const claimed = await EsignRequest.findOneAndUpdate(
    {
      _id: requestId,
      status: 'in_progress',
      method: 'otp',
      signers: { $not: { $elemMatch: { status: { $ne: 'signed' } } } },
      $and: [
        { $or: [{ signed: null }, { 'signed.s3Key': { $exists: false } }] },
        { $or: [{ finishingAt: null }, { finishingAt: { $lt: new Date(now.getTime() - 5 * 60000) } }] },
      ],
    },
    { $set: { finishingAt: now } },
    { new: true }
  );
  if (!claimed) return null;
  const r = claimed;
  try {
    const original = await getPdf(r.original.s3Key);
    if (sha256(original) !== r.original.sha256) throw new Error('The stored document no longer matches its fingerprint.');
    const orgName = await orgNameOf(r.organization);
    const signers = r.signers.slice().sort((a, b) => a.order - b.order);
    const finalPdf = await buildSignedPdf({
      original,
      request: { reference: r.reference, title: r.title, createdByName: r.createdByName, createdAt: r.createdAt },
      signers: signers.map((s) => ({ name: s.name, email: s.email, role: s.role, evidence: s.evidence })),
      orgName,
      completedAt: now,
      originalSha256: r.original.sha256,
      verifyUrl: verifyLink(),
    });
    const after = sha256(finalPdf);
    const fileName = `${r.reference}-signed.pdf`;
    const stored = await putPdf({ organization: r.organization, folder: 'signed', fileName, buffer: finalPdf });
    let fileId = null;
    try {
      fileId = await fileSignedCopy({ request: r, s3Key: stored.s3Key, url: stored.url, size: finalPdf.length, sha256: after, fileName });
    } catch (err) {
      console.error('[esign] filing the signed copy failed:', err.message);
    }
    for (const s of r.signers) {
      s.evidence = { ...(s.evidence?.toObject ? s.evidence.toObject() : s.evidence || {}), documentHashAfter: after };
    }
    r.signed = { s3Key: stored.s3Key, fileName, size: finalPdf.length, sha256: after, pageCount: null, source: 'built', fileId };
    r.status = 'completed';
    r.completedAt = now;
    r.finishingAt = null;
    r.events.push({ at: now, type: 'completed', note: `Everyone signed. Signed copy fingerprint ${after.slice(0, 16)}…` });
    await r.save();
    await announceCompletion(r, orgName);
    return r;
  } catch (err) {
    await EsignRequest.updateOne(
      { _id: r._id },
      { $set: { finishingAt: null }, $push: { events: { at: new Date(), type: 'failed', note: `Could not finish: ${String(err.message).slice(0, 200)}` } } }
    );
    throw err;
  }
};

/** Signed copy to every signer (by their own link) and a note to the sender. */
export const announceCompletion = async (r, orgName) => {
  notify(r, 'esign_completed', 'Everyone has signed', `"${r.title}" is fully signed. The signed copy is saved with the record.`);
  for (const s of r.signers) {
    const token = await tokenFor(r._id, s._id);
    if (!token) continue;
    await safeSend(signedCopyEmail({ name: s.name, orgName, title: r.title, link: signLink(token), reference: r.reference }), s.email);
  }
  const sender = await User.findById(r.createdBy).select('firstName email').lean();
  if (sender?.email) {
    await safeSend(senderUpdateEmail({
      senderName: sender.firstName || '', orgName, title: r.title, reference: r.reference,
      headline: 'Everyone has signed', detail: 'The signed copy with its certificate is saved with the record.', link: senderLink(r._id),
    }), sender.email);
  }
};

/** Reads one signer's encrypted link token (needs the hidden field). */
export const tokenFor = async (requestId, signerId) => {
  const doc = await EsignRequest.findById(requestId).select('+signers.tokenEnc signers._id').lean();
  const s = doc?.signers?.find((x) => String(x._id) === String(signerId));
  if (!s?.tokenEnc) return null;
  return tokenOf(s);
};

// ─── Sender actions ──────────────────────────────────────────────────────────

const assertOpen = (r) => {
  if (expireIfDue(r)) throw new SignError('This request has expired.', 409, 'expired');
  if (r.status !== 'in_progress') throw new SignError('This request is already closed.', 409, r.status);
};

export const REMINDER_GAP_MS = 60 * 60 * 1000; // at most one reminder an hour per signer
export const MAX_REMINDERS = 10;

/** Emails the link again to everyone who still has to sign (or one signer). */
export const remind = async (r, user, signerId = null) => {
  assertOpen(r);
  if (r.method !== 'otp') throw new SignError('Reminders for Aadhaar e-sign are sent by your provider.', 400);
  const now = new Date();
  const orgName = await orgNameOf(r.organization);
  const targets = r.signers.filter((s) => OPEN_SIGNER.includes(s.status) && (!signerId || String(s._id) === String(signerId)));
  if (!targets.length) throw new SignError('There is nobody to remind right now.', 400);
  const withTokens = await EsignRequest.findById(r._id).select('+signers.tokenEnc').lean();
  const reminded = [];
  for (const s of targets) {
    if ((s.reminderCount || 0) >= MAX_REMINDERS) continue;
    if (s.lastReminderAt && now - new Date(s.lastReminderAt) < REMINDER_GAP_MS) continue;
    const enc = withTokens?.signers?.find((x) => String(x._id) === String(s._id))?.tokenEnc;
    const token = enc ? tokenOf({ tokenEnc: enc }) : null;
    if (!token) continue;
    const ok = await safeSend(inviteEmail({
      signerName: s.name, orgName, senderName: r.createdByName, title: r.title, message: r.message,
      link: signLink(token), expiresText: formatIST(r.expiresAt), isReminder: true,
    }), s.email);
    if (!ok) continue;
    s.reminderCount = (s.reminderCount || 0) + 1;
    s.lastReminderAt = now;
    r.events.push({ at: now, type: 'reminded', signer: s._id, by: user._id, note: `Reminder sent to ${maskEmail(s.email)}` });
    reminded.push(s.name);
  }
  if (!reminded.length) throw new SignError('A reminder was sent in the last hour. Please wait before sending another.', 429);
  await r.save();
  return reminded;
};

/** The sender withdraws the request. Live links stop working at once. */
export const cancel = async (r, user, reason) => {
  assertOpen(r);
  const why = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const now = new Date();
  r.status = 'cancelled';
  r.cancelledAt = now;
  r.cancelledBy = user._id;
  r.cancelReason = why;
  const told = r.signers.filter((s) => OPEN_SIGNER.includes(s.status));
  for (const s of r.signers) if (['waiting', 'sent', 'opened'].includes(s.status)) s.status = 'cancelled';
  r.events.push({ at: now, type: 'cancelled', by: user._id, note: why || 'Withdrawn by the sender' });
  await r.save();
  if (r.method === 'otp') {
    const orgName = await orgNameOf(r.organization);
    for (const s of told) safeSend(cancelledEmail({ signerName: s.name, orgName, title: r.title, reason: why }), s.email);
  }
  return r;
};

/**
 * A fresh link for one signer. The old link stops working at once, and a
 * lock from wrong codes is cleared.
 */
export const renewLink = async (r, user, signerId, { send = true } = {}) => {
  assertOpen(r);
  if (r.method !== 'otp') throw new SignError('Links for Aadhaar e-sign come from your provider.', 400);
  const s = r.signers.id(signerId);
  if (!s) throw new SignError('We could not find that signer.', 404);
  if (!['sent', 'opened'].includes(s.status)) throw new SignError(s.status === 'waiting' ? 'It is not this person\'s turn yet; their link goes out automatically.' : 'This person cannot sign any more.', 409);
  const now = new Date();
  const token = giveToken(s, now);
  s.otp = { failedAttempts: 0, lockedAt: null, sentCount: 0, codeHash: null, salt: null, expiresAt: null, lastSentAt: null, sentTo: '', channel: 'email' };
  s.status = 'sent';
  s.sentAt = now;
  r.events.push({ at: now, type: 'link_renewed', signer: s._id, by: user._id, note: 'New link made; the old link no longer works' });
  await r.save();
  if (send) {
    const orgName = await orgNameOf(r.organization);
    await safeSend(inviteEmail({
      signerName: s.name, orgName, senderName: r.createdByName, title: r.title, message: r.message,
      link: signLink(token), expiresText: formatIST(r.expiresAt),
    }), s.email);
  }
  return { signer: s, token };
};

/**
 * "Sign here on this phone": the sender hands their phone to a signer sitting
 * with them. Returns that signer's link token for the app to open; the code
 * still goes to the signer's own email, so the sender cannot sign for them.
 */
export const startInPerson = async (r, user, signerId) => {
  assertOpen(r);
  if (r.method !== 'otp') throw new SignError('Aadhaar e-sign happens on the provider\'s page.', 400);
  const s = r.signers.id(signerId);
  if (!s) throw new SignError('We could not find that signer.', 404);
  if (s.status === 'waiting') throw new SignError('It is not this person\'s turn to sign yet.', 409);
  if (!OPEN_SIGNER.includes(s.status)) throw new SignError('This person cannot sign any more.', 409);
  if (s.otp?.lockedAt) throw new SignError('This link is locked after wrong codes. Make a new link first.', 423);
  const token = await tokenFor(r._id, s._id);
  if (!token) throw new SignError('Please make a new link for this signer first.', 409);
  const now = new Date();
  s.inPersonStartedAt = now;
  s.inPersonBy = user._id;
  r.events.push({ at: now, type: 'in_person', signer: s._id, by: user._id, note: 'Signing in person on the sender\'s phone' });
  await r.save();
  return { token, signer: s };
};

/** Sender's copy of the original or signed PDF. */
export const fileForSender = async (r, which) => {
  if (which === 'signed') {
    if (!r.signed?.s3Key) throw new SignError('The signed copy is not ready yet.', 404);
    return { buffer: await getPdf(r.signed.s3Key), fileName: r.signed.fileName };
  }
  return { buffer: await getPdf(r.original.s3Key), fileName: r.original.fileName || `${r.reference}.pdf` };
};

// ─── Checking a file ─────────────────────────────────────────────────────────

/**
 * Anyone can check whether a file is a genuine signed copy. Only the
 * document title, the company, when it was completed and the signers' names
 * (all printed in the file itself) are returned.
 */
export const verifyFile = async (buffer) => {
  const fingerprint = sha256(buffer);
  const signed = await EsignRequest.findOne({ 'signed.sha256': fingerprint, status: 'completed' })
    .select('reference title organization completedAt signers.name signers.signedAt signers.evidence.method provider method')
    .lean();
  if (signed) {
    const orgName = await orgNameOf(signed.organization);
    return {
      result: 'genuine',
      fingerprint,
      message: 'This is a genuine signed copy. It has not been changed since everyone signed.',
      document: {
        reference: signed.reference,
        title: signed.title,
        orgName,
        completedAt: signed.completedAt,
        completedAtIST: formatIST(signed.completedAt),
        signers: (signed.signers || []).map((s) => ({ name: s.name, signedAtIST: formatIST(s.signedAt), method: methodLabel(s.evidence?.method) })),
      },
    };
  }
  const original = await EsignRequest.findOne({ 'original.sha256': fingerprint }).select('reference title organization status').lean();
  if (original) {
    return {
      result: 'unsigned_original',
      fingerprint,
      message: 'This file is the document as it was sent for signing, before anyone signed. It is not the signed copy.',
      document: { reference: original.reference, title: original.title, orgName: await orgNameOf(original.organization) },
    };
  }
  return {
    result: 'no_match',
    fingerprint,
    message: 'This file does not match any document signed through PropVantage. If it was meant to be a signed copy, it may have been changed.',
    document: null,
  };
};

export const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(String(id || '')) && /^[a-f0-9]{24}$/i.test(String(id));

export default {
  createRequest, findByToken, openLink, documentForSigner, sendCode, signDocument, declineDocument,
  signedCopyForSigner, finishRequest, remind, cancel, renewLink, startInPerson, fileForSender, verifyFile,
  presentRequest, presentForSigner, expireIfDue, expireOverdue, dueSigners, normaliseSigners, applyOrder, blockedReason,
};
