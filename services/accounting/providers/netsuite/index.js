// File: services/accounting/providers/netsuite/index.js
// NetSuite provider for the accounting connector.
//
// What it sends (PropVantage -> NetSuite), create-only:
//   buyers            -> customer
//   invoices          -> invoice
//   payment receipts  -> customerpayment (left unapplied, on the customer's account)
//
// It never changes or deletes a record that already exists in NetSuite. Before
// creating anything it asks NetSuite whether a record with our id already
// exists, so a retry after a dropped connection cannot create a duplicate.
//
// NOT YET PROVEN ON A REAL ACCOUNT. Built from Oracle's published documentation
// and exercised against the built-in practice system. The parts most likely to
// need adjusting on a real account are marked "VERIFY ON REAL ACCOUNT".

import { AccountingError } from '../../accountingError.js';
import { generateKeyMaterial } from './keys.js';
import {
  ACCOUNT_ID_PATTERN,
  suiteql,
  findByExternalId,
  getRecord,
  createRecord,
} from './client.js';

const INVOICE_CATEGORIES = [
  ['base_price', 'Base price of the unit'],
  ['development_charges', 'Development charges'],
  ['amenity_charges', 'Amenity charges'],
  ['parking_charges', 'Parking charges'],
  ['club_membership', 'Club membership'],
  ['maintenance_charges', 'Maintenance charges'],
  ['legal_charges', 'Legal charges'],
  ['other_charges', 'Other charges'],
  ['taxes', 'Tax lines typed in by hand'],
  ['discounts', 'Discounts'],
];

const PAYMENT_METHODS = [
  ['cash', 'Cash'],
  ['cheque', 'Cheque'],
  ['bank_transfer', 'Bank transfer (NEFT / RTGS / IMPS)'],
  ['online_payment', 'Online payment'],
  ['card_payment', 'Card'],
  ['demand_draft', 'Demand draft'],
  ['home_loan', 'Home loan disbursement'],
];

const SEGMENTS = { class: 'classes', department: 'departments', location: 'locations' };
const UNDEPOSITED = 'undeposited';
const TOTAL_TOLERANCE = 1; // rupees

const idOf = (list, id) => (id !== undefined && id !== null && list.some((x) => x.id === String(id)) ? String(id) : null);

// ─── Reference data ─────────────────────────────────────────────────────────
// VERIFY ON REAL ACCOUNT: Oracle does not publish the SuiteQL table list; these
// names are the ones in common use. Each list is fetched separately so one
// wrong name cannot break the others.

const QUERIES = {
  subsidiaries: { q: "SELECT id, name FROM subsidiary WHERE isinactive = 'F' ORDER BY name", optional: true },
  accounts: { q: "SELECT id, acctnumber, fullname, accttype FROM account WHERE isinactive = 'F' ORDER BY acctnumber" },
  items: { q: "SELECT id, itemid, displayname, itemtype FROM item WHERE isinactive = 'F' ORDER BY itemid" },
  classes: { q: "SELECT id, name FROM classification WHERE isinactive = 'F' ORDER BY name", optional: true },
  departments: { q: "SELECT id, name FROM department WHERE isinactive = 'F' ORDER BY name", optional: true },
  locations: { q: "SELECT id, name FROM location WHERE isinactive = 'F' ORDER BY name", optional: true },
};

const shape = {
  subsidiaries: (r) => ({ id: String(r.id), name: r.name }),
  accounts: (r) => ({
    id: String(r.id),
    name: [r.acctnumber, r.fullname].filter(Boolean).join(' · ') || `Account ${r.id}`,
    type: r.accttype || '',
  }),
  items: (r) => ({ id: String(r.id), name: r.displayname || r.itemid || `Item ${r.id}`, type: r.itemtype || '' }),
  classes: (r) => ({ id: String(r.id), name: r.name }),
  departments: (r) => ({ id: String(r.id), name: r.name }),
  locations: (r) => ({ id: String(r.id), name: r.name }),
};

