// File: services/whatsapp/context.js
// Description: Everything a WhatsApp message needs about the record a person is
//   looking at: who receives it, the fill-in values, which messages fit, and
//   which documents can go with it. Every load is scoped to the person's
//   organization and checks the record's own view permission and project access.

import mongoose from 'mongoose';
import Lead from '../../models/leadModel.js';
import Installment from '../../models/installmentModel.js';
import ChannelPartner from '../../models/channelPartnerModel.js';
import CommissionInvoice from '../../models/commissionInvoiceModel.js';
import Organization from '../../models/organizationModel.js';
import User from '../../models/userModel.js';
import File from '../../models/fileModel.js';
import PaymentPlan from '../../models/paymentPlanModel.js';
// Registered for populate() of lead channel-partner agents and projects.
import '../../models/channelPartnerAgentModel.js';
import '../../models/projectModel.js';
import {
  loadSaleForDocs,
  loadTransactionForDocs,
  loadInvoiceForDocs,
  unitAndSaleOfTransaction,
  pdfFileName,
} from './documents.js';
import { getSettings } from './templateStore.js';
import { DEFAULT_DOCUMENTS_TEXT, DOCUMENT_LABELS } from './defaultTemplates.js';
import {
  normalizePhone,
  displayPhone,
  formatRupees,
  formatDay,
  istDateParts,
  personName,
  unitText,
  suggestedMapLink,
  startOfTodayIST,
  placeholdersIn,
} from './text.js';

// ─── Permissions ─────────────────────────────────────────────────────────────

/** The permission that lets a person see (and so message about) each kind of record. */
export const VIEW_PERMISSION = {
  lead: 'leads:view',
  sale: 'sales:view',
  installment: 'payments:view',
  transaction: 'payments:view',
  invoice: 'invoices:view',
  cp_registration: 'leads:view',
  channel_partner: 'channel_partners:view',
  commission_invoice: 'commission_invoices:view',
};

/** The permission needed to share each document (same as its download button). */
export const DOCUMENT_PERMISSION = {
  cost_sheet: 'sales:documents',
  payment_schedule: 'payments:view',
  receipt: 'payments:view',
  invoice: 'invoices:view',
  brochure: 'documents:view',
};

export const CONTEXT_TYPES = Object.keys(VIEW_PERMISSION);

export const can = (req, permission) =>
  !!req.isOwner || (Array.isArray(req.userPermissions) && req.userPermissions.includes(permission));

export const fail = (message, statusCode) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

export const requirePermission = (req, permission, message) => {
  if (!can(req, permission)) {
    throw fail(message || 'You do not have permission to do this. Ask your administrator if you need it.', 403);
  }
};

export const requireProjectAccess = (req, project) => {
  if (req.hasFullProjectAccess) return;
  const pid = (project?._id || project)?.toString();
  if (!pid) return;
  if (!Array.isArray(req.accessibleProjectIds) || !req.accessibleProjectIds.includes(pid)) {
    throw fail('You do not have access to this project.', 403);
  }
};

const idOf = (v) => (v?._id || v || null);
const buyerName = (lead) => personName(lead) || 'there';

// ─── Shared bits ─────────────────────────────────────────────────────────────

const locationLinkFor = (settings, project) => {
  if (!project) return '';
  const pid = String(project._id || project);
  const own = (settings.projectLocations || []).find((p) => String(p.project) === pid);
  return own?.link || suggestedMapLink(project);
};

