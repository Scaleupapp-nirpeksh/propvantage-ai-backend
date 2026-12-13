// File: services/calendar/diaryItems.js
// Description: Pure pieces of "my diary in my own calendar": who may see what,
// the database conditions for "my" items, and how each kind of item becomes a
// calendar event in plain words. No database calls here — see diaryService.js.
//
// Rules (kept the same as the server's own lists):
//   site visits / follow-ups → leads:view, leads assigned to the person, in
//                              projects they can open, not booked / lost
//   tasks                    → tasks:view, tasks assigned to the person
//                              (the same set as GET /api/tasks/my), still open
//   construction milestones  → construction:view, milestones the person is in
//                              charge of or supervises, in projects they can open
//   payment dues             → payments:view, in projects they can open; for
//                              bookings the person made, or — for people who
//                              check payments (payments:verify) and chose it —
//                              every booking in their projects
// The calendar carries names but never phone numbers, email, PAN or Aadhaar.

import mongoose from 'mongoose';
import { makeUid, istDay, nextDay, isIstMidnight } from './ics.js';
import { cleanForCalendar } from './scrub.js';

export const KINDS = Object.freeze(['siteVisits', 'followUps', 'tasks', 'milestones', 'payments']);

export const KIND_LABELS = Object.freeze({
  siteVisits: 'Site visits',
  followUps: 'Follow-ups due',
  tasks: 'My tasks',
  milestones: 'Construction milestones I look after',
  payments: 'Payment dues',
});

/** The permission each kind needs. */
export const KIND_PERMISSION = Object.freeze({
  siteVisits: 'leads:view',
  followUps: 'leads:view',
  tasks: 'tasks:view',
  milestones: 'construction:view',
  payments: 'payments:view',
});

export const PAYMENT_SCOPES = Object.freeze(['mine', 'projects']);
export const PAYMENT_SCOPE_ALL_PERMISSION = 'payments:verify';
export const REMINDER_CHOICES = Object.freeze([0, 10, 15, 30, 60, 120, 1440]);

export const CLOSED_LEAD_STATUSES = Object.freeze(['Booked', 'Lost', 'pending']);
export const CLOSED_TASK_STATUSES = Object.freeze(['Completed', 'Cancelled']);
export const CLOSED_MILESTONE_STATUSES = Object.freeze(['Completed', 'Cancelled']);
export const OPEN_INSTALMENT_STATUSES = Object.freeze(['pending', 'due', 'overdue', 'partially_paid']);
export const LIVE_SALE_STATUSES = Object.freeze(['Pending Approval', 'Booked', 'Agreement Signed', 'Registered', 'Completed']);

export const WINDOW_PAST_DAYS = 30;
export const WINDOW_FUTURE_DAYS = 180;
export const PER_KIND_CAP = 400;

const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Who may see what ──────────────────────────────────────────────

/**
 * The person the calendar is for, in the shape the rules below read.
 * @typedef {{ userId: *, organization: *, isOwner: boolean, permissions: string[],
 *             accessibleProjectIds: string[]|null, legacyRole?: string, firstName?: string }} Viewer
 */

/** Same as hasPermission(): the organisation owner may do everything. */
export const can = (viewer, permission) =>
  !!viewer && (viewer.isOwner === true || (viewer.permissions || []).includes(permission));

/** Which kinds this person may have in the calendar at all. */
export const availableKinds = (viewer) =>
  Object.fromEntries(KINDS.map((k) => [k, can(viewer, KIND_PERMISSION[k])]));

/** May this person choose "every booking in my projects" for payment dues? */
export const canChooseAllPayments = (viewer) =>
  can(viewer, KIND_PERMISSION.payments) && can(viewer, PAYMENT_SCOPE_ALL_PERMISSION);

const toObjectId = (v) => (v instanceof mongoose.Types.ObjectId ? v : new mongoose.Types.ObjectId(String(v)));

/** Same as projectAccessFilter(req): owner → no limit; nobody assigned → nothing. */
export const projectCondition = (viewer, field = 'project') => {
  if (viewer?.isOwner) return {};
  const ids = Array.isArray(viewer?.accessibleProjectIds) ? viewer.accessibleProjectIds : [];
  return { [field]: { $in: ids.map(toObjectId) } };
};

