// File: controllers/calendarController.js
// Description: "Your PropVantage diary in your own calendar".
//   - a private calendar link per person (read by Google Calendar, Outlook, iPhone)
//   - the settings screen for that link
//   - the person's items as JSON (preview, and the phone's automatic adding)
//   - one item as Google / Outlook links and as a file for any calendar

import asyncHandler from 'express-async-handler';
import {
  serveFeed,
  settingsView,
  loadSettingsDoc,
  validateSettingsInput,
  saveSettings,
  makeNewLink,
  stopLink,
} from '../services/calendar/feedLinkService.js';
import { collectDiaryItems, findOneItem, viewerFromRequest } from '../services/calendar/diaryService.js';
import { itemJson, itemEvent, KINDS, effectivePrefs } from '../services/calendar/diaryItems.js';
import { addLinksFor } from '../services/calendar/addLinks.js';
import { buildCalendar } from '../services/calendar/ics.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @desc    A calendar app reads the private link. No sign-in: the secret in the
 *          address is the key. Always answers in plain text or iCalendar.
 * @route   GET /api/calendar/feed/:file   (file = <secret>.ics)
 * @access  Public + secret
 */
export const getFeed = asyncHandler(async (req, res) => {
  let out;
  try {
    out = await serveFeed(req.params.file, req.get('user-agent') || '');
  } catch (err) {
    console.error('[calendar] feed failed:', err.message);
    res.status(503).type('text/plain; charset=utf-8').set('Retry-After', '600');
    return res.send('Your calendar could not be prepared just now. Your calendar app will try again later.');
  }
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
  if (out.status !== 200) {
    return res.status(out.status).type('text/plain; charset=utf-8').send(out.body);
  }
  res.set('Cache-Control', 'private, max-age=300');
  res.set('Content-Disposition', 'inline; filename="propvantage-diary.ics"');
  res.type('text/calendar; charset=utf-8');
  return res.status(200).send(out.body);
});

/**
 * @desc    The person's calendar link and choices
 * @route   GET /api/calendar/settings
 * @access  Private (calendar:feed)
 */
export const getSettings = asyncHandler(async (req, res) => {
  const viewer = viewerFromRequest(req);
  const doc = await loadSettingsDoc(viewer.userId);
  res.json({ success: true, data: settingsView(doc, viewer) });
});

/**
 * @desc    Change what goes into the calendar
 * @route   PUT /api/calendar/settings
 * @access  Private (calendar:feed)
 */
export const updateSettings = asyncHandler(async (req, res) => {
  const viewer = viewerFromRequest(req);
  const { update, error } = validateSettingsInput(req.body || {});
  if (error) {
    res.status(400);
    throw new Error(error);
  }
  const doc = await saveSettings(viewer, update);
  res.json({ success: true, data: settingsView(doc, viewer), message: 'Saved. Your calendar picks this up the next time it checks.' });
});

/**
 * @desc    Make my calendar link, or a new one (the old one stops at once)
 * @route   POST /api/calendar/link
 * @access  Private (calendar:feed)
 */
export const createLink = asyncHandler(async (req, res) => {
  const viewer = viewerFromRequest(req);
  const before = await loadSettingsDoc(viewer.userId);
  const doc = await makeNewLink(viewer);
  res.status(201).json({
    success: true,
    data: settingsView(doc, viewer),
    message: before?.tokenHash
      ? 'Here is your new link. The old link has stopped working — add the new one to your calendar.'
      : 'Your calendar link is ready. Add it to your calendar using the steps below.',
  });
});

/**
 * @desc    Stop my calendar link (calendars still reading it get nothing)
 * @route   DELETE /api/calendar/link
 * @access  Private (calendar:feed)
 */
export const deleteLink = asyncHandler(async (req, res) => {
  const viewer = viewerFromRequest(req);
  const doc = await stopLink(viewer);
  res.json({
    success: true,
    data: settingsView(doc, viewer),
    message: 'Your calendar link has stopped. Your items will disappear from your calendar the next time it checks.',
  });
});

