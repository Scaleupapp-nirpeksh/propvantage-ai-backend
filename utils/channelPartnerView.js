// File: utils/channelPartnerView.js
// Description: How a developer's channel partner record is sent to the
//   developer's own users, and which fields a developer user may write on it.
//   Pure — no database access.
//
//   Reading: the bank account number, PAN and GSTIN are shown in full only to
//   people who pay commission. Everyone else gets the last few characters.
//   The invite link's secret is never sent.
//
//   Changing the bank details, PAN or GSTIN of an existing firm needs the same
//   permission as seeing them in full (see withholdPayoutChanges).
//
//   Writing: only the fields listed in WRITABLE below can be set from a
//   request. Links to another organisation, the invite and who onboarded the
//   firm are set by the server alone.

import { PERMISSIONS } from '../config/permissions.js';
import { inviteExpiresAt, inviteState } from './cpInvite.js';

const MASK = 'X';

const maskKeeping = (value, keepStart, keepEnd) => {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (s.length <= keepStart + keepEnd) return MASK.repeat(s.length);
  return s.slice(0, keepStart) + MASK.repeat(s.length - keepStart - keepEnd) + s.slice(s.length - keepEnd);
};

/** "123456789012" → "XXXXXXXX9012". */
export const maskAccountNumber = (value) => maskKeeping(value, 0, 4);
/** "ABCDE1234F" → "XXXXXX234F". */
export const maskPan = (value) => maskKeeping(value, 0, 4);
/** A GSTIN holds the PAN inside it, so the middle is hidden too: "27ABCDE1234F1Z5" → "27XXXXXXXXXX1Z5". */
export const maskGstin = (value) => maskKeeping(value, 2, 3);

/** The permissions that let a developer user see payout details in full. */
export const FULL_PAYOUT_DETAIL_PERMISSIONS = Object.freeze([
  PERMISSIONS.CHANNEL_PARTNERS.MANAGE_COMMISSIONS,
  PERMISSIONS.COMMISSION_INVOICES.PAY,
]);

/** May this request's user see bank account, PAN and GSTIN in full? */
export const canSeeFullPayoutDetails = (req) => {
  if (req?.isOwner) return true;
  const perms = req?.userPermissions || [];
  return FULL_PAYOUT_DETAIL_PERMISSIONS.some((p) => perms.includes(p));
};

const toPlain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

/**
 * A channel partner record as a developer user may read it.
 * @param {object} partner document or plain object
 * @param {{ full?: boolean, now?: Date }} [opts] full = the reader pays commission
 */
export const channelPartnerForViewer = (partner, { full = false, now = new Date() } = {}) => {
  const p = toPlain(partner);
  if (!p || typeof p !== 'object') return p;
  const out = { ...p };

  if (!full) {
    if (out.pan) out.pan = maskPan(out.pan);
    if (out.gstin) out.gstin = maskGstin(out.gstin);
    if (out.bankDetails) {
      out.bankDetails = {
        ...out.bankDetails,
        accountNumber: maskAccountNumber(out.bankDetails.accountNumber),
      };
    }
  }
  out.payoutDetailsHidden = !full;

  // The invite: where it stands and when it stops working — never its secret.
  if (out.platformInvite && out.platformInvite.status) {
    const inv = out.platformInvite;
    const state = inviteState(inv, now);
    out.platformInvite = {
      status: state === 'expired' ? 'expired' : inv.status,
      email: inv.email || '',
      invitedAt: inv.invitedAt || null,
      expiresAt: inviteExpiresAt(inv),
      acceptedAt: inv.acceptedAt || null,
    };
  } else {
    delete out.platformInvite;
  }
  return out;
};

// ─── Writing ─────────────────────────────────────────────────────────────────

const WRITABLE = Object.freeze({
  firmName: true,
  reraRegistrationNumber: true,
  pan: true,
  gstin: true,
  address: true,
  status: true,
  category: true,
  agreementNotes: true,
  primaryContact: ['name', 'email', 'phone'],
  bankDetails: ['accountName', 'accountNumber', 'ifsc', 'bankName'],
});

/** The dotted field paths a developer user may set on a channel partner record. */
export const CHANNEL_PARTNER_WRITABLE_PATHS = Object.freeze(
  Object.entries(WRITABLE).flatMap(([key, leaves]) =>
    leaves === true ? [key] : leaves.map((leaf) => `${key}.${leaf}`)
  )
);

