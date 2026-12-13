// File: services/whatsapp/messages.js
// Description: Putting a WhatsApp message together, noting that it was
//   prepared (on the lead / booking timeline), activity lists, share links for
//   a record, and the one-by-one reminder list for due / overdue instalments.

import mongoose from 'mongoose';
import Lead from '../../models/leadModel.js';
import Interaction from '../../models/interactionModel.js';
import Installment from '../../models/installmentModel.js';
import ShareLink from '../../models/shareLinkModel.js';
import WhatsAppMessageLog from '../../models/whatsappMessageLogModel.js';
import Organization from '../../models/organizationModel.js';
import { listTemplates, getTemplate, pickBody, getSettings } from './templateStore.js';
import { DEFAULT_DOCUMENTS_TEXT, DOCUMENT_LABELS } from './defaultTemplates.js';
import {
  loadContext,
  asksFor,
  availabilityOf,
  recipientView,
  can,
  fail,
  requirePermission,
  requireProjectAccess,
  VIEW_PERMISSION,
  DOCUMENT_PERMISSION,
  brochureChoices,
} from './context.js';
import { getOrCreateLink, linkView, openedSummary, hideShareLinks } from './shareLinks.js';
import {
  fillTemplate,
  buildWaUrl,
  buildAppUrl,
  normalizePhone,
  displayPhone,
  phoneLast4,
  plainText,
  formatVisitDate,
  formatVisitTime,
  formatRupees,
  formatDay,
  personName,
  unitText,
  startOfTodayIST,
  MAX_MESSAGE_LENGTH,
} from './text.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Options ─────────────────────────────────────────────────────────────────

export const getOptions = async (req, type, id) => {
  const ctx = await loadContext(req, type, id);
  const templates = await listTemplates(ctx.organization);
  const language = ctx.settings.defaultLanguage;
  const fitting = templates
    .filter((t) => t.contexts.includes(type))
    .map((t) => {
      const { available, reason } = availabilityOf(ctx, t);
      return {
        key: t.key,
        title: t.title,
        description: t.description,
        isCustom: t.isCustom,
        available,
        reason,
        hasHindi: !!(t.hi?.enabled && t.hi.body),
        linkDocument: t.linkDocument,
        asks: asksFor(ctx, t, language),
      };
    });
  fitting.sort((a, b) => Number(b.available) - Number(a.available));
  const suggested = fitting.find((t) => t.key === ctx.suggested && t.available)?.key
    || fitting.find((t) => t.available)?.key
    || null;
  return {
    recipient: recipientView(ctx),
    defaultLanguage: language,
    suggested,
    templates: fitting,
    documents: ctx.documents,
  };
};

// ─── Compose ─────────────────────────────────────────────────────────────────

const cleanExtra = (value, max = 300) => plainText(value).replace(/\s+\n/g, '\n').trim().slice(0, max);

/** Turn the person's small inputs into fill-in values. */
export const extraValues = (extra = {}, language = 'en') => {
  const out = {};
  if (extra.visit_date) out.visit_date = formatVisitDate(cleanExtra(extra.visit_date, 40));
  if (extra.visit_time) out.visit_time = formatVisitTime(cleanExtra(extra.visit_time, 20));
  if (extra.reason) out.reason = cleanExtra(extra.reason);
  if (extra.documents) {
    let docs = cleanExtra(extra.documents);
    // The ready-made list follows the message's language.
    if (language === 'hi' && docs === DEFAULT_DOCUMENTS_TEXT.en) docs = DEFAULT_DOCUMENTS_TEXT.hi;
    if (language === 'en' && docs === DEFAULT_DOCUMENTS_TEXT.hi) docs = DEFAULT_DOCUMENTS_TEXT.en;
    out.documents = docs;
  }
  return out;
};

const linkLabel = (kind, ctx, fileLabel) => {
  const where = [ctx.values.unit ? `Unit ${ctx.values.unit}` : null, ctx.values.project].filter(Boolean).join(', ');
  if (kind === 'brochure') return [fileLabel || DOCUMENT_LABELS.brochure, ctx.values.project].filter(Boolean).join(' – ');
  if (kind === 'receipt' && ctx.values.receipt_no) return `${DOCUMENT_LABELS.receipt} ${ctx.values.receipt_no}`;
  if (kind === 'invoice' && ctx.values.invoice_no) return `${DOCUMENT_LABELS.invoice} ${ctx.values.invoice_no}`;
  return [DOCUMENT_LABELS[kind], where].filter(Boolean).join(' – ');
};

