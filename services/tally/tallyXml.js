// File: services/tally/tallyXml.js
// Writes Tally's import file (ENVELOPE / IMPORTDATA / REQUESTDESC / TALLYMESSAGE).
// Pure: no database, no clock. Everything else in services/tally builds
// "entries" and hands them here.
//
// Tally's rules this file keeps:
//   - Amounts carry two decimals. A DEBIT is written as a NEGATIVE amount with
//     ISDEEMEDPOSITIVE "Yes"; a CREDIT as a POSITIVE amount with
//     ISDEEMEDPOSITIVE "No". So the amounts of one voucher add up to zero.
//   - Dates are YYYYMMDD, taken in India time.
//   - The file is plain ASCII: &, <, >, quotes are escaped, and every other
//     character (Hindi, Marathi, Gujarati names, the rupee sign) is written as
//     a numeric reference (&#2352;), so Tally reads it the same whatever
//     encoding it assumes. Characters XML does not allow are dropped.
//   - Each voucher carries a REMOTEID that never changes for the same
//     PropVantage record, so Tally can tell a voucher it already has.

// ─── Money in paise ─────────────────────────────────────────────────────────

/** Rupees (number or numeric text) to whole paise, half away from zero. */
export const toPaise = (rupees) => {
  const n = Number(rupees);
  if (!Number.isFinite(n)) return 0;
  const sign = n < 0 ? -1 : 1;
  // toFixed(6) first, so 617.285 * 100 (= 61728.499999…) still rounds up.
  return sign * Math.round(Number((Math.abs(n) * 100).toFixed(6)));
};

/** Paise to Tally's amount text: 2 decimals, '-' for negatives, no grouping. */
export const formatAmount = (paise) => {
  const p = Math.round(Number(paise) || 0);
  const abs = Math.abs(p);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${p < 0 && abs > 0 ? '-' : ''}${whole}.${frac}`;
};

/** Paise to plain rupees for people: ₹1,23,456.50 (paise shown only when there are some). */
export const rupeesText = (paise) => {
  const p = Math.round(Number(paise) || 0);
  const abs = Math.abs(p);
  const whole = Math.floor(abs / 100).toLocaleString('en-IN');
  const frac = abs % 100;
  return `${p < 0 ? '-' : ''}₹${whole}${frac ? `.${String(frac).padStart(2, '0')}` : ''}`;
};

// ─── Dates ──────────────────────────────────────────────────────────────────

/** A date as India sees it: 'YYYY-MM-DD'. Null for no date. */
export const indiaDay = (value) => {
  if (value == null || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
};

/** Tally's date: YYYYMMDD in India time. */
export const tallyDate = (value) => {
  const day = indiaDay(value);
  return day ? day.replace(/-/g, '') : null;
};

/** '20241203' -> '03-12-2024' (how Indian accountants write dates). */
export const tallyDateToIndian = (yyyymmdd) => {
  const s = String(yyyymmdd || '');
  if (!/^\d{8}$/.test(s)) return '';
  return `${s.slice(6, 8)}-${s.slice(4, 6)}-${s.slice(0, 4)}`;
};

// ─── Escaping ───────────────────────────────────────────────────────────────

const isXmlChar = (cp) =>
  cp === 0x09 || cp === 0x0a || cp === 0x0d ||
  (cp >= 0x20 && cp <= 0xd7ff) ||
  (cp >= 0xe000 && cp <= 0xfffd) ||
  (cp >= 0x10000 && cp <= 0x10ffff);

/** Escape text for an XML element or attribute, keeping the output pure ASCII. */
export const xmlEscape = (value) => {
  let out = '';
  for (const ch of String(value ?? '')) {
    const cp = ch.codePointAt(0);
    if (!isXmlChar(cp)) continue;
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '"') out += '&quot;';
    else if (ch === "'") out += '&apos;';
    else if (cp === 0x0d) out += '&#13;';
    else if (cp === 0x0a) out += '&#10;';
    else if (cp === 0x09) out += '&#9;';
    else if (cp > 0x7e) out += `&#${cp};`;
    else out += ch;
  }
  return out;
};

/** A name as Tally should hold it: one line, single spaces, at most `max` characters. */
export const cleanName = (value, max = 99) => {
  const flat = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(flat).slice(0, max).join('').trim();
};

// ─── Writing ────────────────────────────────────────────────────────────────

const tag = (name, value, indent) =>
  value == null || value === '' ? '' : `${indent}<${name}>${xmlEscape(value)}</${name}>\n`;

const yesNo = (b) => (b ? 'Yes' : 'No');

/**
 * One ledger master.
 * @param {object} m { name, parent, action, mailingName, address[], state, pincode, pan, gstin, billWise }
 */