/** Same as verifyProjectAccess(): may this person open this project? */
export const canOpenProject = (viewer, projectId) => {
  if (viewer?.isOwner) return true;
  if (!projectId) return false;
  const pid = String(projectId?._id || projectId);
  return (viewer?.accessibleProjectIds || []).map(String).includes(pid);
};

/** The settings with anything the person may not have switched off. */
export const effectivePrefs = (viewer, prefs = {}) => {
  const available = availableKinds(viewer);
  const include = {};
  for (const k of KINDS) include[k] = available[k] && prefs?.include?.[k] !== false;
  const paymentScope = prefs?.paymentScope === 'projects' && canChooseAllPayments(viewer) ? 'projects' : 'mine';
  const reminderMinutes = REMINDER_CHOICES.includes(Number(prefs?.reminderMinutes))
    ? Number(prefs.reminderMinutes)
    : 30;
  return { include, paymentScope, reminderMinutes };
};

/** From 30 days back to 180 days ahead. */
export const diaryWindow = (now = new Date()) => ({
  from: new Date(now.getTime() - WINDOW_PAST_DAYS * DAY_MS),
  to: new Date(now.getTime() + WINDOW_FUTURE_DAYS * DAY_MS),
});

// ─── Database conditions for "my" items ───────────────────────────

export const leadDiaryQuery = (viewer, { from, to }) => ({
  organization: toObjectId(viewer.organization),
  assignedTo: toObjectId(viewer.userId),
  status: { $nin: [...CLOSED_LEAD_STATUSES] },
  'followUpSchedule.nextFollowUpDate': { $gte: from, $lte: to },
  ...projectCondition(viewer),
});

export const taskDiaryQuery = (viewer, { from, to }) => ({
  organization: toObjectId(viewer.organization),
  assignedTo: toObjectId(viewer.userId),
  status: { $nin: [...CLOSED_TASK_STATUSES] },
  assignmentStatus: { $ne: 'declined' },
  dueDate: { $gte: from, $lte: to },
});

export const milestoneDiaryQuery = (viewer, { from, to }) => ({
  organization: toObjectId(viewer.organization),
  $or: [{ assignedTo: toObjectId(viewer.userId) }, { supervisor: toObjectId(viewer.userId) }],
  status: { $nin: [...CLOSED_MILESTONE_STATUSES] },
  plannedEndDate: { $gte: from, $lte: to },
  ...projectCondition(viewer),
});

/** Bookings the person made (for "mine" payment dues). */
export const mySalesQuery = (viewer) => ({
  organization: toObjectId(viewer.organization),
  salesPerson: toObjectId(viewer.userId),
  status: { $in: [...LIVE_SALE_STATUSES] },
  ...projectCondition(viewer),
});

/** Payment dues; saleIds is required for "mine" (null = every booking in reach). */
export const instalmentDiaryQuery = (viewer, { from, to }, saleIds = null) => ({
  organization: toObjectId(viewer.organization),
  status: { $in: [...OPEN_INSTALMENT_STATUSES] },
  currentDueDate: { $gte: from, $lte: to },
  ...projectCondition(viewer),
  ...(saleIds ? { sale: { $in: saleIds.map(toObjectId) } } : {}),
});

// ─── Items in plain words ──────────────────────────────────────────

const FOLLOW_UP_LABELS = {
  call: 'Follow-up call',
  email: 'Follow-up email',
  meeting: 'Meeting',
  text: 'Follow-up message',
  whatsapp: 'Follow-up on WhatsApp',
  site_visit: 'Site visit',
};

export const personName = (p) =>
  cleanForCalendar([p?.firstName, p?.lastName].filter(Boolean).join(' '), 80) || 'Customer';

const projectName = (p) => cleanForCalendar(p?.name || '', 80);

const MINUTE_MS = 60 * 1000;

