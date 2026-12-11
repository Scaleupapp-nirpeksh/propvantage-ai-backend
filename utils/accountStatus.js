// File: utils/accountStatus.js
// Description: Is this user account switched off? Pure — no I/O.
//
//   Deactivating someone (users screen, soft delete, channel-partner team) sets
//   `isActive: false` on the User. Only a stored `false` counts:
//     - `true`               → active
//     - missing / undefined  → active (old records written before the field existed)
//   The User schema defaults `isActive` to false, so a Mongoose document loaded
//   from a record with no such field READS as false; `$isDefault` tells that
//   apart from a real stored value. Plain (lean) objects simply have no field.

export const DEACTIVATED_MESSAGE = 'This account has been deactivated. Ask your administrator.';

export const isDeactivatedUser = (user) => {
  if (!user || user.isActive !== false) return false;
  if (typeof user.$isDefault === 'function' && user.$isDefault('isActive')) return false;
  return true;
};
