// File: services/accounting/demoNetsuite/router.js
// A practice NetSuite, built from Oracle's published REST documentation, so the
// connector can be set up, demonstrated and tested without a real account.
//
// It behaves like the real thing where the connector depends on it:
//   - OAuth 2.0 client-credentials login with a signed assertion (really verified)
//   - bearer tokens that expire
//   - SuiteQL (needs "Prefer: transient"), paged like NetSuite
//   - record create / read, including lookup by external id (eid:...)
//   - NetSuite's validation rules and error format
//   - 204 + Location on create
// It is NOT NetSuite. A green result here means our side works, not that a
// real account will accept the same data.
//
// Mounted without the app's own login: like NetSuite, it trusts only its own
// signed tokens. It can only ever be reached for accounts that have a practice
// connection.

import crypto from 'crypto';
import express from 'express';
import asyncHandler from 'express-async-handler';
import AccountingConnection from '../../../models/accountingConnectionModel.js';
import DemoNetsuiteRecord from '../../../models/demoNetsuiteRecordModel.js';
import { decrypt } from '../../../utils/encryption.js';
import { verifyClientAssertion } from '../providers/netsuite/keys.js';
import { TABLES, RECORD_TYPES } from './demoData.js';

const router = express.Router({ mergeParams: true });

const TOKEN_LIFETIME_S = 3600;
const RFC = 'https://www.w3.org/Protocols/rfc2616/rfc2616-sec10.html';

// ─── Helpers ────────────────────────────────────────────────────────────────

const nsError = (res, status, title, detail, code, path) => {
  const entry = { detail, 'o:errorCode': code };
  if (path) entry['o:errorPath'] = path;
  return res.status(status).json({ type: RFC, title, status, 'o:errorDetails': [entry] });
};

const badRequest = (res, detail, path, code = 'INVALID_CONTENT') =>
  nsError(res, 400, 'Bad Request', `Error while accessing a resource. ${detail}`, code, path);

const unauthorized = (res) => {
  res.setHeader('WWW-Authenticate', 'Bearer error="invalid_token", error_description="Invalid login attempt."');
  return nsError(res, 401, 'Unauthorized',
    'Invalid login attempt. For more details, see the Login Audit Trail in the NetSuite UI at Setup > Users/Roles > User Management > View Login Audit Trail.',
    'INVALID_LOGIN');
};

// Tokens are signed with a key derived from the server's own secret, so they
// need no storage and cannot be forged.
const tokenSecret = () =>
  crypto.createHmac('sha256', process.env.ENCRYPTION_KEY || 'demo-netsuite').update('demo-netsuite-token').digest();

const signToken = (account) => {
  const payload = Buffer.from(JSON.stringify({ a: account, e: Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_S })).toString('base64url');
  const mac = crypto.createHmac('sha256', tokenSecret()).update(payload).digest('base64url');
  return `${payload}.${mac}`;
};

const readToken = (token) => {
  const [payload, mac] = String(token || '').split('.');
  if (!payload || !mac) return null;
  const expected = crypto.createHmac('sha256', tokenSecret()).update(payload).digest('base64url');
  const a = Buffer.from(mac); const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.e > Math.floor(Date.now() / 1000) ? data : null;
  } catch {
    return null;
  }
};

const demoConnection = (account) =>
  AccountingConnection.findOne({ accountId: account, mode: 'demo', provider: 'netsuite' })
    .select('+credentials accountId publicCertificate');

const selfUrl = (req, suffix = '') => `${req.protocol}://${req.get('host')}${req.baseUrl}${suffix}`;

// Only this server calls the practice system, directly on the loopback
// address. Anything that arrived through the public web server carries a
// forwarding header and is turned away before any work is done.
router.use((req, res, next) => {
  const from = req.socket?.remoteAddress || '';
  const loopback = from === '127.0.0.1' || from === '::1' || from === '::ffff:127.0.0.1';
  if (!loopback || req.headers['x-forwarded-for'] || req.headers['x-real-ip']) {
    return nsError(res, 404, 'Not Found', 'The requested resource does not exist.', 'NOT_FOUND');
  }
  next();
});

// ─── Login ──────────────────────────────────────────────────────────────────

