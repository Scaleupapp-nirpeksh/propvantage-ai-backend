// File: utils/commissionInvoiceView.js
// Description: How a commission invoice is sent out, for each side. Pure — no
//   database access.
//
//   Channel partner side (cpInvoiceView) — an ALLOW-LIST, built field by field.
//   A new field on the invoice, the lead or the booking never reaches a channel
//   partner unless someone adds it here on purpose. The channel partner sees:
//     - its own invoice: number, status, amounts, dates, its own bank and tax
//       details, its own notes, the developer's reason for a rejection
//     - the client's name and phone the way utils/cpLeadView.js gives them
//       (its own prospect first; the developer's name and phone only when it
//       has no prospect of its own for the lead)
//     - the project name and the unit number
//     - the booking date, and the booking price ONLY when the commission is a
//       percentage of that price
//     - the developer's figure for this commission, through
//       cpCommissionRecordView
//     - each payment: amount, date, mode and reference
//   It never sees the developer's copy of the lead, anything else on the
//   booking, or who on the developer's staff approved or paid the invoice.
//
//   Developer side (developerInvoiceView) — the invoice as it is, except that
//   the channel partner's bank account number, PAN and GSTIN (which holds the
//   PAN) are shown in full only to people who pay commission
//   (canSeeFullPayoutDetails). Everyone else gets them with the middle hidden,
//   and `payoutDetailsHidden` says which it is.

import { cpClientFor, cpCommissionRecordView } from './cpLeadView.js';
import { maskAccountNumber, maskPan, maskGstin } from './channelPartnerView.js';

const isPopulated = (v) =>
  Boolean(v) && typeof v === 'object' && v._bsontype === undefined && !(v instanceof Date) && v._id !== undefined;

const idOf = (v) => {
  if (v === null || v === undefined) return null;
  return isPopulated(v) ? v._id : v;
};

const sameId = (a, b) => a != null && b != null && String(idOf(a)) === String(idOf(b));

const orgView = (org) => {
  if (!org) return null;
  if (!isPopulated(org)) return { _id: org };
  return { _id: org._id, name: org.name ?? null, type: org.type ?? null, city: org.city ?? null };
};

const personView = (user) => {
  if (!user) return null;
  if (!isPopulated(user)) return { _id: user };
  return { _id: user._id, firstName: user.firstName || '', lastName: user.lastName || '' };
};

/**
 * Is the commission a percentage of the booking price? Only then does the
 * channel partner need the booking price to check the figure.
 * The developer's commission record decides when it says where its rate came
 * from; for an older record (or none yet) the commission the channel partner
 * itself entered for the client decides.
 */
export const commissionIsPercentOfBookingPrice = (commissionRecord, prospect = null) => {
  const record = isPopulated(commissionRecord) ? commissionRecord : null;
  if (record && record.rateSource) {
    const rate = record.rateUsed || {};
    return rate.method === 'percentage' && (rate.basis || 'sale_price') === 'sale_price';
  }
  return isPopulated(prospect) && prospect.commissionAgreement?.type === 'percentage';
};

/** Every top-level key cpInvoiceView can return. Tests pin this list. */
export const CP_INVOICE_VIEW_FIELDS = Object.freeze([
  '_id', 'invoiceNumber', 'invoicePrefix', 'financialYear', 'status', 'currency',
  'baseAmount', 'gstPct', 'gstAmount', 'tdsPct', 'tdsAmount', 'netPayable',
  'amountPaid', 'outstandingAmount', 'paymentStatus',
  'cpOrg', 'developerOrg', 'partnership',
  'prospect', 'lead', 'client', 'project', 'unit', 'sale', 'commissionRecord',
  'cpParty', 'notes', 'decisionNote',
  'createdBy', 'submittedBy',
  'createdAt', 'updatedAt', 'submittedAt', 'decidedAt',
  'paidAt', 'paymentReference', 'paymentMethod', 'payments', 'history',
]);

/**
 * A commission invoice as the channel partner that raised it may read it.
 * `inv` is a plain invoice (after presentInvoice), populated or not.
 */
