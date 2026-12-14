// File: middleware/errorMiddleware.js
// Description: Centralized error handling middleware for the Express application.

/**
 * Middleware to handle 'Not Found' errors for routes that don't exist.
 * Creates a new Error object with a 404 status code and passes it to the next error handler.
 * @param {object} req - Express request object.
 * @param {object} res - Express response object.
 * @param {function} next - Express next middleware function.
 */
const notFound = (req, res, next) => {
    const error = new Error(`Not Found - ${req.originalUrl}`);
    res.status(404);
    next(error);
  };
  
  /**
   * A 4xx status that the error itself asks for, or null.
   *
   * Services refuse a request by throwing `new Error('<message for the user>')`
   * with `err.statusCode = 4xx`. Those messages are written for people and are
   * safe to show. Errors from HTTP clients and vendor SDKs (OpenAI, Anthropic,
   * axios, Vapi) also carry a numeric `status`, but their text is technical and
   * an upstream 401 must never sign our own user out — so `statusCode` is only
   * trusted on a plain Error (not an SDK subclass), and `status` only when the
   * error is explicitly marked `expose` (the http-errors / body-parser convention).
   */
  const clientStatusFromError = (err) => {
    if (!err || typeof err !== 'object') return null;
    const is4xx = (n) => Number.isInteger(n) && n >= 400 && n <= 499;
    if (err.expose === true) {
      if (is4xx(err.statusCode)) return err.statusCode;
      if (is4xx(err.status)) return err.status;
      return null;
    }
    const isPlainError = Object.getPrototypeOf(err) === Error.prototype;
    return isPlainError && is4xx(err.statusCode) ? err.statusCode : null;
  };

  /**
   * Pure: decide the status and message to send for an error.
   * @param {object} err
   * @param {number} resStatusCode  status already set on the response (200 if none)
   * @param {boolean} isProduction
   * @returns {{ statusCode: number, message: string }}
   */
  const resolveErrorResponse = (err, resStatusCode, isProduction) => {
    // A status the controller already set wins. Otherwise honour a 4xx the error
    // carries; anything else is a server fault.
    let statusCode;
    if (resStatusCode && resStatusCode !== 200) statusCode = resStatusCode;
    else statusCode = clientStatusFromError(err) ?? 500;
    let message = err?.message;

    // Specific check for Mongoose CastError (e.g., invalid ObjectId)
    if (err?.name === 'CastError' && err?.kind === 'ObjectId') {
      statusCode = 404;
      message = 'Resource not found';
    }

    // Mongoose validation errors — return field-level details without internals
    if (err?.name === 'ValidationError' && err?.errors) {
      statusCode = 400;
      message = Object.values(err.errors).map(e => e.message).join('; ');
    }

    // Never expose internal error details in production. A 5xx a controller
    // set (502/503/504) keeps its message only when the controller wrote it
    // (a plain Error); a vendor / SDK error's text never goes out.
    if (isProduction && statusCode >= 500) {
      const isPlainError = !!err && Object.getPrototypeOf(err) === Error.prototype;
      if (statusCode === 500) message = SERVER_FAULT_MESSAGE;
      else if (!isPlainError) message = statusCode === 503 ? UNAVAILABLE_MESSAGE : SERVER_FAULT_MESSAGE;
    }

    return { statusCode, message };
  };

  // Plain words for people (no "Internal server error").
  const SERVER_FAULT_MESSAGE = 'Something went wrong on our side. Please try again.';
  const UNAVAILABLE_MESSAGE = 'This is not available right now. Please try again in a few minutes.';

  /**
   * Only a developer's own machine gets the stack (NODE_ENV=development).
   * Production, tests and an unset NODE_ENV never send one.
   */
  const shouldSendStack = (env = process.env.NODE_ENV) => env === 'development';

  /**
   * General-purpose error handling middleware.
   * This catches all errors passed via next(error).
   * It sends a structured JSON response with the error message and, in development mode, the stack trace.
   * @param {object} err - The error object.
   * @param {object} req - Express request object.
   * @param {object} res - Express response object.
   * @param {function} next - Express next middleware function.
   */
  const errorHandler = (err, req, res, next) => {
    const isProduction = process.env.NODE_ENV === 'production';
    const { statusCode, message } = resolveErrorResponse(err, res.statusCode, isProduction);

    // Log server errors so they are visible in pm2 logs (the response stays generic in prod).
    if (statusCode >= 500) {
      console.error(`[errorHandler] ${statusCode} ${req.method} ${req.originalUrl} ::`, err.stack || err.message);
    }

    // No stack ever leaves in production (not even "stack: null").
    const body = { message };
    if (!isProduction && shouldSendStack()) body.stack = err?.stack;
    res.status(statusCode).json(body);
  };
  
  export { notFound, errorHandler, resolveErrorResponse, clientStatusFromError, shouldSendStack, SERVER_FAULT_MESSAGE };
