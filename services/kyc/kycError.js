// File: services/kyc/kycError.js
// One error type for identity checks. `message` is written for the person at
// the desk and is shown as-is; `detail` is for support and is never shown.

export class KycError extends Error {
  /**
   * @param {string} message plain words: what happened and what to do next
   * @param {object} [opts]
   * @param {number}  [opts.status=400] HTTP status to answer with
   * @param {string}  [opts.code]       short machine word, e.g. 'wrong_share_code'
   * @param {string}  [opts.detail]     technical detail for support (never shown)
   * @param {boolean} [opts.retryable]  trying again later may work
   * @param {boolean} [opts.auth]       the provider did not accept the company's key
   */
  constructor(message, { status = 400, code = null, detail = null, retryable = false, auth = false } = {}) {
    super(message);
    this.name = 'KycError';
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.retryable = retryable;
    this.auth = auth;
  }
}

export const isKycError = (err) => err instanceof KycError;
