// File: services/workspace/catalogs/tasksCatalog.js
// Description: Field catalog for the Tasks module. Enums imported from the Task
//   model so they never drift. Derived: assignedToMe (resolves against the
//   viewer), daysOverdue. Spec §3.1. Tasks have no project field, so scope()
//   is the organisation plus what the viewer may see: their own tasks, their
//   team's, or every task — the same rule as GET /api/tasks.

import mongoose from 'mongoose';
import { TASK_STATUSES, TASK_PRIORITIES, TASK_CATEGORIES } from '../../../models/taskModel.js';
import { OPERATORS, buildMatch } from '../operators.js';
import { resolveTaskVisibilityMatch } from '../../taskVisibility.js';

const { ObjectId } = mongoose.Types;

const toObjectId = (v) => (v instanceof ObjectId ? v : new ObjectId(String(v)));

// Terminal statuses — daysOverdue is 0 once a task reaches these states.
const TERMINAL = ['Completed', 'Cancelled'];

/** Enum field helper — delegates to buildMatch for is/in/notIn. */
const enumMatch = (path) => (op, value) => buildMatch(path, op, value);

/** @type {import('./index.js').FieldDescriptor[]} */
const fields = [
  {
    key: 'status',
    label: 'Status',
    type: 'enum',
    operators: [OPERATORS.IS, OPERATORS.IN, OPERATORS.NOT_IN],
    enumValues: TASK_STATUSES,
    displayable: true,
    defaultColumn: true,
    toMatch: enumMatch('status'),
  },
  {
    key: 'priority',
    label: 'Priority',
    type: 'enum',
    operators: [OPERATORS.IS, OPERATORS.IN, OPERATORS.NOT_IN],
    enumValues: TASK_PRIORITIES,
    displayable: true,
    defaultColumn: true,
    toMatch: enumMatch('priority'),
  },
  {
    key: 'category',
    label: 'Category',
    type: 'enum',
    operators: [OPERATORS.IS, OPERATORS.IN, OPERATORS.NOT_IN],
    enumValues: TASK_CATEGORIES,
    displayable: true,
    defaultColumn: true,
    toMatch: enumMatch('category'),
  },
  {
    key: 'dueDate',
    label: 'Due Date',
    type: 'date',
    operators: [
      OPERATORS.GT, OPERATORS.LT, OPERATORS.GTE, OPERATORS.LTE,
      OPERATORS.BETWEEN, OPERATORS.LAST_N_DAYS,
      OPERATORS.IS_EMPTY, OPERATORS.IS_NOT_EMPTY,
    ],
    displayable: true,
    defaultColumn: true,
    toMatch: (op, value) => buildMatch('dueDate', op, value),
  },
  {
    key: 'assignedToMe',
    label: 'Assigned To Me',
    type: 'boolean',
    operators: [OPERATORS.IS],
    displayable: false,
    derived: true,
    // Resolves against the requesting viewer (spec §3.1). No addFields needed —
    // it's a direct equality against assignedTo using viewerCtx.userId.
    toMatch(op, value, viewerCtx) {
      const me = toObjectId(viewerCtx.userId);
      return value ? { assignedTo: me } : { assignedTo: { $ne: me } };
    },
  },
  {
    key: 'daysOverdue',
    label: 'Days Overdue',
    type: 'number',
    operators: [OPERATORS.GT, OPERATORS.LT, OPERATORS.GTE, OPERATORS.LTE, OPERATORS.BETWEEN],
    displayable: true,
    derived: true,
    addFields() {
      return {
        $addFields: {
          daysOverdue: {
            $cond: {
              if: {
                $or: [
                  { $in: ['$status', TERMINAL] },
                  { $eq: [{ $ifNull: ['$dueDate', null] }, null] },
                ],
              },
              then: 0,
              else: {
                $max: [0, { $dateDiff: { startDate: '$dueDate', endDate: '$$NOW', unit: 'day' } }],
              },
            },
          },
        },
      };
    },
    toMatch: (op, value) => buildMatch('daysOverdue', op, value),
  },
];

/**
 * Catalog module object. `scope(viewerCtx)` resolves to the base $match: the
 * organisation, narrowed to the tasks this viewer may see (own / team / all —
 * services/taskVisibility.js). Owners see every task. It is async because the
 * team rule needs the list of people below the viewer.
 * @type {import('./index.js').CatalogModule}
 */
const tasksCatalog = {
  module: 'tasks',
  label: 'Tasks',
  baseModel: 'Task',
  fields,
  // Shown on every list row besides the chosen columns.
  listFields: ['title', 'assignedTo'],
  async scope(viewerCtx) {
    const match = { organization: toObjectId(viewerCtx.organization) };
    if (viewerCtx.isOwner) return match;
    return {
      ...match,
      ...(await resolveTaskVisibilityMatch({
        organization: match.organization,
        userId: viewerCtx.userId,
        permissions: viewerCtx.permissions,
        roleLevel: viewerCtx.roleLevel,
        teamUserIds: viewerCtx.teamUserIds,
      })),
    };
  },
};

export default tasksCatalog;