router.post('/services/rest/auth/oauth2/v1/token', asyncHandler(async (req, res) => {
  const { grant_type: grantType, client_assertion_type: assertionType, client_assertion: assertion } = req.body || {};
  const reject = (description) => res.status(400).json({ error: 'invalid_request', error_description: description });

  if (grantType !== 'client_credentials') return reject('grant_type must be client_credentials');
  if (assertionType !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer') return reject('unsupported client_assertion_type');

  const connection = await demoConnection(req.params.account);
  if (!connection) return res.status(401).json({ error: 'invalid_client' });

  const verified = verifyClientAssertion(assertion, connection.publicCertificate);
  if (!verified) return res.status(401).json({ error: 'invalid_client', error_description: 'signature verification failed' });

  const { header, payload } = verified;
  const now = Math.floor(Date.now() / 1000);
  const scopes = Array.isArray(payload.scope) ? payload.scope : String(payload.scope || '').split(/[\s,]+/);
  const problems = [
    header.kid !== decrypt(connection.credentials.certificateId) && 'unknown certificate id (kid)',
    payload.iss !== decrypt(connection.credentials.clientId) && 'unknown client id (iss)',
    !String(payload.aud || '').endsWith(`/${req.params.account}/services/rest/auth/oauth2/v1/token`) && 'aud must be the token endpoint',
    !(payload.exp > now) && 'assertion expired',
    !(payload.exp - payload.iat <= 3600) && 'assertion lifetime too long',
    !scopes.includes('rest_webservices') && 'scope must include rest_webservices',
  ].filter(Boolean);
  if (problems.length) return res.status(401).json({ error: 'invalid_client', error_description: problems[0] });

  res.json({ access_token: signToken(connection.accountId), expires_in: String(TOKEN_LIFETIME_S), token_type: 'Bearer' });
}));

// Everything below needs a valid token for this account.
router.use((req, res, next) => {
  const match = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
  const token = match && readToken(match[1]);
  if (!token || token.a !== req.params.account) return unauthorized(res);
  next();
});

// ─── SuiteQL ────────────────────────────────────────────────────────────────

router.post('/services/rest/query/v1/suiteql', (req, res, next) => {
  if (!/transient/i.test(req.get('prefer') || '')) {
    return nsError(res, 400, 'Bad Request', 'Invalid request. The Prefer: transient header is required.', 'INVALID_HEADER');
  }
  const q = String(req.body?.q || '');
  const table = /\bfrom\s+([a-z_]+)/i.exec(q)?.[1]?.toLowerCase();
  if (table === 'transaction' || table === 'deletedrecord') return next();
  if (!table || !TABLES[table]) {
    return nsError(res, 400, 'Bad Request',
      `Invalid search query. Detailed unprocessed description follows. Search error occurred: Record '${table || '?'}' was not found.`,
      'INVALID_PARAMETER');
  }

  const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 1000));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  if (offset % limit !== 0) {
    return nsError(res, 400, 'Bad Request', 'Invalid query parameter. Offset must be divisible by limit.', 'INVALID_PARAMETER');
  }

  // Return only the columns asked for, as strings, like SuiteQL does.
  const selected = /select\s+(.+?)\s+from/i.exec(q)?.[1].split(',').map((c) => c.trim().toLowerCase()) || [];
  const all = TABLES[table].filter((row) => row.isinactive !== 'T');
  const page = all.slice(offset, offset + limit).map((row) => {
    const out = { links: [] };
    selected.forEach((column) => { if (row[column] !== undefined) out[column] = String(row[column]); });
    return out;
  });

  res.json({
    links: [{ rel: 'self', href: selfUrl(req, req.path) }],
    count: page.length,
    hasMore: offset + limit < all.length,
    items: page,
    offset,
    totalResults: all.length,
  });
});

// Customer payments changed since a time, and payments deleted since a time.
// Times are compared as UTC here; the connector deliberately looks back more
// than a day so that it does not depend on which time zone the books use.
router.post('/services/rest/query/v1/suiteql', asyncHandler(async (req, res) => {
  const q = String(req.body?.q || '');
  const table = /\bfrom\s+([a-z_]+)/i.exec(q)[1].toLowerCase();
  const stamp = /TO_DATE\('(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})'/i.exec(q)?.[1];
  const since = stamp ? new Date(`${stamp.replace(' ', 'T')}Z`) : new Date(0);
  const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 1000));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const sqlTime = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');

  const filter = { account: req.params.account, recordType: 'customerpayment', updatedAt: { $gte: since } };
  let items;
  let total;
  if (table === 'transaction') {
    filter.deleted = { $ne: true };
    total = await DemoNetsuiteRecord.countDocuments(filter);
    const rows = await DemoNetsuiteRecord.find(filter).sort({ updatedAt: 1, internalId: 1 }).skip(offset).limit(limit).lean();
    items = rows.map((r) => ({ links: [], id: r.internalId, modified: sqlTime(r.updatedAt) }));
  } else {
    filter.deleted = true;
    total = await DemoNetsuiteRecord.countDocuments(filter);
    const rows = await DemoNetsuiteRecord.find(filter).skip(offset).limit(limit).lean();
    items = rows.map((r) => ({ links: [], recordid: r.internalId }));
  }
  res.json({ links: [], count: items.length, hasMore: offset + limit < total, items, offset, totalResults: total });
}));