const fetchReferenceData = async (ctx) => {
  const data = {};
  for (const [key, { q, optional }] of Object.entries(QUERIES)) {
    try {
      data[key] = (await suiteql(ctx, q)).map(shape[key]);
    } catch (err) {
      // A list this account does not have (for example subsidiaries, when the
      // account is not multi-company) is simply empty. Anything that means the
      // connection itself is unusable still stops here.
      if (!optional || err.connection || err.abortRun) throw err;
      data[key] = [];
    }
  }
  data.bankAccounts = data.accounts.filter((a) => a.type === 'Bank');
  delete data.accounts;
  return data;
};

// ─── Wizard: questions, suggestions, checks ─────────────────────────────────

const mappingSchema = ({ projects = [], referenceData = {} }) => {
  const ref = referenceData;
  const sections = [];

  if ((ref.subsidiaries || []).length) {
    sections.push({
      id: 'company',
      title: 'Your company',
      help: 'NetSuite keeps separate books for each company (subsidiary). Choose the one these sales belong to.',
      fields: [{ path: ['subsidiary'], label: 'Company (subsidiary)', type: 'select', options: ref.subsidiaries, required: true }],
    });
  }

  sections.push({
    id: 'items',
    title: 'Invoice lines',
    help: 'Every line on a NetSuite invoice needs an "item". Choose one item for everything, then, if you want, a different item for particular kinds of charge.',
    fields: [
      { path: ['items', 'default'], label: 'Item for invoice lines', type: 'select', options: ref.items || [], required: true },
      ...INVOICE_CATEGORIES.map(([key, label]) => ({
        path: ['items', key], label, type: 'select', options: ref.items || [], emptyLabel: 'Same as above', advanced: true,
      })),
    ],
  });

  sections.push({
    id: 'tax',
    title: 'GST',
    help: 'After each invoice is sent, PropVantage compares its total with NetSuite\'s and flags any difference.',
    fields: [
      {
        path: ['taxMode'], label: 'How should GST reach NetSuite?', type: 'choice', required: true,
        options: [
          { id: 'provider_calculates', name: 'NetSuite calculates GST', help: 'Choose this if NetSuite already works out GST on your invoices. PropVantage sends the charges without tax.' },
          { id: 'separate_line', name: 'Send GST as its own line', help: 'Choose this if NetSuite does not add tax by itself. PropVantage adds one line with the GST amount.' },
        ],
      },
      {
        path: ['gstItem'], label: 'Item for the GST line', type: 'select', options: ref.items || [], required: true,
        showWhen: { path: ['taxMode'], in: ['separate_line'] },
      },
    ],
  });

  const depositOptions = [{ id: UNDEPOSITED, name: 'Undeposited Funds (decide the bank later in NetSuite)' }, ...(ref.bankAccounts || [])];
  sections.push({
    id: 'deposit',
    title: 'Where receipts are deposited',
    help: 'Choose the bank account money goes into. You can set a different account for particular payment methods.',
    fields: [
      { path: ['deposit', 'default'], label: 'Deposit receipts to', type: 'select', options: depositOptions, required: true },
      ...PAYMENT_METHODS.map(([key, label]) => ({
        path: ['deposit', key], label, type: 'select', options: depositOptions, emptyLabel: 'Same as above', advanced: true,
      })),
    ],
  });

  const segmentChoices = [
    { id: 'none', name: 'Do not tag by project' },
    ...Object.entries(SEGMENTS)
      .filter(([, listKey]) => (ref[listKey] || []).length)
      .map(([id]) => ({ id, name: `Tag with a NetSuite ${id}` })),
  ];
  if (segmentChoices.length > 1 && projects.length) {
    sections.push({
      id: 'projects',
      title: 'Projects',
      help: 'If your NetSuite reports are split by project, tell PropVantage how each project is tagged.',
      fields: [
        { path: ['segmentType'], label: 'How are projects tagged in NetSuite?', type: 'choice', options: segmentChoices, required: true },
        ...projects.map((project) => ({
          path: ['projects', project.id], label: project.name, type: 'select', emptyLabel: 'Not tagged',
          optionsBy: {
            path: ['segmentType'],
            lists: Object.fromEntries(Object.entries(SEGMENTS).map(([id, listKey]) => [id, ref[listKey] || []])),
          },
          showWhen: { path: ['segmentType'], in: Object.keys(SEGMENTS) },
        })),
      ],
    });
  }
  return sections;
};

