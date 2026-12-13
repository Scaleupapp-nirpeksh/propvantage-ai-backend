// File: services/tally/tallyService.js
// Tally by files, no live connection:
//   - remember how the company's Tally names things (once);
//   - plan a file for a date range: what is new, what changed since it was
//     sent, what is left out and why, and what was sent but has since been
//     cancelled (to fix by hand in Tally);
//   - make the file, keep it, and mark every entry "sent to Tally" with the date;
//   - "Send these again" when a file was never imported;
//   - compare a file exported FROM Tally with PropVantage's payments.
// Nothing here writes to Tally, and nothing here changes a booking, an
// invoice or a payment.

import mongoose from 'mongoose';
import TallySettings from '../../models/tallySettingsModel.js';
import TallySentItem from '../../models/tallySentItemModel.js';
import TallyExport from '../../models/tallyExportModel.js';
import Sale from '../../models/salesModel.js';
import Lead from '../../models/leadModel.js';
import Unit from '../../models/unitModel.js';
import Tower from '../../models/towerModel.js';
import Project from '../../models/projectModel.js';
import Invoice from '../../models/invoiceModel.js';
import PaymentPlan from '../../models/paymentPlanModel.js';
import PaymentTransaction from '../../models/paymentTransactionModel.js';
import CommissionRecord from '../../models/commissionRecordModel.js';
import CommissionInvoice from '../../models/commissionInvoiceModel.js';
import ChannelPartner from '../../models/channelPartnerModel.js';
import {
  normaliseSettings, settingsProblems, buyerLedgerBaseName, uniqueName, buyerMaster, partnerMaster,
  saleVoucher, receiptVoucher, commissionFromInvoice, commissionFromRecord, commissionPaymentVoucher,
  fingerprintOf, voucherIsSound, paymentReference, bankLedgerFor,
} from './tallyEntries.js';
import { envelopeXml, indiaDay, rupeesText, cleanName, toPaise, tallyDateToIndian } from './tallyXml.js';
import { exportWorkbook, entriesCsv } from './tallySheets.js';
import { readTallyFile } from './tallyReader.js';
import { comparePayments, normLedger } from './tallyCompare.js';
import { TALLY_GUIDE } from './tallyGuide.js';

export const SOLD_STATUSES = ['Booked', 'Agreement Signed', 'Registered', 'Completed'];
export const SENDABLE_INVOICE_STATUSES = ['generated', 'sent', 'paid', 'overdue', 'partially_paid'];
export const RECEIVED_PAYMENT_STATUSES = ['completed', 'cleared'];
const GONE_PAYMENT_STATUSES = ['bounced', 'cancelled', 'refunded'];
export const MAX_VOUCHERS_PER_FILE = 3000;
export const MAX_RANGE_DAYS = 400;
const LOCK_MS = 2 * 60 * 1000;

export const httpError = (status, message) => {
  const err = new Error(message);
  err.statusCode = status;
  return err;
};

const { ObjectId } = mongoose.Types;
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));
const uniq = (list) => [...new Set(list.filter(Boolean).map(String))];

// ─── Settings ───────────────────────────────────────────────────────────────

export const getSettings = async (organization) => {
  const doc = await TallySettings.findOne({ organization }).lean();
  const settings = normaliseSettings(doc?.mapping);
  return { settings, savedAt: doc?.savedAt || null, problems: settingsProblems(settings), guide: TALLY_GUIDE };
};

