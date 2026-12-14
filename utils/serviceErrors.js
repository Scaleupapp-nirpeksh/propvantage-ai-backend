// File: utils/serviceErrors.js
// Description: Plain answers when an outside service (the AI provider, file
// storage) fails. People never see a vendor message, a stack or a code: 503
// with plain words when the outside service is unavailable, 500 with plain
// words for anything else. A refusal written for people (a plain Error with a
// 4xx statusCode) keeps its status and message.

export const AI_UNAVAILABLE_MESSAGE = 'The AI assistant is not available right now. Please try again in a few minutes.';
export const STORAGE_UNAVAILABLE_MESSAGE = 'We could not reach file storage right now. Please try again in a few minutes.';
export const SOMETHING_WENT_WRONG_MESSAGE = 'Something went wrong on our side. Please try again.';

const NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH',
  'ENETUNREACH', 'EPIPE', 'ECONNABORTED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);
const VENDOR_NAME = /APIError|APIConnection|APIUserAbort|RateLimit|Authentication|PermissionDenied|InternalServer|Anthropic|OpenAI|Timeout|Networking|Credentials|S3ServiceException|ServiceUnavailable|AbortError|FetchError/i;
const KEY_MESSAGE = /api[ _-]?key|OPENAI_API_KEY|ANTHROPIC_API_KEY|credential/i;

/** A refusal meant for people: a plain Error with a 4xx statusCode. */
export const userFacingStatus = (err) => {
  if (!err || typeof err !== 'object') return null;
  const isPlain = Object.getPrototypeOf(err) === Error.prototype;
  const s = err.statusCode;
  return isPlain && Number.isInteger(s) && s >= 400 && s <= 499 ? s : null;
};

/** Does this error come from an outside service being unreachable or refusing us? */
export const isOutsideServiceError = (err) => {
  if (!err || typeof err !== 'object') return false;
  if (NETWORK_CODES.has(err.code) || NETWORK_CODES.has(err.cause?.code) || NETWORK_CODES.has(err.errno)) return true;
  if (err.$metadata) return true; // AWS SDK v3 (file storage)
  const names = [err.name, err.constructor?.name].filter(Boolean).join(' ');
  if (VENDOR_NAME.test(names)) return true;
  // HTTP-client / SDK errors carry a numeric status but are not plain Errors.
  const isPlain = Object.getPrototypeOf(err) === Error.prototype;
  if (!isPlain && (Number.isInteger(err.status) || Number.isInteger(err.statusCode))) return true;
  if (KEY_MESSAGE.test(String(err.message || ''))) return true;
  return false;
};

/**
 * Status and body to send for an error from code that calls an outside service.
 * @param {Error} err
 * @param {{ unavailableMessage?: string, fallbackMessage?: string, assumeOutside?: boolean }} opts
 *   assumeOutside: treat any unknown failure as the outside service being unavailable
 *   (for code that does little besides the outside call).
 */
export const serviceErrorResponse = (err, {
  unavailableMessage = AI_UNAVAILABLE_MESSAGE,
  fallbackMessage = SOMETHING_WENT_WRONG_MESSAGE,
  assumeOutside = false,
} = {}) => {
  const status = userFacingStatus(err);
  if (status) return { status, body: { success: false, message: err.message } };
  if (assumeOutside || isOutsideServiceError(err)) {
    return { status: 503, body: { success: false, message: unavailableMessage, code: 'SERVICE_UNAVAILABLE' } };
  }
  return { status: 500, body: { success: false, message: fallbackMessage } };
};

/** Log the real error on the server, answer in plain words. */
export const sendServiceError = (res, err, opts = {}, logLabel = 'service') => {
  console.error(`[${logLabel}]`, err?.stack || err?.message || err);
  const { status, body } = serviceErrorResponse(err, opts);
  return res.status(status).json(body);
};
