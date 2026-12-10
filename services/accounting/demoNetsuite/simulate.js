// File: services/accounting/demoNetsuite/simulate.js
// "Pretend the accounts team did something in NetSuite." Only for the practice
// system: lets a person see, and the tests prove, how PropVantage reacts to
// payments recorded, edited, voided and deleted on the other side.

import DemoNetsuiteRecord from '../../../models/demoNetsuiteRecordModel.js';

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const nextId = async (account, recordType, base) => {
  const last = await DemoNetsuiteRecord.find({ account, recordType }).sort({ createdAt: -1 }).limit(1).select('internalId');
  return String(Math.max(base, Number(last[0]?.internalId) || base) + 1);
};

/** A payment typed straight into the books for an existing customer. */
export const recordPaymentThere = async (account, { customerId, amount, date = today(), memo = 'Recorded by the accounts team' }) => {
  const internalId = await nextId(account, 'customerpayment', 9000);
  return DemoNetsuiteRecord.create({
    account, recordType: 'customerpayment', internalId, externalId: null,
    body: {
      customer: { id: String(customerId) }, payment: amount, total: amount, unapplied: amount, tranDate: date,
      memo, undepFunds: true, voided: false, tranId: `PYMT${internalId}`,
    },
  });
};

/** A customer that exists only in the books: PropVantage has never heard of them. */
export const createCustomerThere = async (account, { firstName, lastName }) => {
  const internalId = await nextId(account, 'customer', 1000);
  return DemoNetsuiteRecord.create({
    account, recordType: 'customer', internalId, externalId: null,
    body: { isPerson: true, firstName, lastName, entityId: `${firstName} ${lastName}`, subsidiary: { id: '1' } },
  });
};

const latestForeignPayment = (account) =>
  DemoNetsuiteRecord.findOne({ account, recordType: 'customerpayment', externalId: null, deleted: { $ne: true }, 'body.voided': { $ne: true } })
    .sort({ createdAt: -1 });

/** Change the most recent books-side payment. Saving bumps its "last changed" time. */
export const changePaymentThere = async (account, change) => {
  const record = await latestForeignPayment(account);
  if (!record) return null;
  if (change.void) record.body = { ...record.body, voided: true };
  if (change.amount) record.body = { ...record.body, payment: change.amount, total: change.amount, unapplied: change.amount };
  if (change.delete) record.deleted = true;
  record.markModified('body');
  await record.save();
  return record;
};