export const saveSettings = async (organization, raw, userId) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpError(400, 'Nothing to save.');
  const settings = normaliseSettings(raw);
  if (settings.projectBankLedgers.length) {
    const known = await Project.find({ organization, _id: { $in: settings.projectBankLedgers.map((r) => r.project) } }).distinct('_id');
    const ok = new Set(known.map(String));
    settings.projectBankLedgers = settings.projectBankLedgers.filter((r) => ok.has(r.project));
  }
  await TallySettings.findOneAndUpdate(
    { organization },
    { $set: { mapping: settings, savedAt: new Date(), savedBy: userId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return { settings, savedAt: new Date(), problems: settingsProblems(settings), guide: TALLY_GUIDE };
};

// ─── Range and scope ────────────────────────────────────────────────────────

/** 'YYYY-MM-DD' pair (India dates) to query bounds. Throws a plain 400. */
export const parseRange = (from, to) => {
  const ok = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00+05:30`));
  if (!ok(from) || !ok(to)) throw httpError(400, 'Choose a start date and an end date.');
  const fromDate = new Date(`${from}T00:00:00+05:30`);
  const toDate = new Date(`${to}T23:59:59.999+05:30`);
  if (fromDate > toDate) throw httpError(400, 'The start date must be on or before the end date.');
  if ((toDate - fromDate) / 86400000 > MAX_RANGE_DAYS) throw httpError(400, 'Choose at most one year at a time.');
  return { from, to, fromDate, toDate, range: { $gte: fromDate, $lte: toDate } };
};

/** Mongo filter on `project` for the chosen project and the projects this person may open. */
export const projectScope = (project, accessibleProjectIds) => {
  const allowed = accessibleProjectIds == null ? null : new Set(Array.from(accessibleProjectIds, String));
  if (project) {
    if (!isId(project)) throw httpError(400, 'That project was not found.');
    if (allowed && !allowed.has(String(project))) throw httpError(403, 'You cannot open this project.');
    return { project: new ObjectId(String(project)) };
  }
  if (allowed) return { project: { $in: [...allowed].filter(isId).map((id) => new ObjectId(id)) } };
  return {};
};

const inScope = (scope, projectId) => {
  if (!scope.project) return true;
  if (scope.project instanceof ObjectId) return String(scope.project) === String(projectId);
  return scope.project.$in.some((id) => String(id) === String(projectId));
};

// ─── Bookings (party ledgers) ───────────────────────────────────────────────

const unitLabelOf = (unit, tower) => {
  const number = cleanName(unit?.unitNumber, 20);
  const code = cleanName(tower?.towerCode, 10);
  if (code && number && !number.toUpperCase().includes(code.toUpperCase())) return `${code}-${number}`;
  return number;
};

/** Everything a buyer ledger needs, per booking id. */
const loadBookings = async (organization, saleIds) => {
  const ids = uniq(saleIds).filter(isId);
  if (!ids.length) return new Map();
  const sales = await Sale.find({ organization, _id: { $in: ids } }).select('lead unit project bookingDate status').lean();
  const [leads, units, projects] = await Promise.all([
    Lead.find({ _id: { $in: uniq(sales.map((s) => s.lead)) } }).select('firstName lastName address kyc').lean(),
    Unit.find({ _id: { $in: uniq(sales.map((s) => s.unit)) } }).select('unitNumber tower').lean(),
    Project.find({ _id: { $in: uniq(sales.map((s) => s.project)) } }).select('name location').lean(),
  ]);
  const towers = await Tower.find({ _id: { $in: uniq(units.map((u) => u.tower)) } }).select('towerCode towerName').lean();
  const byId = (list) => new Map(list.map((d) => [String(d._id), d]));
  const L = byId(leads); const U = byId(units); const P = byId(projects); const T = byId(towers);
  const out = new Map();
  sales.forEach((sale) => {
    const lead = L.get(String(sale.lead)) || {};
    const unit = U.get(String(sale.unit)) || {};
    const project = P.get(String(sale.project)) || {};
    out.set(String(sale._id), {
      saleId: String(sale._id),
      buyerName: cleanName(`${lead.firstName || ''} ${lead.lastName || ''}`) || 'Buyer',
      unitLabel: unitLabelOf(unit, T.get(String(unit.tower))),
      projectName: cleanName(project.name, 40),
      projectId: sale.project ? String(sale.project) : null,
      bookingDate: sale.bookingDate,
      status: sale.status,
      address: lead.address || '',
      pan: lead.kyc?.pan || '',
      gstin: '',
      state: '',
      pincode: '',
    });
  });
  return out;
};

// ─── Planning a file ────────────────────────────────────────────────────────

/**
 * Work out what a file for this period would hold. Writes nothing.
 * @returns {Promise<object>} { settings, problems, range, masters, vouchers, heldBack, attention, counts, alreadySent }
 */
export const planExport = async ({ organization, from, to, project = null, everything = false, accessibleProjectIds = null }) => {
  const { settings: s } = await getSettings(organization);
  const problems = settingsProblems(s);
  const period = parseRange(from, to);
  const scope = projectScope(project, accessibleProjectIds);
  const org = new ObjectId(String(organization));

  // ── Candidates ──
  const [invoices, payments, bookedSaleIds] = await Promise.all([
    s.include.sales
      ? Invoice.find({ organization: org, status: { $in: SENDABLE_INVOICE_STATUSES }, invoiceDate: period.range, ...scope }).sort({ invoiceDate: 1, _id: 1 }).lean()
      : [],
    s.include.receipts
      ? PaymentTransaction.find({
        organization: org,
        status: { $in: RECEIVED_PAYMENT_STATUSES },
        paymentDate: period.range,
        'externalSource.id': { $exists: false },
        ...scope,
      }).sort({ paymentDate: 1, _id: 1 }).lean()
      : [],
    s.include.buyers || s.include.commission
      ? Sale.find({ organization: org, status: { $in: SOLD_STATUSES }, bookingDate: period.range, ...scope }).distinct('_id')
      : [],
  ]);

  const plans = await PaymentPlan.find({ organization: org, _id: { $in: uniq(payments.map((p) => p.paymentPlan)) } }).select('sale').lean();
  const planToSale = new Map(plans.map((p) => [String(p._id), p.sale ? String(p.sale) : null]));

  // Commission: records for bookings in the period, and anything paid in the period.
  let records = [];
  let cpInvoices = [];
  if (s.include.commission) {
    [records, cpInvoices] = await Promise.all([
      CommissionRecord.find({
        organization: org,
        $or: [{ sale: { $in: bookedSaleIds } }, { payments: { $elemMatch: { paidOn: period.range } } }],
      }).lean(),
      CommissionInvoice.find({
        developerOrg: org,
        status: { $in: ['approved', 'paid'] },
        $or: [
          { decidedAt: period.range },
          { decidedAt: null, createdAt: period.range },
          { payments: { $elemMatch: { paidAt: period.range } } },
        ],
      }).lean(),
    ]);
  }

  const bookings = await loadBookings(org, [
    ...(s.include.buyers ? bookedSaleIds : []),
    ...invoices.map((i) => i.sale),
    ...[...planToSale.values()],
    ...records.map((r) => r.sale),
    ...cpInvoices.map((i) => i.sale),
  ]);

  // ── The log, for everything that might go in this file ──
  const logged = await TallySentItem.find({ organization: org }).select('-previous').lean();
  const logKey = (kind, key) => `${kind}:${key}`;
  const logMap = new Map(logged.map((l) => [logKey(l.kind, l.key), l]));

  // Ledger names already used in Tally (or about to be), so a new name never clashes.
  const taken = new Set(
    [
      ...logged.filter((l) => l.ledgerName).map((l) => l.ledgerName),
      s.salesLedger, s.cgstLedger, s.sgstLedger, s.igstLedger, s.roundOffLedger, s.bankLedger, s.cashLedger,
      s.commissionExpenseLedger, s.tdsLedger, s.commissionGstLedger, s.commissionBankLedger,
      ...s.projectBankLedgers.map((r) => r.ledger),
    ].filter(Boolean).map((n) => n.toLowerCase())
  );
  const assigned = new Map(); // `${kind}:${key}` -> ledger name for this run
  const ledgerFor = (kind, key, base) => {
    const k = logKey(kind, key);
    const fromLog = logMap.get(k)?.ledgerName;
    if (fromLog) return fromLog;
    if (assigned.has(k)) return assigned.get(k);
    const name = uniqueName(base, taken);
    taken.add(name.toLowerCase());
    assigned.set(k, name);
    return name;
  };
  const buyerLedger = (booking) => ledgerFor('buyer', booking.saleId, buyerLedgerBaseName(booking));

  const vouchers = [];
  const heldBack = [];
  const neededBuyers = new Set();
  const neededPartners = new Map(); // key -> partner info
  const take = (result) => {
    if (result.heldBack) heldBack.push(result.heldBack);
    else if (result.entry) vouchers.push(result.entry);
  };

  // Booked in the period: their ledgers go in (when buyers are switched on).
  if (s.include.buyers) {
    bookedSaleIds.map(String).forEach((id) => {
      const b = bookings.get(id);
      if (b && inScope(scope, b.projectId)) neededBuyers.add(id);
    });
  }

  invoices.forEach((inv) => {
    const booking = bookings.get(String(inv.sale));
    if (!booking) {
      heldBack.push({ kind: 'sale', key: String(inv._id), label: `Invoice ${inv.invoiceNumber || ''}`.trim(), reason: 'The booking for this invoice was not found.', date: null, amountPaise: toPaise(inv.financialSummary?.totalAmount) });
      return;
    }
    neededBuyers.add(booking.saleId);
    take(saleVoucher(inv, booking, buyerLedger(booking), s));
  });

  payments.forEach((txn) => {
    const saleId = planToSale.get(String(txn.paymentPlan));
    const booking = saleId ? bookings.get(saleId) : null;
    if (!booking) {
      heldBack.push({
        kind: 'receipt', key: String(txn._id), label: `Payment ${txn.transactionNumber || ''}`.trim(),
        reason: 'This payment is not linked to a booking, so we cannot tell which buyer ledger it belongs to. Enter it in Tally by hand.',
        date: null, amountPaise: toPaise(txn.amount),
      });
      return;
    }
    neededBuyers.add(booking.saleId);
    take(receiptVoucher(txn, booking, buyerLedger(booking), s));
  });

  // ── Commission ──
  if (s.include.commission && (records.length || cpInvoices.length)) {
    const recordSaleIds = uniq([...records.map((r) => r.sale), ...cpInvoices.map((i) => i.sale)]);
    const [partners, coverInvoices] = await Promise.all([
      ChannelPartner.find({
        organization: org,
        $or: [{ _id: { $in: uniq(records.map((r) => r.channelPartner)) } }, { channelPartnerOrg: { $in: uniq(cpInvoices.map((i) => i.cpOrg)) } }],
      }).select('firmName pan gstin address channelPartnerOrg').lean(),
      CommissionInvoice.find({ developerOrg: org, sale: { $in: recordSaleIds }, status: { $in: ['submitted', 'approved', 'paid'] } })
        .select('sale cpOrg commissionRecord baseAmount status').lean(),
    ]);
    const cpById = new Map(partners.map((p) => [String(p._id), p]));
    const cpByOrg = new Map(partners.filter((p) => p.channelPartnerOrg).map((p) => [String(p.channelPartnerOrg), p]));

    const partnerFor = ({ channelPartnerId, cpOrgId, cpParty }) => {
      const cp = channelPartnerId ? cpById.get(String(channelPartnerId)) : cpByOrg.get(String(cpOrgId));
      const key = cp ? `cp-${cp._id}` : `cporg-${cpOrgId}`;
      const firmName = cleanName(cp?.firmName || cpParty?.legalName, 80) || 'Channel partner';
      const info = {
        key,
        firmName,
        legalName: cpParty?.legalName || '',
        pan: cp?.pan || cpParty?.pan || '',
        gstin: cp?.gstin || cpParty?.gstin || '',
        address: cp?.address || cpParty?.address || '',
      };
      const ledger = ledgerFor('partner', key, firmName);
      return { info, ledger };
    };

    const bookingWords = (saleId) => {
      const b = bookings.get(String(saleId));
      return b ? `${[b.unitLabel, b.projectName].filter(Boolean).join(', ')} (${b.buyerName})` : '';
    };

    cpInvoices.forEach((ci) => {
      const b = bookings.get(String(ci.sale));
      if (b && !inScope(scope, b.projectId)) return;
      const { info, ledger } = partnerFor({ cpOrgId: ci.cpOrg, cpParty: ci.cpParty });
      const ctx = { partnerName: info.firmName, bookingWords: bookingWords(ci.sale), projectId: b?.projectId };
      const decided = ci.decidedAt || ci.submittedAt || ci.createdAt;
      if (decided && decided >= period.fromDate && decided <= period.toDate) {
        const result = commissionFromInvoice(ci, ctx, ledger, s);
        if (result.entry) neededPartners.set(info.key, info);
        take(result);
      }
      (ci.payments || []).forEach((pay, index) => {
        if (!(pay.paidAt >= period.fromDate && pay.paidAt <= period.toDate)) return;
        neededPartners.set(info.key, info);
        take(commissionPaymentVoucher({
          key: `inv-${ci._id}-${index + 1}`,
          number: `${cleanName(ci.invoiceNumber, 28) || 'CP-BILL'}-P${index + 1}`,
          amount: pay.amount, paidOn: pay.paidAt, method: pay.method, reference: pay.reference,
          billName: s.billWise ? cleanName(ci.invoiceNumber, 40) : null,
          partnerName: info.firmName, bookingWords: ctx.bookingWords, projectId: b?.projectId,
        }, ledger, s));
      });
    });

    records.forEach((rec) => {
      const b = bookings.get(String(rec.sale));
      if (b && !inScope(scope, b.projectId)) return;
      const { info, ledger } = partnerFor({ channelPartnerId: rec.channelPartner });
      const ctx = { partnerName: info.firmName, bookingWords: bookingWords(rec.sale), projectId: b?.projectId, date: b?.bookingDate };
      const bookedInPeriod = b?.bookingDate && b.bookingDate >= period.fromDate && b.bookingDate <= period.toDate;

      if (bookedInPeriod && rec.status !== 'cancelled') {
        const cp = cpById.get(String(rec.channelPartner));
        const covering = coverInvoices.filter((ci) =>
          String(ci.commissionRecord || '') === String(rec._id) ||
          (String(ci.sale) === String(rec.sale) && cp?.channelPartnerOrg && String(ci.cpOrg) === String(cp.channelPartnerOrg)));
        if (covering.length === 0) {
          const result = commissionFromRecord(rec, ctx, ledger, s);
          if (result.entry) neededPartners.set(info.key, info);
          take(result);
        } else if (covering.some((ci) => ci.status === 'submitted') && !covering.some((ci) => ci.status !== 'submitted')) {
          heldBack.push({
            kind: 'commission', key: `rec-${rec._id}`, label: `Commission — ${info.firmName}`, date: null, amountPaise: toPaise(rec.netAmount),
            reason: 'The channel partner has sent a bill for this commission and it is waiting for approval. It goes to Tally once approved.',
          });
        } else {
          const billed = covering.filter((ci) => ci.status !== 'submitted').reduce((sum, ci) => sum + toPaise(ci.baseAmount), 0);
          const gross = toPaise(rec.grossAmount);
          if (gross - billed > 100) {
            heldBack.push({
              kind: 'commission', key: `rec-${rec._id}`, label: `Commission — ${info.firmName}`, date: null, amountPaise: gross - billed,
              reason: `The channel partner's bill covers ${rupeesText(billed)} of this ${rupeesText(gross)} commission. Only the bill is sent; enter the rest in Tally by hand if it is due.`,
            });
          }
        }
      }

      (rec.payments || []).forEach((pay, index) => {
        if (pay.invoice) return; // paid through the partner's bill: that payment is sent with the bill
        if (!(pay.paidOn >= period.fromDate && pay.paidOn <= period.toDate)) return;
        neededPartners.set(info.key, info);
        take(commissionPaymentVoucher({
          key: `rec-${rec._id}-${index + 1}`,
          number: `PV-COMM-${String(rec._id).slice(-8).toUpperCase()}-P${index + 1}`,
          amount: pay.amount, paidOn: pay.paidOn, method: pay.method, reference: pay.reference,
          billName: s.billWise ? `PV-COMM-${String(rec._id).slice(-8).toUpperCase()}` : null,
          partnerName: info.firmName, bookingWords: ctx.bookingWords, projectId: b?.projectId,
        }, ledger, s));
      });
    });
  }

  // A voucher that does not balance is never written (should not happen; checked anyway).
  for (let i = vouchers.length - 1; i >= 0; i -= 1) {
    if (!voucherIsSound(vouchers[i].voucher)) {
      const [bad] = vouchers.splice(i, 1);
      heldBack.push({ kind: bad.kind, key: bad.key, label: bad.label, date: bad.date, amountPaise: bad.amountPaise, reason: 'This entry could not be balanced, so it was left out. Enter it in Tally by hand.' });
    }
  }

  // ── Masters ──
  const masters = [];
  if (s.include.buyers) {
    [...neededBuyers].forEach((saleId) => {
      const b = bookings.get(saleId);
      if (b) masters.push(buyerMaster(b, buyerLedger(b), s));
    });
  }
  if (s.include.commission) {
    neededPartners.forEach((info) => {
      masters.push(partnerMaster(info, ledgerFor('partner', info.key, info.firmName), s));
    });
  }

  // ── New, changed, or already sent ──
  let alreadySent = 0;
  const decide = (entry) => {
    entry.fingerprint = fingerprintOf(entry);
    const log = logMap.get(logKey(entry.kind, entry.key));
    if (!log) { entry.state = 'new'; entry.action = 'Create'; return true; }
    entry.sentBefore = log.lastSentAt;
    if (log.fingerprint === entry.fingerprint) {
      if (!everything) { alreadySent += 1; return false; }
      entry.state = 'again'; entry.action = 'Create'; return true;
    }
    entry.state = 'changed'; entry.action = 'Alter'; return true;
  };
  const keptMasters = masters.filter(decide);
  const keptVouchers = vouchers.filter(decide).sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const attention = await findAttention(org, logged);

  const count = (list, kind) => {
    const of = list.filter((e) => e.kind === kind);
    return {
      total: of.length,
      new: of.filter((e) => e.state === 'new').length,
      changed: of.filter((e) => e.state === 'changed').length,
      again: of.filter((e) => e.state === 'again').length,
      amountPaise: of.reduce((sum, e) => sum + (e.amountPaise || 0), 0),
    };
  };
  const counts = {
    buyers: count(keptMasters, 'buyer'),
    partners: count(keptMasters, 'partner'),
    sales: count(keptVouchers, 'sale'),
    receipts: count(keptVouchers, 'receipt'),
    commission: count(keptVouchers, 'commission'),
    commissionPayments: count(keptVouchers, 'commission_payment'),
    masters: keptMasters.length,
    vouchers: keptVouchers.length,
    changed: [...keptMasters, ...keptVouchers].filter((e) => e.state === 'changed').length,
    heldBack: heldBack.length,
    attention: attention.length,
    alreadySent,
  };

  return {
    settings: s,
    problems,
    period: { from: period.from, to: period.to },
    project: project ? String(project) : null,
    everything: Boolean(everything),
    masters: keptMasters,
    vouchers: keptVouchers,
    heldBack,
    attention,
    counts,
  };
};