const byName = (list, pattern) => list.find((x) => pattern.test(x.name))?.id || null;

const CATEGORY_HINTS = {
  base_price: /base|flat|apartment|unit sale|property/i,
  development_charges: /development/i,
  amenity_charges: /amenit/i,
  parking_charges: /parking/i,
  club_membership: /club/i,
  maintenance_charges: /maintenance/i,
  legal_charges: /legal|documentation/i,
  discounts: /discount/i,
};

const suggestMapping = (ref, { projects = [] } = {}) => {
  const items = ref.items || [];
  const mapping = {
    subsidiary: (ref.subsidiaries || []).length === 1 ? ref.subsidiaries[0].id : null,
    taxMode: 'provider_calculates',
    gstItem: byName(items, /\bgst\b|tax/i),
    items: { default: byName(items, CATEGORY_HINTS.base_price) },
    deposit: { default: UNDEPOSITED },
    segmentType: 'none',
    projects: {},
  };
  Object.entries(CATEGORY_HINTS).forEach(([category, pattern]) => {
    const id = byName(items, pattern);
    if (id && id !== mapping.items.default) mapping.items[category] = id;
  });

  // If the project names already exist as a class / department / location, pre-match them.
  const norm = (s) => String(s || '').trim().toLowerCase();
  for (const [segment, listKey] of Object.entries(SEGMENTS)) {
    const matches = {};
    projects.forEach((p) => {
      const hit = (ref[listKey] || []).find((x) => norm(x.name) === norm(p.name));
      if (hit) matches[p.id] = hit.id;
    });
    if (Object.keys(matches).length) {
      mapping.segmentType = segment;
      mapping.projects = matches;
      break;
    }
  }
  return mapping;
};

/** Keep only known keys whose values really exist in the customer's lists. */
const cleanMapping = (raw, ref, { projects = [] } = {}) => {
  const input = raw && typeof raw === 'object' ? raw : {};
  const items = ref.items || [];
  const depositOptions = [{ id: UNDEPOSITED }, ...(ref.bankAccounts || [])];

  const mapping = {
    subsidiary: idOf(ref.subsidiaries || [], input.subsidiary),
    taxMode: ['provider_calculates', 'separate_line'].includes(input.taxMode) ? input.taxMode : null,
    gstItem: idOf(items, input.gstItem),
    items: {},
    deposit: {},
    segmentType: ['none', ...Object.keys(SEGMENTS)].includes(input.segmentType) ? input.segmentType : 'none',
    projects: {},
  };

  ['default', ...INVOICE_CATEGORIES.map(([k]) => k)].forEach((key) => {
    const id = idOf(items, input.items?.[key]);
    if (id) mapping.items[key] = id;
  });
  ['default', ...PAYMENT_METHODS.map(([k]) => k)].forEach((key) => {
    const id = idOf(depositOptions, input.deposit?.[key]);
    if (id) mapping.deposit[key] = id;
  });
  if (mapping.segmentType !== 'none') {
    const list = ref[SEGMENTS[mapping.segmentType]] || [];
    projects.forEach((p) => {
      const id = idOf(list, input.projects?.[p.id]);
      if (id) mapping.projects[p.id] = id;
    });
  }
  if (mapping.taxMode !== 'separate_line') mapping.gstItem = null;
  return mapping;
};

const validateMapping = (mapping, ref) => {
  const problems = [];
  if ((ref.subsidiaries || []).length && !mapping.subsidiary) problems.push('Choose your company (subsidiary).');
  if (!mapping.items?.default) problems.push('Choose the item to use for invoice lines.');
  if (!mapping.taxMode) problems.push('Choose how GST should reach NetSuite.');
  if (mapping.taxMode === 'separate_line' && !mapping.gstItem) problems.push('Choose the item to use for the GST line.');
  if (!mapping.deposit?.default) problems.push('Choose where receipts are deposited.');
  return problems;
};

