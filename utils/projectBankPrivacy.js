// File: utils/projectBankPrivacy.js
// Description: A project's bank accounts (paymentConfiguration.bankAccountDetails)
// are sent in full only to people who look after money or manage the project.
// Everyone else who can open the project sees the bank, IFSC and holder name,
// with the account number masked to its last 4 digits.

import { PERMISSIONS } from '../config/permissions.js';

// Finance permissions, or the right to change the project itself.
export const BANK_DETAIL_PERMISSIONS = Object.freeze([
  PERMISSIONS.PROJECT_PAYMENTS.MANAGE_BANK,
  PERMISSIONS.PROJECT_PAYMENTS.UPDATE_CONFIG,
  PERMISSIONS.PAYMENTS.VERIFY,
  PERMISSIONS.PROJECTS.UPDATE,
]);

/** May this request see full bank account numbers? */
export const canSeeBankDetails = (req) => {
  if (req?.isOwner) return true;
  const perms = req?.userPermissions || [];
  return BANK_DETAIL_PERMISSIONS.some((p) => perms.includes(p));
};

/** "XXXXXX1234" for an account number; empty values stay as they are. */
export const maskAccountNumber = (value) => {
  if (value === null || value === undefined || value === '') return value;
  const s = String(value).replace(/\s+/g, '');
  const last4 = s.slice(-4);
  return `${'X'.repeat(Math.max(s.length - 4, 4))}${last4}`;
};

const maskAccount = (account) => (account && typeof account === 'object'
  ? { ...account, accountNumber: maskAccountNumber(account.accountNumber), accountNumberMasked: true }
  : account);

/**
 * A plain project object (or a document) for this request: unchanged for
 * people who may see bank details, account numbers masked for everyone else.
 */
export const projectForViewer = (project, req) => {
  if (!project) return project;
  const obj = typeof project.toObject === 'function' ? project.toObject() : project;
  if (canSeeBankDetails(req)) return obj;

  const out = { ...obj };
  const pc = out.paymentConfiguration;
  if (pc && Array.isArray(pc.bankAccountDetails)) {
    out.paymentConfiguration = { ...pc, bankAccountDetails: pc.bankAccountDetails.map(maskAccount) };
  }
  if (out.primaryBankAccount) out.primaryBankAccount = maskAccount(out.primaryBankAccount);
  return out;
};
