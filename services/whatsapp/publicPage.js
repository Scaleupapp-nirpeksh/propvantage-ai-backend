// File: services/whatsapp/publicPage.js
// Description: The small, phone-friendly page a buyer sees when they tap a
//   document link in a WhatsApp message. Server-rendered, no scripts, nothing
//   but the company name, the document name and View / Download buttons.
//   Every value is escaped. Pure functions — unit-tested.

export const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const STYLE = `
*{box-sizing:border-box}
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans",Arial,sans-serif;background:#f4f6f8;color:#1f2937}
main{max-width:480px;margin:0 auto;padding:32px 20px}
.card{background:#fff;border-radius:16px;padding:28px 22px;box-shadow:0 2px 12px rgba(15,23,42,.08)}
.org{font-size:14px;color:#6b7280;margin:0 0 6px}
h1{font-size:22px;line-height:1.3;margin:0 0 8px}
p{font-size:15px;line-height:1.5;margin:0 0 18px;color:#374151}
.btn{display:block;text-align:center;text-decoration:none;font-weight:600;font-size:17px;padding:15px 16px;border-radius:12px;margin:0 0 12px}
.primary{background:#1f3a5f;color:#fff}
.secondary{background:#e8eef5;color:#1f3a5f}
.note{font-size:13px;color:#6b7280;margin:16px 0 0}
.foot{font-size:12px;color:#9ca3af;text-align:center;margin-top:22px}
`;

const shell = ({ title, body, status = 200 }) => ({
  status,
  html: `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="Tap to open the document.">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}<div class="foot">Shared securely using PropVantage</div></main></body>
</html>`,
});

const formatUntil = (date) => {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
};

/** The document page. `token` is only placed in the page's own button addresses. */
export const documentPage = ({ orgName, label, token, expiresAt, isPdf = true }) => {
  const company = orgName || 'Your developer';
  const title = `${label || 'Document'} – ${company}`;
  const base = `/api/public/doc/${encodeURIComponent(token)}/file`;
  const until = formatUntil(expiresAt);
  return shell({
    title,
    body: `<div class="card">
<p class="org">${escapeHtml(company)} has shared a document with you</p>
<h1>${escapeHtml(label || 'Document')}</h1>
<p>Tap below to see it${isPdf ? ' or save a copy on your phone' : ''}.</p>
<a class="btn primary" href="${base}">View</a>
<a class="btn secondary" href="${base}?download=1">Download</a>
${until ? `<p class="note">This link works until ${escapeHtml(until)}. If you need it after that, please ask ${escapeHtml(company)} for a new one.</p>` : ''}
</div>`,
  });
};

/** Plain pages for links that cannot be opened. Never says whether a link existed. */
export const problemPage = (reason, orgName) => {
  const company = orgName || 'the person who sent it';
  if (reason === 'expired') {
    return shell({
      status: 410,
      title: 'This link has expired',
      body: `<div class="card"><h1>This link has expired</h1><p>Please ask ${escapeHtml(company)} to send you a new one.</p></div>`,
    });
  }
  if (reason === 'switched_off') {
    return shell({
      status: 410,
      title: 'This link is no longer available',
      body: `<div class="card"><h1>This link is no longer available</h1><p>Please ask ${escapeHtml(company)} to send you a new one.</p></div>`,
    });
  }
  if (reason === 'busy') {
    return shell({
      status: 429,
      title: 'Please try again in a little while',
      body: '<div class="card"><h1>Please try again in a little while</h1><p>This link was opened many times in a short time. Please wait a few minutes and try again.</p></div>',
    });
  }
  if (reason === 'unavailable') {
    return shell({
      status: 404,
      title: 'This document is not available',
      body: `<div class="card"><h1>This document is not available</h1><p>Please ask ${escapeHtml(company)} to send it again.</p></div>`,
    });
  }
  return shell({
    status: 404,
    title: 'This link is not valid',
    body: '<div class="card"><h1>This link is not valid</h1><p>Please check the link, or ask the person who sent it for a new one.</p></div>',
  });
};
