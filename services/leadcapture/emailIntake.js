// File: services/leadcapture/emailIntake.js
// Portal enquiry emails forwarded to a company's leads-<token>@<helpdesk domain>
// address. They arrive through the support inbound pipeline (POST
// /api/support/inbound/:provider → SES/SNS, Mailgun or test adapter), which
// hands any message sent to a leads-… address here instead of opening a
// ticket (controllers/supportController.js). No new mail set-up is needed: the
// helpdesk domain already receives mail for every address on it.

import LeadCaptureSource from '../../models/leadCaptureSourceModel.js';
import LeadCaptureItem from '../../models/leadCaptureItemModel.js';
import { tokenFromMessage, hashToken, plainAddress } from './tokens.js';
import { parsePortalEmail, forwardingConfirmation, isAutomaticReply } from './parsers/portalEmail.js';
import { takeIn, REASONS } from './intake.js';
import { cleanText } from './normalize.js';

export { tokenFromMessage };

/**
 * @param {{ to, recipients?, from, fromName?, subject, text, html, messageId, replyTo? }} msg
 * @returns {Promise<{ status: string }>}
 */
export async function handleLeadCaptureEmail(msg) {
  const token = tokenFromMessage(msg);
  if (!token) return { status: 'not_leads' };
  const source = await LeadCaptureSource.findOne({ tokenHash: hashToken(token), kind: 'portal_email' }).lean();
  if (!source) {
    // An old address (a new one was made) or a mistyped one: nothing to route to.
    console.warn('[leadcapture] email to an unknown leads address');
    return { status: 'unrouted' };
  }
  const organization = source.organization;
  const messageId = msg.messageId ? String(msg.messageId).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 300) || undefined : undefined;

  // The provider delivering the same email twice is not a new arrival.
  if (messageId) {
    const seen = await LeadCaptureItem.exists({ organization, kind: 'portal_email', externalId: messageId });
    if (seen) return { status: 'already_received' };
  }

  const subject = cleanText(msg.subject, 300);
  const email = { from: cleanText(plainAddress(msg.from), 200), subject, messageId };
  const parsed = parsePortalEmail({ from: msg.from, replyTo: msg.replyTo, subject, text: msg.text, html: msg.html });
  const common = {
    organization,
    source,
    kind: 'portal_email',
    externalId: messageId,
    email,
    raw: { text: parsed.text },
    searchText: parsed.text,
  };

  const confirm = forwardingConfirmation({ from: msg.from, subject, text: parsed.text });
  if (confirm) {
    const what = confirm.code ? `Enter code ${confirm.code} in ${confirm.provider === 'Gmail' ? 'Gmail' : 'your mailbox'}` : 'Open the link below';
    return takeIn({
      ...common,
      channelHint: 'Your mailbox',
      forwardingConfirmation: confirm,
      forceStatus: 'review',
      forceCode: 'confirm_forwarding',
      forceReason: `${confirm.provider} is asking you to confirm that emails may be forwarded here. ${what} to finish setting up forwarding. This is not a lead.`,
    });
  }

  if (isAutomaticReply({ from: msg.from, subject })) {
    return takeIn({ ...common, channelHint: 'Email', forceStatus: 'rejected', forceCode: 'auto_reply', forceReason: 'An automatic reply or delivery report, not a lead. Not added.' });
  }

  const channelHint = parsed.portal?.label || 'Property portal';
  if (!source.enabled) {
    return takeIn({ ...common, fields: parsed.fields, channelHint, forceStatus: 'rejected', forceCode: 'off', forceReason: REASONS.off });
  }

  const nothingRead = !parsed.fields.phone && !parsed.fields.email && !parsed.fields.name;
  if (nothingRead) {
    return takeIn({
      ...common,
      channelHint,
      forceStatus: 'review',
      forceCode: 'unreadable',
      forceReason: 'We could not find a buyer\'s name, phone or email in this email. Read it, and if it is an enquiry, make it a lead by hand.',
    });
  }
  const fields = { ...parsed.fields };
  if (parsed.phoneHidden && !fields.phone) fields.phone = 'XXXXXXXX';
  return takeIn({ ...common, fields, channelHint });
}