export const cpInvoiceView = (inv) => {
  if (!inv) return inv;
  const prospect = isPopulated(inv.prospect) ? inv.prospect : null;
  const lead = isPopulated(inv.lead) ? inv.lead : null;
  const sale = isPopulated(inv.sale) ? inv.sale : null;
  const record = isPopulated(inv.commissionRecord) ? inv.commissionRecord : null;
  const party = inv.cpParty || {};
  const showPrice = commissionIsPercentOfBookingPrice(record, prospect);

  return {
    _id: inv._id,
    invoiceNumber: inv.invoiceNumber ?? null,
    invoicePrefix: inv.invoicePrefix ?? null,
    financialYear: inv.financialYear || '',
    status: inv.status ?? null,
    currency: inv.currency || 'INR',

    baseAmount: inv.baseAmount ?? 0,
    gstPct: inv.gstPct ?? 0,
    gstAmount: inv.gstAmount ?? 0,
    tdsPct: inv.tdsPct ?? 0,
    tdsAmount: inv.tdsAmount ?? 0,
    netPayable: inv.netPayable ?? 0,
    amountPaid: inv.amountPaid ?? 0,
    outstandingAmount: inv.outstandingAmount ?? 0,
    paymentStatus: inv.paymentStatus ?? 'unpaid',

    cpOrg: orgView(inv.cpOrg),
    developerOrg: orgView(inv.developerOrg),
    partnership: idOf(inv.partnership),

    // The channel partner's own client record.
    prospect: prospect
      ? {
          _id: prospect._id,
          firstName: prospect.firstName || '',
          lastName: prospect.lastName || '',
          phone: prospect.phone || '',
          email: prospect.email || '',
          assignedAgent: prospect.assignedAgent ?? null,
        }
      : idOf(inv.prospect),
    // The developer's lead: its id only. The name and phone are in `client`.
    lead: inv.lead ? { _id: idOf(inv.lead) } : null,
    client: prospect || lead ? cpClientFor(lead, prospect) : null,
    project: sale && sale.project
      ? { _id: idOf(sale.project), name: isPopulated(sale.project) ? sale.project.name ?? null : null }
      : null,
    unit: sale && sale.unit
      ? { _id: idOf(sale.unit), unitNumber: isPopulated(sale.unit) ? sale.unit.unitNumber ?? null : null }
      : null,
    sale: inv.sale
      ? {
          _id: idOf(inv.sale),
          bookingDate: sale?.bookingDate || null,
          // Only when the commission is a percentage of the booking price.
          salePrice: sale && showPrice ? sale.salePrice ?? null : null,
        }
      : null,
    commissionRecord: record ? cpCommissionRecordView(record) : null,

    // The channel partner's own bank and tax details, as it entered them.
    cpParty: {
      legalName: party.legalName || '',
      gstin: party.gstin || '',
      pan: party.pan || '',
      bankAccountName: party.bankAccountName || '',
      bankAccountNumber: party.bankAccountNumber || '',
      bankIfsc: party.bankIfsc || '',
      bankName: party.bankName || '',
      address: party.address || '',
    },
    notes: inv.notes || '',
    decisionNote: inv.decisionNote || '',

    // The channel partner's own people. Who approved or paid is not sent.
    createdBy: personView(inv.createdBy),
    submittedBy: personView(inv.submittedBy),

    createdAt: inv.createdAt || null,
    updatedAt: inv.updatedAt || null,
    submittedAt: inv.submittedAt || null,
    decidedAt: inv.decidedAt || null,
    paidAt: inv.paidAt || null,
    paymentReference: inv.paymentReference || '',
    paymentMethod: inv.paymentMethod || '',
    payments: (Array.isArray(inv.payments) ? inv.payments : []).map((p) => ({
      amount: p?.amount ?? 0,
      paidAt: p?.paidAt || null,
      method: p?.method ?? null,
      reference: p?.reference || '',
    })),
    history: (Array.isArray(inv.history) ? inv.history : []).map((h) => ({
      at: h?.at || null,
      action: h?.action ?? null,
      note: h?.note || '',
      byChannelPartner: sameId(h?.byOrg, inv.cpOrg),
    })),
  };
};

/**
 * A commission invoice as a developer user may read it.
 * @param {object} inv plain invoice (after presentInvoice)
 * @param {{ full?: boolean }} [opts] full = the reader pays commission
 */
export const developerInvoiceView = (inv, { full = false } = {}) => {
  if (!inv || typeof inv !== 'object') return inv;
  const out = { ...inv };
  if (!full && out.cpParty) {
    out.cpParty = {
      ...out.cpParty,
      bankAccountNumber: maskAccountNumber(out.cpParty.bankAccountNumber),
      pan: maskPan(out.cpParty.pan),
      // A GSTIN holds the PAN inside it.
      gstin: maskGstin(out.cpParty.gstin),
    };
  }
  out.payoutDetailsHidden = !full;
  return out;
};
