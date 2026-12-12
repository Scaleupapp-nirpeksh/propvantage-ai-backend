// File: services/taskVisibility.js
// Description: Which tasks a person may see. One rule, shared by the task list
// (GET /api/tasks) and the Workspace tasks source, so they cannot drift apart.
//
//   tasks:view_all  → every task in the organisation
//   tasks:view_team → own tasks, plus tasks assigned to people below them
//   otherwise       → own tasks only (assigned to, created by, or watching)

import mongoose from 'mongoose';
import User from '../models/userModel.js';
import { PERMISSIONS } from '../config/permissions.js';

const { ObjectId } = mongoose.Types;

const toObjectId = (v) => (v instanceof ObjectId ? v : new ObjectId(String(v)));

export const TASK_VIEW_LEVELS = Object.freeze({ ALL: 'all', TEAM: 'team', OWN: 'own' });

/**
 * Pure: how wide this person's view of tasks is.
 * @param {string[]} permissions
 * @returns {'all'|'team'|'own'}
 */
export const taskViewLevel = (permissions = []) => {
  const perms = Array.isArray(permissions) ? permissions : [];
  if (perms.includes(PERMISSIONS.TASKS.VIEW_ALL)) return TASK_VIEW_LEVELS.ALL;
  if (perms.includes(PERMISSIONS.TASKS.VIEW_TEAM)) return TASK_VIEW_LEVELS.TEAM;
  return TASK_VIEW_LEVELS.OWN;
};

/**
 * Pure: the Mongo condition that limits tasks to what this person may see.
 * Returns {} when they may see every task. The organisation condition is the
 * caller's job. Anything unclear narrows to the person's own tasks.
 * @param {{ userId: *, permissions?: string[], teamUserIds?: Array }} viewer
 *   teamUserIds — people below the viewer; only read for the team level.
 * @returns {object}
 */
export const taskVisibilityMatch = ({ userId, permissions = [], teamUserIds = [] } = {}) => {
  const level = taskViewLevel(permissions);
  if (level === TASK_VIEW_LEVELS.ALL) return {};

  const me = toObjectId(userId);
  const assignees = [];
  const seen = new Set();
  const add = (id) => {
    const oid = toObjectId(id);
    if (!seen.has(String(oid))) { seen.add(String(oid)); assignees.push(oid); }
  };
  if (level === TASK_VIEW_LEVELS.TEAM) (teamUserIds || []).forEach(add);
  add(me);

  return {
    $or: [
      { assignedTo: level === TASK_VIEW_LEVELS.TEAM ? { $in: assignees } : me },
      { createdBy: me },
      { watchers: me },
    ],
  };
};

/**
 * Pure: from a list of users (each with roleRef.level), the ids of those who
 * sit below the given role level. A higher level number means further down.
 * @param {Array<{ _id: *, roleRef?: { level?: number } }>} users
 * @param {number} roleLevel
 * @returns {Array}
 */
export const idsBelowLevel = (users = [], roleLevel) => {
  if (!Number.isFinite(roleLevel)) return [];
  return users
    .filter((u) => u?.roleRef && Number.isFinite(u.roleRef.level) && u.roleRef.level > roleLevel)
    .map((u) => u._id);
};

/**
 * The people in the organisation who sit below this role level.
 * @param {{ organization: *, roleLevel: number }} args
 * @returns {Promise<Array>}
 */
export const findTeamUserIds = async ({ organization, roleLevel }) => {
  if (!Number.isFinite(roleLevel)) return [];
  const users = await User.find({ organization, roleRef: { $exists: true } })
    .populate('roleRef', 'level')
    .select('_id roleRef');
  return idsBelowLevel(users, roleLevel);
};

/**
 * The full condition for one person: looks up their team only when needed.
 * @param {{ organization: *, userId: *, permissions?: string[], roleLevel?: number, teamUserIds?: Array }} viewer
 * @returns {Promise<object>}
 */
export const resolveTaskVisibilityMatch = async (viewer = {}) => {
  const { organization, userId, permissions = [], roleLevel } = viewer;
  let { teamUserIds } = viewer;
  if (taskViewLevel(permissions) === TASK_VIEW_LEVELS.TEAM && !Array.isArray(teamUserIds)) {
    teamUserIds = await findTeamUserIds({ organization, roleLevel });
  }
  return taskVisibilityMatch({ userId, permissions, teamUserIds });
};
