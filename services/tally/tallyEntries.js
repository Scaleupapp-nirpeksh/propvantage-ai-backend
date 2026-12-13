// File: services/tally/tallyEntries.js
// Turns PropVantage records into Tally "entries": ledger masters (buyers,
// channel partners) and vouchers (sales, receipts, commission, commission
// payments). Pure: the caller loads the records; nothing here reads the
// database or the clock.
//
// Money rules:
//   - Figures are the server's own. Tax is never worked out here: GST is the
//     CGST / SGST / IGST the invoice stores; TDS is what the commission stores.
//   - The only arithmetic is rounding stored figures to whole paise. When that
//     leaves a voucher a paisa or two out, the difference goes to the
//     company's "Round off" ledger if it has one, otherwise to the sales (or
//     channel partner) line, never to a tax line. A gap of more than ₹1 means
//     the record itself does not add up: it is held back with the reason.
//   - Every voucher balances (debits = credits) or it is not written.

import crypto from 'crypto';
import { toPaise, tallyDate, cleanName, rupeesText, voucherImbalance } from './tallyXml.js';

export const ROUNDING_LIMIT_PAISE = 100; // ₹1

export const DEFAULT_SETTINGS = Object.freeze({
  buyerGroup: 'Sundry Debtors',
  partnerGroup: 'Sundry Creditors',
  salesLedger: '',
  cgstLedger: '',
  sgstLedger: '',
  igstLedger: '',
  roundOffLedger: '',
  bankLedger: '',
  cashLedger: '',
  projectBankLedgers: [], // [{ project, ledger }] — e.g. each project's RERA collection account
  commissionExpenseLedger: '',
  tdsLedger: '',
  commissionGstLedger: '',
  commissionBankLedger: '',
  voucherTypes: { sales: 'Sales', journal: 'Journal', receipt: 'Receipt', payment: 'Payment' },
  bookingVoucher: 'sales', // 'sales' | 'journal'
  include: { buyers: true, sales: true, receipts: true, commission: false },
  billWise: true,
  bankDetails: false,
});

const NAME_FIELDS = [
  'buyerGroup', 'partnerGroup', 'salesLedger', 'cgstLedger', 'sgstLedger', 'igstLedger', 'roundOffLedger',
  'bankLedger', 'cashLedger', 'commissionExpenseLedger', 'tdsLedger', 'commissionGstLedger', 'commissionBankLedger',
];

/** Fill gaps with defaults and tidy every name. Unknown keys are dropped. */
export const normaliseSettings = (raw = {}) => {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULT_SETTINGS };
  NAME_FIELDS.forEach((key) => {
    if (src[key] != null) out[key] = cleanName(src[key]);
  });
  if (!out.buyerGroup) out.buyerGroup = DEFAULT_SETTINGS.buyerGroup;
  if (!out.partnerGroup) out.partnerGroup = DEFAULT_SETTINGS.partnerGroup;
  const vt = src.voucherTypes && typeof src.voucherTypes === 'object' ? src.voucherTypes : {};
  out.voucherTypes = { ...DEFAULT_SETTINGS.voucherTypes };
  Object.keys(out.voucherTypes).forEach((key) => {
    const name = cleanName(vt[key]);
    if (name) out.voucherTypes[key] = name;
  });
  out.bookingVoucher = src.bookingVoucher === 'journal' ? 'journal' : 'sales';
  const inc = src.include && typeof src.include === 'object' ? src.include : {};
  out.include = { ...DEFAULT_SETTINGS.include };
  Object.keys(out.include).forEach((key) => {
    if (typeof inc[key] === 'boolean') out.include[key] = inc[key];
  });
  out.billWise = typeof src.billWise === 'boolean' ? src.billWise : DEFAULT_SETTINGS.billWise;
  out.bankDetails = typeof src.bankDetails === 'boolean' ? src.bankDetails : DEFAULT_SETTINGS.bankDetails;
  const seen = new Set();
  out.projectBankLedgers = (Array.isArray(src.projectBankLedgers) ? src.projectBankLedgers : [])
    .map((row) => ({ project: String(row?.project || '').trim(), ledger: cleanName(row?.ledger) }))
    .filter((row) => /^[a-f0-9]{24}$/i.test(row.project) && row.ledger && !seen.has(row.project) && seen.add(row.project));
  return out;
};

