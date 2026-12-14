// File: utils/legacyRole.js
// Description: The older `user.role` field only accepts the built-in role names
// (see models/userModel.js). A person's real role lives in `roleRef`. When a
// person is given a company-made role, the older field must still hold a valid
// built-in name, because some older code still reads it (for example "Sales
// Executive sees only their own leads", or the team view's department buckets).
//
// legacyRoleForRole picks that name:
//   - a built-in role keeps its own name;
//   - the channel partner roles map to their older names;
//   - a company-made role gets the closest built-in role at the same level or
//     a junior one, in the role's department when it has one. It is never more
//     senior than the role itself.

export const LEGACY_ROLE_NAMES = Object.freeze([
  'Business Head',
  'Sales Head',
  'Marketing Head',
  'Finance Head',
  'Legal Head',
  'CRM Head',
  'Project Director',
  'Sales Manager',
  'Finance Manager',
  'Channel Partner Manager',
  'Sales Executive',
  'Channel Partner Admin',
  'Channel Partner Agent',
]);

const LEGACY_SET = new Set(LEGACY_ROLE_NAMES);

// Channel partner company roles (data/defaultChannelPartnerRoles.js).
const CP_LEGACY_BY_NAME = {
  'CP Manager': 'Channel Partner Manager',
  'CP Agent': 'Channel Partner Agent',
};

const HEAD_NAMES = new Set(['Sales Head', 'Marketing Head', 'Finance Head', 'Legal Head', 'CRM Head']);

/** Is this one of the built-in names the older `role` field accepts? */
export const isLegacyRoleName = (name) => typeof name === 'string' && LEGACY_SET.has(name);

/**
 * The value to keep in the older `user.role` field for a Role document.
 * @param {{ name?: string, level?: number, department?: string|null, isOwnerRole?: boolean }} role
 * @returns {string|undefined} a built-in role name, or undefined when there is no role
 */
export function legacyRoleForRole(role) {
  if (!role) return undefined;
  if (isLegacyRoleName(role.name)) return role.name;
  if (CP_LEGACY_BY_NAME[role.name]) return CP_LEGACY_BY_NAME[role.name];
  if (role.isOwnerRole) return 'Business Head';

  const level = Number.isFinite(Number(role.level)) ? Number(role.level) : 100;
  const department = role.department || null;

  if (level <= 1) return 'Business Head';
  if (level === 2) return 'Project Director';
  if (level === 3) {
    if (HEAD_NAMES.has(department) || department === 'Project Director') return department;
    return 'Sales Head';
  }
  if (level === 4) {
    return department === 'Finance Head' ? 'Finance Manager' : 'Sales Manager';
  }
  return 'Sales Executive';
}

export default legacyRoleForRole;