// ─── Building records ───────────────────────────────────────────────────────

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const rupees = (n) => `₹${round2(n).toLocaleString('en-IN')}`;

/** Calendar date in India, as NetSuite expects it (YYYY-MM-DD). */
const indiaDate = (date) => new Date(date).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const clip = (text, max) => String(text || '').trim().slice(0, max);

const requireMapping = (mapping) => {
  if (!mapping?.items?.default || !mapping?.deposit?.default || !mapping?.taxMode) {
    throw new AccountingError('The books have not been matched yet. Finish "Match your books", then press Retry.');
  }
};

const segmentFields = (mapping, projectId) => {
  const type = mapping.segmentType;
  const id = type && type !== 'none' ? mapping.projects?.[String(projectId)] : null;
  return id ? { [type]: { id } } : {};
};

export const buildCustomerBody = (mapping, lead, externalId) => {
  const body = {
    externalId,
    isPerson: true,
    firstName: clip(lead.firstName, 32) || 'Buyer',
    // NetSuite requires a last name for a person.
    lastName: clip(lead.lastName, 32) || '-',
    comments: 'Created by PropVantage AI',
  };
  if (mapping.subsidiary) body.subsidiary = { id: mapping.subsidiary };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email || '')) body.email = clip(lead.email, 254);
  // NetSuite rejects phone numbers with fewer than 7 digits.
  if (String(lead.phone || '').replace(/\D/g, '').length >= 7) body.phone = clip(lead.phone, 32);
  return body;
};

/**
 * @returns {{ body: object, expectedTotal: number }}
 * Throws if the invoice's own lines, less its discount, plus GST do not add up
 * to its stated total: a record that is inconsistent in PropVantage is not
 * sent on to the books.
 */
export const buildInvoiceBody = (mapping, invoice, customerRemoteId, externalId) => {
  requireMapping(mapping);
  const summary = invoice.financialSummary || {};
  const sourceLines = (invoice.lineItems || []).filter((l) => round2(l.totalPrice) !== 0);
  if (!sourceLines.length) {
    throw new AccountingError('This invoice has no lines with an amount, so there is nothing to send.');
  }

  const lines = sourceLines.map((line) => ({
    item: { id: mapping.items[line.category] || mapping.items.default },
    description: clip(line.description, 4000),
    quantity: 1,
    rate: round2(line.totalPrice),
    amount: round2(line.totalPrice),
  }));

  const linesTotal = round2(sourceLines.reduce((sum, l) => sum + (Number(l.totalPrice) || 0), 0));
  const gst = round2(summary.totalGstAmount);
  const expectedTotal = round2(summary.totalAmount);

  // PropVantage keeps a discount in the invoice summary, not as a line (lines
  // are never negative). It is sent as one negative line on the Discounts item.
  // An invoice that already carries its discount as a line, or whose lines and
  // GST already equal its total, is sent exactly as before.
  const discountInLines = sourceLines.some((l) => l.category === 'discounts' || round2(l.totalPrice) < 0);
  const addsUpAsIs = Math.abs(linesTotal + gst - expectedTotal) <= TOTAL_TOLERANCE;
  const discount = discountInLines || addsUpAsIs ? 0 : Math.max(0, round2(summary.discountAmount));

  if (Math.abs(linesTotal - discount + gst - expectedTotal) > TOTAL_TOLERANCE) {
    throw new AccountingError(
      `This invoice does not add up in PropVantage: its lines come to ${rupees(linesTotal)}${discount > 0 ? `, less a discount of ${rupees(discount)},` : ''} and GST to ${rupees(gst)}, but its total is ${rupees(expectedTotal)}. Correct the invoice, then press Retry.`
    );
  }
  if (discount > 0) {
    lines.push({
      item: { id: mapping.items.discounts || mapping.items.default },
      description: 'Discount',
      quantity: 1,
      rate: -discount,
      amount: -discount,
    });
  }
  if (expectedTotal < 0) {
    throw new AccountingError('This invoice has a negative total. Credit notes are not sent to NetSuite yet.');
  }

  if (mapping.taxMode === 'separate_line' && gst > 0) {
    if (!mapping.gstItem) {
      throw new AccountingError('No item is chosen for the GST line. Finish "Match your books", then press Retry.');
    }
    lines.push({ item: { id: mapping.gstItem }, description: 'GST', quantity: 1, rate: gst, amount: gst });
  }

  const unit = invoice.unit?.unitNumber ? ` · Unit ${invoice.unit.unitNumber}` : '';
  const project = invoice.project?.name ? ` · ${invoice.project.name}` : '';
  const body = {
    externalId,
    entity: { id: String(customerRemoteId) },
    tranDate: indiaDate(invoice.invoiceDate || invoice.createdAt || new Date()),
    memo: clip(`PropVantage ${invoice.invoiceNumber || ''}${project}${unit}`, 999),
    item: { items: lines },
    ...segmentFields(mapping, invoice.project?._id || invoice.project),
  };
  if (invoice.dueDate) body.dueDate = indiaDate(invoice.dueDate);
  if (mapping.subsidiary) body.subsidiary = { id: mapping.subsidiary };
  return { body, expectedTotal };
};

