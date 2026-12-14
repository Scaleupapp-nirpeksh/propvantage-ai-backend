// File: services/bankStatement/bankStatementService.js
// "Match a bank statement": read an uploaded statement, find which buyer each
// deposit is from, and — only when a person confirms — record it as a payment
// through PropVantage's own payment service (the same one the website's
// "Record payment" uses).
//
// The rules:
//   1. Nothing is recorded without a person's confirm.
//   2. The same deposit can never be recorded twice: the receipt number is made
//      from the deposit itself (date, amount, reference, narration) and receipt
//      numbers are unique in the database. Uploading the same statement again,
//      or an overlapping one, finds the deposits already recorded.
//   3. A deposit whose reference (UTR / IMPS / cheque number) is already on a
//      payment in PropVantage is shown as "already recorded", not offered again.
//   4. The file is never kept. Of the account number only the last 4 digits are.
//   5. Recorded payments are not undone here; payments have their own rules.

import crypto from 'crypto';
import mongoose from 'mongoose';
import BankStatement from '../../models/bankStatementModel.js';
import BankStatementLine from '../../models/bankStatementLineModel.js';
import BankStatementLayout from '../../models/bankStatementLayoutModel.js';
import BankPayerLink from '../../models/bankPayerLinkModel.js';
import PaymentPlan from '../../models/paymentPlanModel.js';
import Installment from '../../models/installmentModel.js';
import PaymentTransaction from '../../models/paymentTransactionModel.js';
import Sale from '../../models/salesModel.js';
import Lead from '../../models/leadModel.js';
import Project from '../../models/projectModel.js';
import Unit from '../../models/unitModel.js';
import User from '../../models/userModel.js';
import { processPayment } from '../paymentService.js';
import { readStatementFile, StatementFileError, PDF_NOTE, MAX_FILE_BYTES } from './readFile.js';
import { analyseStatement, MAPPING_FIELDS } from './parseStatement.js';
import { bankList, bankByCode } from './banks.js';
import { referencesOf, nameSegmentsOf, payerKeyOf, maskNarration, normRef, compact } from './narration.js';
import { buildIndex, matchCredit, explainChoice, unitForms, unitTokens, rupees, prettyDay } from './match.js';
import { newTransactionNumber } from '../../utils/transactionNumber.js';

export const UNDO_NOTE = 'Recorded payments cannot be undone from here. To correct one, open it in Payments — payments have their own rules for changes and reversals.';
export const MAX_CREDITS = 5000;

const DAY_MS = 86400000;
const CLAIM_MS = 2 * 60 * 1000;
const OPEN_INSTALLMENT = ['pending', 'due', 'overdue', 'partially_paid'];
const LIVE_PAYMENT = ['pending', 'processing', 'completed', 'cleared'];
const DECIDE_STATES = ['to_review', 'failed'];

export class BankStatementError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.statusCode = status;
    this.expose = true; // the words are written for people (see errorMiddleware)
  }
}

const isId = (v) => typeof v === 'string' && mongoose.isValidObjectId(v) && /^[a-f0-9]{24}$/i.test(v);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ymd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');
const personName = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() : '');
const leadName = (l) => (l ? `${l.firstName || ''} ${l.lastName || ''}`.trim() : '');
/** null = every project (owner / unrestricted); otherwise the project ids this person may see. */
const accessSet = (access) => (access === null || access === undefined ? null : new Set(access.map(String)));
const canSee = (set, projectId) => !set || (projectId && set.has(String(projectId)));

/**
 * The key a deposit's payment carries (PaymentTransaction.sourceKey). Unique in
 * the database, so a deposit can only be recorded once. The payment's receipt
 * number is the normal one (utils/transactionNumber.js), like any payment
 * recorded by hand; payments recorded before this change carry the key as
 * their receipt number, so both are looked up.
 */
export const receiptNumberFor = (fingerprint) => `BS-${String(fingerprint).slice(0, 24).toUpperCase()}`;
const bySourceKey = (keys) => {
  const list = Array.isArray(keys) ? keys : [keys];
  return { $or: [{ sourceKey: { $in: list } }, { transactionNumber: { $in: list } }] };
};
const sourceKeyOf = (txn) => txn?.sourceKey || txn?.transactionNumber;

/** Same deposit (in any statement of this organization) → same fingerprint. */
export const fingerprintOf = (organization, tx, occurrence = 0) => crypto.createHash('sha256').update([
  String(organization), ymd(tx.valueDate), ymd(tx.date), Math.round(Number(tx.credit) * 100),
  normRef(tx.reference), compact(tx.narration), occurrence,
].join('|')).digest('hex');

// ─── Bookings that money can be matched to ──────────────────────────────────

const unitLabel = (unit) => {
  if (!unit) return '';
  const code = unit.tower?.towerCode || '';
  const num = String(unit.unitNumber || '');
  if (!code || compact(num).startsWith(compact(code))) return num;
  return `${code}-${num}`;
};

/**
 * Every booking with an active payment plan that this person may see, in the
 * shape the matcher wants.
 * @param {*} organization
 * @param {string[]|null} access
 * @param {object} [opts]
 * @param {*[]} [opts.planIds]  only these plans
 * @param {Date} [opts.paymentsFrom] / [opts.paymentsTo]  window for "already has this money" checks
 */
