// tests/unit/leadCaptureParsers.test.js
// Lead sources: the pure readers — private addresses, phone / name / budget
// tidying, Google Ads lead forms, website and lead-tool payloads, portal
// emails, Meta's lead file, project matching and the website snippets.
import { describe, test, expect } from '@jest/globals';
import {
  newToken, looksLikeToken, hashToken, tokenFromAddress, tokenFromMessage, emailAddressFor, webAddressFor,
  sameSecret, TOKEN_LENGTH,
} from '../../services/leadcapture/tokens.js';
import {
  normalizePhone, normalizeEmail, splitName, normalizeBhk, parseBudget, normalizeTimeline, mapFields, fieldFor,
  cleanText, normalizeMetaLeadId,
} from '../../services/leadcapture/normalize.js';
import { parseGoogleLead } from '../../services/leadcapture/parsers/googleAds.js';
import { parseWebPayload } from '../../services/leadcapture/parsers/webPayload.js';
import {
  parsePortalEmail, htmlToText, forwardingConfirmation, isAutomaticReply, detectPortal, readLabels,
} from '../../services/leadcapture/parsers/portalEmail.js';
import { decodeText, readTable, isMetaFile, mapRow, parseLeadFile } from '../../services/leadcapture/parsers/leadFile.js';
import { matchProject } from '../../services/leadcapture/projectMatch.js';
import { buildSnippets } from '../../services/leadcapture/snippets.js';
import { channelFor, attributionFor, detailsFrom, notesFor } from '../../services/leadcapture/leadShape.js';
import { pickFrom } from '../../services/leadcapture/assignment.js';
import { shareText } from '../../services/leadcapture/guides.js';
import { sampleFor } from '../../services/leadcapture/samples.js';

// ─── Private addresses ─────────────────────────────────────────────────────
describe('private addresses', () => {
  test('tokens are 32 random bytes in lower-case base32 and never repeat', () => {
    const a = newToken();
    const b = newToken();
    expect(a).toHaveLength(TOKEN_LENGTH);
    expect(a).toMatch(/^[a-z2-7]+$/);
    expect(a).not.toBe(b);
    expect(looksLikeToken(a)).toBe(true);
    expect(looksLikeToken('short')).toBe(false);
    expect(looksLikeToken(a.toUpperCase())).toBe(false);
  });

  test('the hash is stable and case-insensitive (email local parts are lower-cased)', () => {
    const t = newToken();
    expect(hashToken(t)).toBe(hashToken(t.toUpperCase()));
    expect(hashToken(t)).toHaveLength(64);
  });

  test('email address fits the 64-character local-part limit and reads back', () => {
    const t = newToken();
    const addr = emailAddressFor(t);
    expect(addr.split('@')[0].length).toBeLessThanOrEqual(64);
    expect(addr.endsWith('@helpdesk.prop-vantage.com')).toBe(true);
    expect(tokenFromAddress(addr)).toBe(t);
    expect(tokenFromAddress(`"Leads" <${addr.toUpperCase()}>`)).toBe(t);
    expect(tokenFromAddress(`leads-${t}@other-domain.com`)).toBeNull();
    expect(tokenFromAddress('25south@helpdesk.prop-vantage.com')).toBeNull();
    expect(webAddressFor(t)).toBe(`https://api.prop-vantage.com/api/public/lead-sources/${t}`);
  });

  test('an auto-forwarded email is recognised by its envelope recipient, not its To header', () => {
    const t = newToken();
    const msg = { to: 'sales@developer.in', recipients: [emailAddressFor(t)], from: 'responses@99acres.com' };
    expect(tokenFromMessage(msg)).toBe(t);
    expect(tokenFromMessage({ to: 'sales@developer.in' })).toBeNull();
    expect(tokenFromMessage({ to: `x@y.com, ${emailAddressFor(t)}` })).toBe(t);
  });

  test('secrets compare in constant time and an empty key never matches', () => {
    expect(sameSecret('pv-abc12345', 'pv-abc12345')).toBe(true);
    expect(sameSecret('pv-abc12345', 'pv-abc12346')).toBe(false);
    expect(sameSecret('', '')).toBe(false);
  });
});

