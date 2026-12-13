// File: services/leadcapture/guides.js
// The words shown with each lead source: what it is, how to connect it, the
// field names a lead tool should send, and the text the Share button sends.
// Kept on the server so the website and the iPhone app say exactly the same.

export const SOURCE_INFO = {
  website: {
    title: 'Website enquiry form',
    blurb: 'Enquiries from the form on your own website come in as leads.',
    addressLabel: 'Your private web address',
    steps: [
      'Copy the ready-made form below and paste it into your website where the enquiry form should be. Your web designer can change its look.',
      'Already have a form? Use the JavaScript instead: it sends what your form collects to the address above.',
      'Send yourself a test enquiry from your website. It appears in the list below within a few seconds.',
      'Optional: list your website below so enquiries are taken only from it.',
    ],
  },
  google_ads: {
    title: 'Google Ads lead forms',
    blurb: 'Leads from the lead forms on your Google Ads come in as leads, with the Google click they came from.',
    addressLabel: 'Web address to paste into Google Ads',
    steps: [
      'In Google Ads, open the lead form (Assets → Lead forms), then "Export leads from Google Ads" → "Other data integration options" → webhook.',
      'Paste the address below into "Webhook URL" and the key below into "Key".',
      'Press "Send test data" in Google Ads. A test appears in the list below. Tests are never added to your leads.',
      'Save the lead form. From now on every new lead comes in by itself.',
    ],
  },
  connector: {
    title: 'Facebook and Instagram lead ads',
    blurb: 'Through a lead tool such as Zapier, Pabbly Connect or Make. No Meta app is needed.',
    addressLabel: 'Web address for your lead tool',
    steps: [
      'In your lead tool, start with "Facebook Lead Ads – New lead" and choose your page and form.',
      'Add the step "Webhook – POST" (Zapier: Webhooks by Zapier; Pabbly: API by Pabbly; Make: HTTP – Make a request).',
      'Paste the address below as the URL, choose JSON (or form), and match the fields as listed below.',
      'Send a test from the tool. It appears in the list below.',
      'Prefer files? Download the leads file from Meta and upload it below.',
    ],
  },
  portal_email: {
    title: 'Property portals by email',
    blurb: '99acres, MagicBricks, Housing.com, NoBroker and Square Yards email you each enquiry. Forward those emails here and they become leads.',
    addressLabel: 'Your private email address',
    steps: [
      'Gmail: Settings → "Forwarding and POP/IMAP" → "Add a forwarding address" → paste the address below. Gmail sends a code here; it shows at the top of this page. Enter it in Gmail.',
      'Then Gmail: Settings → Filters → "Create a new filter". In "From" type: 99acres.com OR magicbricks.com OR housing.com OR nobroker.in OR squareyards.com. Choose "Forward it to" this address.',
      'Outlook or Microsoft 365: Rules → New rule → "From" contains the portals → "Forward to" (or "Redirect to") this address.',
      'To try it, forward one portal enquiry email here by hand. If an email cannot be read, it waits below for you to make it a lead.',
    ],
  },
  portal_push: {
    title: 'Property portals, sent directly',
    blurb: 'Some portals can send each enquiry straight to a web address. Ask your account manager at the portal.',
    addressLabel: 'Web address to give the portal',
    steps: [
      'Send the address below to your account manager at the portal and ask them to send each new enquiry to it.',
      'Share the list of field names below with them.',
      'Ask them to send one test enquiry. It appears in the list below.',
    ],
  },
};

/** Field names a lead tool or a portal should send (left: field name, right: what it holds). */
export const FIELD_GUIDE = [
  { field: 'name', meaning: "Buyer's full name (or first_name and last_name)" },
  { field: 'phone', meaning: 'Mobile number. Needed.' },
  { field: 'email', meaning: 'Email' },
  { field: 'project', meaning: 'Project name, as it is in PropVantage' },
  { field: 'bhk', meaning: 'Flat size, for example 2 BHK' },
  { field: 'budget', meaning: 'Budget, for example 80 L - 1.2 Cr' },
  { field: 'message', meaning: 'Message or any other answers' },
  { field: 'campaign_name', meaning: 'The ad campaign' },
  { field: 'adset_name / ad_name / form_name', meaning: 'The ad set, ad and form' },
  { field: 'platform', meaning: 'fb or ig (Facebook or Instagram)' },
  { field: 'lead_id', meaning: "Meta's lead id. Needed to tell Meta what became a booking." },
  { field: 'source', meaning: 'For portals: the portal name, for example 99acres' },
];

export const AD_GUIDES = {
  google: {
    title: 'Tell Google Ads what became a booking',
    blurb: 'Google learns which clicks turned into good leads and finds more buyers like them. Only leads that came from a Google ad click are listed.',
    steps: [
      'In Google Ads: Goals → Conversions → New conversion action → Import → "CRMs, files, or other data sources" → "Track conversions from clicks". Make one for each name below, spelt exactly the same.',
      'Then Goals → Uploads → Schedules → New schedule → "HTTPS", paste the link below and choose to fetch it every day.',
      'Keep auto-tagging on in Google Ads (Admin → Account settings), so each click carries its id to your website form or lead form.',
    ],
  },
  meta: {
    title: 'Tell Meta what became a booking',
    blurb: 'Meta learns which Facebook and Instagram leads turned into site visits and bookings and finds more buyers like them. Only leads from Meta are reported, and only after you switch this on.',
    steps: [
      'In Meta Events Manager: Connect data → CRM, and create a dataset (or choose your pixel). Copy its dataset id.',
      'In the dataset\'s Settings → Conversions API → "Generate access token". Copy the key.',
      'Paste both below and save. Open "Test events" in Events Manager, copy the test code, paste it below and press "Send a test event".',
      'When the test shows in Events Manager, switch this on.',
    ],
  },
};

/** The text the Share button sends (email, WhatsApp…). */
export function shareText(kind, address, extra = {}) {
  const info = SOURCE_INFO[kind];
  if (!info || !address) return '';
  const lines = [`${info.title} — ${info.addressLabel.toLowerCase()}:`, address];
  if (kind === 'google_ads' && extra.googleKey) lines.push('', `Key: ${extra.googleKey}`);
  lines.push('', 'How to connect:', ...info.steps.map((s, i) => `${i + 1}. ${s}`));
  if (kind === 'connector' || kind === 'portal_push') {
    lines.push('', 'Field names:', ...FIELD_GUIDE.map((f) => `• ${f.field}: ${f.meaning}`));
  }
  lines.push('', 'Keep this address private. Anyone who has it can send leads to your company.');
  return lines.join('\n');
}