/** What must be filled in before a file can be made, in plain words. */
export const settingsProblems = (s) => {
  const problems = [];
  const inc = s.include || {};
  if (!inc.buyers && !inc.sales && !inc.receipts && !inc.commission) {
    problems.push('Choose at least one thing to send to Tally.');
  }
  if (inc.sales && !s.salesLedger) problems.push('Fill in your sales ledger name.');
  if (inc.receipts && !s.bankLedger) problems.push('Fill in the bank ledger that buyer payments go into.');
  if (inc.commission) {
    if (!s.commissionExpenseLedger) problems.push('Fill in your commission (brokerage) expense ledger name.');
    if (!s.commissionBankLedger && !s.bankLedger) problems.push('Fill in the bank ledger that commission is paid from.');
  }
  return problems;
};

// ─── Names ──────────────────────────────────────────────────────────────────

/** "Rohan Shah - B-602 Skyline": the buyer, the unit and the project, so two buyers never share a ledger. */
export const buyerLedgerBaseName = ({ buyerName, unitLabel, projectName }) => {
  const who = cleanName(buyerName, 60) || 'Buyer';
  const where = [cleanName(unitLabel, 20), cleanName(projectName, 30)].filter(Boolean).join(' ');
  return cleanName(where ? `${who} - ${where}` : who);
};

/** The name itself, or the name with " (2)", " (3)"… when it is already taken (case does not matter). */
export const uniqueName = (base, taken) => {
  const name = cleanName(base) || 'Unnamed';
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = ` (${n})`;
    const candidate = `${cleanName(name, 99 - suffix.length)}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${cleanName(name, 80)} (${crypto.randomBytes(3).toString('hex')})`;
};

const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const cleanPan = (v) => {
  const s = String(v || '').toUpperCase().replace(/\s+/g, '');
  return PAN_RE.test(s) ? s : '';
};
export const cleanGstin = (v) => {
  const s = String(v || '').toUpperCase().replace(/\s+/g, '');
  return GSTIN_RE.test(s) ? s : '';
};

/** Split a free-text address into Tally's address lines (at most 5, about 60 characters each). */
export const addressLines = (text) => {
  const raw = String(text || '').replace(/\r/g, '');
  if (!raw.trim()) return [];
  const parts = raw.includes('\n') ? raw.split('\n') : raw.split(',');
  const lines = [];
  let current = '';
  parts.map((p) => cleanName(p, 200)).filter(Boolean).forEach((part) => {
    const joined = current ? `${current}, ${part}` : part;
    if (joined.length <= 60 || !current) current = joined;
    else { lines.push(current); current = part; }
  });
  if (current) lines.push(current);
  return lines.slice(0, 5).map((l) => cleanName(l, 99));
};

// ─── Masters ────────────────────────────────────────────────────────────────

export const buyerMaster = (booking, ledgerName, s) => ({
  kind: 'buyer',
  part: 'masters',
  key: String(booking.saleId),
  projectId: booking.projectId ? String(booking.projectId) : null,
  label: ledgerName,
  date: tallyDate(booking.bookingDate),
  master: {
    name: ledgerName,
    parent: s.buyerGroup,
    mailingName: cleanName(booking.buyerName, 99),
    address: addressLines(booking.address),
    state: cleanName(booking.state, 40),
    pincode: cleanName(booking.pincode, 10),
    pan: cleanPan(booking.pan),
    gstin: cleanGstin(booking.gstin),
    billWise: Boolean(s.billWise),
  },
});

export const partnerMaster = (partner, ledgerName, s) => ({
  kind: 'partner',
  part: 'masters',
  key: String(partner.key),
  projectId: null,
  label: ledgerName,
  date: null,
  master: {
    name: ledgerName,
    parent: s.partnerGroup,
    mailingName: cleanName(partner.legalName || partner.firmName, 99),
    address: addressLines(partner.address),
    state: '',
    pincode: '',
    pan: cleanPan(partner.pan),
    gstin: cleanGstin(partner.gstin),
    billWise: Boolean(s.billWise),
  },
});

// ─── Vouchers ───────────────────────────────────────────────────────────────

const held = (kind, key, label, reason, extra = {}) => ({ heldBack: { kind, key: String(key), label, reason, ...extra } });

const INVOICE_WORDS = {
  booking_invoice: 'booking invoice',
  milestone_invoice: 'demand',
  final_invoice: 'final demand',
  adjustment_invoice: 'adjustment',
  additional_charges: 'additional charges',
};

const where = (booking) => [booking?.unitLabel, booking?.projectName].filter(Boolean).join(', ');