/**
 * Pick the writable fields out of a request body, as { 'dotted.path': value }.
 * Anything not on the list — organization, channelPartnerOrg, platformInvite,
 * onboardedBy, importKey and so on — is left behind.
 */
export const pickChannelPartnerInput = (body) => {
  const out = {};
  if (!body || typeof body !== 'object') return out;
  for (const [key, leaves] of Object.entries(WRITABLE)) {
    const value = body[key];
    if (value === undefined) continue;
    if (leaves === true) {
      if (value === null || typeof value !== 'object') out[key] = value;
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    for (const leaf of leaves) {
      const v = value[leaf];
      if (v !== undefined && (v === null || typeof v !== 'object')) out[`${key}.${leaf}`] = v;
    }
  }
  return out;
};

const MASKERS = {
  pan: maskPan,
  gstin: maskGstin,
  'bankDetails.accountNumber': maskAccountNumber,
};

const readPath = (obj, path) => path.split('.').reduce((cur, k) => (cur == null ? undefined : cur[k]), obj);

/**
 * Drop any value that is only the hidden form the server itself sent out
 * ("XXXXXXXX9012") coming back from an edit screen — saving it would wipe the
 * real number. `current` is the stored record with its real values.
 */
export const dropMaskedEchoes = (input, current) => {
  const out = { ...input };
  for (const [path, mask] of Object.entries(MASKERS)) {
    if (!(path in out)) continue;
    const stored = readPath(current, path);
    if (!stored) continue;
    const incoming = String(out[path] ?? '').trim().toUpperCase();
    if (incoming && incoming === mask(stored).toUpperCase()) delete out[path];
  }
  return out;
};

// ─── Who may change bank and tax details ─────────────────────────────────────

/** The fields only someone who handles commission payments may change. */
export const PAYOUT_PROTECTED_PATHS = Object.freeze([
  'pan',
  'gstin',
  'bankDetails.accountName',
  'bankDetails.accountNumber',
  'bankDetails.ifsc',
  'bankDetails.bankName',
]);

export const PAYOUT_DETAILS_NOT_CHANGED_MESSAGE =
  'Bank and tax details can only be changed by someone who handles commission payments.';

// Saved in capitals by the model, so "hdfc0001234" and "HDFC0001234" are the same value.
const SAVED_IN_CAPITALS = new Set(['pan', 'gstin', 'bankDetails.ifsc']);

const sameSavedValue = (path, incoming, stored) => {
  const a = String(incoming ?? '').trim();
  const b = String(stored ?? '').trim();
  return SAVED_IN_CAPITALS.has(path) ? a.toUpperCase() === b.toUpperCase() : a === b;
};

/**
 * Keep bank details, PAN and GSTIN as saved when the user may not change them.
 *
 * `input` is the picked, dotted input for an UPDATE (after dropMaskedEchoes);
 * `current` is the stored record. With `allowed` the input passes through.
 * Without it every protected field is taken out, so the saved values stay —
 * and `payoutDetailsNotChanged` says whether the request really tried to
 * change one (an edit screen sending back the same values is not a try).
 *
 * @returns {{ input: object, payoutDetailsNotChanged: boolean }}
 */
export const withholdPayoutChanges = (input, current, { allowed = false } = {}) => {
  const out = { ...(input || {}) };
  if (allowed) return { input: out, payoutDetailsNotChanged: false };
  let tried = false;
  for (const path of PAYOUT_PROTECTED_PATHS) {
    if (!(path in out)) continue;
    if (!sameSavedValue(path, out[path], readPath(current, path))) tried = true;
    delete out[path];
  }
  return { input: out, payoutDetailsNotChanged: tried };
};

/** Turn { 'a.b': 1, c: 2 } into { a: { b: 1 }, c: 2 } for creating a record. */
export const nestPaths = (flat) => {
  const out = {};
  for (const [path, value] of Object.entries(flat || {})) {
    const keys = path.split('.');
    let cur = out;
    for (let i = 0; i < keys.length - 1; i += 1) {
      cur[keys[i]] = cur[keys[i]] || {};
      cur = cur[keys[i]];
    }
    cur[keys[keys.length - 1]] = value;
  }
  return out;
};
