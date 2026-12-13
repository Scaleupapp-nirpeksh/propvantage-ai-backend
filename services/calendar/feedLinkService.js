// File: services/calendar/feedLinkService.js
// Description: The private calendar link: making, replacing and stopping it,
// the settings screen's data, and answering a calendar app that reads the link.

import crypto from 'crypto';
import CalendarFeed, { RECENT_FETCH_LIMIT, RETIRED_LINK_LIMIT } from '../../models/calendarFeedModel.js';
import { encrypt, decrypt } from '../../utils/encryption.js';
import { buildCalendar } from './ics.js';
import {
  KINDS,
  KIND_LABELS,
  REMINDER_CHOICES,
  PAYMENT_SCOPES,
  availableKinds,
  canChooseAllPayments,
  effectivePrefs,
  itemEvent,
  can,
} from './diaryItems.js';
import { collectDiaryItems, resolveViewer, publicApiBaseUrl } from './diaryService.js';
import { subscribeLinksFor } from './addLinks.js';

export const FEED_PERMISSION = 'calendar:feed';
const TOKEN_BYTES = 32; // 256 bits → 43 characters in base64url
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CACHE_MS = 60 * 1000;

// ─── The secret ────────────────────────────────────────────────────

export const newToken = () => crypto.randomBytes(TOKEN_BYTES).toString('base64url');
export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
export const isWellFormedToken = (token) => TOKEN_PATTERN.test(String(token || ''));

/** "abc….ics" from the address → the secret, or null when it cannot be one. */
export const tokenFromParam = (param) => {
  const t = String(param || '').replace(/\.ics$/i, '');
  return isWellFormedToken(t) ? t : null;
};

export const feedUrlFor = (token) => `${publicApiBaseUrl()}/api/calendar/feed/${token}.ics`;

export const calendarNameFor = (firstName) =>
  firstName ? `PropVantage — ${firstName}'s diary` : 'PropVantage diary';

// ─── Which calendar app is reading (no personal detail, just the app) ──

export const clientFromUserAgent = (ua = '') => {
  const s = String(ua);
  if (/Google-Calendar-Importer|Google/i.test(s)) return 'Google Calendar';
  if (/Microsoft|Outlook|Exchange/i.test(s)) return 'Outlook';
  if (/iOS|iPhone|iPad|dataaccessd|CalendarAgent|Mac ?OS|macOS|CFNetwork/i.test(s)) return 'iPhone or Mac Calendar';
  if (/Thunderbird|Lightning/i.test(s)) return 'Thunderbird';
  if (/DAVx|Android/i.test(s)) return 'Android calendar';
  if (/Mozilla/i.test(s)) return 'A web browser';
  return 'Another calendar app';
};

// ─── Settings screen ───────────────────────────────────────────────

/**
 * What the settings screen shows. Never includes the secret unless the
 * caller is the link's owner (this is only called for the signed-in person).
 */
export const settingsView = (doc, viewer) => {
  const eff = effectivePrefs(viewer, doc || {});
  const available = availableKinds(viewer);
  let link = null;
  if (doc?.tokenHash && doc?.tokenEncrypted) {
    let token = null;
    try { token = decrypt(doc.tokenEncrypted); } catch { token = null; }
    if (token && isWellFormedToken(token)) {
      const name = calendarNameFor(viewer.firstName);
      link = { ...subscribeLinksFor(feedUrlFor(token), name), name, hint: doc.tokenHint, createdAt: doc.linkCreatedAt };
    }
  }
  return {
    hasLink: !!link,
    link,
    kinds: KINDS.map((key) => ({
      key,
      label: KIND_LABELS[key],
      available: available[key],
      on: eff.include[key],
    })),
    paymentScope: eff.paymentScope,
    canChoosePaymentScope: canChooseAllPayments(viewer),
    reminderMinutes: eff.reminderMinutes,
    reminderChoices: [...REMINDER_CHOICES],
    lastFetchedAt: doc?.lastFetchedAt || null,
    lastClient: doc?.lastClient || '',
    fetchCount: doc?.fetchCount || 0,
    recentFetches: (doc?.recentFetches || []).slice(0, RECENT_FETCH_LIMIT).map((f) => ({
      at: f.at,
      result: f.result,
      client: f.client,
      events: f.events,
    })),
    retiredLinks: (doc?.retiredLinks || []).map((r) => ({ hint: r.hint, retiredAt: r.retiredAt, reason: r.reason })),
  };
};

export const loadSettingsDoc = (userId) =>
  CalendarFeed.findOne({ user: userId }).select('+tokenEncrypted');

/**
 * Validate a settings change. Returns { update } or { error } in plain words.
 * Kinds the person may not have are ignored rather than refused.
 */
export const validateSettingsInput = (body = {}) => {
  const update = {};
  if (body.include !== undefined) {
    if (!body.include || typeof body.include !== 'object' || Array.isArray(body.include)) {
      return { error: 'Choose which things to show in your calendar.' };
    }
    for (const [k, v] of Object.entries(body.include)) {
      if (!KINDS.includes(k)) return { error: 'One of the choices is not something the calendar can show.' };
      if (typeof v !== 'boolean') return { error: 'Each choice must be switched on or off.' };
      update[`include.${k}`] = v;
    }
  }
  if (body.paymentScope !== undefined) {
    if (!PAYMENT_SCOPES.includes(body.paymentScope)) return { error: 'Choose whose payment dues to show.' };
    update.paymentScope = body.paymentScope;
  }
  if (body.reminderMinutes !== undefined) {
    const n = Number(body.reminderMinutes);
    if (!REMINDER_CHOICES.includes(n)) return { error: 'Choose one of the reminder times offered.' };
    update.reminderMinutes = n;
  }
  const extra = Object.keys(body).filter((k) => !['include', 'paymentScope', 'reminderMinutes'].includes(k));
  if (extra.length) return { error: 'Some of what was sent is not a calendar setting.' };
  return { update };
};