/** Make (or reuse) the share link a message carries. */
const linkForMessage = async (req, ctx, kind, extra) => {
  requirePermission(req, DOCUMENT_PERMISSION[kind], `You do not have permission to share the ${(DOCUMENT_LABELS[kind] || 'document').toLowerCase()}.`);
  const refs = { lead: ctx.refs.lead, project: ctx.refs.project, sale: ctx.refs.sale };
  let fileLabel = null;
  if (kind === 'brochure') {
    const choices = ctx.brochureChoices.length
      ? ctx.brochureChoices
      : await brochureChoices(ctx.organization, ctx.refs.project);
    const wanted = extra.fileId ? String(extra.fileId) : choices[0]?.value;
    const chosen = choices.find((c) => c.value === wanted);
    if (!chosen) throw fail('Please choose one of the project files as the brochure.', 400);
    refs.file = new mongoose.Types.ObjectId(chosen.value);
    fileLabel = chosen.label;
  } else if (kind === 'receipt') {
    refs.transaction = ctx.refs.transaction;
  } else if (kind === 'invoice') {
    refs.invoice = ctx.refs.invoice;
  }
  return getOrCreateLink({
    organization: ctx.organization,
    kind,
    refs,
    label: linkLabel(kind, ctx, fileLabel),
    userId: req.user._id,
  });
};

export const compose = async (req, body = {}) => {
  const { type, id, templateKey } = body;
  const ctx = await loadContext(req, type, id);
  const template = await getTemplate(ctx.organization, String(templateKey || ''));
  if (!template) throw fail('We could not find that message.', 404);
  const { available, reason } = availabilityOf(ctx, template);
  if (!available) throw fail(reason, 400);

  const wantedLanguage = body.language === 'hi' || body.language === 'en' ? body.language : ctx.settings.defaultLanguage;
  const { body: text0, language } = pickBody(template, wantedLanguage);
  const extra = body.extra && typeof body.extra === 'object' ? body.extra : {};

  let link = null;
  if (template.linkDocument && text0.includes('{link}')) {
    link = await linkForMessage(req, ctx, template.linkDocument, extra);
  }

  const values = {
    ...ctx.values,
    ...(ctx.templateValues[template.key] || {}),
    ...extraValues(extra, language),
    ...(link ? { link: linkView(link).url } : {}),
  };
  const { text, missing } = fillTemplate(text0, values);
  const recipient = recipientView(ctx);
  return {
    templateKey: template.key,
    templateTitle: template.title,
    language,
    text,
    recipientName: recipient.name,
    recipientKind: recipient.kind,
    phone: recipient.phone,
    phoneDisplay: recipient.phoneDisplay,
    waUrl: buildWaUrl(recipient.phone, text),
    appUrl: buildAppUrl(recipient.phone, text),
    link: link ? linkView(link) : null,
    missing,
  };
};

// ─── Log ("prepared") ───────────────────────────────────────────────────────

export const preparedSummary = (name) => `WhatsApp message prepared by ${name || 'a team member'}`;

/** The line written on the lead's timeline for one prepared message. Pure; exported for tests. */
export const timelineContent = ({ ctx, name, title, language, method, text }) => {
  const toPartner = ctx.recipient.kind === 'channel_partner';
  const head = toPartner
    ? `WhatsApp message to the channel partner prepared by ${name} — ${title}`
    : `${preparedSummary(name)} — ${title}`;
  const notes = [language === 'hi' ? 'Hindi' : null, method === 'pdf' ? 'PDF shared' : null].filter(Boolean);
  const first = notes.length ? `${head} (${notes.join(', ')})` : head;
  return ctx.includeTextOnTimeline && text ? `${first}\n\n${hideShareLinks(text)}`.slice(0, 3000) : first;
};

