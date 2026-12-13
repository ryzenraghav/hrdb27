/**
 * Errors that are safe to show the client. plugins/errors.ts turns any error with a 4xx
 * statusCode into { error: { code, message } }; 5xx errors never reveal their message.
 */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class UnauthenticatedError extends HttpError {
  constructor() {
    super(401, 'unauthenticated', 'Authentication required');
    this.name = 'UnauthenticatedError';
  }
}

/** 403: the signed-in user may not do this. */
export class ForbiddenError extends HttpError {
  constructor(code = 'forbidden', message = 'You do not have permission to do this') {
    super(403, code, message);
    this.name = 'ForbiddenError';
  }
}

/**
 * 404: the record does not exist OR the user may not see it. The two are deliberately
 * indistinguishable, so a response never reveals that another team's record exists.
 */
export class NotFoundError extends HttpError {
  constructor(code = 'not_found', message = 'Not found') {
    super(404, code, message);
    this.name = 'NotFoundError';
  }
}

/** 409: the change conflicts with existing data or with a business rule. */
export class ConflictError extends HttpError {
  constructor(code: string, message: string) {
    super(409, code, message);
    this.name = 'ConflictError';
  }
}

/** 422: the request is well formed but names something that cannot be used (an invalid owner, ...). */
export class UnprocessableError extends HttpError {
  constructor(code: string, message: string) {
    super(422, code, message);
    this.name = 'UnprocessableError';
  }
}

/**
 * 503 with Retry-After (Stage 7): the database could not take a lock, cancelled the statement at
 * its time limit, or chose this transaction as a deadlock or serialization victim. The transaction
 * was rolled back, so nothing changed and the same request may simply be sent again.
 */
export class DatabaseBusyError extends HttpError {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds = 2) {
    super(503, 'database_busy', 'The database is busy right now; nothing was changed. Try again in a moment.');
    this.name = 'DatabaseBusyError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** 429 with Retry-After: too many requests of one kind by this user in the current window. */
export class RateLimitedHttpError extends HttpError {
  readonly retryAfterSeconds: number;
  constructor(code: string, message: string, retryAfterSeconds: number) {
    super(429, code, message);
    this.name = 'RateLimitedHttpError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