export const buildPaymentBody = (mapping, transaction, customerRemoteId, externalId) => {
  requireMapping(mapping);
  const amount = round2(transaction.amount);
  if (!(amount > 0)) throw new AccountingError('This receipt has no amount, so there is nothing to send.');

  const deposit = mapping.deposit[transaction.paymentMethod] || mapping.deposit.default;
  const details = transaction.paymentMethodDetails || {};
  const reference = details.referenceNumber || details.transactionId || details.chequeNumber || details.ddNumber || '';
  const label = transaction.receiptNumber || transaction.transactionNumber || '';
  const project = transaction.project?.name ? ` · ${transaction.project.name}` : '';

  // VERIFY ON REAL ACCOUNT: the payment is sent with nothing applied, so it sits
  // on the customer's account for the accountant to apply against invoices.
  const body = {
    externalId,
    customer: { id: String(customerRemoteId) },
    payment: amount,
    tranDate: indiaDate(transaction.paymentDate || transaction.createdAt || new Date()),
    memo: clip(`PropVantage ${label}${project}${reference ? ` · Ref ${reference}` : ''}`, 999),
    ...segmentFields(mapping, transaction.project?._id || transaction.project),
  };
  if (deposit === UNDEPOSITED) body.undepFunds = true;
  else { body.undepFunds = false; body.account = { id: deposit }; }
  if (mapping.subsidiary) body.subsidiary = { id: mapping.subsidiary };
  return body;
};

// ─── Sending ────────────────────────────────────────────────────────────────

const pushCustomer = async (ctx, { lead, externalId }) => {
  const existing = await findByExternalId(ctx, 'customer', externalId);
  if (existing?.id) return { remoteId: String(existing.id) };
  const remoteId = await createRecord(ctx, 'customer', buildCustomerBody(ctx.mapping, lead, externalId));
  return { remoteId };
};

const totalWarning = (expected, record) => {
  const total = Number(record?.total);
  if (!Number.isFinite(total)) return null;
  return Math.abs(total - expected) > TOTAL_TOLERANCE
    ? `Totals differ: PropVantage has ${rupees(expected)}, NetSuite has ${rupees(total)}. This is usually a GST setting. Check the invoice in NetSuite.`
    : null;
};

