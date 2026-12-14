// File: utils/csvCell.js
// Description: One CSV cell, safe for Excel and Google Sheets. Pure.
//   - Text is always quoted, with inner quotes doubled, so commas, quotes and
//     line breaks never split a row.
//   - Text that starts with = + - @ (or a tab / carriage return) would be run as
//     a formula when the file is opened, so it gets a leading apostrophe.
//     Plain numbers (including negatives such as "-500") are left alone.
//   - Numbers are written as they are; null / undefined become an empty cell.

const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

export const csvCell = (value) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let s = String(value);
  if (FORMULA_START.test(s) && !PLAIN_NUMBER.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

/** A whole CSV row from a list of values. */
export const csvRow = (values) => values.map(csvCell).join(',');

export default csvCell;