// ─── Records ────────────────────────────────────────────────────────────────

const exists = (table, id) => TABLES[table].some((row) => row.id === String(id));

const findRecord = (account, recordType, idOrEid) => {
  const key = String(idOrEid);
  return key.toLowerCase().startsWith('eid:')
    ? DemoNetsuiteRecord.findOne({ account, recordType, externalId: key.slice(4) })
    : DemoNetsuiteRecord.findOne({ account, recordType, internalId: key });
};

const validators = {
  customer: async (body) => {
    if (body.isPerson) {
      if (!body.firstName) return ['Please enter value(s) for: First Name', 'firstName'];
      if (!body.lastName) return ['Please enter value(s) for: Last Name', 'lastName'];
    } else if (!body.companyName) {
      return ['Please enter value(s) for: Company Name', 'companyName'];
    }
    if (!body.subsidiary?.id) return ['Please enter value(s) for: Subsidiary', 'subsidiary'];
    if (!exists('subsidiary', body.subsidiary.id)) {
      return [`You have entered an Invalid Field Value ${body.subsidiary.id} for the following field: subsidiary`, 'subsidiary'];
    }
    if (body.phone && String(body.phone).replace(/\D/g, '').length < 7) {
      return ['Invalid phone number. Phone numbers must have at least 7 digits.', 'phone'];
    }
    return null;
  },

  invoice: async (body, account) => {
    if (!body.entity?.id) return ['Please enter value(s) for: Customer', 'entity'];
    if (!(await findRecord(account, 'customer', body.entity.id))) {
      return [`You have entered an Invalid Field Value ${body.entity.id} for the following field: entity`, 'entity'];
    }
    const lines = body.item?.items;
    if (!Array.isArray(lines) || !lines.length) return ['You must enter at least one line item for this transaction.', 'item'];
    for (let i = 0; i < lines.length; i += 1) {
      const id = lines[i]?.item?.id;
      if (!id || !exists('item', id)) {
        return [`You have entered an Invalid Field Value ${id} for the following field: item`, `item.items[${i}].item`];
      }
      if (!Number.isFinite(Number(lines[i].amount))) return ['Please enter value(s) for: Amount', `item.items[${i}].amount`];
    }
    if (body.subsidiary?.id && !exists('subsidiary', body.subsidiary.id)) {
      return [`You have entered an Invalid Field Value ${body.subsidiary.id} for the following field: subsidiary`, 'subsidiary'];
    }
    if (body.tranDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.tranDate)) {
      return [`Invalid date value (must be YYYY-MM-DD): ${body.tranDate}`, 'tranDate'];
    }
    for (const [field, table] of [['class', 'classification'], ['department', 'department'], ['location', 'location']]) {
      if (body[field]?.id && !exists(table, body[field].id)) {
        return [`You have entered an Invalid Field Value ${body[field].id} for the following field: ${field}`, field];
      }
    }
    const subtotal = lines.reduce((sum, l) => sum + Number(l.amount), 0);
    if (subtotal < 0) return ['The total can not be negative.', 'item'];
    return null;
  },

  customerpayment: async (body, account) => {
    if (!body.customer?.id) return ['Please enter value(s) for: Customer', 'customer'];
    if (!(await findRecord(account, 'customer', body.customer.id))) {
      return [`You have entered an Invalid Field Value ${body.customer.id} for the following field: customer`, 'customer'];
    }
    if (!(Number(body.payment) > 0)) return ['Please enter value(s) for: Payment Amount', 'payment'];
    if (body.undepFunds !== true) {
      const account_ = TABLES.account.find((a) => a.id === String(body.account?.id));
      if (!account_ || account_.accttype !== 'Bank') {
        return [`You have entered an Invalid Field Value ${body.account?.id} for the following field: account`, 'account'];
      }
    }
    if (body.tranDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.tranDate)) {
      return [`Invalid date value (must be YYYY-MM-DD): ${body.tranDate}`, 'tranDate'];
    }
    return null;
  },
};

const round2 = (n) => Math.round(n * 100) / 100;

