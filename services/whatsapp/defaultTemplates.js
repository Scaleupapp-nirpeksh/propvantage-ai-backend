// File: services/whatsapp/defaultTemplates.js
// Description: The starting WhatsApp message texts (English and Hindi) for each
//   situation, the fill-in words they may use, and where each message is used.
//   A company can change any text (stored in WhatsAppTemplate); "Back to
//   starting text" removes its change and these texts apply again.

/** Fill-in words, with the plain label people see in the editor. */
export const PLACEHOLDERS = [
  { key: 'buyer_name', label: "Buyer's name" },
  { key: 'partner_name', label: "Channel partner's name" },
  { key: 'project', label: 'Project' },
  { key: 'unit', label: 'Unit' },
  { key: 'amount', label: 'Amount' },
  { key: 'due_date', label: 'Due date' },
  { key: 'instalment', label: 'Instalment' },
  { key: 'link', label: 'Document link' },
  { key: 'salesperson', label: 'Your name' },
  { key: 'salesperson_phone', label: 'Your phone number' },
  { key: 'company', label: 'Company name' },
  { key: 'visit_date', label: 'Visit date' },
  { key: 'visit_time', label: 'Visit time' },
  { key: 'location_link', label: 'Site location link' },
  { key: 'receipt_no', label: 'Receipt number' },
  { key: 'invoice_no', label: 'Invoice number' },
  { key: 'payment_date', label: 'Payment date' },
  { key: 'payment_ref', label: 'Payment reference' },
  { key: 'reason', label: 'Reason' },
  { key: 'documents', label: 'Documents needed' },
];

export const PLACEHOLDER_KEYS = PLACEHOLDERS.map((p) => p.key);

/** Where a message is used (the record the person is looking at). */
export const CONTEXTS = [
  { key: 'lead', label: 'Lead' },
  { key: 'sale', label: 'Booking' },
  { key: 'installment', label: 'Instalment' },
  { key: 'transaction', label: 'Payment received' },
  { key: 'invoice', label: 'Invoice' },
  { key: 'cp_registration', label: 'Channel partner registration' },
  { key: 'channel_partner', label: 'Channel partner' },
  { key: 'commission_invoice', label: 'Brokerage invoice' },
];

export const CONTEXT_KEYS = CONTEXTS.map((c) => c.key);

/** Sample values for previews in the editor. */
export const SAMPLE_VALUES = {
  buyer_name: 'Rahul Sharma',
  partner_name: 'Sai Realty',
  project: 'Skyline Heights',
  unit: 'A-1203',
  amount: '₹2,50,000',
  due_date: '15 Jan 2027',
  instalment: 'On completion of 5th slab',
  link: 'https://api.prop-vantage.com/api/public/doc/…',
  salesperson: 'Priya Patel',
  salesperson_phone: '+91 98200 12345',
  company: 'Your company',
  visit_date: 'Sun, 20 Dec 2026',
  visit_time: '11:00 am',
  location_link: 'https://www.google.com/maps/search/?api=1&query=Skyline+Heights',
  receipt_no: 'RCP-1042',
  invoice_no: 'INV-2026-0042',
  payment_date: '10 Dec 2026',
  payment_ref: 'UTR 1234567890',
  reason: 'This buyer is already registered with us by another partner',
  documents: 'PAN card, Aadhaar card and two passport-size photographs',
};

export const DEFAULT_DOCUMENTS_TEXT = {
  en: 'PAN card, Aadhaar card and two passport-size photographs',
  hi: 'पैन कार्ड, आधार कार्ड और दो पासपोर्ट साइज़ फ़ोटो',
};

/**
 * Built-in messages. `linkDocument` = the document whose share link fills {link}.
 * `asks` = small inputs the person fills before the message is put together.
 */
