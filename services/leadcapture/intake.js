// File: services/leadcapture/intake.js
// The one path every outside lead goes through, whatever brought it in
// (website form, Google Ads, lead tools, portal emails, portal pushes, files):
//   1. tidy what arrived and work out where it came from
//   2. stop tests, spam, switched-off sources and items sent twice
//   3. check the phone number
//   4. spot a buyer who is already a lead (same phone in the company) — add a
//      note to that lead and tell its salesperson instead of making a second lead
//   5. work out the project and the person the lead goes to
//   6. make the lead (services/leadcapture/leadMaker.js) and tell that person
// Every arrival is written to LeadCaptureItem with what happened and why.

import mongoose from 'mongoose';
import LeadCaptureItem from '../../models/leadCaptureItemModel.js';
import LeadCaptureSource from '../../models/leadCaptureSourceModel.js';
import Project from '../../models/projectModel.js';
import Lead from '../../models/leadModel.js';
import { createNotification, notifyUsersWithPermission } from '../notificationService.js';
import { normalizePhone, cleanText } from './normalize.js';
import { detailsFrom, notesFor, attributionFor, needsFor, channelFor, campaignOf } from './leadShape.js';
import { matchProject } from './projectMatch.js';
import { chooseAssignee } from './assignment.js';
import { findLeadByPhone, createCapturedLead, noteEnquiredAgain } from './leadMaker.js';

export const REASONS = {
  accepted: 'Added as a new lead.',
  resent: 'This lead had already arrived. Nothing new was added.',
  spam: 'Looked like spam: a hidden box that only robots fill in was filled in. Not added.',
  off: 'Arrived while this lead source was switched off. Not added.',
  no_project: 'We could not tell which project this enquiry is for. Choose the project and make it a lead.',
  no_person: 'Nobody could be found to give this lead to. Choose a person and make it a lead.',
  failed: 'It could not be added because of a problem on our side. Use "Make this a lead" to try again.',
  twice_in_file: 'This phone number appears more than once in the file. Only the first was used.',
};

export const reasonForTest = (channel) => `A test from ${channel}. It arrived correctly and was not added to your leads.`;
export const reasonForDuplicate = (name) =>
  `Already a lead${name ? ` (${name})` : ''}. A note was added to that lead and its salesperson was told.`;

const fullName = (l) => [l?.firstName, l?.lastName].filter(Boolean).join(' ').trim();

/** Keep only plain values with safe keys, for showing a person what arrived. */
export function safeFields(input, maxKeys = 80) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input)) {
    if (Object.keys(out).length >= maxKeys) break;
    const key = cleanText(k, 60).replace(/[.$]/g, '_');
    if (!key || /key|secret|token|password/i.test(key)) continue;
    if (v === null || v === undefined) continue;
    if (typeof v === 'object') {
      if (Array.isArray(v)) out[key] = cleanText(v.filter((x) => typeof x !== 'object').join(', '), 500);
      continue;
    }
    out[key] = cleanText(v, 500);
  }
  return out;
}

async function recordItem(doc, { source, dryRun }) {
  if (dryRun) return { ...doc, _id: null };
  const item = await LeadCaptureItem.create(doc);
  if (source?._id) {
    LeadCaptureSource.updateOne({ _id: source._id }, { $set: { lastReceivedAt: new Date() }, $inc: { receivedCount: 1 } })
      .catch(() => {});
  }
  return item;
}

// Tell the people who look after lead sources that something needs them —
// at most once every 30 minutes per company, so a burst does not flood them.
async function notifyNeedsYou(organization, item) {
  try {
    const recent = await LeadCaptureItem.countDocuments({
      organization,
      status: 'review',
      _id: { $ne: item._id },
      createdAt: { $gte: new Date(Date.now() - 30 * 60000) },
    });
    if (recent > 0) return;
    await notifyUsersWithPermission({
      organizationId: organization,
      permission: 'lead_sources:view',
      type: 'lead_capture_needs_you',
      title: item.forwardingConfirmation?.code || item.forwardingConfirmation?.link
        ? 'Your mailbox is asking you to confirm forwarding'
        : `A lead from ${item.channel} needs you`,
      message: item.reason,
      actionUrl: '/settings/lead-sources',
      priority: 'high',
    });
  } catch (err) {
    console.warn('[leadcapture] needs-you notice failed:', err.message);
  }
}

/** Load the company's projects once (files pass the list in, so each row does not re-read it). */
export const loadProjects = (organization) => Project.find({ organization }).select('name').lean();

/**
 * Take one arrival in.
 * @returns {Promise<{ status, reasonCode, reason, item, lead?, duplicateOf? }>}
 */
