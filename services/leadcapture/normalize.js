// File: services/leadcapture/normalize.js
// Turns what a website, an ad platform, a lead tool or a portal sent into the
// few lead fields PropVantage needs. Pure — no database.
//
// Every value from outside is treated as untrusted text: tags and control
// characters are removed, length is capped, and only known fields are kept.

const MAX_TEXT = 500;
const MAX_MESSAGE = 2000;

/** Plain, single-spaced text without tags or control characters. */
export function cleanText(value, max = MAX_TEXT) {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
  s = s
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ─── Phone ────────────────────────────────────────────────────────────────

const FAKE_NUMBERS = new Set(['9876543210', '1234567890', '0123456789', '9123456789', '9012345678']);

/**
 * Check and tidy a phone number.
 * Indian mobiles (with or without +91 / 0) become +91XXXXXXXXXX. Numbers that
 * start with + and a country code are kept for buyers living abroad.
 * @returns {{ ok: boolean, phone?: string, code?: string, reason?: string }}
 */
export function normalizePhone(raw) {
  let s = cleanText(raw, 60);
  if (!s) return { ok: false, code: 'no_phone', reason: 'No phone number was given.' };
  s = s.replace(/^p:/i, '').trim(); // Meta's lead files write "p:+91…"
  if (/[x*•]{2,}/i.test(s.replace(/[\s-]/g, ''))) {
    return { ok: false, code: 'phone_hidden', reason: 'Part of the phone number was hidden by the sender.' };
  }
  const hasPlus = /^\s*(\+|00)/.test(s);
  let digits = s.replace(/\D/g, '');
  if (s.trim().startsWith('00')) digits = digits.slice(2);
  if (!digits) return { ok: false, code: 'no_phone', reason: 'No phone number was given.' };

  // Indian numbers, however they were typed.
  let national = null;
  if (digits.length === 10 && !hasPlus) national = digits;
  else if (digits.length === 11 && digits.startsWith('0') && !hasPlus) national = digits.slice(1);
  else if (digits.length === 12 && digits.startsWith('91')) national = digits.slice(2);
  else if (digits.length === 13 && digits.startsWith('091')) national = digits.slice(3);

  if (national !== null) {
    if (!/^[6-9]\d{9}$/.test(national)) {
      return { ok: false, code: 'bad_phone', reason: 'The phone number does not look like a mobile number.' };
    }
    if (FAKE_NUMBERS.has(national) || /^(\d)\1{9}$/.test(national) || /^(\d\d)\1{4}$/.test(national)) {
      return { ok: false, code: 'fake_phone', reason: 'The phone number looks made up.' };
    }
    return { ok: true, phone: `+91${national}` };
  }

  if (hasPlus && digits.length >= 8 && digits.length <= 15 && !digits.startsWith('0')) {
    if (/^(\d)\1+$/.test(digits)) return { ok: false, code: 'fake_phone', reason: 'The phone number looks made up.' };
    return { ok: true, phone: `+${digits}` };
  }
  return { ok: false, code: 'bad_phone', reason: 'The phone number is too short or too long.' };
}

// ─── Email ────────────────────────────────────────────────────────────────

export function normalizeEmail(raw) {
  const s = cleanText(raw, 200).toLowerCase().replace(/^mailto:/, '');
  return /^[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : '';
}

// ─── Name ─────────────────────────────────────────────────────────────────

const TITLES = /^(mr|mrs|ms|miss|dr|shri|smt|sri|prof)\.?\s+/i;

/** "Mr. Rahul Kumar Sharma" → { firstName: 'Rahul', lastName: 'Kumar Sharma' }. */
export function splitName(full, first, last) {
  let f = cleanText(first, 60);
  let l = cleanText(last, 60);
  if (!f && !l) {
    const name = cleanText(full, 120).replace(TITLES, '').replace(/\s+/g, ' ').trim();
    if (name) {
      const parts = name.split(' ');
      f = parts.shift();
      l = parts.join(' ');
    }
  }
  // An email address or a number is not a name.
  if (/@|^\+?\d[\d\s-]{5,}$/.test(f)) f = '';
  return { firstName: f.slice(0, 60), lastName: l.slice(0, 60) };
}

// ─── What the buyer wants ─────────────────────────────────────────────────

/** "2 BHK", "2bhk", "3.5 BHK flat", "1 RK", "Studio" → "2 BHK" style, or ''. */
export function normalizeBhk(raw) {
  const s = cleanText(raw, 80).toLowerCase();
  if (!s) return '';
  if (/\bstudio\b/.test(s)) return 'Studio';
  if (/\b1\s*rk\b/.test(s)) return '1 RK';
  if (/penthouse/.test(s)) return 'Penthouse';
  if (/villa/.test(s)) return 'Villa';
  if (/\bplot\b/.test(s)) return 'Plot';
  const m = s.match(/(\d(?:\.5)?)\s*\+?\s*(?:bhk|bed|bedroom|br\b)/);
  if (m) return `${m[1]}${/\+/.test(s) ? '+' : ''} BHK`;
  const lone = s.match(/^(\d(?:\.5)?)\s*\+?$/);
  if (lone) return `${lone[1]} BHK`;
  return '';
}

// Money words as Indian buyers write them.
const UNIT = { cr: 1e7, crore: 1e7, crores: 1e7, l: 1e5, lac: 1e5, lacs: 1e5, lakh: 1e5, lakhs: 1e5, k: 1e3, thousand: 1e3 };

function amountsIn(text) {
  const out = [];
  const re = /(\d+(?:[.,]\d+)*)\s*(crores?|cr|lakhs?|lacs?|lac|l|k|thousand)?\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const rawNum = m[1];
    const unit = (m[2] || '').toLowerCase();
    let n;
    if (unit) n = parseFloat(rawNum.replace(/,/g, '')) * UNIT[unit];
    else n = parseFloat(rawNum.replace(/,/g, ''));
    if (Number.isFinite(n)) out.push({ n, unit });
  }
  // "1 - 1.5 Cr": a bare number takes the unit written after it.
  for (let i = out.length - 2; i >= 0; i -= 1) {
    if (!out[i].unit && out[i + 1].unit) {
      out[i].n *= UNIT[out[i + 1].unit];
      out[i].unit = out[i + 1].unit;
    }
  }
  return out.map((a) => a.n).filter((n) => n >= 100000 && n <= 5e9);
}

/**
 * "80 L - 1.2 Cr", "Under 1 Cr", "Above 2 crore", "₹ 95,00,000" → { min, max } in rupees.
 * Returns {} when no amount can be read.
 */
export function parseBudget(raw) {
  const s = cleanText(raw, 120).toLowerCase().replace(/₹|rs\.?|inr/g, ' ');
  if (!s) return {};
  const amounts = amountsIn(s);
  if (!amounts.length) return {};
  if (amounts.length >= 2) {
    const [a, b] = amounts;
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const [n] = amounts;
  if (/(under|below|upto|up to|less than|within|max)/.test(s)) return { max: n };
  if (/(above|over|more than|\+|min|plus)/.test(s)) return { min: n };
  return { min: n, max: n };
}

/** When the buyer means to buy → the lead's timeline value, or ''. */
export function normalizeTimeline(raw) {
  const s = cleanText(raw, 80).toLowerCase();
  if (!s) return '';
  if (/(immediate|right now|asap|ready to move|this month|urgent)/.test(s)) return 'immediate';
  if (/(1\s*-\s*3|within 3|in 3|next 3|1 to 3|< ?3)\s*months?/.test(s) || /\b(2|3)\s*months?\b/.test(s)) return '1-3_months';
  if (/(3\s*-\s*6|3 to 6|within 6|in 6|next 6)\s*months?/.test(s) || /\b(4|5|6)\s*months?\b/.test(s)) return '3-6_months';
  if (/(6\s*-\s*12|6 to 12|within (a|1) year|within 12|this year|next year)/.test(s)) return '6-12_months';
  if (/(after|more than|over|beyond|\>)\s*(a|1|one)?\s*(year|12)/.test(s) || /just (looking|exploring)|not sure/.test(s)) return '12+_months';
  return '';
}

// ─── Field names from forms, ad platforms and lead tools ──────────────────

/** "What is your budget?" → "what_is_your_budget" */
export const keyOf = (label) =>
  String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

const EXACT = {
  name: ['name', 'full_name', 'fullname', 'your_name', 'customer_name', 'client_name', 'lead_name', 'contact_name', 'buyer_name', 'enquirer_name', 'sender_name', 'user_name'],
  firstName: ['first_name', 'firstname', 'fname', 'given_name'],
  lastName: ['last_name', 'lastname', 'lname', 'surname', 'family_name'],
  phone: ['phone', 'phone_number', 'mobile', 'mobile_number', 'mobile_no', 'contact', 'contact_number', 'contact_no', 'phone_no', 'whatsapp', 'whatsapp_number', 'tel', 'telephone', 'cell', 'user_phone', 'your_phone', 'your_mobile', 'number'],
  email: ['email', 'email_address', 'e_mail', 'email_id', 'mail', 'your_email', 'user_email', 'work_email'],
  project: ['project', 'project_name', 'projectname', 'project_id', 'property', 'property_name', 'interested_project', 'interested_in', 'listing', 'listing_name'],
  bhk: ['bhk', 'configuration', 'config', 'unit_type', 'unittype', 'flat_type', 'apartment_type', 'bedrooms', 'flat_size'],
  budget: ['budget', 'budget_range', 'price_range', 'your_budget', 'price'],
  message: ['message', 'comments', 'comment', 'query', 'enquiry', 'inquiry', 'remarks', 'notes', 'description', 'your_message', 'question', 'requirement', 'requirements'],
  city: ['city', 'location', 'locality', 'preferred_location'],
  timeline: ['timeline', 'purchase_timeline', 'buying_timeline', 'when_do_you_plan_to_buy', 'possession', 'plan_to_buy'],
  campaign: ['campaign', 'campaign_name'],
  campaignId: ['campaign_id'],
  adGroup: ['adset_name', 'ad_set_name', 'adgroup', 'ad_group', 'adset', 'ad_group_name', 'adgroup_name'],
  adName: ['ad_name', 'ad', 'creative', 'creative_name'],
  formName: ['form_name', 'form'],
  formId: ['form_id'],
  keyword: ['keyword', 'term'],
  utmSource: ['utm_source'],
  utmMedium: ['utm_medium'],
  utmCampaign: ['utm_campaign'],
  utmContent: ['utm_content'],
  utmTerm: ['utm_term'],
  gclid: ['gclid', 'gcl_id', 'google_click_id'],
  metaLeadId: ['lead_id', 'leadgen_id', 'fb_lead_id', 'facebook_lead_id', 'meta_lead_id', 'lead_gen_id'],
  platform: ['platform', 'source_platform', 'channel'],
  source: ['source', 'lead_source', 'portal'],
  page: ['page', 'page_url', 'url', 'landing_page'],
  listingId: ['listing_id', 'property_id', 'prop_id', 'ad_id_portal'],
  honeypot: ['website', 'company_website', 'url_field'],
};

// Lead tools and ad platforms also send bookkeeping we do not need as a note.
const IGNORE = new Set([
  'created_time', 'created_at', 'id', 'ad_id', 'adset_id', 'form_name_id', 'is_organic', 'lead_status',
  'api_version', 'google_key', 'is_test', 'fbclid', 'submit', 'g_recaptcha_response', 'captcha', '_t',
  'adgroup_id', 'creative_id', 'retailer_partner_id', 'access_token', 'key', 'secret', 'password', 'otp',
]);

const LOOKUP = new Map();
for (const [field, keys] of Object.entries(EXACT)) keys.forEach((k) => LOOKUP.set(k, field));

/** Which lead field a form/ad field name most likely means, or null. */
export function fieldFor(label) {
  const k = keyOf(label);
  if (!k) return null;
  if (LOOKUP.has(k)) return LOOKUP.get(k);
  if (IGNORE.has(k)) return 'ignore';
  // Fuzzy, most specific first.
  if (/campaign/.test(k)) return k.endsWith('_id') ? 'campaignId' : 'campaign';
  if (/ad_?set|ad_?group/.test(k)) return 'adGroup';
  if (/^ad_|_ad_name$/.test(k)) return 'adName';
  if (/form/.test(k)) return k.endsWith('_id') ? 'formId' : 'formName';
  if (/budget|price_range/.test(k)) return 'budget';
  if (/bhk|configuration|bedroom|flat_size|unit_type/.test(k)) return 'bhk';
  if (/when|timeline|plan_to_(buy|move|purchase)/.test(k)) return 'timeline';
  if (/project|property_name/.test(k)) return 'project';
  if (/e_?mail/.test(k)) return 'email';
  if (/phone|mobile|whatsapp|contact_n/.test(k)) return 'phone';
  if (/first_name/.test(k)) return 'firstName';
  if (/last_name|surname/.test(k)) return 'lastName';
  if (/(^|_)name$/.test(k)) return 'name';
  if (/city|location|locality/.test(k)) return 'city';
  if (/message|comment|query|enquiry|inquiry|remark|requirement/.test(k)) return 'message';
  return null;
}

/**
 * Map a flat object of fields (from a form, a lead tool, or a file row) to
 * lead fields. Unknown fields are kept as "label: value" extras for the notes.
 * @returns {{ fields: object, extras: {label:string,value:string}[] }}
 */
export function mapFields(input) {
  const fields = {};
  const extras = [];
  if (!input || typeof input !== 'object') return { fields, extras };
  for (const [label, rawValue] of Object.entries(input)) {
    if (label.startsWith('$') || label.startsWith('__')) continue;
    if (rawValue !== null && typeof rawValue === 'object') continue;
    const field = fieldFor(label);
    const max = field === 'message' ? MAX_MESSAGE : MAX_TEXT;
    const value = cleanText(rawValue, max);
    if (field === 'honeypot') {
      fields.honeypot = value;
      continue;
    }
    if (!value || field === 'ignore') continue;
    if (field) {
      if (fields[field] === undefined) fields[field] = value;
      else if (field === 'message') fields.message = `${fields.message}\n${value}`.slice(0, MAX_MESSAGE);
      else if (extras.length < 25) extras.push({ label: cleanText(label, 60), value });
    } else if (extras.length < 25) {
      extras.push({ label: cleanText(label, 60), value });
    }
  }
  return { fields, extras };
}

/** Facebook / Instagram from a platform field ("fb", "ig", "instagram"). */
export function metaPlatform(value) {
  const s = cleanText(value, 40).toLowerCase();
  if (/^(ig|instagram)/.test(s)) return 'Instagram';
  if (/^(fb|facebook|meta|messenger)/.test(s)) return 'Facebook';
  return '';
}

/** "l:1234567890123456" → "1234567890123456" (Meta lead ids are 15–17 digits). */
export function normalizeMetaLeadId(value) {
  const s = cleanText(value, 40).replace(/^l:/i, '');
  return /^\d{10,20}$/.test(s) ? s : '';
}
