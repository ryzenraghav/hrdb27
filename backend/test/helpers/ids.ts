import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { toTrustedUserId, type TrustedUserId } from '../../src/auth/identity.js';

/** Random user ids for tests. They match no row in hrdb27 (all tables are empty). */
export function newUserId(): TrustedUserId {
  return toTrustedUserId(randomUUID());
}

/** A logger that discards everything. */
export const silentLog = {
  level: 'silent',
  fatal() {},
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
  silent() {},
  child() {
    return silentLog;
  },
} as unknown as FastifyBaseLogger;