/** What NetSuite would work out and store alongside what was sent. */
const derive = {
  customer: (body) => ({ entityId: body.isPerson ? `${body.firstName} ${body.lastName}` : body.companyName }),
  invoice: (body) => {
    const lines = body.item.items;
    const subtotal = round2(lines.reduce((sum, l) => sum + Number(l.amount), 0));
    // The practice tax engine: each item carries its own GST rate.
    const taxTotal = round2(lines.reduce((sum, l) => {
      const rate = TABLES.item.find((i) => i.id === String(l.item.id))?.taxRate || 0;
      return sum + (Number(l.amount) * rate) / 100;
    }, 0));
    return { subtotal, taxTotal, total: round2(subtotal + taxTotal), status: { id: 'A', refName: 'Open' } };
  },
  customerpayment: (body) => ({ total: round2(Number(body.payment)), unapplied: round2(Number(body.payment)), voided: false }),
};

/** What a customer owes: open invoices less payments that still stand. */
const balanceOf = async (account, customerId) => {
  const rows = await DemoNetsuiteRecord.find({ account, deleted: { $ne: true }, recordType: { $in: ['invoice', 'customerpayment'] } }).lean();
  return round2(rows.reduce((sum, r) => {
    if (r.recordType === 'invoice' && String(r.body.entity?.id) === String(customerId)) return sum + Number(r.body.total || 0);
    if (r.recordType === 'customerpayment' && String(r.body.customer?.id) === String(customerId) && !r.body.voided) return sum - Number(r.body.payment || 0);
    return sum;
  }, 0));
};

const nextInternalId = async (account, recordType) => {
  const last = await DemoNetsuiteRecord.find({ account, recordType }).sort({ createdAt: -1 }).limit(1).select('internalId');
  const base = { customer: 1000, invoice: 5000, customerpayment: 9000 }[recordType];
  return String(Math.max(base, Number(last[0]?.internalId) || base) + 1);
};

const typeOf = (req, res) => {
  const type = String(req.params.type || '').toLowerCase();
  if (!RECORD_TYPES.includes(type)) {
    nsError(res, 404, 'Not Found', `Record type '${req.params.type}' does not exist.`, 'NONEXISTENT_RECORD_TYPE');
    return null;
  }
  return type;
};

router.post('/services/rest/record/v1/:type', asyncHandler(async (req, res) => {
  const recordType = typeOf(req, res);
  if (!recordType) return;
  const { account } = req.params;
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  if (body.externalId !== undefined) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(body.externalId))) {
      return badRequest(res, 'Invalid external ID.', 'externalId');
    }
    if (await findRecord(account, recordType, `eid:${body.externalId}`)) {
      return badRequest(res, 'This record already exists. A record with this external ID is already in the system.', 'externalId', 'DUP_RCRD');
    }
  }

  const problem = await validators[recordType](body, account);
  if (problem) return badRequest(res, problem[0], problem[1]);

  let internalId;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    internalId = await nextInternalId(account, recordType);
    try {
      await DemoNetsuiteRecord.create({
        account, recordType, internalId,
        externalId: body.externalId !== undefined ? String(body.externalId) : null,
        body: {
          ...body,
          ...derive[recordType](body),
          ...(recordType === 'customer' ? {} : { tranId: `${recordType === 'invoice' ? 'INV' : 'PYMT'}${internalId}` }),
        },
      });
      break;
    } catch (err) {
      if (err.code !== 11000 || attempt === 4) throw err;
    }
  }

  res.setHeader('Location', selfUrl(req, `/services/rest/record/v1/${recordType}/${internalId}`));
  res.status(204).end();
}));

router.get('/services/rest/record/v1/:type/:id', asyncHandler(async (req, res) => {
  const recordType = typeOf(req, res);
  if (!recordType) return;
  const record = await findRecord(req.params.account, recordType, req.params.id);
  if (!record || record.deleted) return nsError(res, 404, 'Not Found', 'Record does not exist.', 'NONEXISTENT_ID');
  const computed = {};
  if (recordType === 'customer') computed.balance = await balanceOf(req.params.account, record.internalId);
  if (recordType === 'customerpayment' && record.body.customer?.id) {
    const customer = await findRecord(req.params.account, 'customer', record.body.customer.id);
    computed.customer = { id: String(record.body.customer.id), refName: customer?.body?.entityId || '' };
  }
  res.json({
    links: [{ rel: 'self', href: selfUrl(req, `/services/rest/record/v1/${recordType}/${record.internalId}`) }],
    id: record.internalId,
    ...record.body,
    ...computed,
  });
}));

router.use((req, res) => nsError(res, 404, 'Not Found', 'The requested resource does not exist.', 'NOT_FOUND'));

export default router;