/**
 * A sale (or journal) voucher for one invoice raised in PropVantage.
 * @param {object} invoice  lean Invoice
 * @param {object} booking  { buyerName, unitLabel, projectName }
 * @param {string} party    the buyer's ledger name in Tally
 */
export const saleVoucher = (invoice, booking, party, s) => {
  const key = String(invoice._id);
  const number = cleanName(invoice.invoiceNumber, 40) || `PV-${key.slice(-8).toUpperCase()}`;
  const label = `Invoice ${number} — ${booking?.buyerName || 'buyer'}`;
  const date = tallyDate(invoice.invoiceDate);
  const fs = invoice.financialSummary || {};
  const totalP = toPaise(fs.totalAmount);
  const base = { date, amountPaise: totalP };

  if (invoice.type === 'cancellation_invoice') {
    return held('sale', key, label, 'Cancellation invoices are not sent. Enter the credit note in Tally by hand.', base);
  }
  if (!date) return held('sale', key, label, 'This invoice has no date.', base);
  if (!(totalP > 0)) return held('sale', key, label, 'This invoice comes to ₹0, so there is nothing to send.', base);

  const gstTotalRaw = Number(fs.totalGstAmount) || 0;
  const parts = [
    { name: 'CGST', ledger: s.cgstLedger, raw: Number(fs.cgstAmount) || 0 },
    { name: 'SGST', ledger: s.sgstLedger, raw: Number(fs.sgstAmount) || 0 },
    { name: 'IGST', ledger: s.igstLedger, raw: Number(fs.igstAmount) || 0 },
  ];
  const splitRaw = parts.reduce((sum, p) => sum + p.raw, 0);
  if (gstTotalRaw > 0 && Math.abs(splitRaw - gstTotalRaw) > 0.01) {
    return held('sale', key, label,
      `GST on this invoice (${rupeesText(toPaise(gstTotalRaw))}) is not split into CGST, SGST and IGST in PropVantage, so it was left out. Enter it in Tally by hand.`, base);
  }
  const missing = parts.find((p) => p.raw > 0 && !p.ledger);
  if (missing) {
    return held('sale', key, label, `Your ${missing.name} ledger name is not filled in. Fill it in under "Your Tally names" and make the file again.`, base);
  }

  // Round each stored tax figure to paise; keep their sum equal to the stored total.
  const gstTotalP = toPaise(gstTotalRaw > 0 ? gstTotalRaw : splitRaw);
  parts.forEach((p) => { p.paise = toPaise(p.raw); });
  const drift = gstTotalP - parts.reduce((sum, p) => sum + p.paise, 0);
  if (drift !== 0) {
    const last = [...parts].reverse().find((p) => p.paise > 0);
    if (last && Math.abs(drift) <= 2) last.paise += drift;
  }

  const revenueStoredP = toPaise(fs.subtotal) - toPaise(fs.discountAmount);
  const gap = totalP - gstTotalP - revenueStoredP;
  if (Math.abs(gap) > ROUNDING_LIMIT_PAISE) {
    return held('sale', key, label,
      `This invoice does not add up in PropVantage: charges ${rupeesText(revenueStoredP)} plus GST ${rupeesText(gstTotalP)} is not its total of ${rupeesText(totalP)}. Correct the invoice first.`, base);
  }
  const useRoundOff = gap !== 0 && Boolean(s.roundOffLedger);
  const revenueP = useRoundOff ? revenueStoredP : totalP - gstTotalP;
  if (!(revenueP > 0)) return held('sale', key, label, 'This invoice has no charges before GST, so it was left out.', base);

  const lines = [
    { ledger: party, dr: totalP, isParty: true, bill: s.billWise ? { type: 'New Ref', name: number } : null },
    { ledger: s.salesLedger, cr: revenueP },
    ...parts.filter((p) => p.paise > 0).map((p) => ({ ledger: p.ledger, cr: p.paise })),
  ];
  if (useRoundOff) lines.push(gap > 0 ? { ledger: s.roundOffLedger, cr: gap } : { ledger: s.roundOffLedger, dr: -gap });

  const kindWords = INVOICE_WORDS[invoice.type] || 'invoice';
  const voucher = {
    remoteId: `PV-SALE-${key}`,
    voucherType: s.bookingVoucher === 'journal' ? s.voucherTypes.journal : s.voucherTypes.sales,
    date,
    number,
    reference: number,
    party,
    narration: `${number} (${kindWords}) for ${where(booking) || 'the booking'}, ${booking?.buyerName || ''}. From PropVantage.`.replace(', .', '.'),
    lines,
  };
  return { entry: { kind: 'sale', part: 'vouchers', key, label, date, amountPaise: totalP, projectId: invoice.project ? String(invoice.project) : null, voucher } };
};