export const ledgerXml = (m, indent = '        ') => {
  const i1 = `${indent}  `;
  const i2 = `${indent}    `;
  const action = m.action === 'Alter' ? 'Alter' : 'Create';
  let x = `${indent}<LEDGER NAME="${xmlEscape(m.name)}" ACTION="${action}">\n`;
  x += `${i1}<NAME.LIST TYPE="String">\n${i2}<NAME>${xmlEscape(m.name)}</NAME>\n${i1}</NAME.LIST>\n`;
  x += tag('PARENT', m.parent, i1);
  x += tag('ISBILLWISEON', yesNo(Boolean(m.billWise)), i1);
  x += tag('AFFECTSSTOCK', 'No', i1);
  if (m.mailingName) {
    x += `${i1}<MAILINGNAME.LIST TYPE="String">\n${i2}<MAILINGNAME>${xmlEscape(m.mailingName)}</MAILINGNAME>\n${i1}</MAILINGNAME.LIST>\n`;
  }
  const address = (m.address || []).filter(Boolean);
  if (address.length) {
    x += `${i1}<ADDRESS.LIST TYPE="String">\n`;
    address.forEach((line) => { x += `${i2}<ADDRESS>${xmlEscape(line)}</ADDRESS>\n`; });
    x += `${i1}</ADDRESS.LIST>\n`;
  }
  if (m.state) {
    x += tag('LEDSTATENAME', m.state, i1);
    x += tag('COUNTRYNAME', 'India', i1);
  }
  x += tag('PINCODE', m.pincode, i1);
  x += tag('INCOMETAXNUMBER', m.pan, i1);
  if (m.gstin) {
    x += tag('GSTREGISTRATIONTYPE', 'Regular', i1);
    x += tag('PARTYGSTIN', m.gstin, i1);
  }
  x += `${indent}</LEDGER>\n`;
  return x;
};

/**
 * One voucher.
 * @param {object} v { remoteId, voucherType, action, date (YYYYMMDD), number, reference, party, narration,
 *                     lines: [{ ledger, dr?, cr? (paise), isParty?, bill?: { type, name }, bank?: {...} }] }
 */
export const voucherXml = (v, indent = '        ') => {
  const i1 = `${indent}  `;
  const i2 = `${indent}    `;
  const i3 = `${indent}      `;
  const action = v.action === 'Alter' ? 'Alter' : 'Create';
  let x = `${indent}<VOUCHER REMOTEID="${xmlEscape(v.remoteId)}" VCHTYPE="${xmlEscape(v.voucherType)}" ACTION="${action}" OBJVIEW="Accounting Voucher View">\n`;
  x += tag('DATE', v.date, i1);
  x += tag('EFFECTIVEDATE', v.date, i1);
  x += tag('VOUCHERTYPENAME', v.voucherType, i1);
  x += tag('VOUCHERNUMBER', v.number, i1);
  x += tag('REFERENCE', v.reference, i1);
  x += tag('PARTYLEDGERNAME', v.party, i1);
  x += tag('NARRATION', v.narration, i1);
  x += tag('PERSISTEDVIEW', 'Accounting Voucher View', i1);
  x += tag('ISINVOICE', 'No', i1);
  (v.lines || []).forEach((line) => {
    const debit = Number(line.dr) > 0;
    const paise = debit ? -Math.abs(line.dr) : Math.abs(line.cr || 0);
    x += `${i1}<ALLLEDGERENTRIES.LIST>\n`;
    x += tag('LEDGERNAME', line.ledger, i2);
    x += tag('ISDEEMEDPOSITIVE', yesNo(debit), i2);
    if (line.isParty) x += tag('ISPARTYLEDGER', 'Yes', i2);
    x += tag('AMOUNT', formatAmount(paise), i2);
    if (line.bill) {
      x += `${i2}<BILLALLOCATIONS.LIST>\n`;
      if (line.bill.type !== 'On Account') x += tag('NAME', line.bill.name, i3);
      x += tag('BILLTYPE', line.bill.type, i3);
      x += tag('AMOUNT', formatAmount(paise), i3);
      x += `${i2}</BILLALLOCATIONS.LIST>\n`;
    }
    if (line.bank) {
      x += `${i2}<BANKALLOCATIONS.LIST>\n`;
      x += tag('DATE', v.date, i3);
      x += tag('INSTRUMENTDATE', line.bank.instrumentDate || v.date, i3);
      x += tag('TRANSACTIONTYPE', line.bank.transactionType, i3);
      x += tag('INSTRUMENTNUMBER', line.bank.instrumentNumber, i3);
      x += tag('BANKNAME', line.bank.bankName, i3);
      x += tag('AMOUNT', formatAmount(paise), i3);
      x += `${i2}</BANKALLOCATIONS.LIST>\n`;
    }
    x += `${i1}</ALLLEDGERENTRIES.LIST>\n`;
  });
  x += `${indent}</VOUCHER>\n`;
  return x;
};

/** Debits minus credits of a voucher, in paise. Zero when it balances. */
export const voucherImbalance = (v) =>
  (v.lines || []).reduce((sum, l) => sum + (Number(l.dr) || 0) - (Number(l.cr) || 0), 0);

/**
 * The whole import file.
 * @param {'masters'|'vouchers'} part
 * @param {object[]} items  ledger masters or vouchers
 */
export const envelopeXml = (part, items) => {
  const reportName = part === 'masters' ? 'All Masters' : 'Vouchers';
  const inner = '          ';
  const body = (items || [])
    .map((item) => `        <TALLYMESSAGE xmlns:UDF="TallyUDF">\n${part === 'masters' ? ledgerXml(item, inner) : voucherXml(item, inner)}        </TALLYMESSAGE>\n`)
    .join('');
  return (
    '<ENVELOPE>\n' +
    '  <HEADER>\n' +
    '    <TALLYREQUEST>Import Data</TALLYREQUEST>\n' +
    '  </HEADER>\n' +
    '  <BODY>\n' +
    '    <IMPORTDATA>\n' +
    '      <REQUESTDESC>\n' +
    `        <REPORTNAME>${reportName}</REPORTNAME>\n` +
    '      </REQUESTDESC>\n' +
    '      <REQUESTDATA>\n' +
    body +
    '      </REQUESTDATA>\n' +
    '    </IMPORTDATA>\n' +
    '  </BODY>\n' +
    '</ENVELOPE>\n'
  );
};