// ─── Sent, then cancelled here: fix by hand in Tally ─────────────────────────

const findAttention = async (org, logged) => {
  const open = logged.filter((l) => !l.removal?.doneAt);
  const out = [];
  const add = (log, reason, todo) => out.push({
    id: String(log._id), kind: log.kind, key: log.key, label: log.label, sentAt: log.lastSentAt,
    amountPaise: log.amountPaise, date: log.date, reason, todo,
  });

  const receiptLogs = open.filter((l) => l.kind === 'receipt' && isId(l.key));
  if (receiptLogs.length) {
    const found = await PaymentTransaction.find({ organization: org, _id: { $in: receiptLogs.map((l) => l.key) } }).select('status').lean();
    const status = new Map(found.map((p) => [String(p._id), p.status]));
    receiptLogs.forEach((log) => {
      const st = status.get(log.key);
      const what = `${log.label} (${rupeesText(log.amountPaise)}, ${tallyDateToIndian(log.date)})`;
      if (!st) add(log, 'This payment was deleted in PropVantage.', `Delete or cancel the receipt ${what} in Tally.`);
      else if (GONE_PAYMENT_STATUSES.includes(st)) {
        const words = { bounced: 'bounced', cancelled: 'was cancelled', refunded: 'was refunded' }[st];
        add(log, `This payment ${words} in PropVantage after it was sent.`, `Cancel the receipt ${what} in Tally${st === 'refunded' ? ', or record the refund' : ''}.`);
      }
    });
  }

  const saleLogs = open.filter((l) => l.kind === 'sale' && isId(l.key));
  if (saleLogs.length) {
    const found = await Invoice.find({ organization: org, _id: { $in: saleLogs.map((l) => l.key) } }).select('status').lean();
    const status = new Map(found.map((i) => [String(i._id), i.status]));
    saleLogs.forEach((log) => {
      const st = status.get(log.key);
      const what = `${log.label} (${rupeesText(log.amountPaise)}, ${tallyDateToIndian(log.date)})`;
      if (!st) add(log, 'This invoice was deleted in PropVantage.', `Cancel the entry for ${what} in Tally.`);
      else if (st === 'cancelled') add(log, 'This invoice was cancelled in PropVantage after it was sent.', `Cancel the entry for ${what} in Tally, or pass a credit note.`);
    });
  }

  const commissionLogs = open.filter((l) => l.kind === 'commission' && /^rec-[a-f0-9]{24}$/i.test(l.key));
  if (commissionLogs.length) {
    const found = await CommissionRecord.find({ organization: org, _id: { $in: commissionLogs.map((l) => l.key.slice(4)) } }).select('status').lean();
    const status = new Map(found.map((r) => [`rec-${r._id}`, r.status]));
    commissionLogs.forEach((log) => {
      const st = status.get(log.key);
      if (!st || st === 'cancelled') {
        add(log, 'This commission was cancelled with its booking after it was sent.', `Reverse the commission entry ${log.label} (${rupeesText(log.amountPaise)}) in Tally.`);
      }
    });
  }
  return out;
};

