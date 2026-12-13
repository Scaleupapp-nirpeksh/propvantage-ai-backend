// File: services/leadcapture/activityService.js
// The list of everything that arrived through the lead sources, in the words
// the screens show, and uploads of lead files (Meta's lead file, portals'
// exports).

import mongoose from 'mongoose';
import LeadCaptureItem, { ITEM_STATUSES, ITEM_KINDS } from '../../models/leadCaptureItemModel.js';
import LeadCaptureSource from '../../models/leadCaptureSourceModel.js';
import Project from '../../models/projectModel.js';
import { createNotification } from '../notificationService.js';
import { takeIn, loadProjects, leadNames } from './intake.js';
import { parseLeadFile, MAX_ROWS } from './parsers/leadFile.js';
import { PORTAL_LABELS } from './parsers/portalEmail.js';
import { KIND_LABELS, campaignOf } from './leadShape.js';
import { cleanText } from './normalize.js';
import { httpError } from './sourceService.js';

export const STATUS_LABELS = {
  accepted: 'Added',
  duplicate: 'Already a lead',
  rejected: 'Not added',
  review: 'Needs you',
  test: 'Test',
  dismissed: 'Set aside',
};
const NOT_LEADS = new Set(['spam', 'confirm_forwarding', 'auto_reply', 'test']);

/** One item as the screens show it. `full` adds what arrived, for reading before making a lead. */
export function itemView(item, { names = new Map(), projects = new Map(), full = false } = {}) {
  const d = item.details || {};
  const leadId = item.lead ? String(item.lead) : null;
  const dupId = item.duplicateOf ? String(item.duplicateOf) : null;
  const view = {
    id: String(item._id),
    at: item.createdAt,
    kind: item.kind,
    kindLabel: KIND_LABELS[item.kind] || 'Outside source',
    channel: item.channel || '',
    status: item.status,
    statusLabel: STATUS_LABELS[item.status] || item.status,
    reasonCode: item.reasonCode || '',
    reason: item.reason || '',
    name: d.name || [d.firstName, d.lastName].filter(Boolean).join(' ') || '',
    phone: d.phone || '',
    email: d.email || '',
    project: d.project ? { id: String(d.project), name: projects.get(String(d.project)) || '' } : null,
    projectText: d.projectText || '',
    campaign: campaignOf(d),
    message: full ? d.message || '' : cleanText(d.message, 200),
    lead: leadId ? { id: leadId, name: names.get(leadId) || '' } : null,
    duplicateOf: dupId ? { id: dupId, name: names.get(dupId) || '' } : null,
    canMakeLead: !leadId && ['review', 'rejected', 'dismissed'].includes(item.status) && !NOT_LEADS.has(item.reasonCode),
    canDismiss: item.status === 'review',
    forwardingConfirmation: item.forwardingConfirmation?.code || item.forwardingConfirmation?.link ? item.forwardingConfirmation : null,
    emailFrom: item.email?.from || '',
    emailSubject: item.email?.subject || '',
    upload: item.upload?.fileName ? item.upload : null,
  };
  if (full) {
    view.details = {
      firstName: d.firstName || '', lastName: d.lastName || '', bhk: d.bhk || '', budgetText: d.budgetText || '',
      city: d.city || '', listingId: d.listingId || '', adGroup: d.adGroup || '', adName: d.adName || '',
      formName: d.formName || '', keyword: d.keyword || d.utmTerm || '', page: d.page || '',
      clickId: Boolean(d.gclid), metaLeadId: d.metaLeadId || '', extras: d.extras || [],
    };
    view.rawText = item.raw?.text || '';
    view.rawFields = item.raw?.fields || null;
  }
  return view;
}

async function namesFor(organization, items) {
  const leadIds = items.flatMap((i) => [i.lead, i.duplicateOf]).filter(Boolean);
  const projectIds = [...new Set(items.map((i) => i.details?.project).filter(Boolean).map(String))];
  const [names, projectList] = await Promise.all([
    leadNames(organization, leadIds),
    projectIds.length ? Project.find({ organization, _id: { $in: projectIds } }).select('name').lean() : [],
  ]);
  return { names, projects: new Map(projectList.map((p) => [String(p._id), p.name])) };
}