export async function takeIn({
  organization,
  source = null,
  kind,
  channelHint = '',
  fields = {},
  extras = [],
  externalId,
  isTest = false,
  email,
  raw,
  upload,
  searchText = '',
  forwardingConfirmation,
  forceStatus = null,
  forceCode = '',
  forceReason = '',
  projectId = null,
  assignTo = null,
  actorUserId = null,
  notify = true,
  dryRun = false,
  seenPhones = null,
  projects = null,
}) {
  const details = detailsFrom(fields, extras);
  const channel = channelFor(kind, fields, channelHint);
  const base = {
    organization,
    source: source?._id || null,
    kind,
    channel,
    // Email message ids look like <abc@host>; keep them whole (no tag stripping).
    externalId: externalId ? String(externalId).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 300) || undefined : undefined,
    details,
    email,
    forwardingConfirmation,
    raw: raw ? { text: raw.text ? cleanText(raw.text, 20000) : undefined, fields: raw.fields ? safeFields(raw.fields) : undefined } : undefined,
    upload,
  };
  const done = async (status, reasonCode, reason, extra = {}, more = {}) => {
    const item = await recordItem({ ...base, status, reasonCode, reason, ...extra }, { source, dryRun });
    if (status === 'review' && notify && !dryRun) await notifyNeedsYou(organization, item);
    return { status, reasonCode, reason, item, lead: extra.lead || null, duplicateOf: extra.duplicateOf || null, ...more };
  };

  if (forceStatus) return done(forceStatus, forceCode, forceReason);
  if (isTest) return done('test', 'test', reasonForTest(channel));

  // The same lead sent again (Google retries, a file uploaded twice).
  if (base.externalId && !dryRun) {
    const before = await LeadCaptureItem.findOne({
      organization, kind, externalId: base.externalId, status: { $in: ['accepted', 'duplicate'] },
    }).select('lead duplicateOf').lean();
    if (before) {
      return done('duplicate', 'resent', REASONS.resent, { duplicateOf: before.lead || before.duplicateOf || null });
    }
  }

  // Phone
  const phone = normalizePhone(fields.phone);
  if (!phone.ok) {
    const hidden = phone.code === 'phone_hidden';
    if (kind === 'website') return done('rejected', phone.code, `${phone.reason} Not added.`);
    return done('review', phone.code, `${phone.reason}${hidden ? ' Look the number up where the lead came from,' : ' Check what arrived and,'} if it is a real enquiry, make it a lead by hand.`);
  }
  details.phone = phone.phone;

  if (seenPhones) {
    if (seenPhones.has(phone.phone)) return done('duplicate', 'twice_in_file', REASONS.twice_in_file);
    seenPhones.add(phone.phone);
  }

  // Already a lead?
  const existing = await findLeadByPhone(organization, phone.phone);
  if (existing) {
    const name = fullName(existing);
    if (!dryRun) {
      await noteEnquiredAgain(existing, { channel, details, organization });
      if (notify && existing.assignedTo) {
        await createNotification({
          organization,
          recipient: existing.assignedTo,
          type: 'lead_enquired_again',
          title: `${name || 'Your lead'} enquired again`,
          message: `Through ${channel}${campaignOf(details) ? ` · ${campaignOf(details)}` : ''}. Give them a call.`,
          actionUrl: `/leads/${existing._id}`,
          relatedEntity: { entityType: 'Lead', entityId: existing._id, displayLabel: name || 'Lead' },
          priority: 'high',
        });
      }
    }
    return done('duplicate', 'already_lead', reasonForDuplicate(name), { duplicateOf: existing._id });
  }

  // Project
  const list = projects || (await loadProjects(organization));
  const wantedId = projectId || (mongoose.isValidObjectId(fields.project) ? String(fields.project) : null);
  let { project } = matchProject(list, { id: wantedId, text: details.projectText || (wantedId ? '' : fields.project), searchText });
  if (!project && source?.defaultProject) project = list.find((p) => String(p._id) === String(source.defaultProject)) || null;
  if (!project && list.length === 1) [project] = list;
  if (!project) return done('review', 'no_project', REASONS.no_project);
  details.project = project._id;

  if (dryRun) return done('accepted', 'accepted', REASONS.accepted);

  const assignee = await chooseAssignee(source, { organization, preferred: assignTo });
  if (!assignee) return done('review', 'no_person', REASONS.no_person);

  let lead;
  try {
    const { attribution, sourceDetailText } = attributionFor(kind, channel, details);
    const { requirements, budget } = needsFor(details);
    lead = await createCapturedLead({
      organization,
      project: project._id,
      assignedTo: assignee,
      firstName: details.firstName || 'Name not given',
      lastName: details.lastName || '',
      email: details.email,
      phone: phone.phone,
      requirements,
      budget,
      notes: notesFor(details, channel),
      sourceDetailText,
      attribution,
      actorUserId,
      channel,
    });
  } catch (err) {
    console.error('[leadcapture] could not make the lead:', err.message);
    return done('review', 'failed', REASONS.failed);
  }

  if (notify) {
    const name = fullName(lead);
    await createNotification({
      organization,
      recipient: assignee,
      type: 'lead_captured',
      title: `New lead from ${channel}`,
      message: `${name || phone.phone} · ${project.name}${campaignOf(details) ? ` · ${campaignOf(details)}` : ''}. Call them soon.`,
      actionUrl: `/leads/${lead._id}`,
      relatedEntity: { entityType: 'Lead', entityId: lead._id, displayLabel: name || 'New lead' },
      priority: 'high',
      actor: actorUserId || undefined,
    });
  }
  return done('accepted', 'accepted', REASONS.accepted, { lead: lead._id }, { assignee: String(assignee) });
}

