// File: services/esign/providers/providerError.js
// One error type for everything that can go wrong talking to a signing
// provider. `message` is written for the person using PropVantage and is
// shown as-is; `detail` is for support and is never shown or logged with keys.

export class ProviderError extends Error {
  constructor(message, { detail = null, status = null, badKeys = false } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.detail = detail;
    this.status = status;
    this.badKeys = badKeys;
  }
}

/** Turns an HTTP failure into a plain-language ProviderError. */
export const fromHttpError = (err, providerName) => {
  if (err instanceof ProviderError) return err;
  const status = err?.response?.status ?? null;
  if (status === 401 || status === 403) {
    return new ProviderError(`${providerName} did not accept your key. Please check you copied it exactly, and that it is for the right system (test or live).`, { status, badKeys: true });
  }
  if (status === 429) return new ProviderError(`${providerName} is busy right now. Please try again in a few minutes.`, { status });
  if (status && status >= 500) return new ProviderError(`${providerName} is having trouble right now. Please try again later.`, { status });
  if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT') {
    return new ProviderError(`${providerName} took too long to answer. Please try again.`, { detail: err.code });
  }
  if (status && status >= 400) {
    const msg = err?.response?.data?.message || err?.response?.data?.messages?.[0]?.message;
    return new ProviderError(`${providerName} could not do this${msg ? `: ${String(msg).slice(0, 200)}` : '.'}`, { status });
  }
  return new ProviderError(`We could not reach ${providerName}. Please check your internet connection and try again.`, { detail: err?.code || err?.message });
};