/** Project files a person can send as the brochure, brochure-named ones first. */
export const brochureChoices = async (organization, projectId) => {
  if (!projectId) return [];
  const files = await File.find({
    organization,
    resourceType: 'Project',
    associatedResource: projectId,
    status: { $nin: ['deleted', 'archived', 'expired'] },
    isLatestVersion: { $ne: false },
  })
    .select('originalName title mimeType createdAt')
    .sort({ createdAt: -1 })
    .limit(30)
    .lean();
  const isBrochure = (f) => /brochure|e-?brochure|catalog/i.test(`${f.title || ''} ${f.originalName || ''}`);
  const ok = files.filter((f) => /pdf|image\//i.test(f.mimeType || '') || /\.(pdf|jpe?g|png)$/i.test(f.originalName || ''));
  ok.sort((a, b) => Number(isBrochure(b)) - Number(isBrochure(a)));
  return ok.map((f) => ({ value: String(f._id), label: f.title || f.originalName || 'Project file' }));
};

/** Who gets a message for a channel partner: the agent, else the firm's main contact. */
const cpRecipientForLead = async (lead) => {
  const partner = (lead.channelPartnerAttribution?.partners || [])[0] || {};
  const firm = partner.channelPartner && typeof partner.channelPartner === 'object' ? partner.channelPartner : null;
  const agentUser = partner.agentUser && typeof partner.agentUser === 'object' ? partner.agentUser : null;
  const agent = partner.agent && typeof partner.agent === 'object' ? partner.agent : null;

  const candidates = [
    agentUser && { name: personName(agentUser), phone: agentUser.phoneNumber },
    agent && { name: agent.name, phone: agent.phone },
    firm && { name: firm.primaryContact?.name || firm.firmName, phone: firm.primaryContact?.phone },
  ].filter(Boolean);
  let chosen = candidates.find((c) => normalizePhone(c.phone)) || candidates[0] || null;

  if ((!chosen || !normalizePhone(chosen.phone)) && firm?.channelPartnerOrg) {
    const cpOrg = await Organization.findById(firm.channelPartnerOrg).select('name contactInfo').lean();
    if (cpOrg?.contactInfo?.phone) chosen = { name: chosen?.name || cpOrg.name, phone: cpOrg.contactInfo.phone };
  }
  return { name: chosen?.name || firm?.firmName || 'Channel partner', phone: chosen?.phone || null, firmName: firm?.firmName || '' };
};

const cpRecipientForInvoice = async (organization, inv) => {
  const firm = await ChannelPartner.findOne({ organization, channelPartnerOrg: inv.cpOrg })
    .select('firmName primaryContact')
    .lean();
  if (firm && normalizePhone(firm.primaryContact?.phone)) {
    return { name: firm.primaryContact?.name || firm.firmName, phone: firm.primaryContact.phone, firmName: firm.firmName, firmId: firm._id };
  }
  const cpOrg = await Organization.findById(inv.cpOrg).select('name contactInfo').lean();
  if (normalizePhone(cpOrg?.contactInfo?.phone)) {
    return { name: firm?.primaryContact?.name || cpOrg.name, phone: cpOrg.contactInfo.phone, firmName: firm?.firmName || cpOrg.name, firmId: firm?._id };
  }
  const creator = inv.createdBy ? await User.findById(inv.createdBy).select('firstName lastName phoneNumber').lean() : null;
  return {
    name: firm?.primaryContact?.name || personName(creator) || cpOrg?.name || 'Channel partner',
    phone: creator?.phoneNumber || null,
    firmName: firm?.firmName || cpOrg?.name || '',
    firmId: firm?._id,
  };
};

// ─── The context ─────────────────────────────────────────────────────────────

/**
 * Load the record behind (type, id) for the signed-in person, or throw a plain
 * 4xx. Returns:
 *   { type, id, organization, recipient, values, templateValues, refs,
 *     project, availability(key) → { available, reason }, documents, extraAsks,
 *     timelineLeadId, includeTextOnTimeline, suggested }
 */
export const loadContext = async (req, type, id) => {
  if (!CONTEXT_TYPES.includes(type)) throw fail('We do not know that kind of record.', 400);
  if (!mongoose.isValidObjectId(id)) throw fail('We could not find that record.', 404);
  requirePermission(req, VIEW_PERMISSION[type], 'You cannot see this record, so you cannot message about it.');

  const organization = req.user.organization;
  const [settings, org] = await Promise.all([
    getSettings(organization),
    Organization.findById(organization).select('name').lean(),
  ]);

  const sender = req.user || {};
  const base = {
    company: org?.name || '',
    salesperson: personName(sender),
    salesperson_phone: displayPhone(normalizePhone(sender.phoneNumber)) || '',
  };

  const ctx = {
    type,
    id: String(id),
    organization,
    settings,
    values: { ...base },
    templateValues: {},
    refs: {},
    project: null,
    recipient: { name: '', kind: 'buyer', phone: null },
    documents: [],
    unavailable: {}, // templateKey → reason
    asksPrefill: {},
    brochureChoices: [],
    timelineLeadId: null,
    includeTextOnTimeline: false,
    suggested: null,
  };

  const setBuyer = (lead) => {
    ctx.recipient = { name: personName(lead) || 'Buyer', kind: 'buyer', phone: lead?.phone || null };
    ctx.values.buyer_name = buyerName(lead);
    ctx.timelineLeadId = idOf(lead);
    ctx.refs.lead = idOf(lead);
  };
  const setProject = (project) => {
    ctx.project = project || null;
    ctx.refs.project = idOf(project);
    if (project?.name) ctx.values.project = project.name;
    const loc = locationLinkFor(settings, project);
    if (loc) ctx.values.location_link = loc;
  };

  if (type === 'lead') {
    const lead = await Lead.findOne({ _id: id, organization })
      .select('firstName lastName phone project assignedTo followUpSchedule status')
      .populate('project', 'name location')
      .lean();
    if (!lead) throw fail('We could not find that lead.', 404);
    requireProjectAccess(req, lead.project);
    if (
      req.user.role === 'Sales Executive'
      && lead.assignedTo
      && String(lead.assignedTo) !== String(req.user._id)
    ) {
      throw fail('You can only message leads that are assigned to you.', 403);
    }
    setBuyer(lead);
    setProject(lead.project);
    ctx.includeTextOnTimeline = true;
    const fu = lead.followUpSchedule;
    if (fu?.nextFollowUpDate && /site/i.test(fu.followUpType || '')) {
      const parts = istDateParts(fu.nextFollowUpDate);
      ctx.asksPrefill.visit_date = parts.date;
      ctx.asksPrefill.visit_time = parts.time === '00:00' ? '' : parts.time;
    }
    ctx.suggested = lead.status === 'New' ? 'lead_first_reply' : null;

    if (can(req, DOCUMENT_PERMISSION.brochure)) {
      ctx.brochureChoices = await brochureChoices(organization, idOf(lead.project));
    }
    if (!can(req, DOCUMENT_PERMISSION.brochure)) {
      ctx.unavailable.brochure_share = 'You do not have permission to share project documents.';
    } else if (ctx.brochureChoices.length === 0) {
      ctx.unavailable.brochure_share = 'No brochure has been uploaded for this project yet. Add it under the project documents.';
    }
    ctx.documents.push({
      kind: 'brochure',
      label: DOCUMENT_LABELS.brochure,
      available: !ctx.unavailable.brochure_share,
      pdf: false,
    });
    return ctx;
  }

  if (type === 'sale') {
    const sale = await loadSaleForDocs(organization, id);
    if (!sale) throw fail('We could not find that booking.', 404);
    requireProjectAccess(req, sale.project);
    ctx.record = sale;
    setBuyer(sale.lead);
    setProject(sale.project);
    ctx.refs.sale = sale._id;
    ctx.values.unit = unitText(sale.unit);
    ctx.values.amount = formatRupees(sale.salePrice);
    ctx.values.documents = DEFAULT_DOCUMENTS_TEXT.en;
    ctx.includeTextOnTimeline = true;
    ctx.suggested = 'cost_sheet_share';
    if (sale.status === 'Cancelled') {
      for (const k of ['booking_congrats', 'cost_sheet_share', 'payment_schedule_share']) {
        ctx.unavailable[k] = 'This booking was cancelled.';
      }
    }

    const canCost = can(req, DOCUMENT_PERMISSION.cost_sheet);
    if (!canCost) ctx.unavailable.cost_sheet_share ||= 'You do not have permission to share the cost sheet.';
    const canSchedule = can(req, DOCUMENT_PERMISSION.payment_schedule);
    let hasSchedule = Array.isArray(sale.paymentPlanSnapshot?.schedule) && sale.paymentPlanSnapshot.schedule.length > 0;
    if (!hasSchedule) hasSchedule = (await Installment.countDocuments({ sale: sale._id, organization })) > 0;
    if (!canSchedule) ctx.unavailable.payment_schedule_share ||= 'You do not have permission to share the payment schedule.';
    else if (!hasSchedule) ctx.unavailable.payment_schedule_share ||= 'The instalments for this booking have not been set up yet.';

    const ref = sale.saleNumber || `SAL-${String(sale._id).slice(-6).toUpperCase()}`;
    ctx.documents.push(
      {
        kind: 'cost_sheet', label: DOCUMENT_LABELS.cost_sheet, available: canCost && sale.status !== 'Cancelled', pdf: true,
        pdfPath: `/api/whatsapp/documents/cost_sheet/${sale._id}/pdf`, fileName: pdfFileName('cost_sheet', ref),
      },
      {
        kind: 'payment_schedule', label: DOCUMENT_LABELS.payment_schedule,
        available: canSchedule && hasSchedule && sale.status !== 'Cancelled', pdf: true,
        pdfPath: `/api/whatsapp/documents/payment_schedule/${sale._id}/pdf`, fileName: pdfFileName('payment_schedule', ref),
      }
    );
    return ctx;
  }

  if (type === 'installment') {
    const inst = await Installment.findOne({ _id: id, organization })
      .populate('project', 'name location')
      .populate('customer', 'firstName lastName phone')
      .populate({ path: 'sale', select: 'unit lead status', populate: { path: 'unit', select: 'unitNumber floor fullAddress' } })
      .lean();
    if (!inst) throw fail('We could not find that instalment.', 404);
    requireProjectAccess(req, inst.project);
    setBuyer(inst.customer);
    setProject(inst.project);
    ctx.refs.installment = inst._id;
    ctx.refs.sale = idOf(inst.sale);
    const owed = Number(inst.pendingAmount) > 0
      ? Number(inst.pendingAmount)
      : Math.max(0, (Number(inst.currentAmount) || 0) - (Number(inst.paidAmount) || 0));
    ctx.values.instalment = inst.description || inst.milestoneDescription || `Instalment ${inst.installmentNumber}`;
    ctx.values.amount = formatRupees(owed);
    ctx.values.due_date = formatDay(inst.currentDueDate);
    ctx.values.unit = unitText(inst.sale?.unit);
    const isOverdue = inst.currentDueDate && new Date(inst.currentDueDate) < startOfTodayIST();
    ctx.suggested = isOverdue ? 'payment_overdue' : 'payment_reminder';
    const closed = ['paid', 'waived', 'cancelled'].includes(inst.status) || owed <= 0;
    if (closed) {
      ctx.unavailable.payment_reminder = 'Nothing is owed on this instalment.';
      ctx.unavailable.payment_overdue = 'Nothing is owed on this instalment.';
    } else if (!isOverdue) {
      ctx.unavailable.payment_overdue = 'This instalment is not overdue yet.';
    }
    if (inst.sale?.status === 'Cancelled') {
      ctx.unavailable.payment_reminder = 'This booking was cancelled.';
      ctx.unavailable.payment_overdue = 'This booking was cancelled.';
    }
    ctx.installment = { owed, dueDate: inst.currentDueDate, isOverdue };
    return ctx;
  }

  if (type === 'transaction') {
    const txn = await loadTransactionForDocs(organization, id);
    if (!txn) throw fail('We could not find that payment.', 404);
    requireProjectAccess(req, txn.project);
    ctx.record = txn;
    setBuyer(txn.customer);
    setProject(txn.project);
    const { unit, sale } = await unitAndSaleOfTransaction(txn);
    ctx.refs.transaction = txn._id;
    ctx.refs.sale = idOf(sale);
    ctx.values.unit = unitText(unit);
    ctx.values.amount = formatRupees(txn.amount);
    ctx.values.payment_date = formatDay(txn.paymentDate);
    ctx.values.receipt_no = txn.receiptNumber || txn.transactionNumber || '';
    ctx.suggested = 'payment_received';
    const refused = ['bounced', 'cancelled', 'refunded', 'failed'].includes(txn.status);
    const canReceipt = can(req, DOCUMENT_PERMISSION.receipt);
    if (refused) ctx.unavailable.payment_received = `A receipt cannot be given for a ${txn.status} payment.`;
    ctx.documents.push({
      kind: 'receipt', label: DOCUMENT_LABELS.receipt, available: !refused && canReceipt, pdf: true,
      pdfPath: `/api/whatsapp/documents/receipt/${txn._id}/pdf`,
      fileName: pdfFileName('receipt', txn.receiptNumber || txn.transactionNumber || String(txn._id)),
    });
    return ctx;
  }

  if (type === 'invoice') {
    const invoice = await loadInvoiceForDocs(organization, id);
    if (!invoice) throw fail('We could not find that invoice.', 404);
    requireProjectAccess(req, invoice.project);
    ctx.record = invoice;
    setBuyer(invoice.customer);
    setProject(invoice.project);
    ctx.refs.invoice = invoice._id;
    ctx.refs.sale = idOf(invoice.sale);
    ctx.values.unit = unitText(invoice.unit);
    ctx.values.invoice_no = invoice.invoiceNumber || '';
    ctx.values.amount = formatRupees(invoice.financialSummary?.totalAmount);
    ctx.values.due_date = formatDay(invoice.dueDate);
    ctx.suggested = 'invoice_share';
    if (invoice.status === 'draft') ctx.unavailable.invoice_share = 'This invoice is still a draft. Finalise it first.';
    if (invoice.status === 'cancelled') ctx.unavailable.invoice_share = 'This invoice was cancelled.';
    ctx.documents.push({
      kind: 'invoice', label: DOCUMENT_LABELS.invoice,
      available: !ctx.unavailable.invoice_share && can(req, DOCUMENT_PERMISSION.invoice), pdf: true,
      pdfPath: `/api/whatsapp/documents/invoice/${invoice._id}/pdf`,
      fileName: pdfFileName('invoice', invoice.invoiceNumber || String(invoice._id)),
    });
    return ctx;
  }

  if (type === 'cp_registration') {
    const lead = await Lead.findOne({ _id: id, organization })
      .select('firstName lastName project sourceProspect channelPartnerAttribution status')
      .populate('project', 'name location')
      .populate('channelPartnerAttribution.partners.channelPartner', 'firmName primaryContact channelPartnerOrg')
      .populate('channelPartnerAttribution.partners.agent', 'name phone')
      .populate('channelPartnerAttribution.partners.agentUser', 'firstName lastName phoneNumber')
      .lean();
    if (!lead) throw fail('We could not find that lead.', 404);
    const attribution = lead.channelPartnerAttribution || {};
    if (!lead.sourceProspect && !(attribution.partners || []).length) {
      throw fail('This lead did not come from a channel partner.', 404);
    }
    requireProjectAccess(req, lead.project);
    const who = await cpRecipientForLead(lead);
    ctx.recipient = { name: who.name, kind: 'channel_partner', phone: who.phone };
    ctx.values.partner_name = who.name;
    ctx.values.buyer_name = personName(lead) || 'your buyer';
    setProject(lead.project);
    ctx.refs.lead = lead._id;
    ctx.timelineLeadId = lead._id;
    ctx.includeTextOnTimeline = true;

    const status = attribution.status;
    const rejectNote = [...(attribution.history || [])].reverse()
      .find((h) => h.action === 'registration_rejected')?.note || '';
    ctx.asksPrefill.reason = rejectNote;
    if (status === 'approved') {
      ctx.suggested = 'cp_registration_accepted';
      ctx.unavailable.cp_registration_refused = 'This registration was accepted.';
    } else if (status === 'rejected') {
      ctx.suggested = 'cp_registration_refused';
      ctx.unavailable.cp_registration_accepted = 'This registration was not accepted.';
    } else {
      ctx.unavailable.cp_registration_accepted = 'Accept or refuse the registration first.';
      ctx.unavailable.cp_registration_refused = 'Accept or refuse the registration first.';
    }
    return ctx;
  }

  if (type === 'channel_partner') {
    const firm = await ChannelPartner.findOne({ _id: id, organization })
      .select('firmName primaryContact status')
      .lean();
    if (!firm) throw fail('We could not find that channel partner.', 404);
    ctx.recipient = { name: firm.primaryContact?.name || firm.firmName, kind: 'channel_partner', phone: firm.primaryContact?.phone || null };
    ctx.values.partner_name = firm.primaryContact?.name || firm.firmName;
    ctx.refs.channelPartner = firm._id;
    ctx.suggested = 'cp_hello';
    return ctx;
  }

  // commission_invoice
  const inv = await CommissionInvoice.findOne({ _id: id, developerOrg: organization })
    .select('invoiceNumber cpOrg lead sale status netPayable amountPaid payments paidAt paymentReference createdBy')
    .populate('lead', 'firstName lastName')
    .populate({
      path: 'sale',
      select: 'unit project',
      populate: [{ path: 'unit', select: 'unitNumber fullAddress' }, { path: 'project', select: 'name location' }],
    })
    .lean();
  if (!inv) throw fail('We could not find that brokerage invoice.', 404);
  if (inv.sale?.project) requireProjectAccess(req, inv.sale.project);
  const who = await cpRecipientForInvoice(organization, inv);
  ctx.recipient = { name: who.name, kind: 'channel_partner', phone: who.phone };
  ctx.values.partner_name = who.name;
  ctx.values.buyer_name = personName(inv.lead) || 'your buyer';
  ctx.values.invoice_no = inv.invoiceNumber || '';
  ctx.values.unit = unitText(inv.sale?.unit);
  setProject(inv.sale?.project);
  ctx.refs.commissionInvoice = inv._id;
  ctx.refs.channelPartner = who.firmId || null;
  ctx.values.amount = formatRupees(inv.netPayable);
  const payments = [...(inv.payments || [])].sort((a, b) => new Date(a.paidAt) - new Date(b.paidAt));
  const last = payments[payments.length - 1];
  ctx.templateValues.brokerage_invoice_paid = {
    amount: formatRupees(last ? last.amount : inv.amountPaid),
    payment_date: formatDay(last?.paidAt || inv.paidAt),
    payment_ref: last?.reference || inv.paymentReference || '',
  };
  const paidSomething = (Number(inv.amountPaid) || 0) > 0 || inv.status === 'paid';
  if (!['approved', 'paid'].includes(inv.status)) {
    ctx.unavailable.brokerage_invoice_approved = 'This invoice has not been approved.';
  }
  if (!paidSomething) ctx.unavailable.brokerage_invoice_paid = 'No payment has been recorded on this invoice yet.';
  ctx.suggested = paidSomething ? 'brokerage_invoice_paid' : 'brokerage_invoice_approved';
  return ctx;
};

// ─── What the apps see ───────────────────────────────────────────────────────

const ASK_DEFS = {
  visit_date: { label: 'Visit date', type: 'date' },
  visit_time: { label: 'Visit time', type: 'time' },
  reason: { label: 'Reason', type: 'text' },
  documents: { label: 'Documents to ask for', type: 'text' },
};

/** The small inputs a message needs before it is put together. */
export const asksFor = (ctx, template, language = 'en') => {
  const used = placeholdersIn(`${template.en?.body || ''}\n${template.hi?.body || ''}`);
  const asks = [];
  for (const key of Object.keys(ASK_DEFS)) {
    if (!used.includes(key)) continue;
    let value = ctx.asksPrefill[key] ?? '';
    if (key === 'documents' && !value) value = DEFAULT_DOCUMENTS_TEXT[language] || DEFAULT_DOCUMENTS_TEXT.en;
    asks.push({ key, ...ASK_DEFS[key], value });
  }
  if (template.linkDocument === 'brochure' && ctx.brochureChoices.length) {
    asks.push({
      key: 'fileId', label: 'Brochure', type: 'file',
      value: ctx.brochureChoices[0].value, choices: ctx.brochureChoices,
    });
  }
  return asks;
};

export const availabilityOf = (ctx, template) => {
  if (!template.contexts.includes(ctx.type)) return { available: false, reason: 'This message is not used here.' };
  const reason = ctx.unavailable[template.key];
  return reason ? { available: false, reason } : { available: true, reason: null };
};

export const recipientView = (ctx) => {
  const phone = normalizePhone(ctx.recipient.phone);
  return {
    name: ctx.recipient.name || '',
    kind: ctx.recipient.kind,
    phone,
    phoneDisplay: displayPhone(phone),
    hasPhone: !!phone,
  };
};