export const listAttention = async (organization) => {
  const org = new ObjectId(String(organization));
  const logged = await TallySentItem.find({ organization: org, kind: { $in: ['receipt', 'sale', 'commission'] } }).select('-previous').lean();
  return findAttention(org, logged);
};

export const markAttentionDone = async (organization, id, userId) => {
  if (!isId(id)) throw httpError(404, 'That item was not found.');
  const row = await TallySentItem.findOne({ _id: id, organization }).select('removal').lean();
  if (!row) throw httpError(404, 'That item was not found.');
  const doneAt = new Date();
  await TallySentItem.updateOne(
    { _id: id, organization },
    { $set: { removal: { noticedAt: row.removal?.noticedAt || doneAt, reason: row.removal?.reason || '', doneAt, doneBy: userId } } }
  );
  return { id: String(row._id), doneAt };
};

// ─── Making the file ────────────────────────────────────────────────────────

const takeLock = async (organization) => {
  const now = new Date();
  await TallySettings.updateOne({ organization }, { $setOnInsert: { mapping: {} } }, { upsert: true });
  const got = await TallySettings.findOneAndUpdate(
    { organization, $or: [{ exportLockUntil: null }, { exportLockUntil: { $lt: now } }] },
    { $set: { exportLockUntil: new Date(now.getTime() + LOCK_MS) } },
    { new: true }
  );
  if (!got) throw httpError(409, 'Someone else is making a Tally file right now. Try again in a minute.');
};
const releaseLock = (organization) => TallySettings.updateOne({ organization }, { $set: { exportLockUntil: null } });