export const logPrepared = async (req, body = {}) => {
  const { type, id } = body;
  const ctx = await loadContext(req, type, id);
  const text = plainText(body.text).trim().slice(0, MAX_MESSAGE_LENGTH);
  if (!text) throw fail('The message is empty. Please write something before opening WhatsApp.', 400);

  const templateKey = String(body.templateKey || '').slice(0, 64);
  const template = templateKey ? await getTemplate(ctx.organization, templateKey) : null;
  const title = template?.title || 'WhatsApp message';
  const language = body.language === 'hi' ? 'hi' : 'en';
  const method = ['link', 'pdf', 'text'].includes(body.method) ? body.method : 'text';
  const name = personName(req.user) || 'a team member';

  let shareLink = null;
  if (body.linkId && mongoose.isValidObjectId(body.linkId)) {
    shareLink = await ShareLink.findOne({ _id: body.linkId, organization: ctx.organization }).select('_id').lean();
  }

  let interaction = null;
  if (ctx.timelineLeadId) {
    interaction = await Interaction.create({
      lead: ctx.timelineLeadId,
      user: req.user._id,
      organization: ctx.organization,
      type: 'WhatsApp',
      direction: 'Outbound',
      content: timelineContent({ ctx, name, title, language, method, text }),
      outcome: 'Prepared',
    });
    if (ctx.recipient.kind === 'buyer') {
      await Lead.updateOne(
        { _id: ctx.timelineLeadId, organization: ctx.organization },
        {
          $inc: { 'engagementMetrics.totalInteractions': 1 },
          $set: {
            'engagementMetrics.lastInteractionDate': new Date(),
            'engagementMetrics.lastInteractionType': 'WhatsApp',
          },
        }
      );
    }
  }

  const phone = normalizePhone(ctx.recipient.phone);
  const log = await WhatsAppMessageLog.create({
    organization: ctx.organization,
    preparedBy: req.user._id,
    preparedByName: name,
    contextType: ctx.type,
    contextId: ctx.id,
    templateKey,
    templateTitle: title,
    language,
    method,
    bulk: body.bulk === true || body.bulk === 'true',
    text,
    recipientName: ctx.recipient.name || '',
    recipientKind: ctx.recipient.kind,
    phoneLast4: phoneLast4(phone),
    lead: ctx.refs.lead || null,
    sale: ctx.refs.sale || null,
    installment: ctx.refs.installment || null,
    transaction: ctx.refs.transaction || null,
    invoice: ctx.refs.invoice || null,
    channelPartner: ctx.refs.channelPartner || null,
    commissionInvoice: ctx.refs.commissionInvoice || null,
    project: ctx.refs.project || null,
    shareLink: shareLink?._id || null,
    interaction: interaction?._id || null,
  });
  return { logId: String(log._id), summary: preparedSummary(name) };
};

// ─── Share links of a record ─────────────────────────────────────────────────

const linkFilterFor = async (ctx) => {
  const org = ctx.organization;
  switch (ctx.type) {
    case 'lead': return { organization: org, lead: ctx.refs.lead };
    case 'sale': return { organization: org, sale: ctx.refs.sale };
    case 'installment': return ctx.refs.sale ? { organization: org, sale: ctx.refs.sale } : null;
    case 'transaction': return { organization: org, transaction: ctx.refs.transaction };
    case 'invoice': return { organization: org, invoice: ctx.refs.invoice };
    default: return null;
  }
};

export const listLinks = async (req, type, id) => {
  const ctx = await loadContext(req, type, id);
  const filter = await linkFilterFor(ctx);
  if (!filter) return [];
  const links = await ShareLink.find(filter)
    .populate('createdBy', 'firstName lastName')
    .sort({ createdAt: -1 })
    .limit(50);
  return links.filter((l) => can(req, DOCUMENT_PERMISSION[l.kind])).map((l) => linkView(l));
};

// ─── Activity ────────────────────────────────────────────────────────────────

const LOG_FILTER_FIELD = {
  lead: 'lead',
  sale: 'sale',
  installment: 'installment',
  transaction: 'transaction',
  invoice: 'invoice',
  channel_partner: 'channelPartner',
  commission_invoice: 'commissionInvoice',
};