export async function loadBookings(organization, access, { planIds = null, paymentsFrom = null, paymentsTo = null, anyStatus = false } = {}) {
  const filter = { organization };
  if (!anyStatus) filter.status = 'active';
  if (planIds) filter._id = { $in: planIds };
  if (access) filter.project = { $in: access };
  const plans = await PaymentPlan.find(filter).select('_id sale project customer status').lean();
  if (!plans.length) return [];

  const ids = plans.map((p) => p._id);
  const paymentFilter = { organization, paymentPlan: { $in: ids }, status: { $in: LIVE_PAYMENT } };
  if (paymentsFrom && paymentsTo) paymentFilter.paymentDate = { $gte: paymentsFrom, $lte: paymentsTo };

  const [installments, sales, leads, projects, payments] = await Promise.all([
    Installment.find({ organization, paymentPlan: { $in: ids } })
      .select('paymentPlan installmentNumber description currentAmount paidAmount pendingAmount currentDueDate status')
      .sort({ currentDueDate: 1, installmentNumber: 1 }).lean(),
    Sale.find({ organization, _id: { $in: plans.map((p) => p.sale) } })
      .select('unit lead project tokenAmount status')
      .populate({ path: 'unit', select: 'unitNumber tower', populate: { path: 'tower', select: 'towerCode towerName' } })
      .lean(),
    Lead.find({ organization, _id: { $in: plans.map((p) => p.customer) } }).select('firstName lastName phone coApplicants.name').lean(),
    Project.find({ organization, _id: { $in: [...new Set(plans.map((p) => String(p.project)))] } }).select('name').lean(),
    (paymentsFrom && paymentsTo) || planIds
      ? PaymentTransaction.find(paymentFilter).select('paymentPlan amount paymentDate transactionNumber').lean()
      : [],
  ]);

  const byPlan = (rows) => rows.reduce((m, r) => { const k = String(r.paymentPlan); (m.get(k) || m.set(k, []).get(k)).push(r); return m; }, new Map());
  const instByPlan = byPlan(installments);
  const payByPlan = byPlan(payments);
  const saleById = new Map(sales.map((s) => [String(s._id), s]));
  const leadById = new Map(leads.map((l) => [String(l._id), l]));
  const projectById = new Map(projects.map((p) => [String(p._id), p]));

  const bookings = [];
  for (const plan of plans) {
    const sale = saleById.get(String(plan.sale));
    if (!sale || sale.status === 'Cancelled') continue;
    const lead = leadById.get(String(plan.customer)) || leadById.get(String(sale.lead));
    const insts = instByPlan.get(String(plan._id)) || [];
    const unit = sale.unit || null;
    bookings.push({
      saleId: String(sale._id),
      paymentPlanId: String(plan._id),
      leadId: String(plan.customer || sale.lead),
      projectId: String(plan.project),
      projectName: projectById.get(String(plan.project))?.name || '',
      buyerName: leadName(lead) || 'Buyer',
      phone: lead?.phone || '',
      coApplicants: (lead?.coApplicants || []).map((c) => c.name).filter(Boolean),
      unit: unitLabel(unit),
      unitForms: unit ? unitForms({ unitNumber: unit.unitNumber, towerCode: unit.tower?.towerCode, towerName: unit.tower?.towerName }) : new Set(),
      saleNumber: `SAL-${String(sale._id).slice(-6).toUpperCase()}`,
      tokenAmount: Number(sale.tokenAmount) || 0,
      paidSoFar: insts.reduce((s, i) => s + (Number(i.paidAmount) || 0), 0),
      installments: insts
        .filter((i) => OPEN_INSTALLMENT.includes(i.status))
        .map((i) => ({
          id: String(i._id),
          number: i.installmentNumber,
          description: i.description || '',
          pending: round2(i.pendingAmount ?? Math.max(0, (i.currentAmount || 0) - (i.paidAmount || 0))),
          dueDate: i.currentDueDate || null,
          status: i.status,
        })),
      payments: (payByPlan.get(String(plan._id)) || []).map((p) => ({
        id: String(p._id), amount: p.amount, date: p.paymentDate, transactionNumber: p.transactionNumber,
      })),
    });
  }
  return bookings;
}

// ─── Payments PropVantage already has, by reference ─────────────────────────

const REF_FIELDS = ['paymentMethodDetails.referenceNumber', 'paymentMethodDetails.transactionId', 'paymentMethodDetails.chequeNumber', 'paymentMethodDetails.gatewayTransactionId'];
const refsOfPayment = (p) => [p.paymentMethodDetails?.referenceNumber, p.paymentMethodDetails?.transactionId,
  p.paymentMethodDetails?.chequeNumber, p.paymentMethodDetails?.gatewayTransactionId].map(normRef).filter((r) => r.length >= 6);

/** Live payments whose reference is one of `refs`, keyed by the reference (any date, any project). */
export async function paymentsByReference(organization, refs, access, window = null) {
  const wanted = [...new Set(refs.map(normRef).filter((r) => r.length >= 6))];
  if (!wanted.length) return new Map();
  const variants = [...new Set(wanted.flatMap((r) => [r, r.toLowerCase()]))];
  const or = REF_FIELDS.map((f) => ({ [f]: { $in: variants } }));
  const queries = [PaymentTransaction.find({ organization, status: { $in: LIVE_PAYMENT }, $or: or })
    .select('amount paymentDate transactionNumber paymentMethodDetails customer project').populate('customer', 'firstName lastName').lean()];
  // References are typed by hand ("icicn5202 6120..."), so also look at recent payments and compare loosely.
  if (window) {
    queries.push(PaymentTransaction.find({
      organization, status: { $in: LIVE_PAYMENT }, paymentDate: { $gte: window.from, $lte: window.to },
      $or: REF_FIELDS.map((f) => ({ [f]: { $exists: true, $nin: [null, ''] } })),
    }).select('amount paymentDate transactionNumber paymentMethodDetails customer project').populate('customer', 'firstName lastName').limit(20000).lean());
  }
  const set = accessSet(access);
  const want = new Set(wanted);
  const out = new Map();
  const seen = new Set();
  for (const p of (await Promise.all(queries)).flat()) {
    if (seen.has(String(p._id))) continue;
    seen.add(String(p._id));
    for (const r of refsOfPayment(p)) {
      if (!want.has(r)) continue;
      const entry = {
        id: String(p._id), amount: p.amount, date: p.paymentDate, transactionNumber: p.transactionNumber,
        buyerName: canSee(set, p.project) ? leadName(p.customer) : '',
      };
      (out.get(r) || out.set(r, []).get(r)).push(entry);
    }
  }
  return out;
}

// ─── Turning lines into what the screens show ──────────────────────────────

const allocationJSON = (allocation) => (allocation && allocation.length
  ? allocation.map((a) => ({ installmentId: String(a.installment), installmentNumber: a.installmentNumber, description: a.description || '', amount: a.amount }))
  : null);

const matchJSON = (m, set, withConfidence = false) => {
  if (!m) return null;
  if (!canSee(set, m.project)) {
    return {
      hidden: true, saleId: null, paymentPlanId: null, leadId: null, buyerName: null, unit: null, projectName: null,
      reasons: [], warnings: [], allocation: null, outstanding: null, ...(withConfidence ? { confidence: m.confidence || 'possible' } : {}),
    };
  }
  return {
    hidden: false,
    saleId: m.sale ? String(m.sale) : null,
    paymentPlanId: m.paymentPlan ? String(m.paymentPlan) : null,
    leadId: m.lead ? String(m.lead) : null,
    buyerName: m.buyerName || '',
    unit: m.unit || '',
    projectName: m.projectName || '',
    reasons: m.reasons || [],
    warnings: m.warnings || [],
    allocation: allocationJSON(m.allocation),
    outstanding: m.outstanding ?? null,
    ...(withConfidence ? { confidence: m.confidence || 'possible' } : {}),
  };
};