const toStored = (entry) => ({
  kind: entry.kind,
  key: entry.key,
  part: entry.part,
  label: entry.label,
  date: entry.date,
  amountPaise: entry.amountPaise ?? null,
  projectId: entry.projectId || null,
  state: entry.state,
  action: entry.action,
  fingerprint: entry.fingerprint,
  sentBefore: entry.sentBefore || null,
  ...(entry.master ? { master: entry.master } : {}),
  ...(entry.voucher ? { voucher: entry.voucher } : {}),
});

/** Make the file and mark its entries "sent to Tally" today. */
export const makeExport = async ({ organization, user, from, to, project = null, everything = false, accessibleProjectIds = null }) => {
  const org = new ObjectId(String(organization));
  await takeLock(org);
  try {
    const plan = await planExport({ organization: org, from, to, project, everything, accessibleProjectIds });
    if (plan.problems.length) throw httpError(400, plan.problems[0]);
    if (!plan.masters.length && !plan.vouchers.length) {
      throw httpError(400, plan.counts.alreadySent
        ? 'Everything for these dates has already been sent to Tally. Nothing new to send.'
        : 'There is nothing to send to Tally for these dates.');
    }
    if (plan.vouchers.length > MAX_VOUCHERS_PER_FILE) {
      throw httpError(400, `That is ${plan.vouchers.length} entries, more than one file should hold (${MAX_VOUCHERS_PER_FILE}). Choose a shorter period.`);
    }

    let projectName = '';
    if (project) projectName = (await Project.findOne({ _id: project, organization: org }).select('name').lean())?.name || '';

    const exp = await TallyExport.create({
      organization: org,
      createdBy: user._id,
      createdByName: cleanName(`${user.firstName || ''} ${user.lastName || ''}`, 60),
      from: plan.period.from,
      to: plan.period.to,
      project: project || null,
      projectName,
      everything: plan.everything,
      settings: plan.settings,
      masters: plan.masters.map(toStored),
      vouchers: plan.vouchers.map(toStored),
      heldBack: plan.heldBack,
      attention: plan.attention,
      counts: plan.counts,
    });

    // Mark every entry sent, remembering what it was so "Send these again" can undo it.
    const now = new Date();
    const all = [...exp.masters, ...exp.vouchers];
    const before = await TallySentItem.find({ organization: org, $or: all.map((e) => ({ kind: e.kind, key: e.key })) }).lean();
    const beforeMap = new Map(before.map((b) => [`${b.kind}:${b.key}`, b]));
    const ops = all.map((e) => {
      const prev = beforeMap.get(`${e.kind}:${e.key}`);
      const set = {
        fingerprint: e.fingerprint,
        label: e.label,
        date: e.date,
        amountPaise: e.amountPaise,
        projectId: e.projectId,
        lastSentAt: now,
        lastExport: exp._id,
        previous: prev ? { fingerprint: prev.fingerprint, lastSentAt: prev.lastSentAt, lastExport: prev.lastExport, timesSent: prev.timesSent } : null,
      };
      if (e.master) set.ledgerName = e.master.name;
      return {
        updateOne: {
          filter: { organization: org, kind: e.kind, key: e.key },
          update: {
            $set: set,
            $setOnInsert: { firstSentAt: now },
            $inc: { timesSent: 1 },
          },
          upsert: true,
        },
      };
    });
    if (ops.length) await TallySentItem.bulkWrite(ops, { ordered: false });

    // Remember when each "fix by hand in Tally" item was first noticed.
    const noticed = plan.attention.filter((a) => isId(a.id));
    for (const a of noticed) {
      await TallySentItem.updateOne(
        { organization: org, _id: a.id, removal: null },
        { $set: { removal: { noticedAt: now, reason: a.reason } } }
      );
    }
    return exp;
  } finally {
    await releaseLock(org);
  }
};

