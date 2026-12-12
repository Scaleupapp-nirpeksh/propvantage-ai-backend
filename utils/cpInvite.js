// File: utils/cpInvite.js
// Description: Rules for the invite link a developer sends to a channel partner
//   who is not on PropVantage yet. Pure — no database access.
//
//   - The link works for 14 days from the day it was made.
//   - It works once.
//   - Only the person it was sent to can use it: the account that accepts must
//     have the invited email (capital letters do not matter) or the invited
//     phone number.

import { samePhone } from './phoneMatch.js';

export const INVITE_VALID_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

export const INVITE_MESSAGES = {
  notFound: 'We could not find this invitation. Check the link, or ask the developer to send it again.',
  used: 'This invitation has already been used. If you have already joined, sign in to see your partnership.',
  expired: `This invitation has expired. Invitations work for ${INVITE_VALID_DAYS} days — ask the developer to send you a new one.`,
  wrongAccount:
    'This invitation was sent to a different email address or phone number. Sign in with the account it was sent to, or ask the developer to invite you again.',
};

const normEmail = (v) => String(v ?? '').trim().toLowerCase();

/** The moment an invite stops working, or null when it has no start date. */
export const inviteExpiresAt = (invite) => {
  const t = invite?.invitedAt ? new Date(invite.invitedAt).getTime() : NaN;
  return Number.isFinite(t) ? new Date(t + INVITE_VALID_DAYS * DAY_MS) : null;
};

/**
 * Where an invite stands right now.
 * An invite with no start date is treated as expired — it cannot be shown to
 * still be inside its 14 days.
 * @returns {'missing' | 'used' | 'expired' | 'open'}
 */
export const inviteState = (invite, now = new Date()) => {
  if (!invite || !invite.status) return 'missing';
  if (invite.status === 'accepted') return 'used';
  if (invite.status === 'expired') return 'expired';
  if (invite.status !== 'pending') return 'missing';
  const expires = inviteExpiresAt(invite);
  if (!expires || now.getTime() > expires.getTime()) return 'expired';
  return 'open';
};

/** Is this the person the invite was sent to? */
export const inviteMatchesAccount = ({ invitedEmail, invitedPhone, accountEmail, accountPhone }) => {
  const want = normEmail(invitedEmail);
  if (want && want === normEmail(accountEmail)) return true;
  if (invitedPhone && accountPhone && samePhone(invitedPhone, accountPhone)) return true;
  return false;
};

/**
 * May this invite be opened (for the sign-up page to show who sent it)?
 * @returns {{ ok: true } | { ok: false, status: number, reason: string, message: string }}
 */
export const inviteLookupDecision = (invite, now = new Date()) => {
  const state = inviteState(invite, now);
  if (state === 'open') return { ok: true };
  if (state === 'used') return { ok: false, status: 409, reason: 'used', message: INVITE_MESSAGES.used };
  if (state === 'expired') return { ok: false, status: 410, reason: 'expired', message: INVITE_MESSAGES.expired };
  return { ok: false, status: 404, reason: 'notFound', message: INVITE_MESSAGES.notFound };
};

/**
 * May this account accept this invite?
 * @param {object} args
 * @param {object} args.invite       ChannelPartner.platformInvite
 * @param {string} [args.invitedPhone] the phone the developer saved for the firm
 * @param {{ email?: string, phone?: string }} args.account the signed-in user
 * @param {Date}   [args.now]
 */
export const inviteClaimDecision = ({ invite, invitedPhone = '', account = {}, now = new Date() }) => {
  const open = inviteLookupDecision(invite, now);
  if (!open.ok) return open;
  const matches = inviteMatchesAccount({
    invitedEmail: invite.email,
    invitedPhone,
    accountEmail: account.email,
    accountPhone: account.phone,
  });
  if (!matches) {
    return { ok: false, status: 403, reason: 'wrongAccount', message: INVITE_MESSAGES.wrongAccount };
  }
  return { ok: true };
};
