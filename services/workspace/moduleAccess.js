// File: services/workspace/moduleAccess.js
// Description: Which permission a viewer needs before the Workspace will run a
// query over a module. Mirrors the "view" permission that guards the module's
// own list route (routes/leadRoutes.js etc.). Pure — no DB access.

import { PERMISSIONS } from '../../config/permissions.js';

// module key -> required permission. `null` = the module's own routes have no
// permission gate (support tickets), so any signed-in org member may query it.
export const MODULE_VIEW_PERMISSION = {
  leads: PERMISSIONS.LEADS.VIEW,
  sales: PERMISSIONS.SALES.VIEW,
  payments: PERMISSIONS.PAYMENTS.VIEW,
  tasks: PERMISSIONS.TASKS.VIEW,
  channelPartners: PERMISSIONS.CHANNEL_PARTNERS.VIEW,
  projects: PERMISSIONS.PROJECTS.VIEW,
  supportTickets: null,
};

/**
 * May this viewer run a Workspace query over this module?
 * Owners always may. An unknown module is refused (fail closed).
 * @param {string} module
 * @param {{ isOwner?: boolean, permissions?: string[] }} viewer
 * @returns {boolean}
 */
export const canViewModule = (module, viewer = {}) => {
  if (!Object.prototype.hasOwnProperty.call(MODULE_VIEW_PERMISSION, module)) return false;
  if (viewer.isOwner) return true;
  const required = MODULE_VIEW_PERMISSION[module];
  if (required === null) return true;
  return (viewer.permissions || []).includes(required);
};