const METHOD_WORDS = {
  cash: 'Cash',
  cheque: 'Cheque',
  bank_transfer: 'Bank transfer',
  online_payment: 'Online payment',
  card_payment: 'Card',
  demand_draft: 'Demand draft',
  home_loan: 'Home loan disbursal',
  upi: 'UPI',
  other: 'Other',
};

const TRANSACTION_TYPE = {
  cheque: 'Cheque',
  demand_draft: 'Others',
  bank_transfer: 'e-Fund Transfer',
  online_payment: 'e-Fund Transfer',
  home_loan: 'e-Fund Transfer',
  upi: 'e-Fund Transfer',
  card_payment: 'Others',
};

/** The UTR, cheque, DD or loan reference a buyer payment carries. */
export const paymentReference = (txn) => {
  const d = txn?.paymentMethodDetails || {};
  const pick = [d.chequeNumber, d.referenceNumber, d.transactionId, d.gatewayTransactionId, d.ddNumber, d.loanReferenceNumber, d.receiptNumber]
    .map((v) => cleanName(v, 40))
    .find(Boolean);
  return pick || '';
};

/** Which of the company's bank ledgers a payment on this project goes to. Null when none fits. */
export const bankLedgerFor = (s, projectId, method, { commission = false } = {}) => {
  if (method === 'cash') return s.cashLedger || null;
  if (commission) return s.commissionBankLedger || s.bankLedger || null;
  const row = (s.projectBankLedgers || []).find((r) => r.project === String(projectId || ''));
  return row?.ledger || s.bankLedger || null;
};

const bankAllocation = (s, method, reference, extra = {}) => {
  if (!s.bankDetails || method === 'cash') return null;
  return {
    transactionType: TRANSACTION_TYPE[method] || 'Others',
    instrumentNumber: reference || '',
    ...extra,
  };
};

/**
 * A receipt voucher for one buyer payment recorded in PropVantage.
 * @param {object} txn      lean PaymentTransaction
 * @param {object} booking  { buyerName, unitLabel, projectName }
 * @param {string} party    the buyer's ledger name in Tally
 */
export const receiptVoucher = (txn, booking, party, s) => {
  const key = String(txn._id);
  const number = cleanName(txn.receiptNumber && txn.receiptNumber.length <= 30 ? txn.receiptNumber : txn.transactionNumber, 40)
    || `PV-${key.slice(-8).toUpperCase()}`;
  const label = `Payment ${number} — ${booking?.buyerName || 'buyer'}`;
  const date = tallyDate(txn.paymentDate);
  const amountP = toPaise(txn.amount);
  const base = { date, amountPaise: amountP };
  if (!date) return held('receipt', key, label, 'This payment has no date.', base);
  if (!(amountP > 0)) return held('receipt', key, label, 'This payment is ₹0, so there is nothing to send.', base);
  const bank = bankLedgerFor(s, txn.project, txn.paymentMethod);
  if (!bank) {
    return held('receipt', key, label, txn.paymentMethod === 'cash'
      ? 'This is a cash payment and your Cash ledger name is not filled in. Fill it in under "Your Tally names".'
      : 'No bank ledger is chosen for this project. Fill it in under "Your Tally names".', base);
  }
  const reference = paymentReference(txn);
  const method = METHOD_WORDS[txn.paymentMethod] || 'Payment';
  const lines = [
    { ledger: party, cr: amountP, isParty: true, bill: s.billWise ? { type: 'On Account' } : null },
    { ledger: bank, dr: amountP, bank: bankAllocation(s, txn.paymentMethod, reference, { bankName: cleanName(txn.paymentMethodDetails?.bankName, 60) }) },
  ];
  const voucher = {
    remoteId: `PV-RCPT-${key}`,
    voucherType: s.voucherTypes.receipt,
    date,
    number,
    reference,
    party,
    narration: `Received from ${booking?.buyerName || 'the buyer'} for ${where(booking) || 'the booking'}. ${method}${reference ? ` ${reference}` : ''}. PropVantage receipt ${number}.`,
    lines,
  };
  return { entry: { kind: 'receipt', part: 'vouchers', key, label, date, amountPaise: amountP, projectId: txn.project ? String(txn.project) : null, voucher } };
};

