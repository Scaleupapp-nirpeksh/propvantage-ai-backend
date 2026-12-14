// File: utils/transactionNumber.js
// Description: The receipt (transaction) number a buyer payment gets when it
// is recorded in PropVantage: "TXN" + the time in milliseconds + 6 random
// letters/digits, e.g. TXN1797215592054PYPEXY. Every way of recording a
// payment (the website / app's "Record payment", a bank statement line) uses
// this one format. Unique in practice; the database index refuses a clash.

export const newTransactionNumber = (now = Date.now()) => {
  const random = Math.random().toString(36).substring(2, 8).toUpperCase().padEnd(6, '0');
  return `TXN${now}${random}`;
};

export default newTransactionNumber;
