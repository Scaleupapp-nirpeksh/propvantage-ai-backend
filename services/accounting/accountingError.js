// File: services/accounting/accountingError.js
// One error type for everything that can go wrong talking to an accounting
// system. `message` is written for a finance person and is shown as-is.

export class AccountingError extends Error {
  /**
   * @param {string} message  plain-language explanation and what to do next
   * @param {object} [opts]
   * @param {string}  [opts.detail]     technical detail for support
   * @param {boolean} [opts.retryable]  true if simply trying again later may work
   * @param {boolean} [opts.connection] true if the whole connection is unusable
   *                                    (bad keys, no access) — the run should stop
   * @param {boolean} [opts.abortRun]   true if the run should stop but the connection
   *                                    is probably fine (network blip, system busy)
   * @param {number}  [opts.status]     HTTP status from the remote system, if any
   */
  constructor(message, { detail = null, retryable = false, connection = false, abortRun = false, status = null } = {}) {
    super(message);
    this.name = 'AccountingError';
    this.detail = detail;
    this.retryable = retryable;
    this.connection = connection;
    this.abortRun = abortRun;
    this.status = status;
  }
}

export const asAccountingError = (err) =>
  err instanceof AccountingError
    ? err
    : new AccountingError('Something unexpected went wrong while sending this record. Please try again.', {
        detail: err?.message || String(err),
        retryable: true,
      });
