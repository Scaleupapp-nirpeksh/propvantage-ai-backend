// File: services/bankStatement/readFile.js
// Turns an uploaded bank statement file into plain rows of cells.
// Banks label files loosely: an ".xls" from net banking is often really a web
// page or tab-separated text, and a ".csv" may use semicolons. So the content
// decides how it is read, not the name.

import ExcelJS from 'exceljs';
import { parse as parseCsv } from 'csv-parse/sync';
import { cellValue } from '../import/workbook.js';
import { isCompoundFile, readXls, XlsReadError } from './xlsReader.js';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_ROWS = 20000;
export const PDF_NOTE = 'PDF statements cannot be read. In your net banking, download the statement as Excel (XLS or XLSX) or CSV and upload that.';

export class StatementFileError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

const extensionOf = (name = '') => (String(name).toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';

/** Decode text, coping with the encodings bank exports actually use. */
export function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  const start = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  const utf8 = buf.subarray(start).toString('utf8');
  return utf8.includes('�') ? buf.subarray(start).toString('latin1') : utf8;
}

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
const decodeEntities = (s) => s.replace(/&(#x?[0-9a-f]+|[a-z]+|#39);/gi, (m, e) => {
  const key = e.toLowerCase();
  if (ENTITIES[key] !== undefined) return ENTITIES[key];
  if (key.startsWith('#x')) return String.fromCodePoint(parseInt(key.slice(2), 16) || 32);
  if (key.startsWith('#')) return String.fromCodePoint(parseInt(key.slice(1), 10) || 32);
  return m;
});

/** A web page saved as ".xls": every <tr> becomes a row. */
export function readHtmlTable(text) {
  const rows = [];
  const body = text.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, '');
  const rowRe = /<tr[^>]*>([\s\S]*?)(?=<tr[^>]*>|<\/tr>|<\/table>|$)/gi;
  let m;
  while ((m = rowRe.exec(body)) !== null) {
    const cells = [];
    const cellRe = /<t([dh])([^>]*)>([\s\S]*?)(?=<t[dh][^>]*>|<\/t[dh]>|$)/gi;
    let c;
    while ((c = cellRe.exec(m[1])) !== null) {
      const text = decodeEntities(c[3].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      cells.push(text === '' ? null : text);
      const span = Number((c[2].match(/colspan\s*=\s*["']?(\d+)/i) || [])[1] || 1);
      for (let k = 1; k < Math.min(span, 50); k += 1) cells.push(null);
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

/** Comma, semicolon, tab or pipe separated text. */
export function readDelimited(text) {
  const sample = text.split(/\r?\n/).slice(0, 60);
  const counts = { ',': 0, '\t': 0, ';': 0, '|': 0 };
  for (const line of sample) for (const d of Object.keys(counts)) counts[d] += line.split(d).length - 1;
  const delimiter = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][1] > 0
    ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]
    : ',';
  const rows = parseCsv(text, {
    delimiter,
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: false,
    trim: true,
    bom: true,
  });
  return rows.map((r) => r.map((v) => (v === '' ? null : v)));
}

async function readXlsx(buf) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf);
  } catch {
    throw new StatementFileError('This Excel file could not be read. Open it in Excel, save it again and upload that.');
  }
  const sheets = [];
  wb.eachSheet((ws) => {
    if (ws.state && ws.state !== 'visible' && wb.worksheets.length > 1) return;
    if (ws.rowCount > MAX_ROWS + 200) {
      throw new StatementFileError('This statement has too many lines to check at once. Download one month or one quarter at a time and upload each.');
    }
    const rows = [];
    const maxRow = ws.rowCount;
    for (let r = 1; r <= maxRow; r += 1) {
      const row = ws.getRow(r);
      const out = [];
      for (let c = 1; c <= Math.min(ws.columnCount, 60); c += 1) out.push(cellValue(row.getCell(c).value));
      rows.push(out);
    }
    sheets.push({ name: ws.name, rows });
  });
  return sheets;
}

/**
 * @param {Buffer} buf
 * @param {string} fileName
 * @returns {Promise<{ format: 'csv'|'xls'|'xlsx', sheets: { name: string, rows: any[][] }[] }>}
 */
export async function readStatementFile(buf, fileName) {
  const ext = extensionOf(fileName);
  if (!buf || !buf.length) throw new StatementFileError('This file is empty. Download the statement again and upload it.');
  if (buf.length > MAX_FILE_BYTES) throw new StatementFileError('This file is too big (the limit is 10 MB). Download a shorter period, for example one month, and upload that.');
  if (ext === 'pdf' || buf.subarray(0, 5).toString('latin1') === '%PDF-') throw new StatementFileError(PDF_NOTE);
  if (!['csv', 'xls', 'xlsx', 'txt'].includes(ext)) {
    throw new StatementFileError('Upload the statement as an Excel file (XLS or XLSX) or a CSV file.');
  }

  let sheets;
  let format;
  try {
    if (buf.subarray(0, 4).equals(ZIP_SIGNATURE)) {
      format = 'xlsx';
      sheets = await readXlsx(buf);
    } else if (isCompoundFile(buf)) {
      format = 'xls';
      sheets = readXls(buf).sheets;
    } else {
      const text = decodeText(buf);
      format = ext === 'xlsx' ? 'xls' : ext === 'txt' ? 'csv' : ext;
      if (/^\s*</.test(text) && /<table/i.test(text)) sheets = [{ name: 'Sheet1', rows: readHtmlTable(text) }];
      else if (text.includes('\u0000')) throw new StatementFileError('This file could not be read. Download the statement again as Excel or CSV and upload that.');
      else sheets = [{ name: 'Sheet1', rows: readDelimited(text) }];
    }
  } catch (err) {
    if (err instanceof StatementFileError) throw err;
    if (err instanceof XlsReadError) throw new StatementFileError(err.message);
    throw new StatementFileError('This file could not be read. Download the statement again as Excel or CSV and upload that.');
  }

  const total = sheets.reduce((n, s) => n + s.rows.length, 0);
  if (total > MAX_ROWS + 200 * sheets.length) {
    throw new StatementFileError('This statement has too many lines to check at once. Download one month or one quarter at a time and upload each.');
  }
  return { format, sheets };
}