// ─── Tidying what arrived ──────────────────────────────────────────────────
describe('phone numbers', () => {
  test.each([
    ['9876501234', '+919876501234'],
    ['+91 98765 01234', '+919876501234'],
    ['098765-01234', '+919876501234'],
    ['919876501234', '+919876501234'],
    ['p:+919876501234', '+919876501234'],
    ['0091 98765 01234', '+919876501234'],
    ['+1 650 555 0123', '+16505550123'],
    ['+971 50 123 4567', '+971501234567'],
  ])('%s → %s', (raw, want) => {
    expect(normalizePhone(raw)).toEqual({ ok: true, phone: want });
  });

  test.each([
    ['', 'no_phone'],
    ['12345', 'bad_phone'],
    ['5876501234', 'bad_phone'],
    ['9999999999', 'fake_phone'],
    ['9876543210', 'fake_phone'],
    ['9898989898', 'fake_phone'],
    ['98XXXXXX10', 'phone_hidden'],
    ['+91-98******10', 'phone_hidden'],
  ])('%s is refused (%s)', (raw, code) => {
    const r = normalizePhone(raw);
    expect(r.ok).toBe(false);
    expect(r.code).toBe(code);
    expect(r.reason).toMatch(/\w/);
  });
});

describe('names, emails, flat sizes, budgets, timelines', () => {
  test('names lose titles and split into first and last', () => {
    expect(splitName('Mr. Rahul Kumar Sharma')).toEqual({ firstName: 'Rahul', lastName: 'Kumar Sharma' });
    expect(splitName('', 'Priya', 'Iyer')).toEqual({ firstName: 'Priya', lastName: 'Iyer' });
    expect(splitName('rahul@example.com').firstName).toBe('');
  });

  test('emails are checked and lower-cased', () => {
    expect(normalizeEmail(' Rahul@Example.COM ')).toBe('rahul@example.com');
    expect(normalizeEmail('not an email')).toBe('');
  });

  test.each([
    ['2 BHK', '2 BHK'], ['2bhk flat', '2 BHK'], ['3.5 BHK', '3.5 BHK'], ['4+ bhk', '4+ BHK'], ['1 RK', '1 RK'],
    ['Studio apartment', 'Studio'], ['3', '3 BHK'], ['3 BHK Apartment in Thane', '3 BHK'], ['residential', ''],
  ])('flat size %s → %s', (raw, want) => expect(normalizeBhk(raw)).toBe(want));

  test.each([
    ['80 L - 1.2 Cr', { min: 8000000, max: 12000000 }],
    ['1 - 1.5 Cr', { min: 10000000, max: 15000000 }],
    ['Under 1 Cr', { max: 10000000 }],
    ['Above 2 crore', { min: 20000000 }],
    ['₹ 95,00,000', { min: 9500000, max: 9500000 }],
    ['50L-75L', { min: 5000000, max: 7500000 }],
    ['call me', {}],
  ])('budget %s', (raw, want) => expect(parseBudget(raw)).toEqual(want));

  test('timelines', () => {
    expect(normalizeTimeline('Immediately')).toBe('immediate');
    expect(normalizeTimeline('within 3 months')).toBe('1-3_months');
    expect(normalizeTimeline('3-6 months')).toBe('3-6_months');
    expect(normalizeTimeline('6-12 months')).toBe('6-12_months');
    expect(normalizeTimeline('just exploring')).toBe('12+_months');
    expect(normalizeTimeline('soon-ish')).toBe('');
  });

  test('text loses tags and control characters and is capped', () => {
    expect(cleanText('<script>alert(1)</script>Hello\u0000 there')).toBe('alert(1) Hello there');
    expect(cleanText('x'.repeat(600)).length).toBe(500);
  });

  test('Meta lead ids', () => {
    expect(normalizeMetaLeadId('l:1234567890123456')).toBe('1234567890123456');
    expect(normalizeMetaLeadId('abc')).toBe('');
  });
});

