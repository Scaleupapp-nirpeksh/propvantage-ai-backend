// File: services/whatsapp/shareLinks.js
// Description: Public links to one document each, for WhatsApp messages.
//   - The address carries 32 random bytes; only their SHA-256 is used to look
//     a link up. The address is also kept encrypted so staff can copy it again.
//   - A link expires after the company's chosen number of days (default 30),
//     can be switched off, and can get a new address (the old one stops).
//   - Opens are counted, except link-preview fetches made by WhatsApp and
//     other apps when the message is written (those are not a person opening).

import crypto from 'crypto';
import ShareLink from '../../models/shareLinkModel.js';
import Interaction from '../../models/interactionModel.js';
import { encrypt, decrypt } from '../../utils/encryption.js';
import { DOCUMENT_LABELS } from './defaultTemplates.js';
import { getSettings } from './templateStore.js';

export const TOKEN_BYTES = 32;
// 32 bytes in base64url = 43 characters.
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_EVENTS = 100;

export const newToken = () => crypto.randomBytes(TOKEN_BYTES).toString('base64url');
export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
export const isWellFormedToken = (token) => TOKEN_PATTERN.test(String(token || ''));

export const publicBaseUrl = () =>
  (process.env.SHARE_LINK_BASE_URL
    || process.env.PUBLIC_API_BASE_URL
    || process.env.VOICE_PUBLIC_BASE_URL
    || 'https://api.prop-vantage.com').replace(/\/+$/, '');

export const shareUrl = (token) => `${publicBaseUrl()}/api/public/doc/${token}`;

/**
 * True for link-preview fetchers (WhatsApp writes a preview while the message
 * is being typed), search engines and other robots. Those are not opens.
 */
export const isPreviewBot = (userAgent) => {
  const ua = String(userAgent || '');
  if (!ua.trim()) return true;
  return /whatsapp|facebookexternalhit|facebot|meta-externalagent|telegrambot|twitterbot|slackbot|linkedinbot|discordbot|skypeuripreview|googlebot|google-inspectiontool|bingbot|applebot|yandex|baiduspider|duckduckbot|pinterest|redditbot|embedly|quora link preview|vkshare|w3c_validator|outbrain|iframely|preview|crawler|spider|\bbot\b|curl\/|wget\/|python-requests|headless/i.test(ua);
};

/** Can this link still be opened right now? Returns a reason when not. */
export const linkState = (link, now = new Date()) => {
  if (!link) return { ok: false, reason: 'unknown' };
  if (!link.active) return { ok: false, reason: 'switched_off' };
  if (!link.expiresAt || new Date(link.expiresAt).getTime() <= now.getTime()) return { ok: false, reason: 'expired' };
  return { ok: true, reason: null };
};

export const documentLabel = (kind) => DOCUMENT_LABELS[kind] || 'Document';

/**
 * Timelines and activity lists are read by people who may not have the
 * document's own permission, so a share-link address is never repeated there.
 * The links list (which checks the document permission) is where to copy it.
 */
export const hideShareLinks = (text) =>
  String(text || '').replace(/https?:\/\/[^\s]*\/api\/public\/doc\/[A-Za-z0-9_-]{43}/g, '[document link]');

/** "Opened the cost sheet link once" / "Opened the cost sheet link, 2 times". */
export const openedSummary = (kind, count) => {
  const what = documentLabel(kind).toLowerCase();
  if (!count) return `The ${what} link has not been opened yet`;
  return count === 1 ? `Opened the ${what} link once` : `Opened the ${what} link, ${count} times`;
};

const tokenOf = (link) => {
  try {
    const t = decrypt(link.tokenEnc);
    return isWellFormedToken(t) ? t : null;
  } catch {
    return null;
  }
};

/** What the apps receive for one link. The address only while it still works. */
export const linkView = (link, { createdByName } = {}) => {
  const state = linkState(link);
  const token = state.ok ? tokenOf(link) : null;
  return {
    id: String(link._id),
    url: token ? shareUrl(token) : null,
    kind: link.kind,
    label: link.label || documentLabel(link.kind),
    expiresAt: link.expiresAt,
    active: state.ok,
    expired: state.reason === 'expired',
    switchedOff: state.reason === 'switched_off',
    openCount: link.openCount || 0,
    downloadCount: link.downloadCount || 0,
    lastOpenedAt: link.lastOpenedAt || null,
    createdBy: createdByName || (link.createdBy && typeof link.createdBy === 'object'
      ? [link.createdBy.firstName, link.createdBy.lastName].filter(Boolean).join(' ')
      : null),
    createdAt: link.createdAt,
    endsWith: link.tokenEnd || '',
    summary: openedSummary(link.kind, link.openCount || 0),
  };
};

