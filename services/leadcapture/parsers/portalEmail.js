// File: services/leadcapture/parsers/portalEmail.js
// Reads the enquiry emails property portals send to developers (99acres,
// MagicBricks, Housing.com, NoBroker, Square Yards, Makaan, CommonFloor) when
// the developer has them forwarded to its leads-…@ address. Pure — no database.
//
// We cannot see real portal emails from here, so the readers are written from
// how these emails are generally laid out: a short line about the enquiry and
// a "label : value" block (often an HTML table) with the buyer's name, mobile,
// email, the property and a message. On top of a forgiving generic reader
// (Name: / Mobile: / Email: / Project: …), each portal adds its own label
// wording, listing-id and project patterns. Anything that still cannot be read
// is kept for a person to look at and turn into a lead by hand.

import { cleanText, normalizePhone, normalizeEmail } from '../normalize.js';
import { plainAddress, emailDomain } from '../tokens.js';

export const PORTALS = [
  {
    id: '99acres', label: '99acres', domains: ['99acres.com'], brand: /\b99\s?acres\b/i,
    labels: { name: [/^sender'?s?\s+name$/i], phone: [/^sender'?s?\s+(mobile|phone|contact)(\s+no\.?)?$/i], email: [/^sender'?s?\s+e-?mail$/i] },
    listing: [/\b(?:property|prop|listing|project)\s*(?:id|code)\s*[:#.-]?\s*([A-Z]{0,2}\d{6,12})\b/i, /\b([A-Z]\d{8,10})\b/],
    project: [/(?:response|enquiry|inquiry|interest|query)\s+(?:for|on|about)\s+(?:your\s+)?(?:property|project|listing|ad)?\s*[:-]?\s*["“']?([^"”'\n]{3,90}?)["”']?\s+on\s+99\s?acres/i],
  },
  {
    id: 'magicbricks', label: 'MagicBricks', domains: ['magicbricks.com'], brand: /\bmagic\s?bricks\b/i,
    labels: { name: [/^(buyer|contact)\s+details?\s+name$/i], phone: [/^(buyer|contact)\s+(mobile|phone)$/i] },
    listing: [/\b(?:property|listing|prop)\s*(?:id|code)\s*[:#.-]?\s*(\d{6,12})\b/i],
    project: [/(?:response|enquiry|inquiry|interest)\s+(?:for|on|in)\s+(?:your\s+)?(?:property|project|listing)?\s*[:-]?\s*["“']?([^"”'\n]{3,90}?)["”']?\s+(?:on|at)\s+magic\s?bricks/i],
  },
  {
    id: 'housing', label: 'Housing.com', domains: ['housing.com'], brand: /\bhousing\.com\b/i,
    labels: { name: [/^lead'?s?\s+name$/i], phone: [/^lead'?s?\s+(phone|mobile|number)$/i], email: [/^lead'?s?\s+e-?mail$/i] },
    listing: [/\b(?:listing|property|flat)\s*(?:id|code)\s*[:#.-]?\s*(\d{5,12})\b/i],
    project: [/(?:lead|enquiry|inquiry|interest)\s+(?:for|on|in)\s+["“']?([^"”'\n]{3,90}?)["”']?\s+(?:on|at|from)\s+housing/i],
  },
  {
    id: 'nobroker', label: 'NoBroker', domains: ['nobroker.in', 'nobroker.com'], brand: /\bno\s?broker\b/i,
    labels: {}, listing: [/\b(?:property|listing)\s*(?:id|code)\s*[:#.-]?\s*([A-Za-z0-9]{6,32})\b/i], project: [],
  },
  {
    id: 'squareyards', label: 'Square Yards', domains: ['squareyards.com'], brand: /\bsquare\s?yards\b/i,
    labels: { name: [/^client'?s?\s+name$/i], phone: [/^client'?s?\s+(mobile|phone|contact)(\s+no\.?)?$/i], email: [/^client'?s?\s+e-?mail$/i] },
    listing: [], project: [],
  },
  { id: 'makaan', label: 'Makaan', domains: ['makaan.com'], brand: /\bmakaan(\.com)?\b/i, labels: {}, listing: [], project: [] },
  { id: 'commonfloor', label: 'CommonFloor', domains: ['commonfloor.com'], brand: /\bcommon\s?floor\b/i, labels: {}, listing: [], project: [] },
];

export const PORTAL_LABELS = PORTALS.map((p) => p.label);

// ─── HTML to readable text ────────────────────────────────────────────────

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…', rupee: '₹', bull: '•' };

export function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => { const c = Number(n); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ' '; })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => { const c = parseInt(n, 16); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ' '; })
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

/** HTML email → text with one "label : value" per table row. */
export function htmlToText(html) {
  if (!html) return '';
  let s = String(html).slice(0, 400000);
  s = s.replace(/<(script|style|head|title)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<\/(td|th)>\s*<(td|th)[^>]*>/gi, ' : ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|tr|li|h[1-6]|table|section|blockquote)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  return tidyLines(s);
}

function tidyLines(s) {
  return String(s || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t ​]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

// A manually forwarded email: read the forwarded part, and note who first sent it.
const FORWARD_MARKERS = [
  /-{3,}\s*Forwarded message\s*-{3,}/i,
  /-{3,}\s*Original Message\s*-{3,}/i,
  /Begin forwarded message:/i,
  /^_{10,}$/m,
];

export function unwrapForward(text) {
  for (const marker of FORWARD_MARKERS) {
    const m = text.match(marker);
    if (m) {
      const inner = text.slice(m.index + m[0].length);
      const from = inner.match(/^\s*From:\s*(.+)$/im);
      return { text: inner, forwardedFrom: from ? from[1].trim() : '' };
    }
  }
  return { text, forwardedFrom: '' };
}

// ─── Which portal ─────────────────────────────────────────────────────────

const domainOf = (addr) => {
  const a = plainAddress(addr);
  return a.includes('@') ? a.slice(a.lastIndexOf('@') + 1) : '';
};
const fromPortalDomain = (addr) => {
  const d = domainOf(addr);
  return d ? PORTALS.find((p) => p.domains.some((pd) => d === pd || d.endsWith(`.${pd}`))) : null;
};

/** The portal an email came from: sender's domain, then the forwarded sender, then the subject, then the body. */
export function detectPortal({ from, forwardedFrom, replyTo, subject, body }) {
  return (
    fromPortalDomain(from) ||
    fromPortalDomain(forwardedFrom) ||
    fromPortalDomain(replyTo) ||
    PORTALS.find((p) => p.brand.test(subject || '')) ||
    (() => {
      // The body: the brand mentioned most often (portal emails repeat their name in the footer).
      let best = null;
      let bestCount = 0;
      for (const p of PORTALS) {
        const count = (String(body || '').match(new RegExp(p.brand.source, 'gi')) || []).length;
        if (count > bestCount) { best = p; bestCount = count; }
      }
      return best;
    })() ||
    null
  );
}

// ─── Label : value reading ────────────────────────────────────────────────

const WHO = "(?:(?:buyer|customer|client|contact|lead|sender|user|enquirer|visitor|person|prospect)'?s?\\s+)?";
const LABELS = [
  ['listingId', new RegExp(`^(?:property|listing|prop|ad|flat)\\s*(?:id|code|no\\.?|number|ref(?:erence)?)$`, 'i')],
  ['name', new RegExp(`^${WHO}(?:full\\s+)?name$`, 'i')],
  ['phone', new RegExp(`^${WHO}(?:mobile|phone|contact|cell|tel(?:ephone)?|whats\\s?app)(?:\\s*(?:no\\.?|number|num|#))?(?:\\s*\\(.*\\))?$`, 'i')],
  ['email', new RegExp(`^${WHO}e-?mail(?:\\s*(?:id|address))?$`, 'i')],
  ['project', /^(?:project(?:\s+name)?|property(?:\s+(?:name|title|details|description|interested))?|listing(?:\s+(?:name|title))?|interested\s+(?:in|project|property)|society|building(?:\s+name)?|project\s+interested)$/i],
  ['message', /^(?:message|query|enquiry|inquiry|comments?|remarks?|requirements?|details|description|note|buyer'?s?\s+message|his\s+message|her\s+message)$/i],
  ['budget', /^(?:budget|price(?:\s+range)?|budget\s+range|expected\s+price)$/i],
  ['bhk', /^(?:bhk|configuration|unit\s+type|flat\s+type|bedrooms?|property\s+type)$/i],
  ['city', /^(?:city|location|locality|preferred\s+location)$/i],
  ['timeline', /^(?:timeline|purchase\s+timeline|buying\s+(?:in|timeline)|when\s+.{0,20}buy.*)$/i],
];

function labelField(label, portal) {
  const clean = label.replace(/[*•]/g, '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 45) return null;
  for (const [field, patterns] of Object.entries(portal?.labels || {})) {
    if (patterns.some((re) => re.test(clean))) return field;
  }
  for (const [field, re] of LABELS) if (re.test(clean)) return field;
  return null;
}

const EMPTY_VALUE = /^(?:n\/?a|na|nil|none|null|not\s+(?:available|provided|given|specified|mentioned)|-+|\.+)$/i;
const LINE = /^\s*[*•-]?\s*([A-Za-z][A-Za-z0-9 .'’/()#&-]{0,44}?)\s*(?:[:：|]\s*|\s[-–]\s+)+(.*?)\s*$/;

/** Read "Label: value" lines (and "Label" on one line, value on the next). */
export function readLabels(text, portal = null) {
  const out = {};
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let field = null;
    let value = '';
    const m = line.match(LINE);
    if (m) {
      field = labelField(m[1], portal);
      value = m[2];
    }
    if (!field) {
      const bare = line.replace(/[:：]\s*$/, '');
      const onlyLabel = labelField(bare, portal);
      if (onlyLabel && i + 1 < lines.length && !labelField(lines[i + 1].replace(/[:：].*$/, ''), portal)) {
        field = onlyLabel;
        value = lines[i + 1];
        i += 1;
      }
    }
    if (!field) continue;
    value = cleanText(value.replace(/^[:：|\s-]+/, ''), field === 'message' ? 2000 : 300);
    if (!value || EMPTY_VALUE.test(value)) continue;
    if (field === 'message' && out.message) { out.message = `${out.message}\n${value}`.slice(0, 2000); continue; }
    if (out[field] === undefined) out[field] = value;
  }
  return out;
}

// ─── Fallbacks when there are no labels ───────────────────────────────────

const NOREPLY = /^(no-?reply|do-?not-?reply|donotreply|alerts?|notifications?|mailer|info|support|leads?|response|responses|enquir(y|ies)|services?)@/i;

function emailsIn(text, exclude) {
  const found = String(text || '').match(/[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
  const keep = [];
  for (const e of found) {
    const email = normalizeEmail(e);
    if (!email || keep.includes(email)) continue;
    const domain = email.slice(email.lastIndexOf('@') + 1);
    if (exclude.some((d) => domain === d || domain.endsWith(`.${d}`))) continue;
    if (NOREPLY.test(email)) continue;
    keep.push(email);
  }
  return keep;
}

function mobilesIn(text) {
  const found = String(text || '').match(/(?:\+?91[\s-]?|\b0)?[6-9]\d{4}[\s-]?\d{5}\b/g) || [];
  const keep = [];
  for (const raw of found) {
    const p = normalizePhone(raw);
    if (p.ok && !keep.includes(p.phone)) keep.push(p.phone);
  }
  return keep;
}

const NAME_WORD = "[A-Z][a-zA-Z.'’]{1,25}";
const NAME = `(?:(?:Mr|Mrs|Ms|Dr|Shri|Smt)\\.?\\s+)?(${NAME_WORD}(?:\\s+${NAME_WORD}){0,3})`;
const NAME_PATTERNS = [
  new RegExp(`(?:enquiry|inquiry|response|interest|lead|query|message|call\\s?back\\s+request)\\s+(?:received\\s+)?(?:from|by)\\s+${NAME}`),
  new RegExp(`${NAME}\\s+(?:has|have)\\s+(?:shown\\s+interest|enquired|responded|contacted|sent|requested|viewed|is\\s+interested)`),
  new RegExp(`${NAME}\\s+is\\s+interested\\s+in`),
];
const NOT_NAMES = /^(you|your|a|an|the|someone|user|buyer|customer|client|dear|hi|hello|new|this|we|our|property|project)$/i;

function nameIn(text) {
  for (const re of NAME_PATTERNS) {
    const m = String(text || '').match(re);
    if (m && !NOT_NAMES.test(m[1].split(' ')[0]) && !PORTALS.some((p) => p.brand.test(m[1]))) return m[1].trim();
  }
  return '';
}

const PROJECT_PATTERNS = [
  /(?:interested|enquir(?:y|ed)|inquir(?:y|ed)|response|interest)\s+(?:in|for|on|about)\s+(?:your\s+)?(?:property|project|listing|ad)\s*[:-]?\s*["“']([^"”'\n]{3,90})["”']/i,
  /(?:property|project|listing)\s*[:-]\s*["“']?([^"”'\n]{3,90}?)["”']?\s*(?:\n|$)/i,
];

// ─── Gmail forwarding confirmations and automatic replies ─────────────────

const SAFE_LINK_HOSTS = [/(^|\.)google\.com$/i, /(^|\.)zoho\.(com|in|eu)$/i];

/** Gmail (or another mailbox) asking the company to confirm the forwarding it just set up. */
export function forwardingConfirmation({ from, subject, text }) {
  const sender = plainAddress(from);
  const subj = String(subject || '');
  const body = String(text || '');
  const gmail = /forwarding-noreply@google\.com$/.test(sender) || /gmail forwarding confirmation/i.test(subj);
  const other = /forward/i.test(subj) && /(confirm|verif)/i.test(subj);
  if (!gmail && !other) return null;
  const code =
    (subj.match(/\(#\s*(\d{6,12})\)/) || [])[1] ||
    (body.match(/confirmation\s+code\s*[:\-]?\s*(\d{4,12})/i) || [])[1] ||
    (body.match(/verification\s+code\s*[:\-]?\s*([A-Z0-9]{4,12})/i) || [])[1] ||
    '';
  let link = '';
  for (const url of body.match(/https:\/\/[^\s"'<>)\]]+/g) || []) {
    try {
      const host = new URL(url).hostname;
      if (SAFE_LINK_HOSTS.some((re) => re.test(host))) { link = url; break; }
    } catch { /* not a link */ }
  }
  return { provider: gmail ? 'Gmail' : 'Your mailbox', code, link };
}

/** Out-of-office replies, bounces and delivery reports: never a lead. */
export function isAutomaticReply({ from, subject }) {
  return (
    /^(auto(matic)?[\s-]*reply|out of (the )?office|undeliverable|undelivered mail|delivery status notification|mail delivery (failed|subsystem)|returned mail|failure notice|delivery failure)/i.test(String(subject || '').trim()) ||
    /^(mailer-daemon|postmaster)@/i.test(plainAddress(from))
  );
}

// ─── The reader ───────────────────────────────────────────────────────────

/**
 * Read a portal enquiry email.
 * @param {{ from?: string, replyTo?: string, subject?: string, text?: string, html?: string }} email
 * @returns {{ portal: {id,label}|null, fields: object, phoneHidden: boolean, text: string }}
 */
export function parsePortalEmail({ from, replyTo, subject, text, html } = {}) {
  const fromHtml = htmlToText(html);
  const fromText = tidyLines(decodeEntities(String(text || '').slice(0, 200000)));
  const whole = fromHtml.length >= fromText.length ? fromHtml : fromText;
  const { text: body, forwardedFrom } = unwrapForward(whole);
  const subj = cleanText(subject, 300);

  const portal = detectPortal({ from, forwardedFrom, replyTo, subject: subj, body });

  // Labels from the richer version first, gaps filled from the other.
  const other = whole === fromHtml ? fromText : fromHtml;
  const fields = { ...readLabels(unwrapForward(other).text, portal), ...readLabels(body, portal) };

  // Phone: a labelled number first; if the sender hid it, say so.
  let phoneHidden = false;
  if (fields.phone) {
    const p = normalizePhone(fields.phone);
    if (!p.ok && p.code === 'phone_hidden') phoneHidden = true;
  }
  if (!fields.phone) {
    const mobiles = mobilesIn(body);
    if (mobiles.length === 1) fields.phone = mobiles[0];
    else if (/(\d{2}[x*]{4,}\d{2}|view (?:the )?(?:phone|mobile|contact)|contact details? (?:are|is) hidden)/i.test(body)) phoneHidden = true;
  }

  if (!fields.email) {
    const exclude = [...PORTALS.flatMap((p) => p.domains), emailDomain(), 'google.com', 'gmail-smtp.l.google.com'];
    const ownDomain = domainOf(from);
    // When the developer forwarded the email by hand, its own address is not the buyer's.
    if (ownDomain && forwardedFrom) exclude.push(ownDomain);
    const emails = emailsIn(body, exclude);
    if (emails.length === 1) fields.email = emails[0];
  }

  if (!fields.name) {
    const n = nameIn(body) || nameIn(subj);
    if (n) fields.name = n;
  }

  if (!fields.listingId && portal) {
    for (const re of portal.listing) {
      const m = subj.match(re) || body.match(re);
      if (m) { fields.listingId = m[1]; break; }
    }
  }
  if (!fields.project) {
    for (const re of [...(portal?.project || []), ...PROJECT_PATTERNS]) {
      const m = subj.match(re) || body.match(re);
      if (m && m[1] && !/^\s*(id|code)\b/i.test(m[1])) { fields.project = cleanText(m[1], 120); break; }
    }
  }
  if (fields.project) fields.projectText = fields.project;
  delete fields.project;

  return {
    portal: portal ? { id: portal.id, label: portal.label } : null,
    fields,
    phoneHidden,
    text: cleanText(`${subj}\n${body}`, 20000),
  };
}