/**
 * Commission payable, from the channel partner's own invoice (approved or paid):
 * expense + GST charged by the partner, less TDS kept back, owed to the partner.
 */
export const commissionFromInvoice = (ci, ctx, party, s) => {
  const key = `inv-${ci._id}`;
  const number = cleanName(ci.invoiceNumber, 40) || `CP-${String(ci._id).slice(-8).toUpperCase()}`;
  const label = `Commission bill ${number} — ${ctx.partnerName}`;
  const date = tallyDate(ci.decidedAt || ci.submittedAt || ci.createdAt);
  const baseP = toPaise(ci.baseAmount);
  const gstP = toPaise(ci.gstAmount);
  const tdsP = toPaise(ci.tdsAmount);
  const netP = toPaise(ci.netPayable);
  const base = { date, amountPaise: netP };
  if (!date) return held('commission', key, label, 'This commission bill has no date.', base);
  if (!(baseP > 0)) return held('commission', key, label, 'This commission bill is ₹0, so there is nothing to send.', base);
  if (gstP > 0 && !s.commissionGstLedger) {
    return held('commission', key, label, 'The partner charged GST and your "GST on commission" ledger name is not filled in.', base);
  }
  if (tdsP > 0 && !s.tdsLedger) return held('commission', key, label, 'TDS was kept back and your TDS ledger name is not filled in.', base);
  const gap = baseP + gstP - tdsP - netP;
  if (Math.abs(gap) > ROUNDING_LIMIT_PAISE) {
    return held('commission', key, label,
      `This bill does not add up in PropVantage: ${rupeesText(baseP)} plus GST ${rupeesText(gstP)} less TDS ${rupeesText(tdsP)} is not ${rupeesText(netP)}.`, base);
  }
  const useRoundOff = gap !== 0 && Boolean(s.roundOffLedger);
  const partyP = useRoundOff ? netP : baseP + gstP - tdsP;
  const lines = [
    { ledger: s.commissionExpenseLedger, dr: baseP },
    ...(gstP > 0 ? [{ ledger: s.commissionGstLedger, dr: gstP }] : []),
    { ledger: party, cr: partyP, isParty: true, bill: s.billWise ? { type: 'New Ref', name: number } : null },
    ...(tdsP > 0 ? [{ ledger: s.tdsLedger, cr: tdsP }] : []),
  ];
  if (useRoundOff) lines.push(gap > 0 ? { ledger: s.roundOffLedger, cr: gap } : { ledger: s.roundOffLedger, dr: -gap });
  const voucher = {
    remoteId: `PV-COMM-${key}`,
    voucherType: s.voucherTypes.journal,
    date,
    number,
    reference: number,
    party,
    narration: `Commission bill ${number} from ${ctx.partnerName} for ${ctx.bookingWords || 'a booking'}.${tdsP > 0 ? ` TDS ${rupeesText(tdsP)} kept back.` : ''} From PropVantage.`,
    lines,
  };
  return { entry: { kind: 'commission', part: 'vouchers', key, label, date, amountPaise: partyP, projectId: ctx.projectId || null, voucher, billName: number } };
};

/** Commission payable from PropVantage's own commission record (no partner bill): expense, less TDS, owed to the partner. */
export const commissionFromRecord = (rec, ctx, party, s) => {
  const key = `rec-${rec._id}`;
  const number = `PV-COMM-${String(rec._id).slice(-8).toUpperCase()}`;
  const label = `Commission ${number} — ${ctx.partnerName}`;
  const date = tallyDate(ctx.date || rec.createdAt);
  const grossP = toPaise(rec.grossAmount);
  const tdsP = toPaise(rec.tdsAmount);
  const netP = toPaise(rec.netAmount);
  const base = { date, amountPaise: netP };
  if (!date) return held('commission', key, label, 'This commission has no date.', base);
  if (!(grossP > 0)) return held('commission', key, label, 'This commission is ₹0, so there is nothing to send.', base);
  if (tdsP > 0 && !s.tdsLedger) return held('commission', key, label, 'TDS was kept back and your TDS ledger name is not filled in.', base);
  const gap = grossP - tdsP - netP;
  if (Math.abs(gap) > ROUNDING_LIMIT_PAISE) {
    return held('commission', key, label,
      `This commission does not add up in PropVantage: ${rupeesText(grossP)} less TDS ${rupeesText(tdsP)} is not ${rupeesText(netP)}.`, base);
  }
  const useRoundOff = gap !== 0 && Boolean(s.roundOffLedger);
  const partyP = useRoundOff ? netP : grossP - tdsP;
  const lines = [
    { ledger: s.commissionExpenseLedger, dr: grossP },
    { ledger: party, cr: partyP, isParty: true, bill: s.billWise ? { type: 'New Ref', name: number } : null },
    ...(tdsP > 0 ? [{ ledger: s.tdsLedger, cr: tdsP }] : []),
  ];
  if (useRoundOff) lines.push(gap > 0 ? { ledger: s.roundOffLedger, cr: gap } : { ledger: s.roundOffLedger, dr: -gap });
  const voucher = {
    remoteId: `PV-COMM-${key}`,
    voucherType: s.voucherTypes.journal,
    date,
    number,
    reference: number,
    party,
    narration: `Commission to ${ctx.partnerName} for ${ctx.bookingWords || 'a booking'}.${tdsP > 0 ? ` TDS ${rupeesText(tdsP)} kept back.` : ''} From PropVantage.`,
    lines,
  };
  return { entry: { kind: 'commission', part: 'vouchers', key, label, date, amountPaise: partyP, projectId: ctx.projectId || null, voucher, billName: number } };
};

