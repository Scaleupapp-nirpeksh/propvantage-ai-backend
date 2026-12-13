// File: services/leadcapture/parsers/googleAds.js
// Google Ads lead form leads. Google POSTs JSON to the address the advertiser
// typed into the lead form ("Webhook integration"), with the key they typed:
//
//   { "lead_id": "...", "api_version": "1.0", "form_id": 400000000,
//     "campaign_id": 1234567890, "adgroup_id": ..., "creative_id": ...,
//     "gcl_id": "...", "google_key": "...", "is_test": true,
//     "user_column_data": [
//        { "column_id": "FULL_NAME", "column_name": "Full Name", "string_value": "..." },
//        { "column_id": "PHONE_NUMBER", "column_name": "User Phone", "string_value": "+91..." }, ... ] }
//
// Standard column ids are mapped directly; questions the advertiser wrote
// themselves (budget, BHK, project…) are matched by their wording. Pure.

import { cleanText, fieldFor } from '../normalize.js';

const COLUMN_FIELDS = {
  FULL_NAME: 'name',
  FIRST_NAME: 'firstName',
  LAST_NAME: 'lastName',
  EMAIL: 'email',
  WORK_EMAIL: 'email',
  PHONE_NUMBER: 'phone',
  WORK_PHONE: 'phone',
  CITY: 'city',
};
// Kept as notes; not lead fields of their own.
const NOTE_COLUMNS = {
  POSTAL_CODE: 'Pin code',
  STREET_ADDRESS: 'Address',
  REGION: 'State',
  COUNTRY: 'Country',
  COMPANY_NAME: 'Company',
  JOB_TITLE: 'Job title',
};

const columnValue = (col) => {
  if (!col || typeof col !== 'object') return '';
  for (const key of ['string_value', 'stringValue', 'value']) {
    if (col[key] !== undefined && col[key] !== null) return cleanText(col[key], 500);
  }
  if (col.bool_value !== undefined) return col.bool_value ? 'Yes' : 'No';
  return '';
};

/**
 * @returns {{ ok: boolean, reason?: string, externalId?: string, isTest?: boolean,
 *   key?: string, fields?: object, extras?: {label,value}[] }}
 */
export function parseGoogleLead(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, reason: 'What arrived was not a Google Ads lead.' };
  }
  const columns = Array.isArray(body.user_column_data) ? body.user_column_data : null;
  const leadId = cleanText(body.lead_id, 200);
  if (!columns || !leadId) {
    return { ok: false, reason: 'What arrived was not a Google Ads lead (no lead id or answers).' };
  }

  const fields = {};
  const extras = [];
  for (const col of columns.slice(0, 60)) {
    const value = columnValue(col);
    if (!value) continue;
    const id = String(col.column_id || '').toUpperCase();
    const label = cleanText(col.column_name || col.column_id || 'Answer', 80);
    let field = COLUMN_FIELDS[id] || null;
    if (!field && NOTE_COLUMNS[id]) {
      extras.push({ label: NOTE_COLUMNS[id], value });
      continue;
    }
    if (!field) {
      const guess = fieldFor(label) || fieldFor(id);
      if (guess && !['ignore', 'honeypot', 'gclid', 'metaLeadId', 'source', 'platform'].includes(guess)) field = guess;
    }
    if (field && fields[field] === undefined) fields[field] = value;
    else if (extras.length < 25) extras.push({ label, value });
  }

  const id = (v) => (v === undefined || v === null ? '' : cleanText(String(v), 40));
  fields.campaignId = id(body.campaign_id);
  fields.formId = id(body.form_id);
  if (body.adgroup_id !== undefined) fields.adGroup = id(body.adgroup_id);
  if (body.creative_id !== undefined) fields.adName = id(body.creative_id);
  const gclid = cleanText(body.gcl_id || body.gclid, 300);
  if (gclid) fields.gclid = gclid;

  return {
    ok: true,
    externalId: leadId,
    isTest: body.is_test === true || body.is_test === 'true',
    key: typeof body.google_key === 'string' ? body.google_key : '',
    fields,
    extras,
  };
}