export const getActivity = async (req, type, id) => {
  const ctx = await loadContext(req, type, id);
  const org = ctx.organization;
  const logFilter = type === 'cp_registration'
    ? { organization: org, contextType: 'cp_registration', contextId: ctx.refs.lead }
    : { organization: org, [LOG_FILTER_FIELD[type]]: ctx.refs[LOG_FILTER_FIELD[type]] };
  const logs = await WhatsAppMessageLog.find(logFilter).sort({ createdAt: -1 }).limit(50).lean();

  const items = logs.map((l) => {
    // A message about money is only shown in full to someone who could see that record.
    const mayRead = can(req, VIEW_PERMISSION[l.contextType] || 'none');
    return {
      kind: 'prepared',
      at: l.createdAt,
      by: l.preparedByName,
      summary: preparedSummary(l.preparedByName),
      templateTitle: l.templateTitle,
      language: l.language,
      method: l.method,
      bulk: !!l.bulk,
      recipientName: l.recipientName,
      text: mayRead ? hideShareLinks(l.text) : null,
    };
  });

  const linkFilter = await linkFilterFor(ctx);
  if (linkFilter) {
    const links = await ShareLink.find({ ...linkFilter, openCount: { $gt: 0 } }).sort({ lastOpenedAt: -1 }).limit(30);
    for (const l of links) {
      if (!can(req, DOCUMENT_PERMISSION[l.kind])) continue;
      const v = linkView(l);
      items.push({
        kind: 'opened',
        at: l.lastOpenedAt,
        summary: openedSummary(l.kind, l.openCount),
        linkId: v.id,
        linkKind: l.kind,
        label: v.label,
        openCount: l.openCount,
        active: v.active,
        expiresAt: l.expiresAt,
      });
    }
  }
  items.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
  return items;
};

// ─── One-by-one reminders ────────────────────────────────────────────────────

const OPEN_STATUSES = ['pending', 'due', 'overdue', 'partially_paid'];

/** Amount still owed on an instalment. Pure; exported for tests. */
export const owedOn = (inst) => {
  const pending = Number(inst.pendingAmount);
  if (pending > 0) return pending;
  return Math.max(0, (Number(inst.currentAmount) || 0) - (Number(inst.paidAmount) || 0));
};

export const getReminderQueue = async (req, query = {}) => {
  requirePermission(req, 'payments:view');
  const organization = req.user.organization;
  const kind = query.kind === 'due' ? 'due' : 'overdue';
  const today = startOfTodayIST();
  const filter = {
    organization,
    status: { $in: OPEN_STATUSES },
    currentDueDate: kind === 'overdue' ? { $lt: today } : { $gte: today, $lt: new Date(today.getTime() + 8 * DAY_MS) },
  };
  if (query.project) {
    if (!mongoose.isValidObjectId(query.project)) throw fail('We could not find that project.', 404);
    requireProjectAccess(req, query.project);
    filter.project = new mongoose.Types.ObjectId(String(query.project));
  } else if (!req.hasFullProjectAccess) {
    filter.project = { $in: (req.accessibleProjectIds || []).map((p) => new mongoose.Types.ObjectId(p)) };
  }

  const [settings, org, list] = await Promise.all([
    getSettings(organization),
    Organization.findById(organization).select('name').lean(),
    Installment.find(filter)
      .populate('project', 'name')
      .populate('customer', 'firstName lastName phone')
      .populate({ path: 'sale', select: 'unit status', populate: { path: 'unit', select: 'unitNumber fullAddress' } })
      .sort({ currentDueDate: 1 })
      .limit(300)
      .lean(),
  ]);

  const templateKey = kind === 'overdue' ? 'payment_overdue' : 'payment_reminder';
  const template = await getTemplate(organization, templateKey);
  const wanted = query.language === 'hi' || query.language === 'en' ? query.language : settings.defaultLanguage;
  const { body, language } = pickBody(template, wanted);

  const open = list.filter((i) => owedOn(i) > 0 && i.sale?.status !== 'Cancelled').slice(0, 200);
  const lastLogs = open.length
    ? await WhatsAppMessageLog.aggregate([
      { $match: { organization: new mongoose.Types.ObjectId(String(organization)), installment: { $in: open.map((i) => i._id) } } },
      { $group: { _id: '$installment', at: { $max: '$createdAt' } } },
    ])
    : [];
  const lastBy = new Map(lastLogs.map((l) => [String(l._id), l.at]));

  const sender = req.user;
  const base = {
    company: org?.name || '',
    salesperson: personName(sender),
    salesperson_phone: displayPhone(normalizePhone(sender.phoneNumber)) || '',
  };

  let withoutPhone = 0;
  const items = open.map((inst) => {
    const owed = owedOn(inst);
    const values = {
      ...base,
      buyer_name: personName(inst.customer) || 'there',
      project: inst.project?.name || '',
      unit: unitText(inst.sale?.unit),
      instalment: inst.description || inst.milestoneDescription || `Instalment ${inst.installmentNumber}`,
      amount: formatRupees(owed),
      due_date: formatDay(inst.currentDueDate),
    };
    const { text } = fillTemplate(body, values);
    const phone = normalizePhone(inst.customer?.phone);
    if (!phone) withoutPhone += 1;
    return {
      installmentId: String(inst._id),
      saleId: inst.sale?._id ? String(inst.sale._id) : null,
      leadId: inst.customer?._id ? String(inst.customer._id) : null,
      buyerName: personName(inst.customer),
      project: values.project,
      unit: values.unit,
      instalment: values.instalment,
      amount: owed,
      amountText: values.amount,
      dueDate: inst.currentDueDate,
      daysOverdue: kind === 'overdue'
        ? Math.max(1, Math.ceil((today.getTime() - new Date(inst.currentDueDate).getTime()) / DAY_MS))
        : 0,
      phone,
      phoneDisplay: displayPhone(phone),
      hasPhone: !!phone,
      text,
      waUrl: buildWaUrl(phone, text),
      appUrl: buildAppUrl(phone, text),
      lastPreparedAt: lastBy.get(String(inst._id)) || null,
    };
  });

  return { kind, templateKey, language, count: items.length, withoutPhone, items };
};

