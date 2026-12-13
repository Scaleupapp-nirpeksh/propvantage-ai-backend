// File: services/calendar/diaryService.js
// Description: Reads a person's diary items from the database, following the
// rules in diaryItems.js. Used by the private calendar link, the "what your
// calendar will show" preview, the phone's "add to my calendar automatically",
// and "add this one item to my calendar".

import mongoose from 'mongoose';
import User from '../../models/userModel.js';
import ProjectAssignment from '../../models/projectAssignmentModel.js';
import Lead from '../../models/leadModel.js';
import Task from '../../models/taskModel.js';
import ConstructionMilestone from '../../models/constructionMilestoneModel.js';
import Installment from '../../models/installmentModel.js';
import Sale from '../../models/salesModel.js';
import { isDeactivatedUser } from '../../utils/accountStatus.js';
import { resolveTaskVisibilityMatch } from '../taskVisibility.js';
import {
  can,
  canOpenProject,
  effectivePrefs,
  diaryWindow,
  leadDiaryQuery,
  taskDiaryQuery,
  milestoneDiaryQuery,
  mySalesQuery,
  instalmentDiaryQuery,
  leadItem,
  taskItem,
  milestoneItem,
  instalmentItem,
  sortItems,
  KIND_PERMISSION,
  PER_KIND_CAP,
  CLOSED_LEAD_STATUSES,
  CLOSED_TASK_STATUSES,
  CLOSED_MILESTONE_STATUSES,
  OPEN_INSTALMENT_STATUSES,
} from './diaryItems.js';

/** Where the website lives, for "open it" links. */
export const appBaseUrl = () =>
  (process.env.FRONTEND_URL || process.env.CLIENT_URL?.split(',')[0] || 'https://app.prop-vantage.com')
    .trim()
    .replace(/\/+$/, '');

/** Where this server is reached from outside, for the calendar link itself. */
export const publicApiBaseUrl = () =>
  (process.env.CALENDAR_PUBLIC_BASE_URL || process.env.PUBLIC_API_BASE_URL || 'https://api.prop-vantage.com')
    .trim()
    .replace(/\/+$/, '');

/** The signed-in person, from what middleware/authMiddleware.js put on req. */
export const viewerFromRequest = (req) => ({
  userId: req.user._id,
  organization: req.user.organization,
  isOwner: req.isOwner === true,
  permissions: req.userPermissions || [],
  accessibleProjectIds: req.hasFullProjectAccess ? null : (req.accessibleProjectIds || []),
  roleLevel: req.userRoleLevel,
  legacyRole: req.user.role,
  firstName: req.user.firstName || '',
});

/**
 * The person a calendar link belongs to, worked out the same way protect()
 * does for a signed-in request. Null when they can no longer sign in.
 */
export const resolveViewer = async (userId) => {
  const user = await User.findById(userId)
    .select('firstName lastName organization isActive role roleRef')
    .populate('roleRef', 'permissions isOwnerRole level');
  if (!user || isDeactivatedUser(user)) return null;
  const isOwner = user.roleRef?.isOwnerRole === true;
  let accessibleProjectIds = null;
  if (!isOwner) {
    const rows = await ProjectAssignment.find({ organization: user.organization, user: user._id })
      .select('project')
      .lean();
    accessibleProjectIds = rows.map((r) => String(r.project));
  }
  return {
    userId: user._id,
    organization: user.organization,
    isOwner,
    permissions: user.roleRef?.permissions || [],
    accessibleProjectIds,
    roleLevel: user.roleRef?.level ?? 100,
    legacyRole: user.role,
    firstName: user.firstName || '',
  };
};

/**
 * Every diary item for this person within the window, in the kinds their
 * settings and permissions allow.
 * @param {object} viewer
 * @param {object} prefs   saved settings (include, paymentScope, reminderMinutes)
 * @param {{ now?: Date, from?: Date, to?: Date }} [opts]
 */
export const collectDiaryItems = async (viewer, prefs = {}, opts = {}) => {
  const eff = effectivePrefs(viewer, prefs);
  const win = { ...diaryWindow(opts.now || new Date()) };
  if (opts.from) win.from = opts.from;
  if (opts.to) win.to = opts.to;
  const ctx = { appUrl: appBaseUrl() };
  const items = [];

  const jobs = [];

  if (eff.include.siteVisits || eff.include.followUps) {
    jobs.push(
      Lead.find(leadDiaryQuery(viewer, win))
        .select('firstName lastName project followUpSchedule status updatedAt')
        .populate('project', 'name')
        .sort({ 'followUpSchedule.nextFollowUpDate': 1 })
        .limit(PER_KIND_CAP * 2)
        .lean()
        .then((leads) => {
          for (const lead of leads) {
            const item = leadItem(lead, ctx);
            if (item && eff.include[item.kind]) items.push(item);
          }
        })
    );
  }

  if (eff.include.tasks) {
    jobs.push(
      Task.find(taskDiaryQuery(viewer, win))
        .select('title taskNumber priority status dueDate linkedEntity updatedAt')
        .sort({ dueDate: 1 })
        .limit(PER_KIND_CAP)
        .lean()
        .then((tasks) => tasks.forEach((t) => { const i = taskItem(t, ctx); if (i) items.push(i); }))
    );
  }

  if (eff.include.milestones) {
    jobs.push(
      ConstructionMilestone.find(milestoneDiaryQuery(viewer, win))
        .select('name project plannedEndDate status progress updatedAt')
        .populate('project', 'name')
        .sort({ plannedEndDate: 1 })
        .limit(PER_KIND_CAP)
        .lean()
        .then((ms) => ms.forEach((m) => { const i = milestoneItem(m, ctx); if (i) items.push(i); }))
    );
  }

  if (eff.include.payments) {
    jobs.push((async () => {
      let saleIds = null;
      if (eff.paymentScope !== 'projects') {
        saleIds = await Sale.find(mySalesQuery(viewer)).distinct('_id');
        if (!saleIds.length) return;
      }
      const rows = await Installment.find(instalmentDiaryQuery(viewer, win, saleIds))
        .select('installmentNumber description currentDueDate status project sale customer updatedAt')
        .populate('project', 'name')
        .populate('customer', 'firstName lastName')
        .populate({ path: 'sale', select: 'unit status', populate: { path: 'unit', select: 'unitNumber' } })
        .sort({ currentDueDate: 1 })
        .limit(PER_KIND_CAP)
        .lean();
      for (const inst of rows) {
        // A cancelled booking's dues are not owed any more.
        if (inst.sale?.status === 'Cancelled') continue;
        const i = instalmentItem(inst, ctx);
        if (i) items.push(i);
      }
    })());
  }

  await Promise.all(jobs);
  return { items: sortItems(items), prefs: eff };
};

