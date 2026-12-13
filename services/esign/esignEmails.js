// File: services/esign/esignEmails.js
// Emails for "Sign documents". Each builder returns { subject, html, text }.
// Table layout + inline styles so they read well in Gmail, Outlook and on
// phones. Sent through the server's existing outgoing email (utils/emailService.js).

const BRAND = 'PropVantage';
const INK = '#0F172A';
const ACCENT = '#1F3A5F';
const MUTED = '#6B7280';
const LINE = '#E5E7EB';
const BG = '#F5F6F8';

export const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function shell({ preheader = '', orgName, heading, bodyHtml, ctaLink, ctaText }) {
  const cta = ctaLink
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 6px;">
         <tr><td style="border-radius:10px;background:${ACCENT};">
           <a href="${esc(ctaLink)}" target="_blank" style="display:inline-block;padding:14px 28px;color:#fff;font-size:16px;font-weight:600;text-decoration:none;border-radius:10px;">${esc(ctaText)}</a>
         </td></tr></table>
       <p style="margin:10px 0 0;font-size:12px;color:${MUTED};word-break:break-all;">If the button does not work, copy this into your browser:<br>${esc(ctaLink)}</p>`
    : '';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:${BG};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${BG};padding:28px 12px;">
<tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:100%;">
  <tr><td style="padding:0 6px 14px;font-family:Arial,Helvetica,sans-serif;font-size:18px;font-weight:700;color:${INK};">${esc(orgName || BRAND)}</td></tr>
  <tr><td style="background:#fff;border:1px solid ${LINE};border-radius:14px;padding:32px 34px;font-family:Arial,Helvetica,sans-serif;">
    <h1 style="margin:0;font-size:22px;line-height:1.35;color:${INK};">${esc(heading)}</h1>
    <div style="margin:16px 0 0;font-size:15px;line-height:1.65;color:#334155;">${bodyHtml}</div>
    ${cta}
  </td></tr>
  <tr><td style="padding:18px 8px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:${MUTED};text-align:center;">
    Sent through ${BRAND} on behalf of ${esc(orgName || 'the sender')}. Please do not share this email: the link in it is only for you.
  </td></tr>
</table></td></tr></table></body></html>`;
}

const p = (html) => `<p style="margin:0 0 12px;">${html}</p>`;

export function inviteEmail({ signerName, orgName, senderName, title, message, link, expiresText, isReminder = false }) {
  const intro = isReminder
    ? `This is a reminder: ${esc(senderName || orgName)} is waiting for your signature on <strong>${esc(title)}</strong>.`
    : `${esc(senderName || orgName)}${senderName && orgName ? ` from ${esc(orgName)}` : ''} has sent you <strong>${esc(title)}</strong> to read and sign.`;
  const bodyHtml = [
    p(`Hello ${esc(signerName)},`),
    p(intro),
    message ? `<div style="margin:0 0 12px;padding:12px 14px;border-left:3px solid ${ACCENT};background:#F8FAFC;">${esc(message).replace(/\n/g, '<br>')}</div>` : '',
    p('Open the link, read the document, type your name and confirm with a 6-digit code we will email you. It takes about a minute and works on your phone.'),
    expiresText ? p(`The link works until <strong>${esc(expiresText)}</strong>.`) : '',
  ].join('');
  return {
    subject: `${isReminder ? 'Reminder: please sign' : 'Please sign'}: ${title}`,
    html: shell({ preheader: `${orgName || senderName} sent you ${title} to sign.`, orgName, heading: isReminder ? 'A reminder to sign' : 'A document for you to sign', bodyHtml, ctaLink: link, ctaText: 'Read and sign' }),
    text: `Hello ${signerName},\n\n${isReminder ? 'Reminder: ' : ''}${senderName || orgName} sent you "${title}" to read and sign.\n${message ? `\n${message}\n` : ''}\nOpen this link to read and sign: ${link}\n${expiresText ? `The link works until ${expiresText}.\n` : ''}\nPlease do not share this email.`,
  };
}

export function codeEmail({ signerName, orgName, title, code, minutes = 10 }) {
  const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
  const bodyHtml = [
    p(`Hello ${esc(signerName)},`),
    p(`Your code to sign <strong>${esc(title)}</strong> is:`),
    `<div style="margin:6px 0 18px;font-size:34px;font-weight:700;letter-spacing:6px;color:${INK};">${esc(spaced)}</div>`,
    p(`It works for ${minutes} minutes. Typing this code means you are signing the document.`),
    p(`<span style="color:${MUTED};">If you did not ask for this code, do not share it with anyone — not even someone who says they are from ${esc(orgName || 'the company')}.</span>`),
  ].join('');
  return {
    subject: `${code} is your code to sign ${title}`,
    html: shell({ preheader: `Your signing code is ${spaced}`, orgName, heading: 'Your signing code', bodyHtml }),
    text: `Hello ${signerName},\n\nYour code to sign "${title}" is: ${code}\nIt works for ${minutes} minutes. Typing it means you are signing the document.\nIf you did not ask for this code, do not share it with anyone.`,
  };
}

export function signedCopyEmail({ name, orgName, title, link, reference }) {
  const bodyHtml = [
    p(`Hello ${esc(name)},`),
    p(`Everyone has signed <strong>${esc(title)}</strong> (reference ${esc(reference)}).`),
    p('You can download the signed copy with its signing certificate from the link below.'),
  ].join('');
  return {
    subject: `Signed: ${title}`,
    html: shell({ preheader: `${title} is fully signed.`, orgName, heading: 'The document is signed', bodyHtml, ctaLink: link, ctaText: 'Download the signed copy' }),
    text: `Hello ${name},\n\nEveryone has signed "${title}" (reference ${reference}).\nDownload the signed copy: ${link}`,
  };
}

export function senderUpdateEmail({ senderName, orgName, title, reference, headline, detail, link }) {
  const bodyHtml = [
    p(`Hello ${esc(senderName)},`),
    p(`<strong>${esc(headline)}</strong>`),
    detail ? p(esc(detail)) : '',
    p(`Document: ${esc(title)} (reference ${esc(reference)}).`),
  ].join('');
  return {
    subject: `${headline} — ${title}`,
    html: shell({ preheader: headline, orgName, heading: headline, bodyHtml, ctaLink: link, ctaText: 'Open in PropVantage' }),
    text: `Hello ${senderName},\n\n${headline}\n${detail ? `${detail}\n` : ''}Document: ${title} (reference ${reference}).\n${link ? `Open: ${link}` : ''}`,
  };
}

export function cancelledEmail({ signerName, orgName, title, reason }) {
  const bodyHtml = [
    p(`Hello ${esc(signerName)},`),
    p(`${esc(orgName || 'The sender')} has withdrawn <strong>${esc(title)}</strong>. You do not need to sign it, and the link we sent you no longer works.`),
    reason ? p(`Reason given: ${esc(reason)}`) : '',
  ].join('');
  return {
    subject: `No longer needed: ${title}`,
    html: shell({ preheader: `${title} was withdrawn.`, orgName, heading: 'No signature needed', bodyHtml }),
    text: `Hello ${signerName},\n\n${orgName || 'The sender'} has withdrawn "${title}". You do not need to sign it.${reason ? `\nReason: ${reason}` : ''}`,
  };
}

export default { inviteEmail, codeEmail, signedCopyEmail, senderUpdateEmail, cancelledEmail };