const pushInvoice = async (ctx, { invoice, customerRemoteId, externalId }) => {
  const { body, expectedTotal } = buildInvoiceBody(ctx.mapping, invoice, customerRemoteId, externalId);

  const existing = await findByExternalId(ctx, 'invoice', externalId);
  if (existing?.id) return { remoteId: String(existing.id), warning: totalWarning(expectedTotal, existing) };

  const remoteId = await createRecord(ctx, 'invoice', body);
  let warning = null;
  try {
    warning = totalWarning(expectedTotal, await getRecord(ctx, 'invoice', remoteId));
  } catch {
    // The invoice was created. Failing to read it back must not report it as failed.
    warning = 'The invoice was sent, but its total in NetSuite could not be checked. Please check it there.';
  }
  return { remoteId, warning };
};

const pushPayment = async (ctx, { transaction, customerRemoteId, externalId }) => {
  const body = buildPaymentBody(ctx.mapping, transaction, customerRemoteId, externalId);
  const existing = await findByExternalId(ctx, 'customerpayment', externalId);
  if (existing?.id) return { remoteId: String(existing.id) };
  const remoteId = await createRecord(ctx, 'customerpayment', body);
  return { remoteId };
};

// ─── Reading back (NetSuite -> PropVantage) ────────────────────────────────
// VERIFY ON REAL ACCOUNT: the query below is the only place the reading side
// depends on SuiteQL names. Everything else is read through the same record
// API the sending side uses.

const OWN_PAYMENT_PREFIX = 'PV-PAY-';
const OWN_CUSTOMER_PREFIX = 'PV-CUST-';

const sqlTimestamp = (date) => new Date(date).toISOString().slice(0, 19).replace('T', ' ');

/**
 * Customer payments created or changed since `since`.
 * @returns {Promise<Array<{ remoteId: string, modified: string }>>}
 */
const listChangedPayments = async (ctx, since) => {
  const rows = await suiteql(
    ctx,
    `SELECT id, TO_CHAR(lastmodifieddate, 'YYYY-MM-DD HH24:MI:SS') AS modified FROM transaction WHERE type = 'CustPymt' AND lastmodifieddate >= TO_DATE('${sqlTimestamp(since)}', 'YYYY-MM-DD HH24:MI:SS') ORDER BY lastmodifieddate, id`,
    { maxRows: 20000 }
  );
  return rows.map((r) => ({ remoteId: String(r.id), modified: String(r.modified || r.lastmodifieddate || '') }));
};

/** Payments deleted since `since`. Optional: an account that cannot answer returns none. */
const listDeletedPayments = async (ctx, since) => {
  try {
    const rows = await suiteql(
      ctx,
      `SELECT recordid FROM deletedrecord WHERE recordtypeid = 'customerpayment' AND deleteddate >= TO_DATE('${sqlTimestamp(since)}', 'YYYY-MM-DD HH24:MI:SS')`,
      { maxRows: 5000 }
    );
    return rows.map((r) => String(r.recordid));
  } catch (err) {
    if (err.connection || err.abortRun) throw err;
    return [];
  }
};