describe('field names from forms, ads and lead tools', () => {
  test.each([
    ['Full Name', 'name'], ['phone_number', 'phone'], ['Mobile No', 'phone'], ['What is your budget?', 'budget'],
    ['Which configuration are you looking for?', 'bhk'], ['campaign_name', 'campaign'], ['adset_name', 'adGroup'],
    ['utm_campaign', 'utmCampaign'], ['gclid', 'gclid'], ['lead_id', 'metaLeadId'], ['website', 'honeypot'],
    ['Project Name', 'project'], ['created_time', 'ignore'], ['Favourite colour', null],
  ])('%s → %s', (label, field) => expect(fieldFor(label)).toBe(field));

  test('unknown fields are kept as notes, objects and $-keys are skipped', () => {
    const { fields, extras } = mapFields({ name: 'A B', phone: '9876501234', 'Favourite colour': 'Blue', $where: 'x', nested: { a: 1 } });
    expect(fields).toEqual({ name: 'A B', phone: '9876501234' });
    expect(extras).toEqual([{ label: 'Favourite colour', value: 'Blue' }]);
  });
});

// ─── Google Ads lead forms ─────────────────────────────────────────────────
describe('Google Ads lead form webhook', () => {
  const body = {
    lead_id: 'TeSter-123-ABCDEF',
    api_version: '1.0',
    form_id: 40000000000,
    campaign_id: 12345678901,
    adgroup_id: 20000000000,
    creative_id: 30000000000,
    gcl_id: 'Cj0KCQiA-test-click',
    google_key: 'pv-secret-key',
    is_test: true,
    user_column_data: [
      { column_name: 'Full Name', string_value: 'Rahul Sharma', column_id: 'FULL_NAME' },
      { column_name: 'User Phone', string_value: '+919876501234', column_id: 'PHONE_NUMBER' },
      { column_name: 'User Email', string_value: 'rahul@example.com', column_id: 'EMAIL' },
      { column_name: 'City', string_value: 'Pune', column_id: 'CITY' },
      { column_name: 'Postal Code', string_value: '411001', column_id: 'POSTAL_CODE' },
      { column_name: 'What is your budget?', string_value: '1 - 1.5 Cr', column_id: 'budget_q' },
      { column_name: 'Preferred site visit day', string_value: 'Sunday', column_id: 'q2' },
    ],
  };

  test('maps the answers, keeps the click id, the test flag and the key', () => {
    const r = parseGoogleLead(body);
    expect(r.ok).toBe(true);
    expect(r.externalId).toBe('TeSter-123-ABCDEF');
    expect(r.isTest).toBe(true);
    expect(r.key).toBe('pv-secret-key');
    expect(r.fields).toMatchObject({
      name: 'Rahul Sharma', phone: '+919876501234', email: 'rahul@example.com', city: 'Pune',
      budget: '1 - 1.5 Cr', gclid: 'Cj0KCQiA-test-click', campaignId: '12345678901', formId: '40000000000',
    });
    expect(r.extras).toEqual(expect.arrayContaining([
      { label: 'Pin code', value: '411001' },
      { label: 'Preferred site visit day', value: 'Sunday' },
    ]));
  });

  test('refuses anything that is not a lead', () => {
    expect(parseGoogleLead({}).ok).toBe(false);
    expect(parseGoogleLead([]).ok).toBe(false);
    expect(parseGoogleLead({ lead_id: 'x' }).ok).toBe(false);
  });
});

