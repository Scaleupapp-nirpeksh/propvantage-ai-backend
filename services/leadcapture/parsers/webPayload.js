// File: services/leadcapture/parsers/webPayload.js
// What a website form, a lead tool (Zapier, Pabbly Connect, Make) or a portal
// sends to a private web address: a form post or JSON, flat or one level deep.
// Meta's own lead shape ({ id, field_data: [{ name, values: [...] }] }) is
// understood too, for tools that pass Meta's lead through unchanged. Pure.

import { mapFields, normalizeMetaLeadId } from '../normalize.js';

const MAX_KEYS = 80;

/**
 * @returns {{ ok: boolean, reason?: string, fields?: object, extras?: {label,value}[], honeypot?: string }}
 */
export function parseWebPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, reason: 'Nothing readable arrived. Send the lead as a form or as JSON.' };
  }
  const flat = {};
  const put = (k, v) => {
    if (Object.keys(flat).length >= MAX_KEYS || k in flat) return;
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) {
      const parts = v.filter((x) => x === null || typeof x !== 'object');
      if (parts.length) flat[k] = parts.join(', ');
      return;
    }
    if (typeof v !== 'object') flat[k] = v;
  };

  if (Array.isArray(body.field_data)) {
    for (const f of body.field_data.slice(0, 60)) {
      if (f && typeof f === 'object' && typeof f.name === 'string') put(f.name, f.values ?? f.value);
    }
  }
  for (const [k, v] of Object.entries(body)) {
    if (k === 'field_data' || k.startsWith('$')) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v).slice(0, 60)) put(k2, v2);
    } else {
      put(k, v);
    }
  }

  const { fields, extras } = mapFields(flat);
  const honeypot = fields.honeypot || '';
  delete fields.honeypot;
  if (Array.isArray(body.field_data) && !fields.metaLeadId) {
    const id = normalizeMetaLeadId(body.id ?? body.leadgen_id);
    if (id) fields.metaLeadId = id;
  }
  if (fields.metaLeadId) fields.metaLeadId = normalizeMetaLeadId(fields.metaLeadId) || undefined;
  if (!fields.metaLeadId) delete fields.metaLeadId;

  // The sender's own id for this lead, so a lead sent twice is noticed.
  const rawId = [body.lead_id, body.leadgen_id, body.enquiry_id, body.enquiryId, body.leadId, body.id]
    .find((v) => (typeof v === 'string' || typeof v === 'number') && String(v).trim());
  const externalId = rawId === undefined ? undefined : String(rawId).replace(/[^\w:.-]/g, '').slice(0, 100) || undefined;
  return { ok: true, fields, extras, honeypot, externalId };
}