const docFilter = (kind, refs) => ({
  kind,
  sale: kind === 'cost_sheet' || kind === 'payment_schedule' ? refs.sale : undefined,
  transaction: kind === 'receipt' ? refs.transaction : undefined,
  invoice: kind === 'invoice' ? refs.invoice : undefined,
  file: kind === 'brochure' ? refs.file : undefined,
});

/**
 * The share link for one document: an active one already made is reused,
 * otherwise a new one is made with the company's validity days.
 * refs = { sale, transaction, invoice, file, lead, project }
 */
export const getOrCreateLink = async ({ organization, kind, refs = {}, label, userId }) => {
  const filter = { organization, ...docFilter(kind, refs) };
  Object.keys(filter).forEach((k) => filter[k] === undefined && delete filter[k]);

  const existing = await ShareLink.findOne({ ...filter, active: true, expiresAt: { $gt: new Date() } })
    .sort({ createdAt: -1 });
  if (existing && tokenOf(existing)) return existing;

  const { linkValidityDays } = await getSettings(organization);
  const token = newToken();
  return ShareLink.create({
    organization,
    kind,
    sale: refs.sale || null,
    transaction: refs.transaction || null,
    invoice: refs.invoice || null,
    file: refs.file || null,
    lead: refs.lead || null,
    project: refs.project || null,
    label: label || documentLabel(kind),
    tokenHash: hashToken(token),
    tokenEnc: encrypt(token),
    tokenEnd: token.slice(-4),
    expiresAt: new Date(Date.now() + linkValidityDays * DAY_MS),
    active: true,
    createdBy: userId,
  });
};

export const switchOff = async (link, userId) => {
  link.active = false;
  link.switchedOffAt = new Date();
  link.switchedOffBy = userId;
  await link.save();
  return link;
};

/** A new address and a fresh expiry; the old address stops working at once. */
export const renew = async (link) => {
  const { linkValidityDays } = await getSettings(link.organization);
  const token = newToken();
  link.tokenHash = hashToken(token);
  link.tokenEnc = encrypt(token);
  link.tokenEnd = token.slice(-4);
  link.active = true;
  link.switchedOffAt = null;
  link.switchedOffBy = null;
  link.renewedAt = new Date();
  link.expiresAt = new Date(Date.now() + linkValidityDays * DAY_MS);
  await link.save();
  return link;
};

export const findByToken = async (token) => {
  if (!isWellFormedToken(token)) return null;
  return ShareLink.findOne({ tokenHash: hashToken(token) });
};

/**
 * Record what happened when someone used a link. `action` = view | download | refused.
 * A person opening the page also updates the line on the lead's timeline.
 */
export const recordUse = async (link, action, { reason = '' } = {}) => {
  const now = new Date();
  const inc = action === 'view' ? { openCount: 1 } : action === 'download' ? { downloadCount: 1 } : { refusedCount: 1 };
  const set = {};
  if (action === 'view') {
    set.lastOpenedAt = now;
    if (!link.firstOpenedAt) set.firstOpenedAt = now;
  }
  const updated = await ShareLink.findOneAndUpdate(
    { _id: link._id },
    {
      $inc: inc,
      ...(Object.keys(set).length ? { $set: set } : {}),
      $push: { events: { $each: [{ at: now, action, reason }], $slice: -MAX_EVENTS } },
    },
    { new: true }
  );
  if (action === 'view' && updated && updated.lead) {
    try {
      await updateTimeline(updated);
    } catch (err) {
      console.error('[whatsapp] could not update the lead timeline for a link open:', err.message);
    }
  }
  return updated;
};

/** One line per link on the lead's timeline, kept up to date with the count. */
export const updateTimeline = async (link) => {
  const content = openedSummary(link.kind, link.openCount);
  if (link.timelineInteraction) {
    const res = await Interaction.updateOne(
      { _id: link.timelineInteraction },
      { $set: { content, occurredAt: link.lastOpenedAt || new Date() } }
    );
    if (res.matchedCount) return;
  }
  const created = await Interaction.create({
    lead: link.lead,
    user: link.createdBy,
    organization: link.organization,
    type: 'WhatsApp',
    direction: 'Inbound',
    content,
    outcome: 'Link opened',
    occurredAt: link.lastOpenedAt || new Date(),
  });
  // Two first opens at the same moment: keep one line, remove the other.
  const res = await ShareLink.updateOne(
    { _id: link._id, timelineInteraction: null },
    { $set: { timelineInteraction: created._id } }
  );
  if (!res.matchedCount) await Interaction.deleteOne({ _id: created._id });
};