// ─── Website forms and lead tools ──────────────────────────────────────────
describe('website and lead-tool payloads', () => {
  test('a website form post with campaign tags and the hidden box', () => {
    const r = parseWebPayload({
      name: 'Priya Iyer', phone: '98200 12345', project: '64b000000000000000000001', bhk: '3 BHK',
      gclid: 'abc', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Diwali', website: '',
    });
    expect(r.ok).toBe(true);
    expect(r.honeypot).toBe('');
    expect(r.fields).toMatchObject({ name: 'Priya Iyer', gclid: 'abc', utmCampaign: 'Diwali', bhk: '3 BHK' });
  });

  test('a robot filling the hidden box is noticed', () => {
    expect(parseWebPayload({ name: 'x', phone: '9876501234', website: 'http://spam.example' }).honeypot).toBe('http://spam.example');
  });

  test('Zapier-style flat JSON from a Meta lead ad', () => {
    const r = parseWebPayload({
      full_name: 'Amit Shah', phone_number: '+919812345670', email: 'amit@example.com', platform: 'ig',
      campaign_name: 'Launch', adset_name: 'Mumbai 30-45', ad_name: 'Video 1', form_name: 'Enquiry', lead_id: '1234567890123456',
      'what_is_your_budget?': '2 Cr',
    });
    expect(r.fields).toMatchObject({
      name: 'Amit Shah', phone: '+919812345670', platform: 'ig', campaign: 'Launch', adGroup: 'Mumbai 30-45',
      adName: 'Video 1', formName: 'Enquiry', metaLeadId: '1234567890123456', budget: '2 Cr',
    });
    expect(r.externalId).toBe('1234567890123456');
    expect(channelFor('connector', r.fields)).toBe('Instagram');
  });

  test("Meta's own lead shape (field_data) passed through by a tool", () => {
    const r = parseWebPayload({
      id: '987654321098765',
      field_data: [{ name: 'full_name', values: ['Neha Rao'] }, { name: 'phone_number', values: ['+919876501234'] }],
    });
    expect(r.fields).toMatchObject({ name: 'Neha Rao', phone: '+919876501234', metaLeadId: '987654321098765' });
  });

  test('one level of nesting is flattened; arrays are joined', () => {
    const r = parseWebPayload({ lead: { name: 'Ravi', mobile: '9876501234' }, interests: ['2 BHK', '3 BHK'] });
    expect(r.fields).toMatchObject({ name: 'Ravi', phone: '9876501234' });
    expect(r.extras).toEqual([{ label: 'interests', value: '2 BHK, 3 BHK' }]);
  });

  test('portal push: the source names the portal', () => {
    const r = parseWebPayload({ name: 'A', phone: '9876501234', source: 'MagicBricks' });
    expect(channelFor('portal_push', r.fields)).toBe('MagicBricks');
  });

  test('nothing readable', () => {
    expect(parseWebPayload(null).ok).toBe(false);
    expect(parseWebPayload('text').ok).toBe(false);
  });
});