// ─── One item ("add this to my calendar") ─────────────────────────

const notFound = () => Object.assign(new Error('We could not find that item, or it is not yours to open.'), { statusCode: 404 });
const notAllowed = () => Object.assign(new Error('You do not have permission to see this. Ask your administrator if you need it.'), { statusCode: 403 });
const nothingToAdd = (msg) => Object.assign(new Error(msg), { statusCode: 409 });

export const ITEM_TYPES = Object.freeze(['lead', 'task', 'milestone', 'payment']);

/**
 * One item the person can open, as a diary item — the same checks as the
 * screen that shows it (lead, task, booking payment plan, project).
 * @param {object} viewer
 * @param {'lead'|'task'|'milestone'|'payment'} type
 * @param {string} id
 */
export const findOneItem = async (viewer, type, id) => {
  if (!ITEM_TYPES.includes(type) || !mongoose.isValidObjectId(id)) throw notFound();
  const ctx = { appUrl: appBaseUrl() };
  const org = viewer.organization;

  if (type === 'lead') {
    if (!can(viewer, KIND_PERMISSION.siteVisits)) throw notAllowed();
    const lead = await Lead.findOne({ _id: id, organization: org })
      .select('firstName lastName project assignedTo followUpSchedule status updatedAt')
      .populate('project', 'name')
      .lean();
    if (!lead) throw notFound();
    if (!canOpenProject(viewer, lead.project?._id || lead.project)) throw notAllowed();
    // Same as getLeadById: a Sales Executive opens only leads assigned to them.
    if (viewer.legacyRole === 'Sales Executive' && lead.assignedTo
      && String(lead.assignedTo) !== String(viewer.userId)) throw notAllowed();
    if (CLOSED_LEAD_STATUSES.includes(lead.status)) throw nothingToAdd('This lead is closed, so there is nothing to add.');
    const item = leadItem(lead, ctx);
    if (!item) throw nothingToAdd('This lead has no next step with a date yet. Set a follow-up or site visit first.');
    return item;
  }

  if (type === 'task') {
    if (!can(viewer, KIND_PERMISSION.tasks)) throw notAllowed();
    const visible = await resolveTaskVisibilityMatch({
      organization: org,
      userId: viewer.userId,
      permissions: viewer.isOwner ? ['tasks:view_all'] : viewer.permissions,
      roleLevel: viewer.roleLevel,
    });
    const task = await Task.findOne({ _id: id, organization: org, ...visible })
      .select('title taskNumber priority status dueDate linkedEntity updatedAt')
      .lean();
    if (!task) throw notFound();
    if (CLOSED_TASK_STATUSES.includes(task.status)) throw nothingToAdd('This task is finished, so there is nothing to add.');
    const item = taskItem(task, ctx);
    if (!item) throw nothingToAdd('This task has no due date yet. Give it a due date first.');
    return item;
  }

  if (type === 'milestone') {
    if (!can(viewer, KIND_PERMISSION.milestones)) throw notAllowed();
    const m = await ConstructionMilestone.findOne({ _id: id, organization: org })
      .select('name project plannedEndDate status progress updatedAt')
      .populate('project', 'name')
      .lean();
    if (!m) throw notFound();
    if (!canOpenProject(viewer, m.project?._id || m.project)) throw notAllowed();
    if (CLOSED_MILESTONE_STATUSES.includes(m.status)) throw nothingToAdd('This milestone is finished, so there is nothing to add.');
    return milestoneItem(m, ctx);
  }

  // payment
  if (!can(viewer, KIND_PERMISSION.payments)) throw notAllowed();
  const inst = await Installment.findOne({ _id: id, organization: org })
    .select('installmentNumber description currentDueDate status project sale customer updatedAt')
    .populate('project', 'name')
    .populate('customer', 'firstName lastName')
    .populate({ path: 'sale', select: 'unit status', populate: { path: 'unit', select: 'unitNumber' } })
    .lean();
  if (!inst) throw notFound();
  if (!canOpenProject(viewer, inst.project?._id || inst.project)) throw notAllowed();
  if (!OPEN_INSTALMENT_STATUSES.includes(inst.status) || inst.sale?.status === 'Cancelled') {
    throw nothingToAdd('This payment is already settled, so there is nothing to add.');
  }
  return instalmentItem(inst, ctx);
};