/**
 * The file was never imported (or the import failed): put its entries back so
 * they come again in the next file. Entries a later file sent again are left alone.
 */
export const takeBack = async ({ organization, exportId, user }) => {
  if (!isId(exportId)) throw httpError(404, 'That file was not found.');
  const org = new ObjectId(String(organization));
  const exp = await TallyExport.findOne({ _id: exportId, organization: org });
  if (!exp) throw httpError(404, 'That file was not found.');
  if (exp.status === 'taken_back') throw httpError(409, 'The entries of this file were already put back.');
  const all = [...exp.masters, ...exp.vouchers];
  const rows = await TallySentItem.find({ organization: org, lastExport: exp._id }).lean();
  const inFile = new Set(all.map((e) => `${e.kind}:${e.key}`));
  let restored = 0;
  let removed = 0;
  for (const row of rows) {
    if (!inFile.has(`${row.kind}:${row.key}`)) continue;
    if (row.previous?.fingerprint) {
      await TallySentItem.updateOne(
        { _id: row._id, lastExport: exp._id },
        { $set: {
          fingerprint: row.previous.fingerprint,
          lastSentAt: row.previous.lastSentAt,
          lastExport: row.previous.lastExport,
          timesSent: row.previous.timesSent || 1,
          previous: null,
        } }
      );
      restored += 1;
    } else {
      await TallySentItem.deleteOne({ _id: row._id, lastExport: exp._id });
      removed += 1;
    }
  }
  exp.status = 'taken_back';
  exp.takenBackAt = new Date();
  exp.takenBackBy = user._id;
  await exp.save();
  return { exp, restored, removed };
};

