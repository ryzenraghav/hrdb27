import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { translateDbError } from '../db/pgErrors.js';
import { HttpError } from '../lib/httpErrors.js';

/**
 * One error shape for every response: { error: { code, message, details? } }.
 * 5xx responses never include internal messages, stack traces, SQL or database details;
 * those go to the log only.
 */
export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/** Stage 7: 503 database_busy and 429 carry Retry-After (whole seconds). */
function setRetryAfter(reply: FastifyReply, err: HttpError): void {
  const seconds = (err as HttpError & { retryAfterSeconds?: unknown }).retryAfterSeconds;
  if (typeof seconds === 'number' && Number.isInteger(seconds) && seconds > 0) reply.header('Retry-After', String(seconds));
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      const body: ApiErrorBody = {
        error: {
          code: 'validation_failed',
          message: 'Request validation failed',
          details: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
        },
      };
      return reply.status(400).send(body);
    }

    // Errors the application raised on purpose: their code and message are written for the client
    // (this includes 503s such as "sign-in not configured").
    if (err instanceof HttpError) {
      if (err.statusCode >= 500) request.log.warn({ code: err.code }, 'request refused');
      setRetryAfter(reply, err);
      const body: ApiErrorBody = { error: { code: err.code, message: err.message } };
      return reply.status(err.statusCode).send(body);
    }

    // Refusals from PostgreSQL's own rules (RLS, column grants, HRDB triggers, constraints): a
    // fixed, client-safe code and message. The database's message and DETAIL are logged by code
    // and constraint name only, never sent.
    const mapped = translateDbError(err);
    if (mapped !== null) {
      const db = err as unknown as { code?: string; constraint?: string };
      request.log.info({ dbRefusal: { code: db.code, constraint: db.constraint }, status: mapped.statusCode }, 'database refused the request');
      setRetryAfter(reply, mapped);
      const body: ApiErrorBody = { error: { code: mapped.code, message: mapped.message } };
      return reply.status(mapped.statusCode).send(body);
    }

    const status = err.statusCode !== undefined && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err }, 'request failed');
      const body: ApiErrorBody = { error: { code: 'internal_error', message: 'Internal server error' } };
      return reply.status(status).send(body);
    }

    // 4xx raised by Fastify itself (bad JSON, payload too large, unsupported media type, ...).
    const body: ApiErrorBody = {
      error: { code: (err.code ?? 'bad_request').toLowerCase(), message: err.message },
    };
    return reply.status(status).send(body);
  });

  app.setNotFoundHandler((request, reply) => {
    const body: ApiErrorBody = {
      error: { code: 'not_found', message: `Route ${request.method} ${request.url.split('?')[0]} not found` },
    };
    return reply.status(404).send(body);
  });
}