/** Turns ?kinds=siteVisits,followUps into an include map, or null when not given. */
export const parseKinds = (raw) => {
  if (raw === undefined || raw === null || raw === '') return null;
  const asked = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (!asked.length || asked.some((k) => !KINDS.includes(k))) return undefined;
  return Object.fromEntries(KINDS.map((k) => [k, asked.includes(k)]));
};

/**
 * @desc    My diary items as JSON — the "what your calendar will show" list, and
 *          what the iPhone app adds to the phone's calendar by itself.
 * @route   GET /api/calendar/items?days=60&pastDays=1&kinds=siteVisits,followUps
 * @access  Private (calendar:feed)
 */
export const getItems = asyncHandler(async (req, res) => {
  const viewer = viewerFromRequest(req);
  const days = Number.parseInt(req.query.days ?? '60', 10);
  const pastDays = Number.parseInt(req.query.pastDays ?? '1', 10);
  if (!Number.isInteger(days) || days < 1 || days > 180 || !Number.isInteger(pastDays) || pastDays < 0 || pastDays > 30) {
    res.status(400);
    throw new Error('Choose between 1 and 180 days ahead, and up to 30 days back.');
  }
  const kinds = parseKinds(req.query.kinds);
  if (kinds === undefined) {
    res.status(400);
    throw new Error('One of the choices is not something the calendar can show.');
  }
  const doc = await loadSettingsDoc(viewer.userId);
  const prefs = {
    include: kinds || doc?.include || {},
    paymentScope: doc?.paymentScope,
    reminderMinutes: doc?.reminderMinutes,
  };
  const now = new Date();
  const { items, prefs: eff } = await collectDiaryItems(viewer, prefs, {
    now,
    from: new Date(now.getTime() - pastDays * DAY_MS),
    to: new Date(now.getTime() + days * DAY_MS),
  });
  res.json({
    success: true,
    data: {
      items: items.map(itemJson),
      reminderMinutes: eff.reminderMinutes,
      included: Object.keys(eff.include).filter((k) => eff.include[k]),
    },
  });
});

const ITEM_TYPE_ALIASES = { lead: 'lead', task: 'task', milestone: 'milestone', payment: 'payment', instalment: 'payment', installment: 'payment' };

const loadOne = async (req, res) => {
  const type = ITEM_TYPE_ALIASES[String(req.params.type || '').toLowerCase()];
  if (!type) {
    res.status(404);
    throw new Error('We could not find that item, or it is not yours to open.');
  }
  return findOneItem(viewerFromRequest(req), type, req.params.id);
};

/**
 * @desc    One item ready to add to a calendar: the event, plus "Add to Google
 *          Calendar" and "Add to Outlook" links (no account with us needed).
 * @route   GET /api/calendar/event/:type/:id      type = lead | task | milestone | payment
 * @access  Private (the item's own permission: leads:view, tasks:view,
 *          construction:view or payments:view — plus project access)
 */
export const getEvent = asyncHandler(async (req, res) => {
  const item = await loadOne(req, res);
  const event = itemJson(item);
  res.json({ success: true, data: { event, links: addLinksFor(event) } });
});

/**
 * @desc    One item as a calendar file, for any calendar app
 * @route   GET /api/calendar/event/:type/:id/ics
 * @access  Private (same as above)
 */
export const getEventFile = asyncHandler(async (req, res) => {
  const item = await loadOne(req, res);
  const doc = await loadSettingsDoc(req.user._id);
  const { reminderMinutes } = effectivePrefs(viewerFromRequest(req), doc || {});
  const body = buildCalendar({
    name: 'PropVantage',
    events: [itemEvent(item, reminderMinutes || 30)],
    refreshMinutes: 0,
  });
  const safe = item.kind.replace(/[^a-z]/gi, '').toLowerCase() || 'item';
  res.set('Content-Disposition', `attachment; filename="propvantage-${safe}.ics"`);
  res.set('Cache-Control', 'no-store');
  res.type('text/calendar; charset=utf-8');
  res.send(body);
});