// ─── Reading the history and the files ──────────────────────────────────────

export const presentExport = (exp) => {
  const e = exp.toObject ? exp.toObject() : exp;
  return {
    id: String(e._id),
    from: e.from,
    to: e.to,
    projectName: e.projectName || '',
    everything: Boolean(e.everything),
    createdAt: e.createdAt,
    createdByName: e.createdByName || '',
    status: e.status,
    takenBackAt: e.takenBackAt || null,
    counts: e.counts || {},
    files: {
      masters: (e.masters || []).length > 0,
      vouchers: (e.vouchers || []).length > 0,
    },
    heldBack: e.heldBack || [],
    attention: e.attention || [],
  };
};

export const listExports = async (organization, { limit = 30 } = {}) => {
  const rows = await TallyExport.find({ organization }).sort({ createdAt: -1 }).limit(Math.min(100, Math.max(1, limit)))
    .select('-masters.master -vouchers.voucher -settings').lean();
  return rows.map(presentExport);
};

export const getExport = async (organization, exportId) => {
  if (!isId(exportId)) throw httpError(404, 'That file was not found.');
  const exp = await TallyExport.findOne({ _id: exportId, organization }).lean();
  if (!exp) throw httpError(404, 'That file was not found.');
  return exp;
};

const fileStem = (exp) => `tally-${exp.from}-to-${exp.to}`;

