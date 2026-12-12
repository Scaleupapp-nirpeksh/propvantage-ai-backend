// File: utils/commissionMoney.js
// Description: Pure money rules for channel partner commission — no database.
//   • invoice numbers (per developer, per financial year)
//   • which rate applies to a booking (partnership terms, then commission rule)
//   • payments: amount, date, mode and reference; part payment; never more
//     than what is outstanding
//   • how an invoice payment settles the commission record it covers
//   • a check that a commission record and its invoices agree
//
// Units, so the two ledgers can be compared:
//   commission record  grossAmount = commission before TDS, no GST
//                      payouts[]   = parts of the amount AFTER TDS, no GST
//   commission invoice baseAmount  = commission before tax
//                      netPayable  = base + GST − TDS  (what the bank transfer is)
//   An invoice payment of X out of netPayable settles the same fraction of the
//   commission that invoice covers (baseAmount out of grossAmount).

export const MONEY_EPSILON = 0.005;
export const PAYMENT_METHODS = ['bank_transfer', 'cheque', 'cash', 'upi', 'other'];
export const RATE_SOURCES = ['partnership_terms', 'commission_rule', 'prospect_agreement', 'none'];
// A partnership's agreed terms keep governing its bookings after it is paused or ended.
export const PARTNERSHIP_STATUSES_WITH_TERMS = ['active', 'suspended', 'terminated'];

export const httpError = (status, message) => {
  const err = new Error(message);
  err.statusCode = status;
  return err;
};

export const roundMoney = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const rupees = (n) => `₹${roundMoney(n).toLocaleString('en-IN')}`;
const sameId = (a, b) => a != null && b != null && String(a?._id || a) === String(b?._id || b);

// ─── Invoice numbers ─────────────────────────────────────────────────────────

export const formatInvoiceNumber = (prefix, financialYear, seq) =>
  `${prefix || 'CP-INV'}-${financialYear}-${String(seq).padStart(4, '0')}`;

/** Highest running number among existing invoice numbers (by number, not by date). */
export const highestInvoiceSequence = (invoiceNumbers = []) =>
  invoiceNumbers.reduce((max, value) => {
    const m = String(value || '').match(/-(\d+)$/);
    return m ? Math.max(max, Number(m[1])) : max;
  }, 0);

export const isInvoiceNumberClash = (err) =>
  err?.code === 11000 && (!err.keyPattern || 'invoiceNumber' in err.keyPattern);

/**
 * Take a number and save; if another invoice took the same number at the same
 * moment (duplicate key), take the next one and try again.
 * @param {{ allocate: () => Promise<string>, save: (number: string) => Promise<any>, maxAttempts?: number }} args
 */
