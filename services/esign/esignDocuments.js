// File: services/esign/esignDocuments.js
// What can be sent for signing from each record, who would normally sign it,
// and the PDF itself.
//
// Existing PDFs are reused where they exist (cost sheet, demand letter = the
// customer invoice). Booking form, allotment letter, payment schedule, channel
// partner empanelment and brokerage invoice are drawn from the record's own
// data in the same plain style. Any document can instead be an uploaded PDF
// (the company's own letterhead), which is always preferred when given.

import Sale from '../../models/salesModel.js';
import Lead from '../../models/leadModel.js';
import ChannelPartner from '../../models/channelPartnerModel.js';
import CommissionInvoice from '../../models/commissionInvoiceModel.js';
import Invoice from '../../models/invoiceModel.js';
import Installment from '../../models/installmentModel.js';
import Organization from '../../models/organizationModel.js';
import '../../models/unitModel.js';
import '../../models/projectModel.js';
import {
  renderCostSheetPdf,
  renderInvoicePdf,
  renderTemplatePdf,
  formatINR,
  formatDate,
} from '../pdf/pdfService.js';
import { KIND_LABELS } from './esignEvidence.js';

export class SourceProblem extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SourceProblem';
    this.status = status;
  }
}

// Which documents each kind of record can produce without an upload.
export const GENERATED_KINDS = {
  sale: ['cost_sheet', 'booking_form', 'allotment_letter', 'payment_schedule', 'demand_letter'],
  lead: [],
  channel_partner: ['cp_agreement'],
  commission_invoice: ['brokerage_invoice'],
  none: [],
};

// Which records each organisation type may send from.
export const LINKS_FOR_ORG_TYPE = {
  builder: ['sale', 'lead', 'channel_partner', 'commission_invoice', 'none'],
  channel_partner: ['commission_invoice', 'none'],
};

const fullName = (p) => [p?.firstName, p?.lastName].filter(Boolean).join(' ').trim();

const unitText = (unit) =>
  unit
    ? [unit.unitNumber && `Unit ${unit.unitNumber}`, unit.floor != null && `Floor ${unit.floor}`, unit.type].filter(Boolean).join(', ')
    : '';

const isEmail = (v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());

/** Buyer and co-applicants of a lead, as suggested signers (only people with an email). */
const buyersOf = (lead) => {
  if (!lead) return [];
  const list = [];
  const buyerName = fullName(lead);
  list.push({ name: buyerName, email: lead.email || '', phone: lead.phone || '', role: 'buyer', hasEmail: isEmail(lead.email) });
  for (const c of lead.coApplicants || []) {
    if (!c?.name) continue;
    list.push({ name: c.name, email: c.email || '', phone: c.phone || '', role: 'co_applicant', hasEmail: isEmail(c.email) });
  }
  return list;
};

const loadOrg = (organization) =>
  Organization.findById(organization).select('name type city country contactInfo reraRegistrationNumber').lean();

// ─── Loading a record the sender may use ─────────────────────────────────────

/**
 * Loads the record a request is for, checking it belongs to the sender's
 * organisation and project access. `ctx` = { organization, orgType, canSeeProject(projectId) }.
 * @returns {Promise<{ record, label, project, signers, kinds, sourceOptions }>}
 */