/**
 * "Make this a lead": a person read an item that could not be added by itself
 * and supplies what was missing. Goes through the same lead making and the same
 * duplicate check. Returns { ok, lead } or { ok:false, status, message, existingLead }.
 */
export async function makeLeadFromItem({ organization, itemId, user, edits = {} }) {
  const item = await LeadCaptureItem.findOne({ _id: itemId, organization });
  if (!item) return { ok: false, status: 404, message: 'We could not find that item. It may have been removed.' };
  if (item.lead) return { ok: false, status: 409, message: 'This one is already a lead.' };
  if (!['review', 'rejected', 'dismissed'].includes(item.status)) {
    return { ok: false, status: 400, message: 'Only items that were not added can be made into a lead.' };
  }

  const d = item.details?.toObject ? item.details.toObject() : (item.details || {});
  const pick = (key, max = 300) => (edits[key] !== undefined ? cleanText(edits[key], max) : d[key]);
  const firstName = pick('firstName', 60);
  const lastName = pick('lastName', 60);
  const phone = normalizePhone(pick('phone', 40));
  if (!firstName) return { ok: false, status: 400, message: 'Enter the buyer\'s first name.' };
  if (!phone.ok) return { ok: false, status: 400, message: phone.reason };

  const projectId = edits.project || (d.project ? String(d.project) : null);
  if (!projectId || !mongoose.isValidObjectId(projectId)) return { ok: false, status: 400, message: 'Choose the project.' };
  const project = await Project.findOne({ _id: projectId, organization }).select('name').lean();
  if (!project) return { ok: false, status: 400, message: 'That project was not found.' };

  if (edits.allowDuplicate !== true) {
    const existing = await findLeadByPhone(organization, phone.phone);
    if (existing) {
      return {
        ok: false,
        status: 409,
        code: 'DUPLICATE_PHONE',
        message: 'A lead with this phone number already exists.',
        existingLead: { _id: existing._id, firstName: existing.firstName, lastName: existing.lastName },
      };
    }
  }

  const source = item.source ? await LeadCaptureSource.findOne({ _id: item.source, organization }).lean() : null;
  const assignee = await chooseAssignee(source, { organization, preferred: edits.assignedTo || null });
  if (!assignee) return { ok: false, status: 400, message: 'Choose who this lead goes to.' };

  const details = {
    ...d,
    firstName,
    lastName,
    phone: phone.phone,
    email: edits.email !== undefined ? cleanText(edits.email, 200).toLowerCase() || undefined : d.email,
    bhk: pick('bhk', 40),
    message: pick('message', 2000),
  };
  const { attribution, sourceDetailText } = attributionFor(item.kind, item.channel, details);
  const { requirements, budget } = needsFor(details);
  const lead = await createCapturedLead({
    organization,
    project: project._id,
    assignedTo: assignee,
    firstName,
    lastName,
    email: details.email,
    phone: phone.phone,
    requirements,
    budget,
    notes: notesFor(details, item.channel),
    sourceDetailText,
    attribution,
    actorUserId: user._id,
    channel: item.channel,
  });

  item.status = 'accepted';
  item.reasonCode = 'by_hand';
  item.reason = `Made into a lead by ${[user.firstName, user.lastName].filter(Boolean).join(' ') || 'a team member'}.`;
  item.lead = lead._id;
  item.details = { ...details, project: project._id };
  item.handledBy = user._id;
  item.handledAt = new Date();
  await item.save();

  if (String(assignee) !== String(user._id)) {
    await createNotification({
      organization,
      recipient: assignee,
      type: 'lead_captured',
      title: `New lead from ${item.channel}`,
      message: `${[firstName, lastName].filter(Boolean).join(' ')} · ${project.name}. Call them soon.`,
      actionUrl: `/leads/${lead._id}`,
      relatedEntity: { entityType: 'Lead', entityId: lead._id, displayLabel: firstName },
      priority: 'high',
      actor: user._id,
    });
  }
  return { ok: true, lead, item };
}

/** Is there still a lead with this id in the company (for showing links in the activity list)? */
export async function leadNames(organization, ids) {
  const list = (ids || []).filter(Boolean);
  if (!list.length) return new Map();
  const leads = await Lead.find({ organization, _id: { $in: list } }).select('firstName lastName').lean();
  return new Map(leads.map((l) => [String(l._id), fullName(l)]));
}