export async function listItems(organization, { status, kind, channel, page = 1, limit = 30 } = {}) {
  const filter = { organization };
  if (status && ITEM_STATUSES.includes(status)) filter.status = status;
  if (kind && ITEM_KINDS.includes(kind)) filter.kind = kind;
  if (channel) filter.channel = cleanText(channel, 60);
  const size = Math.min(Math.max(parseInt(limit, 10) || 30, 1), 100);
  const pageNum = Math.max(parseInt(page, 10) || 1, 1);
  const [items, total, byStatus] = await Promise.all([
    LeadCaptureItem.find(filter).sort({ createdAt: -1 }).skip((pageNum - 1) * size).limit(size).lean(),
    LeadCaptureItem.countDocuments(filter),
    LeadCaptureItem.aggregate([
      { $match: { organization: new mongoose.Types.ObjectId(String(organization)) } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]),
  ]);
  const lookups = await namesFor(organization, items);
  return {
    items: items.map((i) => itemView(i, lookups)),
    total,
    page: pageNum,
    hasMore: pageNum * size < total,
    counts: Object.fromEntries(byStatus.map((r) => [r._id, r.n])),
  };
}

export async function getItem(organization, id) {
  if (!mongoose.isValidObjectId(id)) throw httpError(404, 'We could not find that item.');
  const item = await LeadCaptureItem.findOne({ _id: id, organization }).select('+raw').lean();
  if (!item) throw httpError(404, 'We could not find that item.');
  const lookups = await namesFor(organization, [item]);
  return itemView(item, { ...lookups, full: true });
}

export async function dismissItem(organization, id, user) {
  if (!mongoose.isValidObjectId(id)) throw httpError(404, 'We could not find that item.');
  const item = await LeadCaptureItem.findOne({ _id: id, organization });
  if (!item) throw httpError(404, 'We could not find that item.');
  if (item.status !== 'review') throw httpError(400, 'Only items waiting for you can be set aside.');
  item.status = 'dismissed';
  item.handledBy = user._id;
  item.handledAt = new Date();
  await item.save();
  const lookups = await namesFor(organization, [item]);
  return itemView(item.toObject(), lookups);
}

// ─── Lead files ───────────────────────────────────────────────────────────

/**
 * Upload a lead file. dryRun: read it and say what would happen, add nothing.
 * @returns {Promise<object>} the summary the screens show
 */
export async function takeInFile({ organization, user, buffer, fileName, portal, projectId, assignTo, dryRun }) {
  let parsed;
  try {
    parsed = await parseLeadFile(buffer, fileName);
  } catch (err) {
    throw httpError(400, 'We could not read this file. Upload the CSV or Excel (.xlsx) file as it was downloaded.');
  }
  if (!parsed.rows.length) throw httpError(400, 'We found no leads in this file.');
  if (parsed.tooMany) {
    throw httpError(400, `This file has ${parsed.total.toLocaleString('en-IN')} rows. Upload at most ${MAX_ROWS.toLocaleString('en-IN')} at a time: split it into smaller files.`);
  }

  const portalLabel = cleanText(portal, 40);
  const channelHint = parsed.format === 'meta' ? '' : (PORTAL_LABELS.find((p) => p.toLowerCase() === portalLabel.toLowerCase()) || portalLabel || 'Property portal');

  if (projectId) {
    if (!mongoose.isValidObjectId(projectId) || !(await Project.exists({ _id: projectId, organization }))) {
      throw httpError(400, 'That project was not found.');
    }
  }
  const source = await LeadCaptureSource.findOne({ organization, kind: parsed.format === 'meta' ? 'connector' : 'portal_email' }).lean();
  const projects = await loadProjects(organization);
  const seenPhones = new Set();
  const counts = { accepted: 0, duplicate: 0, rejected: 0, review: 0, test: 0 };
  const problems = [];
  const perPerson = new Map();
  let channelSeen = '';

  /* eslint-disable no-await-in-loop */
  for (const row of parsed.rows) {
    const result = await takeIn({
      organization,
      source,
      kind: 'file',
      channelHint: row.channel || channelHint,
      fields: row.fields,
      extras: row.extras,
      externalId: row.externalId,
      upload: { fileName: cleanText(fileName, 120), row: row.row },
      raw: { fields: row.fields },
      projectId: projectId || null,
      assignTo: assignTo || null,
      actorUserId: user._id,
      notify: false,
      dryRun,
      seenPhones,
      projects,
    });
    counts[result.status] = (counts[result.status] || 0) + 1;
    channelSeen = channelSeen || result.item?.channel || '';
    if (result.status !== 'accepted' && problems.length < 50) {
      problems.push({
        row: row.row,
        status: result.status,
        statusLabel: STATUS_LABELS[result.status],
        reason: result.reason,
        name: result.item?.details?.name || '',
        phone: result.item?.details?.phone || '',
      });
    }
    if (result.assignee) perPerson.set(result.assignee, (perPerson.get(result.assignee) || 0) + 1);
  }
  /* eslint-enable no-await-in-loop */

  if (!dryRun) {
    for (const [recipient, n] of perPerson) {
      await createNotification({
        organization,
        recipient,
        type: 'lead_captured',
        title: n === 1 ? `1 new lead from ${channelSeen || 'a lead file'}` : `${n} new leads from ${channelSeen || 'a lead file'}`,
        message: 'They came from an uploaded lead file. Open your leads to call them.',
        actionUrl: '/leads',
        priority: 'high',
        actor: user._id,
      });
    }
  }

  const words = dryRun
    ? `${counts.accepted} would be added as new leads, ${counts.duplicate} are already leads, ${counts.review + counts.rejected} need a look.`
    : `${counts.accepted} added as new leads, ${counts.duplicate} were already leads, ${counts.review + counts.rejected} need a look.`;
  return {
    dryRun: Boolean(dryRun),
    format: parsed.format,
    formatLabel: parsed.format === 'meta' ? 'Facebook / Instagram lead file' : `${channelHint} file`,
    fileName: cleanText(fileName, 120),
    total: parsed.rows.length,
    counts,
    summary: words,
    problems,
  };
}
