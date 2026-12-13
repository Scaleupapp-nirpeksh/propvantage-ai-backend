// File: controllers/leadCapturePublicController.js
// The public side of lead sources: the private web addresses that websites,
// Google Ads, lead tools and portals send leads to, and the conversions file
// Google Ads fetches. No sign-in: the unguessable address IS the permission.
// Every arrival is recorded (services/leadcapture/intake.js); answers are short
// and plain, and never say anything about the company or its leads.

import LeadCaptureSource from '../models/leadCaptureSourceModel.js';
import LeadCaptureAdSettings from '../models/leadCaptureAdSettingsModel.js';
import { decrypt } from '../utils/encryption.js';
import { looksLikeToken, hashToken, sameSecret } from '../services/leadcapture/tokens.js';
import { parseGoogleLead } from '../services/leadcapture/parsers/googleAds.js';
import { parseWebPayload } from '../services/leadcapture/parsers/webPayload.js';
import { takeIn, REASONS } from '../services/leadcapture/intake.js';
import { googleConversionsFile } from '../services/leadcapture/adReporting/googleConversions.js';

const NOT_IN_USE = 'This address is not in use.';
const THANKS = 'Thank you. Your details have reached us and we will call you soon.';

// A visitor's browser may send a handful of enquiries; a robot sends hundreds.
const windows = new Map();
export function allowWebsiteHit(key, now = Date.now(), max = 10, windowMs = 10 * 60000) {
  const list = (windows.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) {
    windows.set(key, list);
    return false;
  }
  list.push(now);
  windows.set(key, list);
  if (windows.size > 10000) {
    for (const [k, v] of windows) if (!v.some((t) => now - t < windowMs)) windows.delete(k);
  }
  return true;
}

const isFormPost = (req) => Boolean(req.is && (req.is('application/x-www-form-urlencoded') || req.is('multipart/form-data')));
const wantsPage = (req) => isFormPost(req) && req.accepts && req.accepts(['html', 'json']) === 'html';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function backLink(req) {
  try {
    const ref = new URL(req.get('referer') || '');
    return ref.protocol === 'https:' || ref.protocol === 'http:' ? `${ref.origin}${ref.pathname}` : '';
  } catch {
    return '';
  }
}

