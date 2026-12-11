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
