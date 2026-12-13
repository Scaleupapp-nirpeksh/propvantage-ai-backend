// File: services/leadcapture/samples.js
// "Send a test": a made-up enquiry of each kind, read by the same reader the
// real thing goes through, so the company sees what PropVantage picks out.
// Always recorded as a test; never added to the leads. Pure.

import { parseGoogleLead } from './parsers/googleAds.js';
import { parseWebPayload } from './parsers/webPayload.js';
import { parsePortalEmail } from './parsers/portalEmail.js';

const SAMPLE_PHONE = '+91 98200 00000';

const SAMPLE_99ACRES_HTML = `
<p>Dear Advertiser,</p>
<p>You have received a new response on 99acres for your property ID R12345678.</p>
<table>
  <tr><td>Name</td><td>Test Buyer</td></tr>
  <tr><td>Mobile</td><td>${SAMPLE_PHONE}</td></tr>
  <tr><td>Email</td><td>test.buyer@example.com</td></tr>
  <tr><td>Property</td><td>3 BHK Apartment for sale</td></tr>
  <tr><td>Message</td><td>I am interested in this property. Please call me in the evening.</td></tr>
</table>
<p>Regards, Team 99acres</p>`;

export function sampleFor(kind) {
  if (kind === 'google_ads') {
    const body = {
      lead_id: 'TEST-PROPVANTAGE',
      api_version: '1.0',
      form_id: 1,
      campaign_id: 1,
      gcl_id: 'TEST-CLICK',
      is_test: true,
      user_column_data: [
        { column_id: 'FULL_NAME', column_name: 'Full Name', string_value: 'Test Buyer' },
        { column_id: 'PHONE_NUMBER', column_name: 'User Phone', string_value: SAMPLE_PHONE },
        { column_id: 'EMAIL', column_name: 'User Email', string_value: 'test.buyer@example.com' },
        { column_name: 'What is your budget?', string_value: '1 - 1.5 Cr' },
        { column_name: 'Which configuration are you looking for?', string_value: '3 BHK' },
      ],
    };
    const p = parseGoogleLead(body);
    return { fields: p.fields, extras: p.extras, raw: { fields: { name: 'Test Buyer', phone: SAMPLE_PHONE } } };
  }
  if (kind === 'portal_email') {
    const email = { from: 'responses@99acres.com', subject: 'New response for your property R12345678 on 99acres' };
    const p = parsePortalEmail({ ...email, html: SAMPLE_99ACRES_HTML });
    return {
      fields: p.fields,
      channelHint: p.portal?.label,
      raw: { text: p.text },
      email: { from: email.from, subject: email.subject },
    };
  }
  const body = {
    name: 'Test Buyer',
    phone: SAMPLE_PHONE,
    email: 'test.buyer@example.com',
    bhk: '2 BHK',
    budget: '80 L - 1 Cr',
    message: 'This is a test enquiry.',
    ...(kind === 'website' ? { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Test campaign' } : {}),
    ...(kind === 'connector' ? { platform: 'fb', campaign_name: 'Test campaign', form_name: 'Test form' } : {}),
    ...(kind === 'portal_push' ? { source: 'MagicBricks' } : {}),
  };
  const p = parseWebPayload(body);
  return { fields: p.fields, extras: p.extras, raw: { fields: body } };
}