const parseDate = (value) => {
  if (!value) return null;
  // A plain calendar date is a date in India, not midnight UTC.
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00+05:30`) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** One customer payment, in PropVantage's terms. Returns null if it no longer exists. */
const getPayment = async (ctx, remoteId) => {
  let record;
  try {
    record = await getRecord(ctx, 'customerpayment', remoteId);
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
  const externalId = String(record.externalId || '');
  const statusText = `${record.status?.refName || ''} ${record.status?.id || ''}`;
  return {
    remoteId: String(record.id ?? remoteId),
    number: String(record.tranId || ''),
    amount: round2(record.payment ?? record.total),
    date: parseDate(record.tranDate),
    customerId: record.customer?.id ? String(record.customer.id) : '',
    customerName: String(record.customer?.refName || ''),
    memo: String(record.memo || ''),
    voided: record.voided === true || /void/i.test(statusText),
    // Sent by PropVantage itself: never brought back in.
    isOwn: externalId.startsWith(OWN_PAYMENT_PREFIX),
  };
};

/** A customer: who they are to PropVantage (if we created them) and what they owe. */
const getCustomer = async (ctx, remoteId) => {
  let record;
  try {
    record = await getRecord(ctx, 'customer', remoteId);
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
  const externalId = String(record.externalId || '');
  const name = record.entityId || record.companyName || `${record.firstName || ''} ${record.lastName || ''}`.trim();
  const balance = Number(record.balance);
  return {
    remoteId: String(record.id ?? remoteId),
    name: String(name || ''),
    // The PropVantage buyer id, when this customer was created by PropVantage.
    ownLeadId: externalId.startsWith(OWN_CUSTOMER_PREFIX) ? externalId.slice(OWN_CUSTOMER_PREFIX.length) : null,
    balance: Number.isFinite(balance) ? round2(balance) : null,
  };
};

// ─── Connection ─────────────────────────────────────────────────────────────

const normaliseAccountId = (raw) => {
  const value = String(raw || '').trim().toUpperCase().replace(/-/g, '_');
  if (!ACCOUNT_ID_PATTERN.test(value)) {
    throw new AccountingError(
      'That does not look like a NetSuite account ID. It is the number shown under Setup > Company > Company Information, for example 1234567 or 1234567_SB1.'
    );
  }
  return value;
};

const testConnection = async (ctx) => {
  // One small query proves the login, the REST permission and the query
  // permission together. Every NetSuite account has a chart of accounts.
  const rows = await suiteql(ctx, 'SELECT id FROM account', { maxRows: 1000 });
  return {
    message: ctx.connection.mode === 'demo'
      ? 'Connected to the practice NetSuite.'
      : `Connected to NetSuite account ${ctx.connection.accountId}${rows.length ? '' : ' (no accounts were visible to this role)'}.`,
  };
};

export default {
  id: 'netsuite',
  name: 'NetSuite',
  description: 'Send buyers, invoices and payment receipts to Oracle NetSuite.',
  supportsDemo: true,
  accountIdLabel: 'NetSuite account ID',
  accountIdHelp: 'In NetSuite: Setup > Company > Company Information > Account ID. For example 1234567, or 1234567_SB1 for a sandbox.',
  credentialFields: [
    { key: 'clientId', label: 'Client ID', help: 'Shown once when the integration record is saved in NetSuite (also called Consumer Key).' },
    { key: 'certificateId', label: 'Certificate ID', help: 'Shown in NetSuite after the PropVantage certificate is uploaded.' },
  ],
  setupGuide: [
    { title: 'Switch on the features', body: 'Setup > Company > Enable Features > SuiteCloud: tick "REST Web Services" and "OAuth 2.0". On the Analytics tab, tick "SuiteAnalytics Workbook".' },
    { title: 'Create a role for PropVantage', body: 'Setup > Users/Roles > Manage Roles > New. Give it: REST Web Services (Full), Log in using OAuth 2.0 Access Tokens (Full), SuiteAnalytics Workbook (Edit), Customers (Full), Invoice (Full), Customer Payment (Full), and View on Accounts, Items, Subsidiaries, Classes, Departments and Locations. Assign the role to a user kept for integrations.' },
    { title: 'Create the integration record', body: 'Setup > Integration > Manage Integrations > New. Name it "PropVantage AI". Tick "Client Credentials (Machine to Machine) Grant" and the "REST Web Services" scope. Save, and copy the Client ID shown once on the confirmation page.' },
    { title: 'Upload the PropVantage certificate', body: 'Setup > Integration > OAuth 2.0 Client Credentials (M2M) Setup > Create New. Choose the integration user, the role and the "PropVantage AI" application, then upload the certificate file downloaded from this page. Copy the Certificate ID that appears in the list.' },
    { title: 'Paste the two IDs here', body: 'Enter the Client ID and Certificate ID below and press "Test and connect".' },
  ],
  normaliseAccountId,
  generateKeyMaterial,
  testConnection,
  fetchReferenceData,
  mappingSchema,
  suggestMapping,
  cleanMapping,
  validateMapping,
  pushCustomer,
  pushInvoice,
  pushPayment,
  supportsInbound: true,
  listChangedPayments,
  listDeletedPayments,
  getPayment,
  getCustomer,
};