export const DEFAULT_TEMPLATES = [
  {
    key: 'lead_first_reply',
    title: 'First reply to a new lead',
    description: 'The first hello to someone who asked about a project',
    contexts: ['lead'],
    linkDocument: null,
    en: `Namaste {buyer_name},

Thank you for your interest in {project}. I am {salesperson} from {company}, and I will be happy to help you find the right home.

May I know a convenient time to call you? You can also reply here with any questions.

Regards,
{salesperson}
{company}`,
    hi: `नमस्ते {buyer_name} जी,

{project} में रुचि दिखाने के लिए धन्यवाद। मैं {company} से {salesperson} हूँ। आपके लिए सही घर ढूँढने में मदद करके मुझे खुशी होगी।

कृपया बताइए, आपसे बात करने का सही समय क्या रहेगा? आप अपने सवाल यहीं भी भेज सकते हैं।

धन्यवाद,
{salesperson}
{company}`,
  },
  {
    key: 'site_visit_confirmation',
    title: 'Site visit confirmation',
    description: 'Confirms the date, time and place of a site visit',
    contexts: ['lead'],
    linkDocument: null,
    en: `Dear {buyer_name},

Your site visit to {project} is confirmed for {visit_date} at {visit_time}.

Location: {location_link}

I will be there to welcome you. If your plans change, please let me know.

Regards,
{salesperson}, {company}
{salesperson_phone}`,
    hi: `प्रिय {buyer_name} जी,

{project} की आपकी साइट विज़िट {visit_date} को {visit_time} बजे के लिए तय है।

लोकेशन: {location_link}

हम आपका स्वागत करने के लिए वहाँ रहेंगे। अगर आपका प्लान बदले तो कृपया हमें बता दीजिए।

धन्यवाद,
{salesperson}, {company}
{salesperson_phone}`,
  },
  {
    key: 'site_visit_reminder',
    title: 'Site visit reminder',
    description: 'A gentle reminder a day before or on the day of the visit',
    contexts: ['lead'],
    linkDocument: null,
    en: `Dear {buyer_name},

A gentle reminder of your site visit to {project} on {visit_date} at {visit_time}.

Location: {location_link}

Looking forward to meeting you.
{salesperson}, {company}
{salesperson_phone}`,
    hi: `प्रिय {buyer_name} जी,

याद दिला दें कि {project} की आपकी साइट विज़िट {visit_date} को {visit_time} बजे है।

लोकेशन: {location_link}

आपसे मिलने का इंतज़ार रहेगा।
{salesperson}, {company}
{salesperson_phone}`,
  },
  {
    key: 'site_visit_thanks',
    title: 'Thank you after the site visit',
    description: 'Thanks the buyer for coming to see the project',
    contexts: ['lead'],
    linkDocument: null,
    en: `Dear {buyer_name},

Thank you for visiting {project}. It was a pleasure showing you around.

If you have any questions, or would like the cost sheet for the home you liked, just reply here.

Regards,
{salesperson}, {company}`,
    hi: `प्रिय {buyer_name} जी,

{project} आने के लिए आपका धन्यवाद। आपको प्रोजेक्ट दिखाकर हमें बहुत खुशी हुई।

अगर आपके कोई सवाल हों, या पसंद आए घर की कॉस्ट शीट चाहिए, तो बस यहीं जवाब दीजिए।

धन्यवाद,
{salesperson}, {company}`,
  },
  {
    key: 'brochure_share',
    title: 'Share the brochure',
    description: 'Sends the project brochure as a link',
    contexts: ['lead'],
    linkDocument: 'brochure',
    en: `Dear {buyer_name},

As promised, here is the brochure for {project}:
{link}

Please have a look, and let me know if you would like to visit the site.

Regards,
{salesperson}, {company}`,
    hi: `प्रिय {buyer_name} जी,

जैसा कहा था, {project} का ब्रोशर यहाँ है:
{link}

कृपया देखिए, और साइट विज़िट करनी हो तो मुझे बताइए।

धन्यवाद,
{salesperson}, {company}`,
  },
  {
    key: 'document_request',
    title: 'Ask for documents',
    description: 'Asks the buyer for PAN, Aadhaar, photos or other papers',
    contexts: ['lead', 'sale'],
    linkDocument: null,
    en: `Dear {buyer_name},

To take your booking at {project} forward, kindly share the following documents:
{documents}

You can send clear photos here on WhatsApp. Thank you for your help.

Regards,
{salesperson}, {company}`,
    hi: `प्रिय {buyer_name} जी,

{project} में आपकी बुकिंग आगे बढ़ाने के लिए कृपया ये दस्तावेज़ भेजिए:
{documents}

आप इनकी साफ़ फ़ोटो यहीं WhatsApp पर भेज सकते हैं। धन्यवाद।

{salesperson}, {company}`,
  },
  {
    key: 'booking_congrats',
    title: 'Booking congratulations',
    description: 'Congratulates the buyer on their booking',
    contexts: ['sale'],
    linkDocument: null,
    en: `Dear {buyer_name},

Congratulations on booking your new home, {unit} at {project}! 🎉

Thank you for placing your trust in {company}. Our team will keep you updated at every step. For anything you need, please message me here.

Warm regards,
{salesperson}, {company}`,
    hi: `प्रिय {buyer_name} जी,

{project} में आपके नए घर {unit} की बुकिंग पर हार्दिक बधाई! 🎉

{company} पर भरोसा करने के लिए धन्यवाद। हमारी टीम हर कदम पर आपको जानकारी देती रहेगी। किसी भी ज़रूरत के लिए मुझे यहाँ मैसेज करें।

शुभकामनाओं सहित,
{salesperson}, {company}`,
  },
  {
    key: 'cost_sheet_share',
    title: 'Share the cost sheet',
    description: 'Sends the booking cost sheet as a link',
    contexts: ['sale'],
    linkDocument: 'cost_sheet',
    en: `Dear {buyer_name},

Please find the cost sheet for {unit} at {project} here:
{link}

The agreed price is {amount}. Do let me know if you have any questions.

Regards,
{salesperson}, {company}`,
    hi: `प्रिय {buyer_name} जी,

{project} में {unit} की कॉस्ट शीट यहाँ देखें:
{link}

तय कीमत {amount} है। कोई सवाल हो तो ज़रूर बताइए।

धन्यवाद,
{salesperson}, {company}`,
  },
  {
    key: 'payment_schedule_share',
    title: 'Share the payment schedule',
    description: 'Sends the list of instalments and due dates as a link',
    contexts: ['sale'],
    linkDocument: 'payment_schedule',
    en: `Dear {buyer_name},

Here is the payment schedule for {unit} at {project}:
{link}

It shows each instalment and its due date. Please keep it handy, and feel free to ask if anything is unclear.

Regards,
{salesperson}, {company}`,
    hi: `प्रिय {buyer_name} जी,

{project} में {unit} का पेमेंट शेड्यूल यहाँ है:
{link}

इसमें हर किस्त और उसकी तारीख दी गई है। कुछ भी समझ न आए तो बेझिझक पूछिए।

धन्यवाद,
{salesperson}, {company}`,
  },
  {
    key: 'payment_reminder',
    title: 'Payment reminder',
    description: 'Reminds a buyer about an instalment that is coming up',
    contexts: ['installment'],
    linkDocument: null,
    en: `Dear {buyer_name},

This is a gentle reminder that the instalment "{instalment}" of {amount} for {unit}, {project} is due on {due_date}.

If you have already paid, please ignore this message and share the payment details with us. Thank you.

Regards,
{company}`,
    hi: `प्रिय {buyer_name} जी,

विनम्र याद दिलाना है कि {project} में {unit} की किस्त "{instalment}" — {amount} — की तारीख {due_date} है।

अगर आप भुगतान कर चुके हैं तो कृपया इस संदेश को अनदेखा करें और भुगतान की जानकारी हमें भेज दें। धन्यवाद।

{company}`,
  },
  {
    key: 'payment_overdue',
    title: 'Overdue payment reminder',
    description: 'A polite reminder for an instalment that is past its due date',
    contexts: ['installment'],
    linkDocument: null,
    en: `Dear {buyer_name},

Our records show that the instalment "{instalment}" of {amount} for {unit}, {project} was due on {due_date} and is still pending.

We request you to kindly make the payment at the earliest. If you have already paid, please share the payment details so that we can update our records.

Regards,
{company}`,
    hi: `प्रिय {buyer_name} जी,

हमारे रिकॉर्ड के अनुसार {project} में {unit} की किस्त "{instalment}" — {amount} — की तारीख {due_date} थी और यह अभी बाकी है।

आपसे निवेदन है कि जल्द से जल्द भुगतान कर दें। अगर आप भुगतान कर चुके हैं, तो कृपया जानकारी भेज दें ताकि हम अपना रिकॉर्ड ठीक कर सकें।

{company}`,
  },
  {
    key: 'payment_received',
    title: 'Payment received – thank you',
    description: 'Thanks the buyer for a payment and sends the receipt link',
    contexts: ['transaction'],
    linkDocument: 'receipt',
    en: `Dear {buyer_name},

Thank you! We have received your payment of {amount} on {payment_date} for {unit}, {project}.

Your receipt ({receipt_no}) is here:
{link}

Regards,
{company}`,
    hi: `प्रिय {buyer_name} जी,

धन्यवाद! {project} में {unit} के लिए {payment_date} को आपका {amount} का भुगतान हमें मिल गया है।

आपकी रसीद ({receipt_no}) यहाँ है:
{link}

{company}`,
  },
  {
    key: 'invoice_share',
    title: 'Share the invoice',
    description: 'Sends a customer invoice as a link',
    contexts: ['invoice'],
    linkDocument: 'invoice',
    en: `Dear {buyer_name},

Please find invoice {invoice_no} of {amount} for {unit}, {project} here:
{link}

The due date is {due_date}. Thank you.

Regards,
{company}`,
    hi: `प्रिय {buyer_name} जी,

{project} में {unit} का इनवॉइस {invoice_no} — {amount} — यहाँ देखें:
{link}

भुगतान की अंतिम तारीख {due_date} है। धन्यवाद।

{company}`,
  },
  {
    key: 'cp_registration_accepted',
    title: 'Registration accepted',
    description: "Tells the channel partner their buyer's registration was accepted",
    contexts: ['cp_registration'],
    linkDocument: null,
    en: `Hello {partner_name},

Good news! Your registration of {buyer_name} for {project} has been accepted. {salesperson} from our team will take it forward with you.

Thank you for working with {company}.`,
    hi: `नमस्ते {partner_name} जी,

अच्छी खबर! {project} के लिए {buyer_name} का आपका रजिस्ट्रेशन स्वीकार कर लिया गया है। हमारी टीम से {salesperson} इसे आपके साथ आगे बढ़ाएँगे।

{company} के साथ काम करने के लिए धन्यवाद।`,
  },
  {
    key: 'cp_registration_refused',
    title: 'Registration not accepted',
    description: "Tells the channel partner, with the reason, that a buyer's registration was not accepted",
    contexts: ['cp_registration'],
    linkDocument: null,
    en: `Hello {partner_name},

Thank you for registering {buyer_name} for {project}. We are sorry, but we could not accept this registration.

Reason: {reason}

Please feel free to reach out if you have any questions.

Regards,
{company}`,
    hi: `नमस्ते {partner_name} जी,

{project} के लिए {buyer_name} का रजिस्ट्रेशन भेजने के लिए धन्यवाद। खेद है, हम यह रजिस्ट्रेशन स्वीकार नहीं कर पाए।

कारण: {reason}

कोई सवाल हो तो बेझिझक संपर्क करें।

{company}`,
  },
  {
    key: 'cp_hello',
    title: 'Message to a channel partner',
    description: 'A friendly note to a channel partner firm',
    contexts: ['channel_partner'],
    linkDocument: null,
    en: `Hello {partner_name},

Greetings from {company}! We would love to share the latest on our projects with you. Do let us know a good time to connect.

Regards,
{salesperson}, {company}`,
    hi: `नमस्ते {partner_name} जी,

{company} की ओर से शुभकामनाएँ! हम आपको अपने प्रोजेक्ट्स की ताज़ा जानकारी देना चाहेंगे। कृपया बताइए, बात करने का सही समय क्या रहेगा।

धन्यवाद,
{salesperson}, {company}`,
  },
  {
    key: 'brokerage_invoice_approved',
    title: 'Brokerage invoice approved',
    description: 'Tells the channel partner their brokerage invoice was approved',
    contexts: ['commission_invoice'],
    linkDocument: null,
    en: `Hello {partner_name},

Your brokerage invoice {invoice_no} of {amount} for {buyer_name} ({unit}, {project}) has been approved. We will let you know as soon as the payment is made.

Regards,
{company}`,
    hi: `नमस्ते {partner_name} जी,

{buyer_name} ({project}, {unit}) के लिए आपका ब्रोकरेज इनवॉइस {invoice_no} — {amount} — स्वीकृत हो गया है। भुगतान होते ही हम आपको बताएँगे।

{company}`,
  },
  {
    key: 'brokerage_invoice_paid',
    title: 'Brokerage invoice paid',
    description: 'Tells the channel partner a brokerage payment was made',
    contexts: ['commission_invoice'],
    linkDocument: null,
    en: `Hello {partner_name},

We have paid {amount} against your brokerage invoice {invoice_no} on {payment_date}. Payment reference: {payment_ref}.

Thank you for your partnership.
{company}`,
    hi: `नमस्ते {partner_name} जी,

आपके ब्रोकरेज इनवॉइस {invoice_no} के लिए हमने {payment_date} को {amount} का भुगतान कर दिया है। भुगतान संदर्भ: {payment_ref}।

साझेदारी के लिए धन्यवाद।
{company}`,
  },
];

export const DEFAULT_TEMPLATE_KEYS = DEFAULT_TEMPLATES.map((t) => t.key);

export const findDefaultTemplate = (key) => DEFAULT_TEMPLATES.find((t) => t.key === key) || null;

/** Plain name of a share-link document, for page titles and timeline lines. */
export const DOCUMENT_LABELS = {
  cost_sheet: 'Cost sheet',
  payment_schedule: 'Payment schedule',
  receipt: 'Payment receipt',
  invoice: 'Invoice',
  brochure: 'Brochure',
};
