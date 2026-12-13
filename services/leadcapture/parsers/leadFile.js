// File: services/leadcapture/parsers/leadFile.js
// Lead files people download and upload by hand:
//   - Facebook / Instagram lead ads: the CSV Meta's Leads Center / Ads Manager
//     lets advertisers download. It is usually UTF-16 and tab-separated, with
//     columns such as id ("l:1234…"), created_time, ad_name, adset_name,
//     campaign_name, form_name, is_organic, platform ("fb" / "ig"),
//     full_name, phone_number ("p:+91…"), email and one column per question.
//   - Property portals' "responses" / "leads" exports (CSV or XLSX): columns
//     such as Name, Mobile, Email, Project / Property, Message, Date.
// Leads only — this is not the general Excel importer (services/import).

import { parse as parseCsv } from 'csv-parse/sync';
import { loadWorkbook } from '../../import/workbook.js';
import { mapFields, metaPlatform, normalizeMetaLeadId, cleanText } from '../normalize.js';

export const MAX_ROWS = 2000;

/** Text from a CSV file in UTF-8, UTF-16 LE or UTF-16 BE (Meta's files are often UTF-16). */
export function decodeText(buffer) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.slice(2).toString('utf16le');
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    const swapped = Buffer.from(b.slice(2));
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const t = swapped[i]; swapped[i] = swapped[i + 1]; swapped[i + 1] = t;
    }
    return swapped.toString('utf16le');
  }
  // UTF-16 LE without a byte order mark: every other byte is zero.
  if (b.length >= 4 && b[1] === 0 && b[3] === 0 && b[0] !== 0) return b.toString('utf16le');
  const s = b.toString('utf8');
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** Tab, semicolon or comma — whichever the header line uses most. */
export function guessDelimiter(text) {
  const first = String(text).split(/\r?\n/, 1)[0] || '';
  const counts = { '\t': (first.match(/\t/g) || []).length, ';': (first.match(/;/g) || []).length, ',': (first.match(/,/g) || []).length };
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][1] > 0
    ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]
    : ',';
}

/** Read a CSV / TSV / XLSX file into header names and rows of { header: value }. */
export async function readTable(buffer, fileName = '') {
  if (/\.xlsx$/i.test(fileName)) {
    const wb = await loadWorkbook(buffer, fileName);
    const sheet = wb.sheets.find((s) => !s.hidden && s.rowCount > 1) || wb.sheets[0];
    if (!sheet) return { headers: [], rows: [] };
    const { headers, rows } = sheet.table();
    return {
      headers,
      rows: rows.map((r) => {
        const out = {};
        headers.forEach((h, i) => {
          if (!h) return;
          const v = r.__vals[i];
          out[h] = v instanceof Date ? v.toISOString() : v === null || v === undefined ? '' : String(v);
        });
        return { row: r.__row, values: out };
      }),
    };
  }
  const text = decodeText(buffer);
  const records = parseCsv(text, {
    columns: (header) => header.map((h) => String(h || '').replace(/^﻿/, '').trim()),
    delimiter: guessDelimiter(text),
    skip_empty_lines: true,
    relax_column_count: true,
    relax_quotes: true,
    trim: true,
  });
  const headers = records.length ? Object.keys(records[0]) : [];
  return { headers, rows: records.map((values, i) => ({ row: i + 2, values })) };
}

/** True for Meta's lead file (it has the ad / form bookkeeping columns). */
export function isMetaFile(headers) {
  const h = new Set(headers.map((x) => String(x).toLowerCase().trim()));
  const adColumns = ['ad_name', 'adset_name', 'campaign_name', 'form_name', 'is_organic', 'platform'].filter((c) => h.has(c)).length;
  return adColumns >= 2 && (h.has('full_name') || h.has('phone_number') || h.has('email') || h.has('id'));
}

/**
 * Turn one row into lead fields.
 * @returns {{ fields: object, extras: {label,value}[], externalId?: string, channel?: string, receivedAt?: string }}
 */
export function mapRow(values, { meta = false } = {}) {
  const copy = { ...values };
  let externalId;
  let channel;
  let receivedAt;
  if (meta) {
    const id = normalizeMetaLeadId(copy.id);
    if (id) externalId = id;
    channel = metaPlatform(copy.platform) || 'Facebook';
    receivedAt = cleanText(copy.created_time, 40) || undefined;
    delete copy.id;
    delete copy.platform;
    delete copy.created_time;
  }
  const { fields, extras } = mapFields(copy);
  delete fields.honeypot;
  if (fields.phone) fields.phone = fields.phone.replace(/^p:/i, ''); // Meta writes "p:+91…"
  if (meta && externalId) fields.metaLeadId = externalId;
  if (fields.metaLeadId && !externalId) externalId = normalizeMetaLeadId(fields.metaLeadId) || undefined;
  return { fields, extras, externalId, channel, receivedAt };
}

/**
 * Read an uploaded lead file.
 * @returns {Promise<{ format: 'meta'|'table', headers: string[], rows: object[], tooMany: boolean }>}
 */
export async function parseLeadFile(buffer, fileName) {
  const { headers, rows } = await readTable(buffer, fileName);
  const meta = isMetaFile(headers);
  const tooMany = rows.length > MAX_ROWS;
  const mapped = rows.slice(0, MAX_ROWS).map(({ row, values }) => ({ row, ...mapRow(values, { meta }) }));
  return { format: meta ? 'meta' : 'table', headers, rows: mapped, tooMany, total: rows.length };
}