export function lineJSON(line, set, names = new Map()) {
  const match = matchJSON(line.match, set);
  return {
    _id: String(line._id),
    rowNumber: line.rowNumber,
    date: line.date,
    valueDate: line.valueDate,
    amount: line.amount,
    narration: line.narration,
    reference: line.reference || '',
    state: line.state,
    confidence: line.confidence,
    message: match?.hidden ? 'Matched to a booking in a project you do not have access to.' : (line.message || ''),
    match,
    alternatives: (line.alternatives || []).filter((a) => canSee(set, a.project)).map((a) => matchJSON(a, set, true)),
    recorded: line.state === 'recorded' && line.transaction ? {
      transactionId: String(line.transaction),
      transactionNumber: line.transactionNumber,
      recordedAt: line.recordedAt,
      recordedBy: names.get(String(line.recordedBy)) || '',
    } : null,
    alreadyRecorded: line.state === 'already_recorded' && line.alreadyRecorded ? {
      transactionId: line.alreadyRecorded.transaction ? String(line.alreadyRecorded.transaction) : null,
      transactionNumber: line.alreadyRecorded.transactionNumber || '',
      paymentDate: line.alreadyRecorded.paymentDate || null,
      amount: line.alreadyRecorded.amount ?? null,
      buyerName: line.alreadyRecorded.buyerName || '',
      why: line.alreadyRecorded.why || '',
    } : null,
    note: line.note || '',
    handledBy: names.get(String(line.handledBy)) || '',
    handledAt: line.handledAt || null,
  };
}

/** Counts and ₹ totals. `set` limits the Sure bucket to what this person can record. */
export function summarize(lines, set = null) {
  const b = () => ({ count: 0, total: 0 });
  const s = {
    credits: b(), matched: b(), recorded: b(), alreadyRecorded: b(), notBuyer: b(), leftOver: b(),
    sure: b(), likely: b(), possible: b(), chosen: b(), noMatch: b(),
  };
  const add = (k, l) => { s[k].count += 1; s[k].total += Number(l.amount) || 0; };
  for (const l of lines) {
    add('credits', l);
    if (l.state === 'recorded') { add('recorded', l); add('matched', l); continue; }
    if (l.state === 'already_recorded') { add('alreadyRecorded', l); add('matched', l); continue; }
    if (l.state === 'not_buyer') { add('notBuyer', l); continue; }
    add('leftOver', l);
    if (l.state === 'failed') continue;
    if (l.confidence === 'none' || !l.match) { add('noMatch', l); continue; }
    add('matched', l);
    if (l.confidence === 'sure') { if (canSee(set, l.match.project)) add('sure', l); } else add(l.confidence, l);
  }
  for (const k of Object.keys(s)) s[k].total = round2(s[k].total);
  return s;
}

export function statementJSON(st, summary, uploaderName = '') {
  return {
    _id: String(st._id),
    fileName: st.fileName,
    bankCode: st.bankCode,
    bankName: st.bankName,
    accountLast4: st.accountLast4 || null,
    periodFrom: st.periodFrom || null,
    periodTo: st.periodTo || null,
    format: st.format,
    layout: st.layout,
    uploadedAt: st.createdAt,
    uploadedBy: { _id: st.uploadedBy?._id ? String(st.uploadedBy._id) : String(st.uploadedBy || ''), name: uploaderName || personName(st.uploadedBy) },
    projectName: st.projectName || null,
    summary: { rows: st.rows || 0, debitsSkipped: st.debitsSkipped || 0, ...(summary || st.summary || {}) },
  };
}

const userNames = async (ids) => {
  const uniq = [...new Set(ids.filter(Boolean).map(String))].filter(isId);
  if (!uniq.length) return new Map();
  const users = await User.find({ _id: { $in: uniq } }).select('firstName lastName').lean();
  return new Map(users.map((u) => [String(u._id), personName(u)]));
};

export async function refreshSummary(statementId) {
  const lines = await BankStatementLine.find({ statement: statementId }).select('amount state confidence match.project').lean();
  const summary = summarize(lines, null);
  delete summary.chosen;
  await BankStatement.updateOne({ _id: statementId }, { $set: { summary } });
  return summary;
}

// ─── Reading a statement ───────────────────────────────────────────────────

const cleanFileName = (name) => String(name || 'statement').split(/[\\/]/).pop().replace(/[^\w .()&+,-]/g, '_').slice(0, 200) || 'statement';

const layoutLabel = (bankName, headers, columns) => {
  const pick = (k) => (Number.isInteger(columns[k]) ? headers[columns[k]] : null);
  const parts = [['Date', pick('date')], ['Narration', pick('narration')], ['Money in', pick('credit') || pick('amount')]]
    .filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
  return `${bankName} — ${parts.join(', ')}`.slice(0, 200);
};

/** Which project a statement's account belongs to, if exactly one project uses an account ending in these 4 digits. */
async function projectForAccount(organization, last4) {
  if (!last4) return null;
  const projects = await Project.find({ organization }).select('name paymentConfiguration.bankAccountDetails').lean();
  const hits = projects.filter((p) => (p.paymentConfiguration?.bankAccountDetails || [])
    .some((a) => a && a.isActive !== false && String(a.accountNumber || '').replace(/\D/g, '').slice(-4) === last4));
  return hits.length === 1 ? { id: String(hits[0]._id), name: hits[0].name } : null;
}

/**
 * Upload: read, match and store a statement (nothing is recorded).
 * @returns {Promise<object>} { needsMapping, alreadyUploaded, statement } or the "which column is which" question
 */