/**
 * A payment voucher for one commission payment.
 * @param {object} p { key, number, amount, paidOn, method, reference, billName, partnerName, bookingWords, projectId }
 */
export const commissionPaymentVoucher = (p, party, s) => {
  const key = String(p.key);
  const amountP = toPaise(p.amount);
  const date = tallyDate(p.paidOn);
  const reference = cleanName(p.reference, 40);
  const label = `Commission paid to ${p.partnerName}${reference ? ` (${reference})` : ''}`;
  const base = { date, amountPaise: amountP };
  if (!date) return held('commission_payment', key, label, 'This payment has no date.', base);
  if (!(amountP > 0)) return held('commission_payment', key, label, 'This payment is ₹0, so there is nothing to send.', base);
  const bank = bankLedgerFor(s, p.projectId, p.method, { commission: true });
  if (!bank) {
    return held('commission_payment', key, label, p.method === 'cash'
      ? 'This was paid in cash and your Cash ledger name is not filled in.'
      : 'No bank ledger is chosen for commission payments.', base);
  }
  const lines = [
    { ledger: party, dr: amountP, isParty: true, bill: s.billWise ? (p.billName ? { type: 'Agst Ref', name: p.billName } : { type: 'On Account' }) : null },
    { ledger: bank, cr: amountP, bank: bankAllocation(s, p.method, reference) },
  ];
  const method = METHOD_WORDS[p.method] || 'Payment';
  const voucher = {
    remoteId: `PV-CPAY-${key}`,
    voucherType: s.voucherTypes.payment,
    date,
    number: cleanName(p.number, 40) || `PV-CPAY-${key.slice(-12).toUpperCase()}`,
    reference,
    party,
    narration: `Commission paid to ${p.partnerName}${p.bookingWords ? ` for ${p.bookingWords}` : ''}. ${method}${reference ? ` ${reference}` : ''}. From PropVantage.`,
    lines,
  };
  return { entry: { kind: 'commission_payment', part: 'vouchers', key, label, date, amountPaise: amountP, projectId: p.projectId || null, voucher } };
};

// ─── Telling a change ───────────────────────────────────────────────────────

/**
 * What decides "changed since it was sent": the money, dates, names and
 * numbers. Wording (narration) is left out so a reworded sentence never
 * sends a voucher twice.
 */
export const fingerprintOf = (entry) => {
  const material = entry.part === 'masters'
    ? { kind: entry.kind, master: entry.master }
    : {
      kind: entry.kind,
      voucherType: entry.voucher.voucherType,
      date: entry.voucher.date,
      number: entry.voucher.number,
      reference: entry.voucher.reference,
      lines: entry.voucher.lines.map((l) => [l.ledger, l.dr || 0, l.cr || 0, l.bill?.type || '', l.bill?.name || '']),
    };
  return crypto.createHash('sha1').update(JSON.stringify(material)).digest('hex').slice(0, 20);
};

/** True when a voucher's debits equal its credits and every line names a ledger. */
export const voucherIsSound = (voucher) =>
  voucherImbalance(voucher) === 0 &&
  (voucher.lines || []).length >= 2 &&
  voucher.lines.every((l) => l.ledger && ((l.dr > 0) !== (l.cr > 0)));
