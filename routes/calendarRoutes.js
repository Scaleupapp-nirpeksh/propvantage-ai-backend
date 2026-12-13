// File: routes/calendarRoutes.js
// Description: "Your PropVantage diary in your own calendar".
//
// The feed route has NO sign-in: calendar apps cannot sign in. The random
// 256-bit secret in the address is the key; it can be replaced (the old one
// then gets an empty calendar) or stopped. It is rate-limited per link and per
// address, takes no body, and answers only GET.
//
// Everything else needs sign-in, and the link screens need calendar:feed.

import express from 'express';
import rateLimit from 'express-rate-limit';
import { protect, hasPermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';
import {
  getFeed,
  getSettings,
  updateSettings,
  createLink,
  deleteLink,
  getItems,
  getEvent,
  getEventFile,
} from '../controllers/calendarController.js';

const router = express.Router();

const plain = (message) => (req, res) =>
  res.status(429).set('Retry-After', '900').type('text/plain; charset=utf-8').send(message);

// Per link: a calendar app checks every few hours; this only stops a runaway client.
const feedPerLinkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `cal_link_${String(req.params.file || '').slice(0, 64)}`,
  handler: plain('This calendar link is being checked too often. Your calendar app will try again later.'),
});

// Per address: Google and Microsoft read many people's links from a few
// addresses, so this is generous; it slows down anyone guessing links.
const feedPerAddressLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `cal_ip_${req.ip}`,
  handler: plain('Too many calendar requests from this place. Please try again later.'),
});

// Making new links: a person does this rarely.
const linkLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `cal_mk_${req.user?._id || req.ip}`,
  message: { success: false, message: 'You have made a lot of new links in a short time. Please try again in an hour.' },
});

// Public: the private calendar link itself.
router.get('/feed/:file', feedPerAddressLimiter, feedPerLinkLimiter, getFeed);
router.all('/feed/:file', (req, res) =>
  res.status(405).set('Allow', 'GET, HEAD').type('text/plain; charset=utf-8').send('This address can only be read by a calendar.'));

// Signed in from here on.
router.use(protect);

router.get('/settings', hasPermission(PERMISSIONS.CALENDAR.FEED), getSettings);
router.put('/settings', hasPermission(PERMISSIONS.CALENDAR.FEED), updateSettings);
router.post('/link', hasPermission(PERMISSIONS.CALENDAR.FEED), linkLimiter, createLink);
router.delete('/link', hasPermission(PERMISSIONS.CALENDAR.FEED), deleteLink);
router.get('/items', hasPermission(PERMISSIONS.CALENDAR.FEED), getItems);

// One item: each kind checks its own permission and project access inside.
router.get('/event/:type/:id', getEvent);
router.get('/event/:type/:id/ics', getEventFile);

export default router;