export async function uploadStatement({ organization, user, file, bankCode, mapping: mappingRaw, remember = true, access = null }) {
  if (!file || !file.buffer) throw new BankStatementError('Choose the bank statement file to upload.');
  const fileName = cleanFileName(file.originalname);
  if (bankCode && !bankByCode(bankCode)) throw new BankStatementError('Choose a bank from the list.');

  let mapping = null;
  if (mappingRaw) {
    try { mapping = typeof mappingRaw === 'string' ? JSON.parse(mappingRaw) : mappingRaw; } catch { mapping = null; }
    if (!mapping || typeof mapping !== 'object') throw new BankStatementError('Choose which column is which again.');
  }

  let read;
  try {
    read = await readStatementFile(file.buffer, fileName);
  } catch (err) {
    if (err instanceof StatementFileError) throw new BankStatementError(err.message, err.status);
    throw err;
  }

  const fileHash = crypto.createHash('sha256').update(String(organization)).update(':').update(file.buffer).digest('hex');
  const earlier = await BankStatement.findOne({ organization, fileHash }).populate('uploadedBy', 'firstName lastName');
  if (earlier) {
    const lines = await BankStatementLine.find({ statement: earlier._id }).select('amount state confidence match.project').lean();
    return { needsMapping: false, alreadyUploaded: true, statement: statementJSON(earlier, summarize(lines, accessSet(access))) };
  }

  const savedLayouts = await BankStatementLayout.find({ organization }).lean();
  const analysis = analyseStatement(read.sheets, { bankCode, fileName, mapping, savedLayouts });
  if (analysis.error) throw new BankStatementError(analysis.error);
  if (analysis.needsMapping) {
    const { needsMapping, message, bankCode: guessed, headerRow, headers, sampleRows, suggested } = analysis;
    return { needsMapping, message, fileName, bankCode: guessed, headerRow, headers, sampleRows, suggested, fields: MAPPING_FIELDS };
  }

  const credits = analysis.transactions.filter((t) => t.credit > 0);
  const debits = analysis.transactions.length - credits.length;
  if (!credits.length) {
    throw new BankStatementError(`We read ${analysis.transactions.length} line${analysis.transactions.length === 1 ? '' : 's'} in this statement, but none of them is money coming in.`);
  }
  if (credits.length > MAX_CREDITS) {
    throw new BankStatementError('This statement has too many deposits to check at once. Upload one month or one quarter at a time.');
  }

  if (mapping && remember !== false && String(remember) !== 'false') {
    const code = bankCode || analysis.bank.code;
    await BankStatementLayout.findOneAndUpdate(
      { organization, bankCode: code, signature: analysis.signature },
      {
        $set: {
          headers: analysis.headers.slice(0, 60).map((h) => String(h).slice(0, 120)),
          columns: analysis.columns,
          label: layoutLabel(bankByCode(code)?.name || 'Another bank', analysis.headers, analysis.columns),
          updatedBy: user._id,
        },
        $setOnInsert: { createdBy: user._id },
      },
      { upsert: true }
    );
  }

  // Each deposit, read once.
  const seenBase = new Map();
  const prepared = credits.map((t) => {
    const base = fingerprintOf(organization, t, 0);
    const occurrence = seenBase.get(base) || 0;
    seenBase.set(base, occurrence + 1);
    const { references, primary, cheques } = referencesOf(t.narration, t.reference);
    const { segments, payerName } = nameSegmentsOf(t.narration);
    return {
      tx: t,
      fingerprint: occurrence ? fingerprintOf(organization, t, occurrence) : base,
      credit: {
        amount: t.credit, date: t.date, valueDate: t.valueDate, narration: t.narration,
        references, cheques, segments, payerName, payerKey: payerKeyOf(payerName), unitTokens: unitTokens(t.narration),
      },
      reference: primary || '',
    };
  });

  const from = new Date(analysis.periodFrom.getTime() - 5 * DAY_MS);
  const to = new Date(analysis.periodTo.getTime() + 5 * DAY_MS);
  const fingerprints = prepared.map((p) => p.fingerprint);
  const [project, bookings, byRef, earlierLines, ownReceipts, links] = await Promise.all([
    projectForAccount(organization, analysis.accountLast4),
    loadBookings(organization, access, { paymentsFrom: from, paymentsTo: to }),
    paymentsByReference(organization, prepared.flatMap((p) => p.credit.references), access, { from: new Date(from.getTime() - 55 * DAY_MS), to }),
    BankStatementLine.find({ organization, fingerprint: { $in: fingerprints }, state: { $in: ['recorded', 'not_buyer'] } })
      .select('fingerprint state note handledBy createdAt').lean(),
    PaymentTransaction.find(bySourceKey(fingerprints.map(receiptNumberFor)))
      .select('transactionNumber sourceKey amount paymentDate customer project').populate('customer', 'firstName lastName').lean(),
    BankPayerLink.find({ organization, payerKey: { $in: prepared.map((p) => p.credit.payerKey).filter(Boolean) } }).select('payerKey lead').lean(),
  ]);

  const set = accessSet(access);
  const receiptByNumber = new Map(ownReceipts.map((r) => [sourceKeyOf(r), r]));
  const setAsideBefore = new Map(earlierLines.filter((l) => l.state === 'not_buyer').map((l) => [l.fingerprint, l]));
  const index = buildIndex(bookings);
  const ctx = {
    paymentsByRef: byRef,
    claimed: new Set(ownReceipts.map((r) => String(r._id))),
    taken: new Map(),
    learned: new Map(links.map((l) => [l.payerKey, String(l.lead)])),
    statementProjectId: project?.id || null,
    statementProjectName: project?.name || null,
  };

  const statement = new BankStatement({
    organization,
    uploadedBy: user._id,
    fileName,
    fileHash,
    fileSize: file.buffer.length,
    format: read.format,
    bankCode: analysis.bank.code,
    bankName: analysis.bank.name,
    accountLast4: analysis.accountLast4,
    layout: analysis.layoutName,
    project: project?.id || null,
    projectName: project?.name || null,
    periodFrom: analysis.periodFrom,
    periodTo: analysis.periodTo,
    rows: analysis.transactions.length,
    debitsSkipped: debits,
  });

  const docs = prepared.map((p) => {
    const keep = [...p.credit.references, p.reference];
    const doc = {
      organization,
      statement: statement._id,
      rowNumber: p.tx.rowNumber,
      date: p.tx.date,
      valueDate: p.tx.valueDate,
      amount: p.tx.credit,
      narration: maskNarration(p.tx.narration, keep),
      reference: p.reference.slice(0, 64),
      references: p.credit.references,
      cheques: p.credit.cheques,
      payerName: p.credit.payerName,
      payerKey: p.credit.payerKey,
      fingerprint: p.fingerprint,
    };

    // Recorded from an earlier statement.
    const own = receiptByNumber.get(receiptNumberFor(p.fingerprint));
    if (own) {
      const who = canSee(set, own.project) ? leadName(own.customer) : '';
      return {
        ...doc,
        state: 'already_recorded',
        confidence: 'none',
        alreadyRecorded: {
          transaction: own._id, transactionNumber: own.transactionNumber, paymentDate: own.paymentDate, amount: own.amount,
          buyerName: who, why: 'Recorded from an earlier upload of this statement',
        },
        message: `Already recorded: ${rupees(own.amount)}${who ? ` from ${who}` : ''} on ${prettyDay(own.paymentDate)} (receipt ${own.transactionNumber}).`,
      };
    }
    // A person already said this is not a buyer's money.
    const aside = setAsideBefore.get(p.fingerprint);
    if (aside) {
      return {
        ...doc, state: 'not_buyer', confidence: 'none', note: aside.note || '', handledBy: aside.handledBy || null, handledAt: new Date(),
        message: `Marked as not a buyer payment when this deposit was in a statement uploaded on ${prettyDay(aside.createdAt)}.`,
      };
    }

    const result = matchCredit(p.credit, bookings, index, ctx);
    const toMatch = (m, confidence) => (m ? {
      sale: m.saleId, paymentPlan: m.paymentPlanId, lead: m.leadId, project: m.projectId,
      buyerName: m.buyerName, unit: m.unit, projectName: m.projectName, score: m.score, confidence,
      reasons: m.reasons, warnings: m.warnings, outstanding: m.outstanding,
      allocation: m.allocation ? m.allocation.map((a) => ({ installment: a.installment, installmentNumber: a.installmentNumber, description: a.description, amount: a.amount })) : undefined,
    } : null);
    return {
      ...doc,
      state: result.state,
      confidence: result.confidence,
      message: result.message,
      match: toMatch(result.match, result.confidence),
      alternatives: (result.alternatives || []).map((a) => toMatch(a, a.confidence)),
      alreadyRecorded: result.alreadyRecorded || undefined,
    };
  });

  await statement.save();
  try {
    await BankStatementLine.insertMany(docs, { ordered: true });
  } catch (err) {
    await BankStatementLine.deleteMany({ statement: statement._id });
    await BankStatement.deleteOne({ _id: statement._id });
    throw err;
  }
  const summary = await refreshSummary(statement._id);
  const uploaderName = personName(user);
  return {
    needsMapping: false,
    alreadyUploaded: false,
    statement: statementJSON(statement, { ...summary, sure: summarize(docs, set).sure }, uploaderName),
  };
}

