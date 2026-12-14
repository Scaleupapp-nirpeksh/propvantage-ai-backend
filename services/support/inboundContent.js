// File: services/support/inboundContent.js
// Making an inbound email readable, and keeping the files that came with it.
//
// The site-wide XSS filter (xss-clean) turns every "<" in a JSON or form body
// into "&lt;", so an email that only has an HTML body reaches us as one long
// line of escaped markup. Read as HTML, the block tags and <br> are what break
// it into lines, so the buyer's name and message were lost (a phone number or
// email address is still found by pattern). Here the markup is restored for
// reading only, then turned into text with line breaks.

import { htmlToText } from '../leadcapture/parsers/portalEmail.js';
import { systemCategory, saveUploadedFile } from '../storedFiles.js';

const ESCAPED_TAG = /&lt;\/?(?:[a-z][a-z0-9]*|!--)[\s\S]*?>/i;
const RAW_TAG = /<\/?[a-z][a-z0-9]*[\s>/]/i;

/** HTML as it was sent: undoes the filter's "<" → "&lt;" when that is what happened. */
export function restoreEscapedHtml(html) {
  if (typeof html !== 'string' || !html) return html;
  if (RAW_TAG.test(html) || !ESCAPED_TAG.test(html)) return html;
  return html.replace(/&lt;/g, '<');
}

/**
 * The message with `text` readable: when it has no text body, the HTML body
 * becomes text with line breaks (block tags and <br> → new lines, then tags
 * stripped and entities decoded). `readableHtml` is the restored HTML, for
 * parsers only; `html` itself is left as it came (escaped), as it is stored.
 */
export function readableInbound(msg) {
  if (!msg || typeof msg !== 'object' || !msg.html) return msg;
  const readableHtml = restoreEscapedHtml(msg.html);
  const hasText = typeof msg.text === 'string' && msg.text.trim().length > 0;
  return { ...msg, readableHtml, text: hasText ? msg.text : htmlToText(readableHtml) };
}

// ─── Attachments ───────────────────────────────────────────────────────────

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const safeName = (name, i) => {
  const clean = String(name || '').replace(/[\u0000-\u001F\u007F/\\]+/g, ' ').trim().slice(0, 150);
  return clean || `attachment-${i + 1}`;
};

/**
 * Inbound attachments in one shape: { filename, contentType, content: Buffer }.
 * Accepts Buffers (mailparser) or base64 text (the test adapter). Anything
 * empty or too large is left out.
 */
export function normalizeAttachments(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  list.slice(0, MAX_ATTACHMENTS).forEach((a, i) => {
    if (!a || typeof a !== 'object') return;
    let content = a.content;
    if (typeof content === 'string') {
      try { content = Buffer.from(content, 'base64'); } catch { return; }
    }
    if (!Buffer.isBuffer(content) || !content.length || content.length > MAX_ATTACHMENT_BYTES) return;
    out.push({
      filename: safeName(a.filename || a.fileName || a.name, i),
      contentType: String(a.contentType || a.mimeType || 'application/octet-stream').slice(0, 120),
      content,
    });
  });
  return out;
}

/**
 * Keep an inbound email's attachments with its ticket, as File records under
 * the company's "Support attachments" kind of paper. Best effort: a file that
 * cannot be kept is logged (no contents) and skipped, never blocking the ticket.
 * @returns {Promise<Array<{file, fileName, mimeType, size}>>} for message.attachments
 */
export async function keepTicketAttachments(ticket, attachments, uploadedBy) {
  const list = normalizeAttachments(attachments);
  if (!list.length || !uploadedBy) return [];
  const kept = [];
  let category;
  try {
    category = await systemCategory(ticket.organization, uploadedBy, 'supportAttachments');
  } catch (err) {
    console.error(`❌ [support] could not prepare attachments for ${ticket.displayId}:`, err?.message || err);
    return [];
  }
  for (const a of list) {
    try {
      const file = await saveUploadedFile({
        file: { originalname: a.filename, mimetype: a.contentType, size: a.content.length, buffer: a.content },
        organization: ticket.organization,
        uploadedBy,
        resourceType: 'SupportTicket',
        associatedResource: ticket._id,
        category: category._id,
        folder: `support/${ticket.organization}/${ticket._id}`,
        extra: { title: a.filename, accessLevel: 'organization' },
      });
      kept.push({ file: file._id, fileName: file.originalName, mimeType: file.mimeType, size: file.size });
    } catch (err) {
      console.error(`❌ [support] an attachment on ${ticket.displayId} could not be kept:`, err?.message || err);
    }
  }
  return kept;
}