/** A timed event, or all-day when the moment sits on midnight India time. */
const timing = (when, durationMinutes) => {
  const start = new Date(when);
  if (isIstMidnight(start)) {
    const startDay = istDay(start);
    return { allDay: true, startDay, endDay: nextDay(startDay), start, end: new Date(start.getTime() + DAY_MS) };
  }
  return { allDay: false, start, end: new Date(start.getTime() + durationMinutes * MINUTE_MS) };
};

const allDayOn = (when) => {
  const startDay = istDay(when);
  const start = new Date(`${startDay}T00:00:00+05:30`);
  return { allDay: true, startDay, endDay: nextDay(startDay), start, end: new Date(start.getTime() + DAY_MS) };
};

const joinLines = (...parts) => parts.filter((p) => p && String(p).trim()).join('\n');

const linkTo = (base, path) => `${String(base || '').replace(/\/+$/, '')}${path}`;

/**
 * A lead's next step (site visit or follow-up) as an item.
 * @param {object} lead  with firstName/lastName, project{name}, followUpSchedule, updatedAt
 * @param {{ appUrl: string }} ctx
 */
export const leadItem = (lead, { appUrl }) => {
  const f = lead?.followUpSchedule || {};
  if (!f.nextFollowUpDate) return null;
  const type = f.followUpType || 'call';
  const isVisit = type === 'site_visit';
  const name = personName(lead);
  const project = projectName(lead.project);
  const label = FOLLOW_UP_LABELS[type] || 'Follow-up';
  const url = linkTo(appUrl, `/leads/${lead._id}`);
  const t = timing(f.nextFollowUpDate, isVisit ? 60 : 15);
  const note = cleanForCalendar(f.notes || '', 300);
  return {
    key: `lead:${lead._id}`,
    uid: makeUid('lead', lead._id, 'next'),
    type: 'lead',
    id: String(lead._id),
    kind: isVisit ? 'siteVisits' : 'followUps',
    kindLabel: isVisit ? 'Site visit' : 'Follow-up',
    title: `${label}: ${name}${project ? ` (${project})` : ''}`,
    description: joinLines(
      isVisit
        ? `Site visit with ${name}${project ? ` at ${project}` : ''}.`
        : `${label} with ${name}${project ? ` about ${project}` : ''}.`,
      note && `Note: ${note}`
    ),
    location: isVisit ? project : '',
    url,
    categories: isVisit ? 'Site visit' : 'Follow-up',
    updatedAt: lead.updatedAt || null,
    ...t,
  };
};

/** A task with a due date as an item. */
export const taskItem = (task, { appUrl }) => {
  if (!task?.dueDate) return null;
  const title = cleanForCalendar(task.title || 'Task', 150);
  const about = cleanForCalendar(task.linkedEntity?.displayLabel || '', 100);
  const due = new Date(task.dueDate);
  const p = istDay(due);
  // A due date picked without a time (midnight or the last minute of the day) is all day.
  const endOfDay = due.getTime() === new Date(`${p}T23:59:59.999+05:30`).getTime()
    || due.getTime() === new Date(`${p}T23:59:00+05:30`).getTime()
    || due.getTime() === new Date(`${p}T23:59:59+05:30`).getTime();
  const t = endOfDay ? allDayOn(due) : timing(due, 30);
  return {
    key: `task:${task._id}`,
    uid: makeUid('task', task._id),
    type: 'task',
    id: String(task._id),
    kind: 'tasks',
    kindLabel: 'Task',
    title: `Task: ${title}`,
    description: joinLines(
      `Task due: ${title}.`,
      task.priority && `Priority: ${task.priority}.`,
      about && `About: ${about}.`,
      task.taskNumber && `Task number: ${task.taskNumber}.`
    ),
    location: '',
    url: linkTo(appUrl, `/tasks/${task._id}`),
    categories: 'Task',
    updatedAt: task.updatedAt || null,
    ...t,
  };
};