// ─── Looking at statements ─────────────────────────────────────────────────

export async function listStatements({ organization, page = 1, limit = 20 }) {
  const p = Math.max(1, parseInt(page, 10) || 1);
  const l = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const [rows, total] = await Promise.all([
    BankStatement.find({ organization }).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).populate('uploadedBy', 'firstName lastName').lean(),
    BankStatement.countDocuments({ organization }),
  ]);
  return { statements: rows.map((s) => statementJSON(s, null)), page: p, pages: Math.max(1, Math.ceil(total / l)), total, undoNote: UNDO_NOTE };
}

const SHOW = {
  all: () => true,
  to_review: (l) => DECIDE_STATES.includes(l.state),
  sure: (l) => l.state === 'to_review' && l.confidence === 'sure',
  recorded: (l) => ['recorded', 'already_recorded'].includes(l.state),
  left_over: (l) => l.state === 'failed' || (l.state === 'to_review' && (l.confidence === 'none' || !l.match)),
};

const findStatement = async (organization, id) => {
  if (!isId(String(id))) throw new BankStatementError('That statement was not found.', 404);
  const st = await BankStatement.findOne({ _id: id, organization }).populate('uploadedBy', 'firstName lastName');
  if (!st) throw new BankStatementError('That statement was not found.', 404);
  return st;
};

export async function getStatement({ organization, id, show = 'all', access = null }) {
  const st = await findStatement(organization, id);
  const lines = await BankStatementLine.find({ statement: st._id, organization }).sort({ rowNumber: 1 }).lean();
  const set = accessSet(access);
  const names = await userNames(lines.flatMap((l) => [l.recordedBy, l.handledBy]));
  const filter = SHOW[show] || SHOW.all;
  return {
    statement: statementJSON(st, summarize(lines, set)),
    lines: lines.filter(filter).map((l) => lineJSON(l, set, names)),
    undoNote: UNDO_NOTE,
  };
}

const lineAnswer = async (statementId, lineId, organization, access) => {
  const [st, lines] = await Promise.all([
    findStatement(organization, statementId),
    BankStatementLine.find({ statement: statementId, organization }).lean(),
  ]);
  const set = accessSet(access);
  const line = lines.find((l) => String(l._id) === String(lineId));
  const names = await userNames([line?.recordedBy, line?.handledBy]);
  return { line: line ? lineJSON(line, set, names) : null, statement: statementJSON(st, summarize(lines, set)) };
};

// ─── A person's decisions ──────────────────────────────────────────────────

const findLine = async (organization, statementId, lineId) => {
  if (!isId(String(lineId)) || !isId(String(statementId))) throw new BankStatementError('That line was not found.', 404);
  const line = await BankStatementLine.findOne({ _id: lineId, statement: statementId, organization });
  if (!line) throw new BankStatementError('That line was not found.', 404);
  return line;
};

/** A booking chosen by a person: checked, and explained against the line. */
async function chosenBooking({ organization, access, statement, line, saleId, paymentPlanId }) {
  let plan;
  if (paymentPlanId) {
    if (!isId(String(paymentPlanId))) throw new BankStatementError('That booking was not found.', 404);
    plan = await PaymentPlan.findOne({ _id: paymentPlanId, organization }).select('_id project status customer sale');
  } else if (saleId) {
    if (!isId(String(saleId))) throw new BankStatementError('That booking was not found.', 404);
    plan = await PaymentPlan.findOne({ sale: saleId, organization, status: { $ne: 'cancelled' } }).select('_id project status customer sale');
    if (!plan) throw new BankStatementError('This booking has no payment plan yet. Create its payment plan first, then come back.', 404);
  } else {
    throw new BankStatementError('Choose the booking this deposit is for.');
  }
  if (!plan) throw new BankStatementError('That booking was not found.', 404);
  if (plan.status === 'cancelled') throw new BankStatementError("This booking's payment plan is cancelled. Choose another booking.");
  if (access && !access.map(String).includes(String(plan.project))) {
    throw new BankStatementError('You do not have access to this project.', 403);
  }
  const [booking] = await loadBookings(organization, null, { planIds: [plan._id], anyStatus: true });
  if (!booking) throw new BankStatementError('This booking is cancelled. Choose another booking.');
  const credit = {
    amount: line.amount, date: line.date, valueDate: line.valueDate, narration: line.narration,
    references: line.references, cheques: line.cheques, payerName: line.payerName, payerKey: line.payerKey,
    segments: nameSegmentsOf(line.narration).segments,
  };
  const links = line.payerKey ? await BankPayerLink.find({ organization, payerKey: line.payerKey }).select('payerKey lead').lean() : [];
  const m = explainChoice(credit, booking, {
    learned: new Map(links.map((l) => [l.payerKey, String(l.lead)])),
    statementProjectId: statement.project ? String(statement.project) : null,
    statementProjectName: statement.projectName,
  });
  return {
    plan,
    match: {
      sale: m.saleId, paymentPlan: m.paymentPlanId, lead: m.leadId, project: m.projectId, buyerName: m.buyerName,
      unit: m.unit, projectName: m.projectName, score: m.score, confidence: 'chosen', reasons: m.reasons, warnings: m.warnings,
      outstanding: m.outstanding,
      allocation: m.allocation ? m.allocation.map((a) => ({ installment: a.installment, installmentNumber: a.installmentNumber, description: a.description, amount: a.amount })) : undefined,
    },
  };
}