export const saveSettings = async (viewer, update) => {
  if (update.paymentScope === 'projects' && !canChooseAllPayments(viewer)) {
    update.paymentScope = 'mine';
  }
  await CalendarFeed.updateOne(
    { user: viewer.userId },
    { $set: update, $setOnInsert: { organization: viewer.organization, user: viewer.userId } },
    { upsert: true }
  );
  forgetCached();
  return loadSettingsDoc(viewer.userId);
};

/**
 * Make the person's link — or a new one, which stops the old one at once.
 * @returns the saved document (with tokenEncrypted)
 */
export const makeNewLink = async (viewer) => {
  const token = newToken();
  const existing = await loadSettingsDoc(viewer.userId);
  const retired = existing?.tokenHash
    ? [{ hash: existing.tokenHash, hint: existing.tokenHint, retiredAt: new Date(), reason: 'replaced' }]
    : [];
  const keep = [...retired, ...(existing?.retiredLinks || [])].slice(0, RETIRED_LINK_LIMIT);
  await CalendarFeed.updateOne(
    { user: viewer.userId },
    {
      $set: {
        tokenHash: hashToken(token),
        tokenEncrypted: encrypt(token),
        tokenHint: token.slice(-4),
        linkCreatedAt: new Date(),
        retiredLinks: keep,
      },
      $setOnInsert: { organization: viewer.organization, user: viewer.userId },
    },
    { upsert: true }
  );
  forgetCached();
  return loadSettingsDoc(viewer.userId);
};

/** Stop the link: calendars reading it get an empty calendar from now on. */
export const stopLink = async (viewer) => {
  const existing = await loadSettingsDoc(viewer.userId);
  if (existing?.tokenHash) {
    const keep = [
      { hash: existing.tokenHash, hint: existing.tokenHint, retiredAt: new Date(), reason: 'stopped' },
      ...(existing.retiredLinks || []),
    ].slice(0, RETIRED_LINK_LIMIT);
    await CalendarFeed.updateOne(
      { user: viewer.userId },
      { $set: { tokenHash: null, tokenEncrypted: null, tokenHint: '', linkCreatedAt: null, retiredLinks: keep } }
    );
  }
  forgetCached();
  return loadSettingsDoc(viewer.userId);
};

// ─── A calendar app reads the link ────────────────────────────────

const cache = new Map(); // tokenHash → { body, events, docId, until }
export const forgetCached = () => cache.clear();

const recordFetch = (doc, { result, client, events }) =>
  CalendarFeed.updateOne(
    { _id: doc._id },
    {
      $set: { lastFetchedAt: new Date(), lastClient: client },
      $inc: { fetchCount: 1 },
      $push: {
        recentFetches: {
          $each: [{ at: new Date(), result, client, events }],
          $position: 0,
          $slice: RECENT_FETCH_LIMIT,
        },
      },
    }
  ).catch(() => {});

const emptyCalendar = (name, why) =>
  buildCalendar({ name, description: why, events: [] });

/**
 * Answer a calendar app.
 * @returns {{ status: number, body: string, events?: number, result?: string }}
 */
export const serveFeed = async (tokenParam, userAgent = '', { now = new Date() } = {}) => {
  const token = tokenFromParam(tokenParam);
  if (!token) return { status: 404, body: 'This calendar link is not valid.' };
  const hash = hashToken(token);
  const client = clientFromUserAgent(userAgent);

  const hit = cache.get(hash);
  if (hit && hit.until > now.getTime()) {
    await recordFetch({ _id: hit.docId }, { result: 'served', client, events: hit.events });
    return { status: 200, body: hit.body, events: hit.events, result: 'served', cached: true };
  }

  const doc = await CalendarFeed.findOne({ tokenHash: hash });
  if (!doc) {
    const old = await CalendarFeed.findOne({ 'retiredLinks.hash': hash });
    if (!old) return { status: 404, body: 'This calendar link is not valid.' };
    const reason = old.retiredLinks.find((r) => r.hash === hash)?.reason === 'stopped' ? 'stopped' : 'old_link';
    await recordFetch(old, { result: reason, client, events: 0 });
    return {
      status: 200,
      result: reason,
      events: 0,
      body: emptyCalendar(
        'PropVantage diary (link no longer in use)',
        'This calendar link was replaced or stopped. Open PropVantage, go to My profile, then Calendar, to get your current link.'
      ),
    };
  }

  const viewer = await resolveViewer(doc.user);
  if (!viewer || !can(viewer, FEED_PERMISSION)) {
    await recordFetch(doc, { result: 'not_allowed', client, events: 0 });
    return {
      status: 200,
      result: 'not_allowed',
      events: 0,
      body: emptyCalendar('PropVantage diary', 'This calendar link is not available any more. Ask your administrator if you need it.'),
    };
  }

  const { items, prefs } = await collectDiaryItems(viewer, doc, { now });
  const body = buildCalendar({
    name: calendarNameFor(viewer.firstName),
    description: 'Your site visits, follow-ups, tasks and dues from PropVantage. Private to you: do not share this link.',
    events: items.map((i) => itemEvent(i, prefs.reminderMinutes)),
  });
  cache.set(hash, { body, events: items.length, docId: doc._id, until: now.getTime() + CACHE_MS });
  await recordFetch(doc, { result: 'served', client, events: items.length });
  return { status: 200, body, events: items.length, result: 'served' };
};