/** A construction milestone the person looks after, on its planned finish day. */
export const milestoneItem = (m, { appUrl }) => {
  if (!m?.plannedEndDate) return null;
  const name = cleanForCalendar(m.name || 'Milestone', 150);
  const project = projectName(m.project);
  const projectId = m.project?._id || m.project;
  const pct = Number(m.progress?.percentage);
  return {
    key: `milestone:${m._id}`,
    uid: makeUid('milestone', m._id),
    type: 'milestone',
    id: String(m._id),
    kind: 'milestones',
    kindLabel: 'Construction milestone',
    title: `Milestone due: ${name}${project ? ` (${project})` : ''}`,
    description: joinLines(
      `Construction milestone planned to finish today${project ? ` at ${project}` : ''}: ${name}.`,
      m.status && `Status: ${m.status}.`,
      Number.isFinite(pct) && `Done so far: ${pct}%.`
    ),
    location: project,
    url: linkTo(appUrl, projectId ? `/projects/${projectId}` : '/projects'),
    categories: 'Construction',
    updatedAt: m.updatedAt || null,
    ...allDayOn(m.plannedEndDate),
  };
};

/**
 * A payment due from a buyer, on its due day. The amount is left out on
 * purpose: the link opens the booking, where the amount is shown.
 */
export const instalmentItem = (inst, { appUrl }) => {
  if (!inst?.currentDueDate) return null;
  const buyer = personName(inst.customer);
  const project = projectName(inst.project);
  const unit = cleanForCalendar(inst.sale?.unit?.unitNumber || '', 30);
  const saleId = inst.sale?._id || inst.sale;
  const what = cleanForCalendar(inst.description || '', 150);
  const overdue = inst.status === 'overdue';
  return {
    key: `payment:${inst._id}`,
    uid: makeUid('instalment', inst._id),
    type: 'payment',
    id: String(inst._id),
    kind: 'payments',
    kindLabel: 'Payment due',
    title: `Payment due: ${buyer}${unit ? ` · Unit ${unit}` : ''}`,
    description: joinLines(
      `Payment due from ${buyer}${unit ? ` for unit ${unit}` : ''}${project ? ` at ${project}` : ''}.`,
      inst.installmentNumber
        ? `Instalment ${inst.installmentNumber}${what ? `: ${what}` : ''}.`
        : what && `${what}.`,
      overdue && 'This payment is now overdue.',
      'Open the booking in PropVantage to see the amount.'
    ),
    location: project,
    url: linkTo(appUrl, saleId ? `/payments/plans/${saleId}` : '/payments/dashboard'),
    categories: 'Payment due',
    updatedAt: inst.updatedAt || null,
    ...allDayOn(inst.currentDueDate),
  };
};

/** Description with the "open it" line, as it goes into the calendar. */
export const fullDescription = (item) =>
  joinLines(item.description, item.url && `Open in PropVantage: ${item.url}`);

/** Sort by start, then title, so the feed is the same every time. */
export const sortItems = (items) =>
  [...items].sort((a, b) => (a.start - b.start) || String(a.title).localeCompare(String(b.title)));

/** The item as JSON for the website and the phone. */
export const itemJson = (item) => ({
  key: item.key,
  uid: item.uid,
  type: item.type,
  id: item.id,
  kind: item.kind,
  kindLabel: item.kindLabel,
  title: item.title,
  notes: fullDescription(item),
  location: item.location || '',
  url: item.url,
  allDay: !!item.allDay,
  start: item.start instanceof Date ? item.start.toISOString() : item.start,
  end: item.end instanceof Date ? item.end.toISOString() : item.end,
  startDay: item.allDay ? item.startDay : istDay(item.start),
  endDay: item.allDay ? item.endDay : istDay(item.end),
  updatedAt: item.updatedAt ? new Date(item.updatedAt).toISOString() : null,
});

/** The item as an ics.js event. */
export const itemEvent = (item, reminderMinutes = 0) => ({
  uid: item.uid,
  title: item.title,
  description: fullDescription(item),
  location: item.location,
  url: item.url,
  categories: item.categories,
  allDay: item.allDay,
  startDay: item.startDay,
  endDay: item.endDay,
  start: item.start,
  end: item.end,
  updatedAt: item.updatedAt,
  status: 'CONFIRMED',
  reminderMinutes,
});