// ─── Portal emails ─────────────────────────────────────────────────────────
describe('portal enquiry emails', () => {
  test('99acres: an HTML table of the buyer', () => {
    const html = `<html><head><style>td{}</style></head><body>
      <p>Dear Advertiser,</p><p>You have received a new response for your property ID R12345678 on 99acres.</p>
      <table><tr><td><b>Name</b></td><td>Rahul Sharma</td></tr>
      <tr><td>Mobile</td><td>+91-9876501234</td></tr>
      <tr><td>Email</td><td>rahul@example.com</td></tr>
      <tr><td>Property</td><td>3 BHK Apartment in Skyline Heights, Thane</td></tr>
      <tr><td>Message</td><td>Please call me after 6 pm.</td></tr></table>
      <p>Team 99acres &amp; Info Edge</p></body></html>`;
    const r = parsePortalEmail({ from: '99acres <responses@99acres.com>', subject: 'New response on 99acres', html });
    expect(r.portal).toEqual({ id: '99acres', label: '99acres' });
    expect(r.fields).toMatchObject({
      name: 'Rahul Sharma', phone: '+91-9876501234', email: 'rahul@example.com',
      projectText: '3 BHK Apartment in Skyline Heights, Thane', message: 'Please call me after 6 pm.', listingId: 'R12345678',
    });
    expect(r.phoneHidden).toBe(false);
  });

  test('MagicBricks: plain text with "Label : value" lines', () => {
    const text = 'Dear Customer,\nRahul has shown interest in your property.\n\nBuyer Details\nName : Sneha Kulkarni\nMobile No. : 9820012345\nE-mail : sneha.k@example.com\nProperty ID : 54321987\nMessage : Is the price negotiable?\n\nRegards\nMagicBricks';
    const r = parsePortalEmail({ from: 'MagicBricks <noreply@magicbricks.com>', subject: 'Response on your property', text });
    expect(r.portal.label).toBe('MagicBricks');
    expect(r.fields).toMatchObject({ name: 'Sneha Kulkarni', phone: '9820012345', email: 'sneha.k@example.com', listingId: '54321987', message: 'Is the price negotiable?' });
  });

  test('Housing.com: "Lead Name / Lead Phone" labels, label and value on separate lines', () => {
    const text = 'You have a new lead from Housing.com\nLead Name\nKaran Mehta\nLead Phone\n+91 99300 12345\nLead Email\nkaran@example.com\nProject Name\nGreen Acres';
    const r = parsePortalEmail({ from: 'alerts@housing.com', subject: 'New lead', text });
    expect(r.portal.label).toBe('Housing.com');
    expect(r.fields).toMatchObject({ name: 'Karan Mehta', phone: '+91 99300 12345', email: 'karan@example.com', projectText: 'Green Acres' });
  });

  test('forwarded by hand from the developer\'s own mailbox: the portal is found inside', () => {
    const text = 'FYI\n\n---------- Forwarded message ---------\nFrom: Square Yards <leads@squareyards.com>\nSubject: New lead\n\nClient Name: Vikram Rao\nClient Mobile: 9810012345\nClient Email: vikram@example.com\nProject Name: Lake View';
    const r = parsePortalEmail({ from: 'Sales Desk <sales@developer.in>', subject: 'Fwd: New lead', text });
    expect(r.portal.label).toBe('Square Yards');
    expect(r.fields).toMatchObject({ name: 'Vikram Rao', phone: '9810012345', email: 'vikram@example.com', projectText: 'Lake View' });
  });

  test('no labels at all: one mobile, one email and "enquiry from <name>" are still found', () => {
    const text = 'You have received an enquiry from Anita Desai for your project. Call her on 98765 01234 or write to anita.d@example.com. Thanks, NoBroker';
    const r = parsePortalEmail({ from: 'no-reply@nobroker.in', subject: 'New enquiry', text });
    expect(r.portal.label).toBe('NoBroker');
    expect(r.fields).toMatchObject({ name: 'Anita Desai', phone: '+919876501234', email: 'anita.d@example.com' });
  });

  test('a hidden phone number is reported, not guessed', () => {
    const text = 'Name: Rohit\nMobile: 98XXXXXX34\nUpgrade to see full contact details';
    const r = parsePortalEmail({ from: 'responses@99acres.com', subject: 'Response', text });
    expect(r.phoneHidden).toBe(true);
  });

  test('portal named only in the subject or body', () => {
    expect(detectPortal({ from: 'me@dev.in', subject: 'Magicbricks enquiry' }).label).toBe('MagicBricks');
    expect(detectPortal({ from: 'me@dev.in', subject: 'x', body: 'Powered by 99acres. 99acres.com' }).label).toBe('99acres');
    expect(detectPortal({ from: 'me@dev.in', subject: 'x', body: 'hello' })).toBeNull();
  });

  test('HTML becomes "label : value" lines and entities are decoded', () => {
    expect(htmlToText('<tr><td>Name</td><td>A&nbsp;B &amp; Co</td></tr>')).toBe('Name : A B & Co');
    expect(readLabels('Name : : Rahul\nPhone: N/A')).toEqual({ name: 'Rahul' });
  });

  test('Gmail forwarding confirmation: the code and Google link are found', () => {
    const c = forwardingConfirmation({
      from: 'Gmail Team <forwarding-noreply@google.com>',
      subject: '(#123456789) Gmail Forwarding Confirmation - Receive Mail from sales@developer.in',
      text: 'Confirmation code: 123456789\nTo allow, click: https://mail-settings.google.com/mail/vf-abc123 \nOr ignore https://evil.example/x',
    });
    expect(c).toEqual({ provider: 'Gmail', code: '123456789', link: 'https://mail-settings.google.com/mail/vf-abc123' });
    expect(forwardingConfirmation({ from: 'x@y.com', subject: 'Hello', text: '' })).toBeNull();
  });

  test('automatic replies and bounces are never leads', () => {
    expect(isAutomaticReply({ from: 'a@b.com', subject: 'Out of Office: back Monday' })).toBe(true);
    expect(isAutomaticReply({ from: 'MAILER-DAEMON@amazonses.com', subject: 'x' })).toBe(true);
    expect(isAutomaticReply({ from: 'a@b.com', subject: 'New response' })).toBe(false);
  });
});