export const loadLinkedRecord = async (ctx, linkedKind, linkedId) => {
  const allowed = LINKS_FOR_ORG_TYPE[ctx.orgType] || LINKS_FOR_ORG_TYPE.builder;
  if (!allowed.includes(linkedKind)) throw new SourceProblem('Documents cannot be sent from this kind of record.');
  if (linkedKind === 'none') {
    return { record: null, label: '', project: null, signers: [], kinds: [], sourceOptions: {} };
  }
  if (!linkedId || !/^[a-f0-9]{24}$/i.test(String(linkedId))) throw new SourceProblem('Please choose the record this document is for.');

  if (linkedKind === 'sale') {
    const sale = await Sale.findOne({ _id: linkedId, organization: ctx.organization })
      .populate('project', 'name')
      .populate('unit', 'unitNumber floor fullAddress areaSqft type')
      .populate('lead', 'firstName lastName email phone address coApplicants')
      .populate('salesPerson', 'firstName lastName');
    if (!sale) throw new SourceProblem('We could not find this booking.', 404);
    ctx.checkProject(sale.project?._id || sale.project);
    const invoices = await Invoice.find({ sale: sale._id, organization: ctx.organization, status: { $ne: 'cancelled' } })
      .select('invoiceNumber invoiceDate dueDate type financialSummary.totalAmount')
      .sort({ invoiceDate: -1 })
      .limit(50)
      .lean();
    const installmentCount = sale.paymentPlan
      ? await Installment.countDocuments({ paymentPlan: sale.paymentPlan })
      : 0;
    const kinds = GENERATED_KINDS.sale.filter((k) => {
      if (k === 'demand_letter') return invoices.length > 0;
      if (k === 'payment_schedule') return installmentCount > 0;
      return true;
    });
    const buyer = fullName(sale.lead);
    return {
      record: sale,
      label: [`Booking ${sale.saleNumber || ''}`.trim(), sale.unit?.unitNumber && `Unit ${sale.unit.unitNumber}`, buyer].filter(Boolean).join(' · '),
      project: sale.project?._id || sale.project || null,
      signers: buyersOf(sale.lead),
      kinds,
      sourceOptions: {
        demand_letter: invoices.map((i) => ({
          id: String(i._id),
          label: `${i.invoiceNumber || 'Invoice'} · ${formatINR(i.financialSummary?.totalAmount)} · ${formatDate(i.invoiceDate)}`,
        })),
      },
    };
  }

  if (linkedKind === 'lead') {
    const lead = await Lead.findOne({ _id: linkedId, organization: ctx.organization })
      .select('firstName lastName email phone project coApplicants');
    if (!lead) throw new SourceProblem('We could not find this lead.', 404);
    ctx.checkProject(lead.project);
    return {
      record: lead,
      label: `Lead · ${fullName(lead)}`,
      project: lead.project || null,
      signers: buyersOf(lead),
      kinds: [],
      sourceOptions: {},
    };
  }

  if (linkedKind === 'channel_partner') {
    const cp = await ChannelPartner.findOne({ _id: linkedId, organization: ctx.organization });
    if (!cp) throw new SourceProblem('We could not find this channel partner.', 404);
    const contact = cp.primaryContact || {};
    return {
      record: cp,
      label: `Channel partner · ${cp.firmName}`,
      project: null,
      signers: contact.name || contact.email
        ? [{ name: contact.name || cp.firmName, email: contact.email || '', phone: contact.phone || '', role: 'channel_partner', hasEmail: isEmail(contact.email) }]
        : [],
      kinds: GENERATED_KINDS.channel_partner,
      sourceOptions: {},
    };
  }

  // commission_invoice — the developer and the channel partner each see their own side.
  const filter = ctx.orgType === 'channel_partner'
    ? { _id: linkedId, cpOrg: ctx.organization }
    : { _id: linkedId, developerOrg: ctx.organization };
  const inv = await CommissionInvoice.findOne(filter)
    .populate('lead', 'firstName lastName project')
    .populate('cpOrg', 'name')
    .populate('developerOrg', 'name');
  if (!inv) throw new SourceProblem('We could not find this brokerage invoice.', 404);
  if (inv.status === 'draft') throw new SourceProblem('Submit this brokerage invoice before sending it for signing.');
  let signers = [];
  if (ctx.orgType !== 'channel_partner') {
    const cp = await ChannelPartner.findOne({ organization: ctx.organization, channelPartnerOrg: inv.cpOrg?._id || inv.cpOrg })
      .select('firmName primaryContact').lean();
    const c = cp?.primaryContact;
    if (c?.email || c?.name) signers = [{ name: c.name || cp.firmName, email: c.email || '', phone: c.phone || '', role: 'channel_partner', hasEmail: isEmail(c.email) }];
  }
  return {
    record: inv,
    label: `Brokerage invoice ${inv.invoiceNumber || ''} · ${ctx.orgType === 'channel_partner' ? inv.developerOrg?.name || '' : inv.cpOrg?.name || ''}`.replace(/\s+·\s*$/, ''),
    project: ctx.orgType === 'channel_partner' ? null : inv.lead?.project || null,
    signers,
    kinds: GENERATED_KINDS.commission_invoice,
    sourceOptions: {},
  };
};

// ─── Drawing the PDFs ────────────────────────────────────────────────────────

const orgLines = (org) => [
  org?.contactInfo?.address,
  [org?.city, org?.country].filter(Boolean).join(', '),
  org?.reraRegistrationNumber ? `RERA: ${org.reraRegistrationNumber}` : null,
  `Prepared on ${formatDate(new Date())}`,
].filter(Boolean);

const buyerSection = (lead) => {
  const fields = [
    ['Buyer', fullName(lead)],
    ['Phone', lead?.phone],
    ['Email', lead?.email],
    ['Address', lead?.address],
  ];
  (lead?.coApplicants || []).forEach((c, i) => {
    if (!c?.name) return;
    fields.push([`Co-applicant ${i + 1}`, [c.name, c.relation && `(${c.relation})`].filter(Boolean).join(' ')]);
  });
  return { label: 'Buyer', fields };
};