export async function changeMatch({ organization, statementId, lineId, user, access, saleId, paymentPlanId }) {
  const statement = await findStatement(organization, statementId);
  const line = await findLine(organization, statementId, lineId);
  if (!DECIDE_STATES.includes(line.state)) {
    throw new BankStatementError(line.state === 'not_buyer'
      ? 'This was marked as not a buyer payment. Put it back first.'
      : 'This deposit is already recorded.', 409);
  }
  const { match } = await chosenBooking({ organization, access, statement, line, saleId, paymentPlanId });
  const updated = await BankStatementLine.findOneAndUpdate(
    { _id: line._id, state: { $in: DECIDE_STATES } },
    { $set: { match, confidence: 'chosen', state: 'to_review', message: `Chosen by ${personName(user) || 'a person'}: ${match.buyerName} (${match.unit || 'booking'}).` } },
    { new: true }
  );
  if (!updated) throw new BankStatementError('This deposit was just recorded by someone else.', 409);
  await refreshSummary(statement._id);
  return lineAnswer(statementId, lineId, organization, access);
}

export async function markNotBuyer({ organization, statementId, lineId, user, access, note }) {
  const statement = await findStatement(organization, statementId);
  const line = await findLine(organization, statementId, lineId);
  if (!DECIDE_STATES.includes(line.state)) {
    throw new BankStatementError(line.state === 'not_buyer' ? 'This is already marked as not a buyer payment.' : 'This deposit is already recorded.', 409);
  }
  const updated = await BankStatementLine.findOneAndUpdate(
    { _id: line._id, state: { $in: DECIDE_STATES }, $or: [{ claimUntil: null }, { claimUntil: { $lt: new Date() } }] },
    { $set: {
      state: 'not_buyer', note: String(note || '').trim().slice(0, 300), handledBy: user._id, handledAt: new Date(),
      message: `Marked as not a buyer payment by ${personName(user) || 'a person'}.`,
    } },
    { new: true }
  );
  if (!updated) throw new BankStatementError('Someone is recording this deposit right now. Look again in a moment.', 409);
  await refreshSummary(statement._id);
  return lineAnswer(statementId, lineId, organization, access);
}

export async function reopenLine({ organization, statementId, lineId, access }) {
  const statement = await findStatement(organization, statementId);
  const line = await findLine(organization, statementId, lineId);
  if (!['not_buyer', 'failed'].includes(line.state)) throw new BankStatementError('Only a deposit set aside or one that could not be recorded can be put back.', 409);
  const message = line.match?.reasons?.length
    ? `${line.match.reasons.slice(0, 2).map((r, i) => (i ? r[0].toLowerCase() + r.slice(1) : r)).join('; ')}.`
    : 'No buyer found. Choose one with Change, or mark it as not a buyer payment.';
  await BankStatementLine.updateOne(
    { _id: line._id, state: { $in: ['not_buyer', 'failed'] } },
    { $set: { state: 'to_review', message, note: '', handledBy: null, handledAt: null, claimUntil: null } }
  );
  await refreshSummary(statement._id);
  return lineAnswer(statementId, lineId, organization, access);
}

// ─── Recording ─────────────────────────────────────────────────────────────

/** A person's split, checked against the booking's instalments. */
async function checkedSplit(split, plan, amount) {
  const entries = Object.entries(split).map(([id, v]) => [id, round2(v)]).filter(([, v]) => v > 0);
  if (!entries.length) return undefined;
  if (entries.some(([id]) => !isId(id))) throw new BankStatementError('One of the chosen instalments is not part of this booking.');
  const insts = await Installment.find({ _id: { $in: entries.map(([id]) => id) }, paymentPlan: plan._id }).select('installmentNumber pendingAmount status');
  if (insts.length !== entries.length) throw new BankStatementError('One of the chosen instalments is not part of this booking.');
  const byId = new Map(insts.map((i) => [String(i._id), i]));
  for (const [id, v] of entries) {
    const inst = byId.get(id);
    if (!OPEN_INSTALLMENT.includes(inst.status)) throw new BankStatementError(`Instalment ${inst.installmentNumber} is already paid or waived.`);
    if (v > (inst.pendingAmount || 0) + 1) throw new BankStatementError(`Instalment ${inst.installmentNumber} has only ${rupees(inst.pendingAmount)} left to pay.`);
  }
  if (entries.reduce((s, [, v]) => s + v, 0) > amount + 0.5) throw new BankStatementError('The split adds up to more than the deposit.');
  return entries.map(([id, v]) => ({ installment: id, allocatedAmount: v, allocationType: 'principal' }));
}

/** The suggested split, if those instalments still need that much; otherwise PropVantage's usual oldest-first rule. */
async function suggestedSplit(allocation, plan) {
  if (!allocation?.length) return undefined;
  const insts = await Installment.find({ _id: { $in: allocation.map((a) => a.installment) }, paymentPlan: plan._id }).select('pendingAmount status');
  const byId = new Map(insts.map((i) => [String(i._id), i]));
  const ok = allocation.every((a) => {
    const inst = byId.get(String(a.installment));
    return inst && OPEN_INSTALLMENT.includes(inst.status) && (inst.pendingAmount || 0) + 1 >= a.amount;
  });
  return ok ? allocation.map((a) => ({ installment: String(a.installment), allocatedAmount: a.amount, allocationType: 'principal' })) : undefined;
}

/** A payment recorded by hand since the upload, with the same reference. */
async function recordedSince(organization, line) {
  const refs = [...(line.references || []), line.reference].filter(Boolean);
  const byRef = await paymentsByReference(organization, refs, null, {
    from: new Date(new Date(line.valueDate || line.date).getTime() - 60 * DAY_MS),
    to: new Date(Date.now() + DAY_MS),
  });
  for (const r of refs.map(normRef)) {
    const hit = (byRef.get(r) || []).find((p) => !/^\d{6}$/.test(r) || Math.abs(p.amount - line.amount) <= 1);
    if (hit) return { hit, ref: r };
  }
  return null;
}