// ─── Meta's lead file ──────────────────────────────────────────────────────
describe('lead files', () => {
  const metaCsv = [
    'id\tcreated_time\tad_id\tad_name\tadset_id\tadset_name\tcampaign_id\tcampaign_name\tform_id\tform_name\tis_organic\tplatform\twhat_is_your_budget?\tfull_name\tphone_number\temail',
    'l:1234567890123456\t2026-12-10T10:00:00+0530\tag:1\tVideo 1\tas:2\tMumbai\tc:3\tLaunch\tf:4\tEnquiry\tfalse\tig\t1-2 Cr\tAmit Shah\tp:+919812345670\tamit@example.com',
    'l:1234567890123457\t2026-12-10T11:00:00+0530\tag:1\tVideo 1\tas:2\tMumbai\tc:3\tLaunch\tf:4\tEnquiry\tfalse\tfb\t\tNeha Rao\tp:+919876501234\t',
  ].join('\n');

  test('UTF-16 with a byte order mark, tab-separated (as Meta downloads it)', async () => {
    const buffer = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(metaCsv, 'utf16le')]);
    expect(decodeText(buffer).startsWith('id\tcreated_time')).toBe(true);
    const parsed = await parseLeadFile(buffer, 'leads.csv');
    expect(parsed.format).toBe('meta');
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toMatchObject({
      row: 2,
      externalId: '1234567890123456',
      channel: 'Instagram',
      fields: { name: 'Amit Shah', phone: '+919812345670', campaign: 'Launch', adGroup: 'Mumbai', budget: '1-2 Cr', metaLeadId: '1234567890123456' },
    });
    expect(parsed.rows[1].channel).toBe('Facebook');
  });

  test('a portal export (comma-separated UTF-8) is a plain table', async () => {
    const csv = 'Name,Mobile,Email,Project,Date\nKaran Mehta,9930012345,karan@example.com,Green Acres,12/12/2026\n';
    const parsed = await parseLeadFile(Buffer.from(csv), 'responses.csv');
    expect(parsed.format).toBe('table');
    expect(parsed.rows[0].fields).toMatchObject({ name: 'Karan Mehta', phone: '9930012345', email: 'karan@example.com', project: 'Green Acres' });
  });

  test('Meta file detection and row mapping', async () => {
    expect(isMetaFile(['id', 'ad_name', 'campaign_name', 'full_name'])).toBe(true);
    expect(isMetaFile(['Name', 'Mobile'])).toBe(false);
    const { rows } = await readTable(Buffer.from('a;b\n1;2\n'), 'x.csv');
    expect(rows[0].values).toEqual({ a: '1', b: '2' });
    expect(mapRow({ id: 'l:111111111111', platform: 'fb', full_name: 'X' }, { meta: true }).externalId).toBe('111111111111');
  });
});

// ─── Projects, snippets, how a lead is shaped ─────────────────────────────
describe('which project', () => {
  const projects = [
    { _id: '64b000000000000000000001', name: 'Skyline Heights' },
    { _id: '64b000000000000000000002', name: 'Green Acres' },
    { _id: '64b000000000000000000003', name: 'One' },
  ];
  test('by id, by name, by name inside the text, by the whole email', () => {
    expect(matchProject(projects, { id: '64b000000000000000000002' }).project.name).toBe('Green Acres');
    expect(matchProject(projects, { text: 'skyline heights' }).project.name).toBe('Skyline Heights');
    expect(matchProject(projects, { text: '3 BHK in Skyline Heights, Thane' }).project.name).toBe('Skyline Heights');
    expect(matchProject(projects, { text: 'Skyline' }).project.name).toBe('Skyline Heights');
    expect(matchProject(projects, { searchText: 'An enquiry about Green Acres phase 2' }).project.name).toBe('Green Acres');
  });
  test('does not guess', () => {
    expect(matchProject(projects, { text: 'Lake View' }).project).toBeNull();
    expect(matchProject(projects, { searchText: 'One of our buyers' }).project).toBeNull(); // too short to search for
    expect(matchProject(projects, { searchText: 'Skyline Heights or Green Acres?' }).project).toBeNull();
  });
});