export async function saveWithFreshInvoiceNumber({ allocate, save, maxAttempts = 5 }) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const number = await allocate();
    try {
      return await save(number);
    } catch (err) {
      if (!isInvoiceNumberClash(err)) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

// ─── Which rate applies ──────────────────────────────────────────────────────

export const isValidCommissionTerms = (terms) => {
  if (!terms || !['percentage', 'flat'].includes(terms.type)) return false;
  if (terms.value == null || terms.value === '') return false;
  const value = Number(terms.value);
  if (!Number.isFinite(value) || value <= 0) return false;
  return terms.type !== 'percentage' || value <= 100;
};

/** The agreed terms of a partnership, when they are set, valid and were actually agreed. */
export const partnershipTermsFor = (partnership) => {
  if (!partnership || !PARTNERSHIP_STATUSES_WITH_TERMS.includes(partnership.status)) return null;
  const terms = partnership.commissionTerms;
  return isValidCommissionTerms(terms) ? { type: terms.type, value: Number(terms.value) } : null;
};

const rateLabel = ({ source, method, value, basis, ruleName }) => {
  if (source === 'none') return 'No commission rate was found for this booking';
  const what =
    method === 'flat'
      ? `${rupees(value)} fixed`
      : `${value}% of the ${basis === 'base_price' ? 'base price' : 'booking price'}`;
  if (source === 'partnership_terms') return `${what}, as agreed with this channel partner`;
  if (source === 'commission_rule') return `${what}, from the commission rule "${ruleName || 'Commission rule'}"`;
  return `${what}, from the commission the channel partner entered for this client`;
};

/**
 * Commission for one channel partner's share of a booking.
 *
 * Precedence: partnership terms (set and valid) → commission rule (the caller
 * passes the project rule before the all-projects rule) → the commission the
 * channel partner typed on the prospect → nothing.
 * The rule, when there is one, still supplies TDS and the payment parts even
 * when the rate comes from the partnership (partnership terms carry neither).
 *
 * `legacyPrecedence` keeps a record made before partnership terms were used on
 * the precedence it was made with (rule → prospect agreement).
 */
export function computeCommission({
  rule = null,
  partnershipTerms = null,
  prospectAgreement = null,
  sale,
  sharePct,
  legacyPrecedence = false,
}) {
  const share = (Number(sharePct) || 0) / 100;
  const salePrice = Number(sale?.salePrice) || 0;
  const terms = !legacyPrecedence && isValidCommissionTerms(partnershipTerms) ? partnershipTerms : null;

  let source = 'none';
  let method = null;
  let value = null;
  let basis = null;
  let basisAmount = null;
  let fullAmount = 0;

  if (terms) {
    source = 'partnership_terms';
    method = terms.type;
    value = Number(terms.value);
    if (method === 'flat') {
      fullAmount = value;
    } else {
      basis = 'sale_price';
      basisAmount = salePrice;
      fullAmount = (salePrice * value) / 100;
    }
  } else if (rule) {
    source = 'commission_rule';
    if (rule.rate?.method === 'flat') {
      method = 'flat';
      value = rule.rate.flatAmount || 0;
      fullAmount = value;
    } else {
      method = 'percentage';
      value = rule.rate?.percentage || 0;
      basis = rule.rate?.basis === 'base_price' ? 'base_price' : 'sale_price';
      basisAmount =
        basis === 'base_price' ? sale?.costSheetSnapshot?.basePrice || salePrice : salePrice;
      fullAmount = (basisAmount * value) / 100;
    }
  } else if (prospectAgreement && prospectAgreement.type && prospectAgreement.value != null) {
    source = 'prospect_agreement';
    method = prospectAgreement.type;
    value = Number(prospectAgreement.value) || 0;
    if (method === 'flat') {
      fullAmount = value;
    } else if (method === 'percentage') {
      basis = 'sale_price';
      basisAmount = salePrice;
      fullAmount = (salePrice * value) / 100;
    }
  }

  const tdsPercent = rule?.tdsPercent || 0;
  const grossAmount = Math.round(fullAmount * share);
  const tdsAmount = Math.round((grossAmount * tdsPercent) / 100);
  const netAmount = grossAmount - tdsAmount;

  let payouts;
  const tranches = rule?.payout?.schedule === 'tranches' ? rule.payout.tranches || [] : [];
  if (tranches.length > 0) {
    // The last part takes the remainder so the parts always add up to netAmount.
    let allocated = 0;
    payouts = tranches.map((t, i) => {
      const isLast = i === tranches.length - 1;
      const amount = isLast ? netAmount - allocated : Math.round((netAmount * (t.percentage || 0)) / 100);
      allocated += amount;
      return { label: t.label, amount, trigger: t.trigger, status: 'pending', paidAmount: 0 };
    });
  } else {
    payouts = [{ label: 'Full commission', amount: netAmount, trigger: 'on_booking', status: 'pending', paidAmount: 0 }];
  }

  const ruleName = source === 'commission_rule' ? rule?.name || '' : '';
  return {
    grossAmount,
    tdsAmount,
    netAmount,
    payouts,
    rateSource: source,
    rateUsed: {
      method,
      value,
      basis,
      basisAmount,
      tdsPercent,
      ruleName,
      label: rateLabel({ source, method, value, basis, ruleName }),
    },
  };
}

// ─── Payments ────────────────────────────────────────────────────────────────

const METHOD_HELP = 'Choose how it was paid: bank transfer, UPI, cheque, cash or other.';

/**
 * Check one payment and return it in a fixed shape.
 * Accepts the field names the screens already send (reference, method, paidAt)
 * and the fuller ones (amount, paymentDate, mode, referenceNumber).
 *
 * @param {object} input
 * @param {object} opts
 * @param {number} opts.outstanding     what is still unpaid
 * @param {string|null} [opts.defaultMethod] used when no mode is sent; null = mode is required
 * @param {boolean} [opts.defaultAmountToOutstanding] a missing amount means "all that is outstanding"
 * @param {Date} [opts.now]
 * @returns {{ amount: number, paidAt: Date, method: string, reference: string, note: string }}
 */
export function normalisePayment(input, { outstanding, defaultMethod = null, defaultAmountToOutstanding = true, now = new Date() } = {}) {
  const body = input || {};
  const due = roundMoney(outstanding);
  if (!(due > 0)) throw httpError(409, 'Nothing is outstanding here, so there is nothing to pay.');

  const rawAmount = body.amount;
  let amount;
  if (rawAmount === undefined || rawAmount === null || rawAmount === '') {
    if (!defaultAmountToOutstanding) throw httpError(400, 'Enter the amount that was paid.');
    amount = due;
  } else {
    amount = roundMoney(rawAmount);
    if (!Number.isFinite(Number(rawAmount)) || !(amount > 0)) {
      throw httpError(400, 'Enter the amount that was paid. It must be more than zero.');
    }
  }
  if (amount > due + MONEY_EPSILON) {
    throw httpError(400, `You cannot pay more than what is outstanding. Outstanding is ${rupees(due)}.`);
  }

  const rawDate = body.paidAt ?? body.paymentDate ?? body.paidOn;
  let paidAt = now;
  if (rawDate !== undefined && rawDate !== null && rawDate !== '') {
    paidAt = new Date(rawDate);
    if (Number.isNaN(paidAt.getTime())) throw httpError(400, 'The payment date is not a valid date.');
    if (paidAt.getTime() > now.getTime() + 24 * 60 * 60 * 1000) {
      throw httpError(400, 'The payment date cannot be in the future.');
    }
  }

  const method = body.method || body.mode || defaultMethod;
  if (!method) throw httpError(400, METHOD_HELP);
  if (!PAYMENT_METHODS.includes(method)) throw httpError(400, METHOD_HELP);

  const reference = String(body.reference ?? body.referenceNumber ?? body.utr ?? '').trim();
  if (!reference) {
    throw httpError(400, 'Enter the payment reference: the UTR, cheque number or receipt number.');
  }

  return { amount, paidAt, method, reference, note: String(body.note ?? body.notes ?? '').trim() };
}

/** Total, paid and outstanding for one commission invoice (works for invoices paid before part payment existed). */
export function invoicePaymentFigures(invoice) {
  const total = roundMoney(invoice?.netPayable);
  const lines = invoice?.payments || [];
  let paid;
  if (lines.length > 0) paid = roundMoney(lines.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  else if (invoice?.status === 'paid') paid = total;
  else paid = roundMoney(invoice?.amountPaid);
  const closed = ['cancelled', 'rejected'].includes(invoice?.status);
  const outstanding = closed ? 0 : Math.max(0, roundMoney(total - paid));
  let paymentStatus = 'unpaid';
  if (paid > 0) paymentStatus = total - paid <= MONEY_EPSILON ? 'paid' : 'partly_paid';
  return { total, paid, outstanding, paymentStatus };
}

/** What one part of a commission record has been paid so far. */
export const payoutPaidAmount = (payout) =>
  payout?.status === 'paid' ? Number(payout.amount) || 0 : roundMoney(payout?.paidAmount);

/** Net (after TDS), paid and outstanding for one commission record. */
export function recordPaymentFigures(record) {
  const payouts = record?.payouts || [];
  const net = roundMoney(payouts.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const paid = roundMoney(payouts.reduce((s, p) => s + payoutPaidAmount(p), 0));
  return { net, paid, outstanding: Math.max(0, roundMoney(net - paid)) };
}

/** Pure version of CommissionRecord#recomputeStatus (a cancelled record stays cancelled). */
export function recordStatusFromPayouts(record) {
  if (record.status === 'cancelled') return 'cancelled';
  const payouts = record.payouts || [];
  const fullyPaid = payouts.filter((p) => p.status === 'paid').length;
  if (payouts.length > 0 && fullyPaid === payouts.length) return 'paid';
  if (payouts.some((p) => payoutPaidAmount(p) > 0 || p.status === 'paid')) return 'partially_paid';
  return 'accrued';
}

/**
 * Put `amount` against the unpaid parts of a record, oldest part first (or only
 * the part at `payoutIndex`). Mutates the payouts. A part becomes 'paid' only
 * when it is paid in full.
 * @returns {{ lines: Array<{ payoutIndex: number, label: string, amount: number }>, allocated: number, unallocated: number }}
 */
export function allocateToPayouts(payouts, amount, { payoutIndex = null, paidOn = new Date(), paidBy = null, closeZeroParts = false } = {}) {
  let left = roundMoney(amount);
  const lines = [];
  (payouts || []).forEach((p, i) => {
    if (payoutIndex !== null && i !== payoutIndex) return;
    if (p.status === 'paid') return;
    const due = roundMoney((Number(p.amount) || 0) - roundMoney(p.paidAmount));
    if (due <= MONEY_EPSILON) {
      // A ₹0 part (no rate found): closed only when the caller says the whole commission is settled.
      if (closeZeroParts) {
        p.status = 'paid';
        p.paidOn = paidOn;
        p.paidBy = paidBy;
        lines.push({ payoutIndex: i, label: p.label, amount: 0 });
      }
      return;
    }
    if (left <= MONEY_EPSILON) return;
    const take = Math.min(due, left);
    p.paidAmount = roundMoney(roundMoney(p.paidAmount) + take);
    left = roundMoney(left - take);
    if ((Number(p.amount) || 0) - p.paidAmount <= MONEY_EPSILON) {
      p.paidAmount = Number(p.amount) || 0;
      p.status = 'paid';
    }
    p.paidOn = paidOn;
    p.paidBy = paidBy;
    lines.push({ payoutIndex: i, label: p.label, amount: roundMoney(take) });
  });
  const allocated = roundMoney(lines.reduce((s, l) => s + l.amount, 0));
  return { lines, allocated, unallocated: left };
}

/** How much of a record's commission an invoice covers: baseAmount out of grossAmount, at most all of it. */
export function invoiceCoverage(record, invoice) {
  const gross = Number(record?.grossAmount) || 0;
  const base = Number(invoice?.baseAmount) || 0;
  if (gross <= 0) return 1;
  return Math.min(1, base / gross);
}

const settledByInvoice = (record, invoiceId) =>
  roundMoney(
    (record?.payments || [])
      .filter((line) => sameId(line.invoice, invoiceId))
      .reduce((s, line) => s + (Number(line.amount) || 0), 0)
  );

/**
 * What an invoice should have settled on its commission record once
 * `cumulativePaid` of the invoice has been paid, and what is still to be applied.
 * Target-based, so applying it twice changes nothing and a missed step is
 * caught up by the next payment.
 */
export function planInvoiceSettlement(record, invoice, cumulativePaid) {
  const { net, outstanding } = recordPaymentFigures(record);
  const total = roundMoney(invoice?.netPayable);
  const paidFraction = total > 0 ? Math.min(1, roundMoney(cumulativePaid) / total) : 1;
  const coverage = invoiceCoverage(record, invoice);
  const invoiceFullyPaid = total - roundMoney(cumulativePaid) <= MONEY_EPSILON;
  const target = roundMoney(net * coverage * paidFraction);
  const already = settledByInvoice(record, invoice?._id);
  const amount = Math.max(0, roundMoney(target - already));
  return {
    target,
    already,
    amount,
    coverage,
    invoiceFullyPaid,
    coversWholeCommission: coverage >= 1,
    recordOutstanding: outstanding,
    exceedsBy: Math.max(0, roundMoney(amount - outstanding)),
  };
}

/**
 * Record a payment on a commission record (mutates it): pays the parts, adds
 * one payment line per part touched, a history note, and the new status.
 */
export function applyPaymentToRecord(record, {
  amount, paidAt, method, reference, payoutIndex = null, invoiceId = null, invoiceNumber = '',
  userId = null, closeZeroParts = false, now = new Date(),
}) {
  const { lines, allocated, unallocated } = allocateToPayouts(record.payouts, amount, {
    payoutIndex, paidOn: paidAt, paidBy: userId, closeZeroParts,
  });
  if (!record.payments) record.payments = [];
  for (const line of lines) {
    record.payments.push({
      amount: line.amount,
      paidOn: paidAt,
      method,
      reference,
      payoutIndex: line.payoutIndex,
      invoice: invoiceId,
      recordedBy: userId,
      recordedAt: now,
    });
  }
  if (lines.length > 0) {
    const parts = lines.map((l) => `"${l.label}" ${rupees(l.amount)}`).join(', ');
    record.history.push({
      by: userId,
      action: invoiceId ? 'payout_paid_via_invoice' : 'payout_paid',
      note: invoiceId
        ? `Invoice ${invoiceNumber} payment (ref ${reference}) settled ${parts}.`
        : `Payment recorded (ref ${reference}): ${parts}.`,
    });
  }
  record.status = recordStatusFromPayouts(record);
  return { lines, allocated, unallocated };
}

// ─── The channel partner's own ledger (Prospect.commission) ─────────────────

/** Status of the CP's ledger after a payment. A written-off ledger is left alone. */
export function cpLedgerStatus({ currentStatus, expectedAmount, payments = [], recordFullyPaid = false }) {
  if (currentStatus === 'written_off') return 'written_off';
  const totalPaid = payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  if (recordFullyPaid && totalPaid > 0) return 'paid';
  if (totalPaid <= 0) return 'pending';
  if (expectedAmount != null && totalPaid >= expectedAmount) return 'paid';
  return 'partially_paid';
}

// ─── Do the totals agree? ────────────────────────────────────────────────────

/**
 * Given a commission record and the invoices raised against it, do the totals
 * agree? Optionally also the payments copied to the channel partner's ledger.
 *
 * @param {object} record              CommissionRecord (plain or document)
 * @param {object[]} invoices          its CommissionInvoices (any status)
 * @param {object} [opts]
 * @param {object[]|null} [opts.cpPayments] Prospect.commission.payments, to check the copy
 * @param {number} [opts.tolerance]    rupees of rounding allowed (default 1)
 * @returns {{ ok: boolean, issues: Array<{ code: string, message: string }>, figures: object }}
 */
export function checkCommissionConsistency(record, invoices = [], { cpPayments = null, tolerance = 1 } = {}) {
  const issues = [];
  const add = (code, message) => issues.push({ code, message });
  const differs = (a, b) => Math.abs(roundMoney(a) - roundMoney(b)) > tolerance;

  const { net, paid, outstanding } = recordPaymentFigures(record);
  const lines = record?.payments || [];
  const linesTotal = roundMoney(lines.reduce((s, l) => s + (Number(l.amount) || 0), 0));
  const paidViaInvoices = roundMoney(lines.filter((l) => l.invoice).reduce((s, l) => s + (Number(l.amount) || 0), 0));
  // Paid before payment lines existed: a part is marked paid but no line says how.
  const legacy = lines.length === 0 && paid > 0;

  if (differs(net, record?.netAmount)) {
    add('parts_do_not_add_up', `The parts add up to ${rupees(net)} but the commission after TDS is ${rupees(record?.netAmount)}.`);
  }
  if (differs(roundMoney(record?.grossAmount) - roundMoney(record?.tdsAmount), record?.netAmount)) {
    add('tds_does_not_add_up', 'Commission minus TDS does not equal the amount to pay.');
  }
  if (!legacy && differs(linesTotal, paid)) {
    add('payments_do_not_match_parts', `Payments recorded add up to ${rupees(linesTotal)} but the parts show ${rupees(paid)} paid.`);
  }
  if (paid > net + tolerance) {
    add('overpaid', `${rupees(paid)} has been paid against a commission of ${rupees(net)}.`);
  }
  if (record?.status !== 'cancelled' && record?.status !== recordStatusFromPayouts(record)) {
    add('status_out_of_step', `The commission is marked "${record?.status}" but its parts say "${recordStatusFromPayouts(record)}".`);
  }

  let expectedFromInvoices = 0;
  let invoicedCoverage = 0;
  for (const inv of invoices || []) {
    if (['draft', 'rejected'].includes(inv.status)) continue;
    const fig = invoicePaymentFigures(inv);
    if (inv.status === 'cancelled' && fig.paid <= 0) continue;
    const name = inv.invoiceNumber || 'An invoice';
    const gross = Number(record?.grossAmount) || 0;
    if (gross > 0 && (Number(inv.baseAmount) || 0) > gross + tolerance) {
      add('invoice_above_commission', `${name} is for ${rupees(inv.baseAmount)} of commission but the commission record shows ${rupees(gross)}.`);
    }
    if (gross <= 0 && fig.paid > 0) {
      add('paid_invoice_zero_commission', `${name} has ${rupees(fig.paid)} paid but the commission record shows ₹0.`);
    }
    if (inv.status === 'paid' && fig.paymentStatus !== 'paid') {
      add('invoice_status_out_of_step', `${name} is marked paid but only ${rupees(fig.paid)} of ${rupees(fig.total)} is recorded.`);
    }
    invoicedCoverage += invoiceCoverage(record, inv);
    if (legacy) continue;
    const plan = planInvoiceSettlement(record, inv, fig.paid);
    expectedFromInvoices = roundMoney(expectedFromInvoices + plan.target);
    if (differs(plan.target, plan.already)) {
      add(
        'invoice_not_settled_on_record',
        `${name} has ${rupees(fig.paid)} of ${rupees(fig.total)} paid, which should settle ${rupees(plan.target)} of this commission, but ${rupees(plan.already)} is settled.`
      );
    }
  }
  if (legacy) {
    // Old data: all we can ask is that a fully paid invoice for the whole
    // commission left the whole commission paid.
    const fullInvoicePaid = (invoices || []).some(
      (inv) => inv.status === 'paid' && invoiceCoverage(record, inv) >= 1
    );
    if (fullInvoicePaid && outstanding > tolerance) {
      add('invoice_not_settled_on_record', `An invoice for the whole commission is paid but ${rupees(outstanding)} still shows as unpaid.`);
    }
  }
  if (invoicedCoverage > 1 + 1e-6 && (Number(record?.grossAmount) || 0) > 0) {
    add('invoiced_more_than_commission', 'The invoices together are for more than the whole commission.');
  }

  let cpLedgerFromInvoices = null;
  if (Array.isArray(cpPayments) && !legacy) {
    cpLedgerFromInvoices = roundMoney(
      cpPayments.filter((p) => p.commissionInvoice).reduce((s, p) => s + (Number(p.amount) || 0), 0)
    );
    if (differs(cpLedgerFromInvoices, paidViaInvoices)) {
      add('cp_ledger_out_of_step', `The channel partner's ledger shows ${rupees(cpLedgerFromInvoices)} received through invoices; the commission record shows ${rupees(paidViaInvoices)}.`);
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    figures: {
      net, paid, outstanding, paymentLinesTotal: linesTotal, paidViaInvoices,
      paidDirectly: roundMoney(linesTotal - paidViaInvoices),
      expectedFromInvoices, cpLedgerFromInvoices, legacy,
    },
  };
}
