// File: services/workspace/listProjection.js
// Description: Which fields a Workspace list row may carry. Pure — no DB access.
//
// A list row holds only: _id, the catalog's displayable columns (and the
// "<key>_label" text the engine resolves for refs), the catalog's project
// field, and the catalog's `listFields` (the name and the few plain fields the
// screens need to title a row or open it). Everything else on the stored
// document stays on the server.
//
// Private fields — PAN, Aadhaar, bank account numbers, passwords, tokens and
// the like — are refused here by name, so a catalog entry (or anything else
// that asks for them) can never bring them into a list.

// A path is private when any of its parts is one of these…
const SENSITIVE_SEGMENTS = new Set([
  'kyc', 'coapplicants', 'bankdetails', 'bankaccountdetails', 'receivedinaccount',
  'password', 'passwordhash', 'credentials', '__v',
]);
// …or contains one of these words.
const SENSITIVE_WORDS = [
  'pan', 'aadhaar', 'aadhar', 'accountnumber', 'ifsc', 'password', 'secret',
  'token', 'otp', 'encrypt', 'apikey', 'privatekey',
];

/**
 * Is this field path private (never sent in a list)?
 * "pan" counts only as a whole word ("pan", "panNumber", "kyc.pan"), so
 * ordinary words such as "company" or "expand" are not caught.
 * @param {string} path dotted path, e.g. "kyc.pan"
 * @returns {boolean}
 */
export const isSensitivePath = (path) => {
  if (typeof path !== 'string' || !path.trim()) return true;
  if (path.startsWith('$') || path.includes('$')) return true;
  return path.split('.').some((raw) => {
    const seg = raw.replace(/\[\]$/, '');
    const lower = seg.toLowerCase();
    if (!lower) return true;
    if (SENSITIVE_SEGMENTS.has(lower)) return true;
    // camelCase / snake_case → words: "panNumber", "PANNumber" → ["pan","number"]
    const words = seg
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
      .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return SENSITIVE_WORDS.some((w) => (w === 'pan' || w === 'otp' ? words.includes(w) : lower.includes(w)));
  });
};

/**
 * The field paths a list row for this catalog may carry (always starts with _id).
 * A path nested under another chosen path is dropped (Mongo refuses both).
 * @param {{ fields: Array<{key:string, displayable?:boolean, type?:string}>, listFields?: string[], projectField?: string }} catalog
 * @returns {string[]}
 */
export const listRowPaths = (catalog) => {
  const wanted = [];
  for (const f of catalog?.fields || []) {
    if (!f?.displayable || isSensitivePath(f.key)) continue;
    wanted.push(f.key);
    if (f.type === 'ref') wanted.push(`${f.key}_label`);
  }
  if (catalog?.projectField) wanted.push(catalog.projectField);
  wanted.push(...(catalog?.listFields || []));

  const safe = [...new Set(wanted)].filter((p) => p !== '_id' && !isSensitivePath(p));
  const paths = safe.filter((p) => !safe.some((other) => other !== p && p.startsWith(`${other}.`)));
  return ['_id', ...paths];
};

/**
 * The $project stage body for a catalog's list rows.
 * @param {object} catalog
 * @returns {Record<string, 1>}
 */
export const buildListProjection = (catalog) =>
  Object.fromEntries(listRowPaths(catalog).map((p) => [p, 1]));

/**
 * Last line of defence: remove private fields from a row that is already in
 * memory, at any depth. Returns the same row.
 * @param {object} row
 * @returns {object}
 */
export const stripSensitiveFields = (row) => {
  const walk = (node, prefix) => {
    if (Array.isArray(node)) { node.forEach((item) => walk(item, prefix)); return; }
    if (!node || typeof node !== 'object' || node.constructor !== Object) return;
    for (const key of Object.keys(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (key !== '_id' && isSensitivePath(path)) delete node[key];
      else walk(node[key], path);
    }
  };
  walk(row, '');
  return row;
};