/** A small page for visitors whose website form posted here directly. */
export function visitorPage(title, text, back) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>`
    + '<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:15vh auto;padding:0 20px;color:#16202e;text-align:center;line-height:1.5}a{color:#1558b0}</style>'
    + `</head><body><h1>${esc(title)}</h1><p>${esc(text)}</p>${back ? `<p><a href="${esc(back)}">Go back</a></p>` : ''}</body></html>`;
}

function answer(req, res, status, message, { source, ok = status < 400 } = {}) {
  if (wantsPage(req)) {
    if (ok && source?.thankYouUrl) return res.redirect(303, source.thankYouUrl);
    return res.status(status).type('html').send(visitorPage(ok ? 'Thank you' : 'Please check', message, backLink(req)));
  }
  return res.status(status).json({ success: ok, message });
}

const siteOf = (value) => {
  try {
    return new URL(value).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
};

async function findSource(token) {
  if (!looksLikeToken(token)) return null;
  const source = await LeadCaptureSource.findOne({ tokenHash: hashToken(token) }).select('+googleKeyEnc').lean();
  return source && source.kind !== 'portal_email' ? source : null;
}

/**
 * @route POST /api/public/lead-sources/:token
 * @access Public (private address). Website form, Google Ads lead form, lead tool or portal.
 */
export async function receiveLead(req, res, next) {
  try {
    const token = String(req.params.token || '').toLowerCase();
    const source = await findSource(token);
    if (!source) return answer(req, res, 404, NOT_IN_USE, { ok: false });
    const { organization, kind } = source;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const common = { organization, source, kind, raw: { fields: body } };

    if (kind === 'website' && !allowWebsiteHit(`${req.ip}|${token}`)) {
      return answer(req, res, 429, 'Too many enquiries were sent from here. Please try again in a few minutes.', { ok: false });
    }

    // ── Google Ads lead forms ──
    if (kind === 'google_ads') {
      const lead = parseGoogleLead(body);
      if (!lead.ok) {
        await takeIn({ ...common, forceStatus: 'rejected', forceCode: 'unreadable', forceReason: `${lead.reason} Not added.` });
        return res.status(400).json({ success: false, message: lead.reason });
      }
      const key = source.googleKeyEnc ? decrypt(source.googleKeyEnc) : '';
      const raw = { fields: Object.fromEntries((body.user_column_data || []).slice(0, 60).map((c) => [c?.column_name || c?.column_id || 'answer', c?.string_value ?? ''])) };
      if (!key || !sameSecret(lead.key, key)) {
        await takeIn({
          ...common, raw, fields: lead.fields, extras: lead.extras, forceStatus: 'rejected', forceCode: 'wrong_key',
          forceReason: 'The key Google Ads sent does not match the key shown in PropVantage. Copy the key again into the lead form in Google Ads. Not added.',
        });
        return res.status(403).json({ success: false, message: 'The key does not match.' });
      }
      if (!source.enabled && !lead.isTest) {
        await takeIn({ ...common, raw, fields: lead.fields, extras: lead.extras, externalId: lead.externalId, forceStatus: 'rejected', forceCode: 'off', forceReason: REASONS.off });
        return res.status(200).json({ success: true, message: 'Received. This lead source is switched off, so it was not added.' });
      }
      const result = await takeIn({ ...common, raw, fields: lead.fields, extras: lead.extras, externalId: lead.externalId, isTest: lead.isTest });
      return res.status(200).json({ success: true, message: result.reason });
    }

    // ── Website forms, lead tools, portals ──
    const parsed = parseWebPayload(body);
    if (!parsed.ok) {
      await takeIn({ ...common, forceStatus: 'rejected', forceCode: 'unreadable', forceReason: `${parsed.reason} Not added.` });
      return answer(req, res, 400, parsed.reason, { ok: false });
    }
    const fields = parsed.fields;

    if (parsed.honeypot) {
      await takeIn({ ...common, fields, extras: parsed.extras, forceStatus: 'rejected', forceCode: 'spam', forceReason: REASONS.spam });
      return answer(req, res, 200, THANKS, { source }); // never tell a robot it was caught
    }

    if (kind === 'website' && source.allowedSites?.length) {
      const site = siteOf(req.get('origin') || req.get('referer') || '');
      if (site && !source.allowedSites.some((s) => site === s || site.endsWith(`.${s}`))) {
        await takeIn({
          ...common, fields, extras: parsed.extras, forceStatus: 'rejected', forceCode: 'other_site',
          forceReason: `Sent from ${site}, which is not one of your listed websites. Not added.`,
        });
        return answer(req, res, 403, 'This form cannot send enquiries from this website.', { ok: false });
      }
    }

    if (!source.enabled) {
      await takeIn({ ...common, fields, extras: parsed.extras, externalId: kind === 'website' ? undefined : parsed.externalId, forceStatus: 'rejected', forceCode: 'off', forceReason: REASONS.off });
      return answer(req, res, 200, kind === 'website' ? THANKS : 'Received. This lead source is switched off, so it was not added.', { source });
    }

    const result = await takeIn({
      ...common,
      fields,
      extras: parsed.extras,
      externalId: kind === 'website' ? undefined : parsed.externalId,
      projectId: kind === 'website' ? fields.project : null,
    });

    if (result.status === 'rejected') {
      const forVisitor = kind === 'website' ? 'Please enter a valid mobile number and send the form again.' : result.reason;
      return answer(req, res, 422, forVisitor, { ok: false });
    }
    return answer(req, res, 200, kind === 'website' ? THANKS : result.reason, { source });
  } catch (err) {
    return next(err);
  }
}

/**
 * @route GET /api/public/lead-sources/:token
 * @access Public. Lets a person check in a browser that the address works.
 */
export async function checkAddress(req, res, next) {
  try {
    const source = await findSource(String(req.params.token || '').toLowerCase());
    if (!source) return res.status(404).type('text').send(NOT_IN_USE);
    return res.type('text').send(source.enabled
      ? 'This private address is working. It accepts new enquiries sent by a form or a lead tool.'
      : 'This private address exists but is switched off. Switch it on in PropVantage, under Settings → Lead sources.');
  } catch (err) {
    return next(err);
  }
}

/**
 * @route GET /api/public/lead-sources/:token/google-conversions.csv
 * @access Public (private link). Fetched by Google Ads on a schedule.
 */
export async function googleConversions(req, res, next) {
  try {
    const token = String(req.params.token || '').toLowerCase();
    if (!looksLikeToken(token)) return res.status(404).type('text').send(NOT_IN_USE);
    const settings = await LeadCaptureAdSettings.findOne({ 'google.fileTokenHash': hashToken(token) }).lean();
    if (!settings) return res.status(404).type('text').send(NOT_IN_USE);
    if (!settings.google?.enabled) return res.status(404).type('text').send('This link is switched off.');
    const { csv, rows } = await googleConversionsFile(settings.organization, settings.google);
    LeadCaptureAdSettings.updateOne({ _id: settings._id }, { $set: { 'google.lastFetchedAt': new Date(), 'google.lastFetchRows': rows } })
      .catch(() => {});
    res.set('Cache-Control', 'no-store');
    res.set('Content-Disposition', 'inline; filename="google-conversions.csv"');
    return res.type('text/csv').send(csv);
  } catch (err) {
    return next(err);
  }
}