/** The bytes of one part of a made file. */
export const exportFile = async (exp, part) => {
  if (part === 'masters') {
    if (!exp.masters?.length) throw httpError(404, 'This file has no buyers or channel partners in it.');
    return {
      buffer: Buffer.from(envelopeXml('masters', exp.masters.map((e) => ({ ...e.master, action: e.action }))), 'ascii'),
      fileName: `${fileStem(exp)}-1-buyers.xml`,
      contentType: 'application/xml',
    };
  }
  if (part === 'vouchers') {
    if (!exp.vouchers?.length) throw httpError(404, 'This file has no entries in it.');
    return {
      buffer: Buffer.from(envelopeXml('vouchers', exp.vouchers.map((e) => ({ ...e.voucher, action: e.action }))), 'ascii'),
      fileName: `${fileStem(exp)}-2-entries.xml`,
      contentType: 'application/xml',
    };
  }
  if (part === 'excel') {
    return {
      buffer: await exportWorkbook(exp),
      fileName: `${fileStem(exp)}-check.xlsx`,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
  }
  if (part === 'csv') {
    return { buffer: Buffer.from(entriesCsv(exp.vouchers), 'utf8'), fileName: `${fileStem(exp)}-check.csv`, contentType: 'text/csv; charset=utf-8' };
  }
  throw httpError(400, 'Choose which file to download.');
};

/** "Sent to Tally on …" for a list of PropVantage items of one kind. */
export const sentStatus = async (organization, kind, keys) => {
  const list = uniq(keys).slice(0, 500);
  if (!list.length) return [];
  const rows = await TallySentItem.find({ organization, kind, key: { $in: list } })
    .select('key firstSentAt lastSentAt timesSent removal').lean();
  return rows.map((r) => ({
    key: r.key, firstSentAt: r.firstSentAt, lastSentAt: r.lastSentAt, timesSent: r.timesSent,
    needsFixInTally: Boolean(r.removal?.noticedAt && !r.removal?.doneAt),
  }));
};

// ─── Comparing with a file exported from Tally ──────────────────────────────

export const MAX_COMPARE_ROWS = 50000;

export const compareWithTally = async ({ organization, buffer, fileName, from = null, to = null, project = null, accessibleProjectIds = null }) => {
  const org = new ObjectId(String(organization));
  const { settings: s } = await getSettings(org);
  const file = await readTallyFile({ buffer, fileName, receiptTypeName: s.voucherTypes.receipt });
  if (file.rows.length > MAX_COMPARE_ROWS) throw httpError(400, 'This file is too large. Export a shorter period from Tally and try again.');
  const receipts = file.rows.filter((r) => r.isReceipt && r.amountPaise > 0);

  // The period: what the person chose, else what the file says, else its first and last dates.
  let period;
  if (from && to) period = parseRange(from, to);
  else {
    const dates = file.rows.map((r) => r.date).filter(Boolean).sort();
    const f = file.period?.from || dates[0];
    const t = file.period?.to || dates[dates.length - 1];
    if (!f || !t) throw httpError(400, 'We could not find any dates in this file.');
    period = parseRange(f, t);
  }
  const inPeriod = receipts.filter((r) => r.date && r.date >= period.from && r.date <= period.to);
  const scope = projectScope(project, accessibleProjectIds);

  const payments = await PaymentTransaction.find({
    organization: org,
    status: { $in: RECEIVED_PAYMENT_STATUSES },
    paymentDate: period.range,
    ...scope,
  }).select('amount paymentDate paymentMethod paymentMethodDetails transactionNumber receiptNumber paymentPlan project').lean();
  const plans = await PaymentPlan.find({ organization: org, _id: { $in: uniq(payments.map((p) => p.paymentPlan)) } }).select('sale').lean();
  const planToSale = new Map(plans.map((p) => [String(p._id), p.sale ? String(p.sale) : null]));
  const bookings = await loadBookings(org, [...planToSale.values()]);

  // Ledger names in Tally -> booking: names already sent, else the name PropVantage would use.
  const buyerLogs = await TallySentItem.find({ organization: org, kind: 'buyer' }).select('key ledgerName').lean();
  const ledgerToBooking = new Map();
  const nameOfSale = new Map();
  buyerLogs.forEach((l) => {
    if (!l.ledgerName) return;
    ledgerToBooking.set(normLedger(l.ledgerName), { saleId: l.key, name: l.ledgerName });
    nameOfSale.set(l.key, l.ledgerName);
  });
  bookings.forEach((b) => {
    if (nameOfSale.has(b.saleId)) return;
    const name = buyerLedgerBaseName(b);
    const norm = normLedger(name);
    if (!ledgerToBooking.has(norm)) ledgerToBooking.set(norm, { saleId: b.saleId, name });
    nameOfSale.set(b.saleId, name);
  });

  let pvPayments = payments.map((p) => {
    const saleId = planToSale.get(String(p.paymentPlan)) || null;
    const b = saleId ? bookings.get(saleId) : null;
    return {
      id: String(p._id),
      saleId,
      buyerName: b?.buyerName || 'Not linked to a booking',
      ledgerName: saleId ? nameOfSale.get(saleId) : null,
      amountPaise: toPaise(p.amount),
      date: indiaDay(p.paymentDate),
      reference: paymentReference(p),
      remoteId: `PV-RCPT-${p._id}`,
      number: p.receiptNumber && p.receiptNumber.length <= 30 ? p.receiptNumber : p.transactionNumber,
      bankLedger: bankLedgerFor(s, p.project, p.paymentMethod),
      projectId: p.project ? String(p.project) : null,
    };
  });

  // A file for one ledger: compare only what belongs to that ledger.
  let scopeWords = 'All buyer payments in this period.';
  const fileLedger = file.ledgerName ? normLedger(file.ledgerName) : '';
  if (fileLedger) {
    const booking = ledgerToBooking.get(fileLedger);
    if (booking) {
      pvPayments = pvPayments.filter((p) => p.saleId === String(booking.saleId));
      scopeWords = `Payments of ${booking.name} only, because the file is that buyer's ledger.`;
    } else {
      const bankMatches = pvPayments.filter((p) => p.bankLedger && normLedger(p.bankLedger) === fileLedger);
      if (bankMatches.length || [s.bankLedger, s.cashLedger, ...s.projectBankLedgers.map((r) => r.ledger)].some((n) => n && normLedger(n) === fileLedger)) {
        pvPayments = bankMatches;
        scopeWords = `Payments that go into ${file.ledgerName} only, because the file is that ledger.`;
      }
    }
  }

  const result = comparePayments({ pvPayments, tallyRows: inPeriod, ledgerToBooking, fileLedgerName: file.ledgerName });
  return {
    ...result,
    file: {
      name: cleanName(fileName, 120),
      format: file.format,
      ledgerName: file.ledgerName || '',
      entries: file.rows.length,
      receipts: inPeriod.length,
      otherEntries: file.rows.length - receipts.length,
      skipped: file.skipped || 0,
    },
    period: { from: period.from, to: period.to },
    scopeWords,
    noReceipts: inPeriod.length === 0,
  };
};