describe('website snippets', () => {
  test('the form posts to the address, lists projects safely and carries the hidden box and click tags', () => {
    const { html, script } = buildSnippets({
      address: 'https://api.example.com/api/public/lead-sources/abc',
      projects: [{ _id: 'p1', name: 'Skyline <Heights>' }, { _id: 'p2', name: 'Green Acres' }],
      companyName: 'Acme',
    });
    expect(html).toContain('action="https://api.example.com/api/public/lead-sources/abc"');
    expect(html).toContain('<option value="p1">Skyline &lt;Heights&gt;</option>');
    expect(html).toContain('name="website"');
    expect(html).toContain('name="gclid"');
    expect(html).toContain('name="utm_campaign"');
    expect(script).toContain('window.pvSendLead');
    expect(script).toContain('"https://api.example.com/api/public/lead-sources/abc"');
  });
  test('one project: a hidden field instead of a list', () => {
    const { html } = buildSnippets({ address: 'https://x/y', projects: [{ _id: 'p1', name: 'Only' }] });
    expect(html).toContain('<input type="hidden" name="project" value="p1">');
    expect(html).not.toContain('Which project?');
  });
});

describe('how a lead is shaped', () => {
  test('source and campaign kept on the lead', () => {
    const details = detailsFrom({ name: 'A B', phone: '9876501234', utmSource: 'google', utmMedium: 'cpc', utmCampaign: 'Diwali', gclid: 'g1' });
    const { attribution, sourceDetailText } = attributionFor('website', 'Website', details);
    expect(attribution).toMatchObject({ source: 'Website', medium: 'cpc', campaign: 'Diwali' });
    expect(sourceDetailText).toBe('Website · google / cpc · Diwali');
    expect(details.phone).toBe('+919876501234');
    expect(details.gclid).toBe('g1');
  });
  test('a project id from a website form is not shown as text', () => {
    expect(detailsFrom({ project: '64b000000000000000000001' }).projectText).toBeUndefined();
  });
  test('notes carry the message and the extra answers', () => {
    const notes = notesFor(detailsFrom({ message: 'Call after 6', city: 'Pune' }, [{ label: 'Visit day', value: 'Sunday' }]), '99acres');
    expect(notes).toContain('Call after 6');
    expect(notes).toContain('City: Pune');
    expect(notes).toContain('Visit day: Sunday');
    expect(notes).toContain('Came in from 99acres');
  });
  test('channels', () => {
    expect(channelFor('google_ads', {})).toBe('Google Ads');
    expect(channelFor('connector', { metaLeadId: '1234567890' })).toBe('Facebook');
    expect(channelFor('connector', {})).toBe('Lead tool');
    expect(channelFor('portal_email', {}, '99acres')).toBe('99acres');
  });
  test('turns', () => {
    expect(pickFrom(['a', 'b', 'c'], 'turns', 4)).toBe('b');
    expect(pickFrom(['a', 'b'], 'one', 7)).toBe('a');
    expect(pickFrom([], 'turns', 0)).toBeNull();
  });
});

describe('share text and samples', () => {
  test('share text names the address, the steps and (for Google) the key', () => {
    const text = shareText('google_ads', 'https://x/y', { googleKey: 'pv-key' });
    expect(text).toContain('https://x/y');
    expect(text).toContain('Key: pv-key');
    expect(text).toContain('1. ');
    expect(shareText('connector', 'https://x/y')).toContain('lead_id');
  });
  test('the "Send a test" samples go through the real readers', () => {
    expect(sampleFor('portal_email')).toMatchObject({ channelHint: '99acres', fields: { name: 'Test Buyer', email: 'test.buyer@example.com' } });
    expect(sampleFor('google_ads').fields).toMatchObject({ name: 'Test Buyer', budget: '1 - 1.5 Cr', bhk: '3 BHK' });
    expect(sampleFor('connector').fields).toMatchObject({ platform: 'fb', campaign: 'Test campaign' });
  });
});