/**
 * Record one deposit as a payment. Needs a person's confirm (this call is it).
 * @param {object} args
 * @param {object} [args.body]  { paymentPlanId?, saleId?, allocation?: 'oldest' | { [installmentId]: amount } }
 * @returns {Promise<{ line, statement, outcome }>}
 */
export async function confirmLine({ organization, statementId, lineId, user, access = null, body = {} }) {
  const statement = await findStatement(organization, statementId);
  if (!isId(String(lineId))) throw new BankStatementError('That line was not found.', 404);

  const line = await BankStatementLine.findOneAndUpdate(
    { _id: lineId, statement: statement._id, organization, state: { $in: DECIDE_STATES }, $or: [{ claimUntil: null }, { claimUntil: { $lt: new Date() } }] },
    { $set: { claimUntil: new Date(Date.now() + CLAIM_MS) } },
    { new: true }
  );
  if (!line) {
    const current = await BankStatementLine.findOne({ _id: lineId, statement: statement._id, organization }).select('state');
    if (!current) throw new BankStatementError('That line was not found.', 404);
    if (['recorded', 'already_recorded'].includes(current.state)) throw new BankStatementError('This deposit is already recorded.', 409);
    if (current.state === 'not_buyer') throw new BankStatementError('This was marked as not a buyer payment. Put it back first.', 409);
    throw new BankStatementError('Someone is recording this deposit right now. Look again in a moment.', 409);
  }
  const release = (set) => BankStatementLine.findOneAndUpdate({ _id: line._id }, { $set: { claimUntil: null, ...set } }, { new: true });
  const receiptNumber = receiptNumberFor(line.fingerprint);

  try {
    // Which booking
    let plan;
    let match = line.match;
    const choseOther = (body.paymentPlanId || body.saleId)
      && !(line.match && ((body.paymentPlanId && String(body.paymentPlanId) === String(line.match.paymentPlan))
        || (body.saleId && String(body.saleId) === String(line.match.sale))));
    if (choseOther) {
      const chosen = await chosenBooking({ organization, access, statement, line, saleId: body.saleId, paymentPlanId: body.paymentPlanId });
      plan = await PaymentPlan.findById(chosen.plan._id);
      match = chosen.match;
    } else {
      if (!line.match?.paymentPlan) throw new BankStatementError('Choose the booking this deposit is for.');
      if (access && !access.map(String).includes(String(line.match.project))) throw new BankStatementError('You do not have access to this project.', 403);
      plan = await PaymentPlan.findOne({ _id: line.match.paymentPlan, organization });
      if (!plan) throw new BankStatementError('That booking was not found. Choose it again with Change.', 404);
      if (plan.status === 'cancelled') throw new BankStatementError("This booking's payment plan is cancelled. Choose another booking.");
      if (access && !access.map(String).includes(String(plan.project))) throw new BankStatementError('You do not have access to this project.', 403);
    }

    // Where the money goes
    let allocations;
    if (body.allocation === 'oldest') allocations = undefined;
    else if (body.allocation && typeof body.allocation === 'object' && !Array.isArray(body.allocation)) allocations = await checkedSplit(body.allocation, plan, line.amount);
    else if (body.allocation !== undefined && body.allocation !== null) throw new BankStatementError('Choose how to split this payment again.');
    else allocations = await suggestedSplit(match?.allocation, plan);

    // Already there? (recorded from this deposit before, or typed in by hand since the upload)
    let transaction = await PaymentTransaction.findOne(bySourceKey(receiptNumber));
    if (!transaction) {
      const since = await recordedSince(organization, line);
      if (since) {
        const p = since.hit;
        const updated = await release({
          state: 'already_recorded',
          confidence: 'none',
          alreadyRecorded: { transaction: p.id, transactionNumber: p.transactionNumber, paymentDate: p.date, amount: p.amount, buyerName: p.buyerName, why: `Same reference ${since.ref}, recorded since this statement was uploaded` },
          message: `Already recorded: ${rupees(p.amount)}${p.buyerName ? ` from ${p.buyerName}` : ''} on ${prettyDay(p.date)} (receipt ${p.transactionNumber}).`,
        });
        await refreshSummary(statement._id);
        return { ...(await lineAnswer(statement._id, updated._id, organization, access)), outcome: 'already_recorded' };
      }

      // PropVantage's own payment recording — the same service as the website's "Record payment".
      const result = await processPayment({
        organization,
        project: plan.project,
        paymentPlan: plan._id,
        customer: plan.customer,
        amount: line.amount,
        transactionNumber: newTransactionNumber(),
        sourceKey: receiptNumber,
        paymentDate: line.valueDate || line.date,
        paymentMethod: 'bank_transfer',
        paymentMethodDetails: line.reference ? { referenceNumber: line.reference } : undefined,
        notes: `From bank statement ${statement.fileName}`.slice(0, 500),
        status: 'completed',
      }, allocations, user._id);
      transaction = result.transaction;
    }

    const updated = await release({
      state: 'recorded',
      transaction: transaction._id,
      transactionNumber: transaction.transactionNumber,
      recordedBy: user._id,
      recordedAt: new Date(),
      message: `Recorded on ${prettyDay(new Date())} by ${personName(user) || 'a person'}.`,
      ...(choseOther ? { match, confidence: 'chosen' } : {}),
    });

    // The same deposit sitting in another uploaded statement is now recorded too.
    await BankStatementLine.updateMany(
      { organization, fingerprint: line.fingerprint, _id: { $ne: line._id }, state: { $in: DECIDE_STATES } },
      { $set: {
        state: 'already_recorded', confidence: 'none',
        alreadyRecorded: { transaction: transaction._id, transactionNumber: transaction.transactionNumber, paymentDate: transaction.paymentDate, amount: transaction.amount, buyerName: match?.buyerName || '', why: 'Recorded from another upload of this statement' },
        message: `Already recorded from another upload of this statement (receipt ${transaction.transactionNumber}).`,
      } }
    );
    // Remember who this payer is, for the next statement.
    if (line.payerKey) {
      await BankPayerLink.updateOne(
        { organization, payerKey: line.payerKey },
        { $set: { lead: plan.customer, linkedBy: user._id } },
        { upsert: true }
      ).catch(() => {});
    }
    await refreshSummary(statement._id);
    return { ...(await lineAnswer(statement._id, updated._id, organization, access)), outcome: 'recorded' };
  } catch (raw) {
    // Two confirms at once: the database refused the second receipt. The first one won.
    if (/E11000|duplicate key/i.test(raw?.message || '')) {
      const transaction = await PaymentTransaction.findOne(bySourceKey(receiptNumber));
      if (transaction) {
        await release({ state: 'recorded', transaction: transaction._id, transactionNumber: transaction.transactionNumber, recordedBy: transaction.recordedBy, recordedAt: transaction.createdAt || new Date(), message: 'Recorded.' });
        await refreshSummary(statement._id);
        return { ...(await lineAnswer(statement._id, line._id, organization, access)), outcome: 'recorded' };
      }
    }
    if (raw instanceof BankStatementError) {
      await release({});
      throw raw;
    }
    const why = String(raw?.message || raw).replace(/^Failed to process payment:\s*/i, '').slice(0, 300);
    await release({ state: 'failed', message: `Could not record: ${why}` });
    await refreshSummary(statement._id);
    throw new BankStatementError(`This payment could not be recorded: ${why}`, 400);
  }
}