// ─── Share links made directly (without a message) ──────────────────────────

const CONTEXT_FOR_KIND = {
  cost_sheet: 'sale',
  payment_schedule: 'sale',
  receipt: 'transaction',
  invoice: 'invoice',
};

/** POST /links — the share link for one document, made or reused. */
export const createLinkFor = async (req, kind, id) => {
  if (!DOCUMENT_PERMISSION[kind]) throw fail('We do not know that kind of document.', 400);
  if (!mongoose.isValidObjectId(id)) throw fail('We could not find that document.', 404);

  if (kind === 'brochure') {
    requirePermission(req, DOCUMENT_PERMISSION.brochure, 'You do not have permission to share project documents.');
    const File = mongoose.model('File');
    const file = await File.findOne({
      _id: id,
      organization: req.user.organization,
      resourceType: 'Project',
      status: { $nin: ['deleted', 'archived', 'expired'] },
    }).select('associatedResource originalName title').lean();
    if (!file) throw fail('We could not find that project file.', 404);
    requireProjectAccess(req, file.associatedResource);
    const link = await getOrCreateLink({
      organization: req.user.organization,
      kind,
      refs: { file: file._id, project: file.associatedResource },
      label: file.title || file.originalName || DOCUMENT_LABELS.brochure,
      userId: req.user._id,
    });
    return linkView(link);
  }

  const ctx = await loadContext(req, CONTEXT_FOR_KIND[kind], id);
  const doc = ctx.documents.find((d) => d.kind === kind);
  if (doc && !doc.available) {
    requirePermission(req, DOCUMENT_PERMISSION[kind], `You do not have permission to share the ${(DOCUMENT_LABELS[kind] || 'document').toLowerCase()}.`);
    throw fail(`The ${(DOCUMENT_LABELS[kind] || 'document').toLowerCase()} cannot be shared right now.`, 400);
  }
  const link = await linkForMessage(req, ctx, kind, {});
  return linkView(link);
};

/** A link the person may switch off or renew (same permission as sharing it). */
export const findLinkForChange = async (req, linkId) => {
  if (!mongoose.isValidObjectId(linkId)) throw fail('We could not find that link.', 404);
  const link = await ShareLink.findOne({ _id: linkId, organization: req.user.organization });
  if (!link) throw fail('We could not find that link.', 404);
  requirePermission(req, DOCUMENT_PERMISSION[link.kind], 'You do not have permission to change this link.');
  requireProjectAccess(req, link.project);
  return link;
};