const unitSection = (sale) => ({
  label: 'Home',
  fields: [
    ['Project', sale.project?.name],
    ['Unit', unitText(sale.unit)],
    ['Carpet / saleable area', sale.unit?.areaSqft ? `${sale.unit.areaSqft} sq ft` : ''],
    ['Address', sale.unit?.fullAddress],
  ],
});

const priceSection = (sale) => ({
  label: 'Price',
  fields: [
    ['Booking reference', sale.saleNumber],
    ['Booking date', formatDate(sale.bookingDate)],
    ['Agreed price', formatINR(sale.salePrice)],
    ['Discount', sale.discountAmount ? formatINR(sale.discountAmount) : ''],
    ['Booking amount', sale.tokenAmount ? formatINR(sale.tokenAmount) : ''],
  ],
});

const buildSalePdf = async (kind, sale, org, sourceId) => {
  const orgName = org?.name || '';
  if (kind === 'cost_sheet') return renderCostSheetPdf(sale, org || {});

  if (kind === 'demand_letter') {
    if (!sourceId) throw new SourceProblem('Please choose which demand letter to send.');
    const invoice = await Invoice.findOne({ _id: sourceId, sale: sale._id, organization: sale.organization })
      .populate('project', 'name gstNumber')
      .populate('unit', 'unitNumber floor fullAddress')
      .populate('customer', 'firstName lastName email phone')
      .populate('sale', 'salePrice bookingDate');
    if (!invoice) throw new SourceProblem('We could not find that demand letter for this booking.', 404);
    return renderInvoicePdf(invoice, org || {});
  }

  if (kind === 'booking_form') {
    return renderTemplatePdf({
      title: 'Booking form',
      orgName,
      metaLines: orgLines(org),
      sections: [
        buyerSection(sale.lead),
        unitSection(sale),
        priceSection(sale),
        {
          label: 'Declaration',
          fields: [['', 'I/We confirm that the details above are correct and apply for the home described, on the price and terms shown. The payment schedule and other terms are as agreed with the company.']],
        },
      ],
      footer: `${orgName} - Booking form ${sale.saleNumber || ''}`,
    });
  }

  if (kind === 'allotment_letter') {
    const buyers = [fullName(sale.lead), ...(sale.lead?.coApplicants || []).map((c) => c?.name).filter(Boolean)].join(', ');
    return renderTemplatePdf({
      title: 'Allotment letter',
      orgName,
      metaLines: orgLines(org),
      sections: [
        { label: 'To', fields: [['Allottee(s)', buyers], ['Booking reference', sale.saleNumber], ['Booking date', formatDate(sale.bookingDate)]] },
        unitSection(sale),
        {
          label: 'Letter',
          fields: [['', `We are pleased to allot ${unitText(sale.unit) || 'the unit'} in ${sale.project?.name || 'our project'} to ${buyers || 'you'} for an agreed price of ${formatINR(sale.salePrice)}, on the terms agreed at booking. This allotment is subject to payments as per the payment schedule and to the agreement for sale, which will be stamped and registered as required by law.`]],
        },
        { label: 'Acknowledgement', fields: [['', 'I/We acknowledge receipt of this allotment letter and accept the allotment on these terms.']] },
      ],
      footer: `${orgName} - Allotment letter ${sale.saleNumber || ''}`,
    });
  }

  if (kind === 'payment_schedule') {
    const rows = sale.paymentPlan
      ? await Installment.find({ paymentPlan: sale.paymentPlan }).sort({ installmentNumber: 1 }).lean()
      : [];
    if (!rows.length) throw new SourceProblem('This booking has no payment schedule yet.');
    return renderTemplatePdf({
      title: 'Payment schedule',
      orgName,
      metaLines: orgLines(org),
      sections: [
        { label: 'Booking', fields: [['Buyer', fullName(sale.lead)], ['Project', sale.project?.name], ['Unit', unitText(sale.unit)], ['Booking reference', sale.saleNumber]] },
        {
          label: 'Instalments',
          fields: rows.map((r) => [
            `${r.installmentNumber}. ${r.description || r.milestoneDescription || 'Instalment'}`,
            `${formatINR(r.currentAmount)}${r.currentDueDate ? ` - due ${formatDate(r.currentDueDate)}` : r.milestoneDescription ? ` - due on ${r.milestoneDescription}` : ''}`,
          ]),
        },
        { label: 'Acknowledgement', fields: [['', 'I/We have read this payment schedule and agree to pay as shown.']] },
      ],
      footer: `${orgName} - Payment schedule ${sale.saleNumber || ''}`,
    });
  }
  throw new SourceProblem(`A ${KIND_LABELS[kind] || 'document'} cannot be made from a booking. Please upload the PDF.`);
};

