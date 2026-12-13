import type { FastifyServerOptions } from 'fastify';
import type { AppConfig } from '../config/env.js';

/**
 * Paths removed from every log line. Requests are logged without headers by default; these cover
 * anything that might be logged explicitly later (auth headers, cookies, tokens, passwords).
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-csrf-token"]',
  'res.headers["set-cookie"]',
  'password',
  '*.password',
  'token',
  '*.token',
  'idToken',
  '*.idToken',
  'DATABASE_URL',
  '*.DATABASE_URL',
  'connectionString',
  '*.connectionString',
];

/** What a request log line shows: method, path WITHOUT the query string, and the request id. */
export function requestForLog(req: { method?: string; url?: string; id?: unknown }): { method?: string; url?: string; id?: unknown } {
  const url = typeof req.url === 'string' ? req.url.split('?')[0]!.split('#')[0]! : req.url;
  return { method: req.method, url, id: req.id };
}

export function buildLoggerOptions(config: AppConfig): FastifyServerOptions['logger'] {
  if (config.env === 'test') return false;
  return {
    level: config.logLevel,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    // Stage 8.1: log the path only. Query strings carry searches (names, phone numbers, emails) and
    // must not reach the server log.
    serializers: { req: requestForLog },
    ...(config.logPretty
      ? { transport: { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' } } }
      : {}),
  };
}