/**
 * "Confirm all Sure ones". `count` and `total` are what the person was shown;
 * if the list has changed since, nothing is recorded.
 */
export async function confirmAllSure({ organization, statementId, user, access = null, count, total }) {
  const statement = await findStatement(organization, statementId);
  const set = accessSet(access);
  const lines = await BankStatementLine.find({ statement: statement._id, organization, state: 'to_review', confidence: 'sure' })
    .sort({ rowNumber: 1 }).select('_id amount match.project').lean();
  const sure = lines.filter((l) => canSee(set, l.match?.project));
  const sum = round2(sure.reduce((s, l) => s + l.amount, 0));
  if (!Number.isFinite(Number(count)) || !Number.isFinite(Number(total))) throw new BankStatementError('Say how many payments you are confirming.');
  if (Number(count) !== sure.length || Math.abs(Number(total) - sum) > 0.5) {
    throw new BankStatementError('The list changed since you looked. Please check it again.', 409);
  }
  if (!sure.length) throw new BankStatementError('There are no Sure ones left to record.');

  let recorded = 0;
  const failed = [];
  const skipped = [];
  for (const l of sure) {
    try {
      const r = await confirmLine({ organization, statementId: statement._id, lineId: String(l._id), user, access, body: {} });
      if (r.outcome === 'recorded') recorded += 1;
      else skipped.push({ lineId: String(l._id), message: r.line?.message || 'Already recorded.' });
    } catch (err) {
      failed.push({ lineId: String(l._id), message: err.message });
    }
  }
  const answer = await getStatement({ organization, id: statement._id, show: 'all', access });
  return { recorded, failed, alreadyRecorded: skipped, statement: answer.statement, lines: answer.lines };
}

// ─── Finding a booking by hand ─────────────────────────────────────────────

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function searchBookings({ organization, access = null, q }) {
  const text = String(q || '').trim().slice(0, 60);
  if (text.length < 2) throw new BankStatementError('Type at least 2 letters of the buyer’s name or the unit number.');
  const words = text.split(/\s+/).filter(Boolean);
  const re = new RegExp(escapeRe(text), 'i');
  const digits = text.replace(/\D/g, '');
  const leadOr = [{ firstName: re }, { lastName: re }, { 'coApplicants.name': re }];
  if (words.length >= 2) leadOr.push({ firstName: new RegExp(`^${escapeRe(words[0])}`, 'i'), lastName: new RegExp(escapeRe(words[words.length - 1]), 'i') });
  if (digits.length >= 4) leadOr.push({ phone: new RegExp(escapeRe(digits)) });
  const projectFilter = access ? { project: { $in: access } } : {};
  const [leads, units] = await Promise.all([
    Lead.find({ organization, $or: leadOr }).select('_id').limit(300).lean(),
    Unit.find({ organization, ...projectFilter, unitNumber: new RegExp(escapeRe(text.replace(/^[A-Za-z]+[-\s]/, '')), 'i') }).select('_id').limit(300).lean(),
  ]);
  if (!leads.length && !units.length) return { bookings: [] };
  const sales = await Sale.find({
    organization, ...projectFilter, status: { $ne: 'Cancelled' },
    $or: [{ lead: { $in: leads.map((l) => l._id) } }, { unit: { $in: units.map((u) => u._id) } }],
  }).select('_id').limit(200).lean();
  const plans = await PaymentPlan.find({ organization, sale: { $in: sales.map((s) => s._id) }, status: { $ne: 'cancelled' }, ...projectFilter }).select('_id').limit(60).lean();
  const bookings = await loadBookings(organization, access, { planIds: plans.map((p) => p._id), anyStatus: true });
  const needle = compact(text);
  bookings.sort((a, b) => Number(compact(b.unit).includes(needle)) - Number(compact(a.unit).includes(needle)) || a.buyerName.localeCompare(b.buyerName));
  return {
    bookings: bookings.slice(0, 20).map((b) => ({
      saleId: b.saleId,
      paymentPlanId: b.paymentPlanId,
      buyerName: b.buyerName,
      unit: b.unit,
      projectName: b.projectName,
      outstanding: round2(b.installments.reduce((s, i) => s + i.pending, 0)),
      installments: b.installments.map((i) => ({
        installmentId: i.id, installmentNumber: i.number, description: i.description, pending: i.pending, dueDate: i.dueDate, status: i.status,
      })),
    })),
  };
}

// ─── Banks and remembered layouts ──────────────────────────────────────────

export async function banksAndLayouts({ organization }) {
  const layouts = await BankStatementLayout.find({ organization }).sort({ updatedAt: -1 }).lean();
  return {
    banks: bankList(),
    savedLayouts: layouts.map((l) => ({
      _id: String(l._id), bankCode: l.bankCode, bankName: bankByCode(l.bankCode)?.name || 'Another bank', label: l.label || '', updatedAt: l.updatedAt,
    })),
    maxFileMB: Math.round(MAX_FILE_BYTES / (1024 * 1024)),
    fileTypes: ['csv', 'xls', 'xlsx'],
    pdfNote: PDF_NOTE,
  };
}

export async function forgetLayout({ organization, id }) {
  if (!isId(String(id))) throw new BankStatementError('That saved layout was not found.', 404);
  const res = await BankStatementLayout.deleteOne({ _id: id, organization });
  if (!res.deletedCount) throw new BankStatementError('That saved layout was not found.', 404);
  return { removed: true };
}