const buildChannelPartnerPdf = async (cp, org) => {
  const orgName = org?.name || '';
  const terms = cp.platformInvite?.commissionTerms;
  const termsText = terms?.type && terms?.value != null
    ? terms.type === 'percentage' ? `${terms.value}% of the agreed price of each booking` : `${formatINR(terms.value)} per booking`
    : 'As per the brokerage terms agreed in writing for each project';
  return renderTemplatePdf({
    title: 'Channel partner empanelment',
    orgName,
    metaLines: orgLines(org),
    sections: [
      {
        label: 'Channel partner',
        fields: [
          ['Firm name', cp.firmName],
          ['RERA registration', cp.reraRegistrationNumber],
          ['GSTIN', cp.gstin],
          ['Contact person', cp.primaryContact?.name],
          ['Email', cp.primaryContact?.email],
          ['Phone', cp.primaryContact?.phone],
          ['Address', cp.address],
        ],
      },
      { label: 'Brokerage', fields: [['Brokerage', termsText], ['Notes', cp.agreementNotes]] },
      {
        label: 'Terms',
        fields: [
          ['1.', 'The channel partner will introduce buyers to the company\'s projects and follow RERA rules and the company\'s sales policies.'],
          ['2.', 'Brokerage is earned only on bookings the company accepts as sourced by the channel partner, and is paid against a proper brokerage invoice.'],
          ['3.', 'Either side may end this empanelment by written notice. Brokerage already earned stays payable.'],
          ['4.', 'Any detailed agreement signed between the two sides will prevail over this summary.'],
        ],
      },
    ],
    footer: `${orgName} - Channel partner empanelment - ${cp.firmName}`,
  });
};

const last4 = (v) => {
  const s = String(v || '').replace(/\s/g, '');
  return s.length >= 4 ? `ending ${s.slice(-4)}` : '';
};

const buildBrokerageInvoicePdf = async (inv) => {
  // Amounts are printed exactly as the invoice holds them; nothing is worked out here.
  const party = inv.cpParty || {};
  return renderTemplatePdf({
    title: `Brokerage invoice ${inv.invoiceNumber || ''}`.trim(),
    orgName: party.legalName || inv.cpOrg?.name || '',
    metaLines: [party.address, party.gstin ? `GSTIN: ${party.gstin}` : null, `Prepared on ${formatDate(new Date())}`].filter(Boolean),
    sections: [
      {
        label: 'Invoice',
        fields: [
          ['Invoice number', inv.invoiceNumber],
          ['Financial year', inv.financialYear],
          ['Billed to', inv.developerOrg?.name],
          ['From', party.legalName || inv.cpOrg?.name],
          ['For the booking of', fullName(inv.lead)],
          ['Submitted on', formatDate(inv.submittedAt)],
        ],
      },
      {
        label: 'Amounts',
        fields: [
          ['Brokerage', formatINR(inv.baseAmount)],
          ['GST', `${formatINR(inv.gstAmount)}${inv.gstPct != null ? ` (${inv.gstPct}%)` : ''}`],
          ['TDS', `${formatINR(inv.tdsAmount)}${inv.tdsPct != null ? ` (${inv.tdsPct}%)` : ''}`],
          ['Net payable', formatINR(inv.netPayable)],
        ],
      },
      {
        label: 'Bank',
        fields: [
          ['Account name', party.bankAccountName],
          ['Account number', last4(party.bankAccountNumber)],
          ['IFSC', party.bankIfsc],
          ['Bank', party.bankName],
        ],
      },
      { label: 'Acceptance', fields: [['', 'Signing below confirms this brokerage invoice has been received and accepted for processing as per the agreed terms.']] },
    ],
    footer: `Brokerage invoice ${inv.invoiceNumber || ''}`,
  });
};

/**
 * Makes the PDF for a kind of document from a loaded record.
 * @returns {Promise<{ buffer: Buffer, fileName: string }>}
 */
export const buildDocument = async ({ kind, linkedKind, record, organization, sourceId }) => {
  if (!(GENERATED_KINDS[linkedKind] || []).includes(kind)) {
    throw new SourceProblem(`Please upload the ${KIND_LABELS[kind] || 'document'} as a PDF.`);
  }
  const org = await loadOrg(organization);
  let buffer;
  if (linkedKind === 'sale') buffer = await buildSalePdf(kind, record, org, sourceId);
  else if (linkedKind === 'channel_partner') buffer = await buildChannelPartnerPdf(record, org);
  else if (linkedKind === 'commission_invoice') buffer = await buildBrokerageInvoicePdf(record);
  else throw new SourceProblem('Please upload the document as a PDF.');
  const fileName = `${(KIND_LABELS[kind] || 'Document').replace(/[^A-Za-z0-9]+/g, '-')}.pdf`;
  return { buffer, fileName };
};

export default { loadLinkedRecord, buildDocument, GENERATED_KINDS, LINKS_FOR_ORG_TYPE, SourceProblem };
