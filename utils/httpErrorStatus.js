// File: utils/httpErrorStatus.js
// Description: Which HTTP status a caught error should go out with. Pure.

/**
 * A status the code already set on the response (404 not found, 403 no access,
 * 400 bad request) is kept — it must not be flattened to one catch-all code.
 * Otherwise: a 4xx `statusCode` carried on the error, 400 for a record that fails
 * validation or a malformed id, and 500 for anything unexpected.
 *
 * @param {Error} error
 * @param {number} currentStatus  res.statusCode at the time of the catch
 * @returns {number}
 */
export const httpErrorStatus = (error, currentStatus) => {
  if (Number.isInteger(currentStatus) && currentStatus >= 400) return currentStatus;
  const carried = error?.statusCode;
  if (Number.isInteger(carried) && carried >= 400 && carried <= 499) return carried;
  if (error?.name === 'ValidationError' || error?.name === 'CastError') return 400;
  return 500;
};

export default httpErrorStatus;
