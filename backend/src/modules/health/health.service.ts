import { performance } from 'node:perf_hooks';
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';
import type { DbPool } from '../../db/pool.js';
import { evaluateRole, readRoleFacts } from '../../db/roleGuard.js';

/**
 * Readiness check: borrows one pooled connection, confirms it reaches the expected database as
 * the restricted role, and reports how long that took. The result carries a coarse reason code
 * only; error messages, role names, host names and server versions stay in the log.
 */
export type DatabaseDownReason = 'unreachable' | 'query_failed' | 'wrong_database' | 'unsafe_role';

export type DatabaseCheck =
  | { status: 'up'; latencyMs: number }
  | { status: 'down'; reason: DatabaseDownReason };

export interface ReadinessExpectations {
  role: string;
  database: string;
}

function errorSummary(err: unknown): { name: string; code?: string } {
  if (err instanceof Error) {
    const code = (err as Error & { code?: unknown }).code;
    return typeof code === 'string' ? { name: err.name, code } : { name: err.name };
  }
  return { name: 'unknown' };
}

export async function checkDatabase(
  pool: DbPool,
  expected: ReadinessExpectations,
  log: FastifyBaseLogger,
): Promise<DatabaseCheck> {
  const started = performance.now();

  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    log.warn({ dbError: errorSummary(err) }, 'readiness: cannot connect to database');
    return { status: 'down', reason: 'unreachable' };
  }

  let failed = false;
  try {
    const facts = await readRoleFacts(client);
    const { rows } = await client.query<{ db: string }>('SELECT current_database() AS db');
    if (rows[0]?.db !== expected.database) {
      log.error('readiness: connected to an unexpected database');
      return { status: 'down', reason: 'wrong_database' };
    }
    const problems = evaluateRole(facts, expected.role);
    if (problems.length > 0) {
      log.error({ problems }, 'readiness: database role failed the safety check');
      return { status: 'down', reason: 'unsafe_role' };
    }
    return { status: 'up', latencyMs: Math.round((performance.now() - started) * 10) / 10 };
  } catch (err) {
    failed = true;
    log.warn({ dbError: errorSummary(err) }, 'readiness: database query failed');
    return { status: 'down', reason: 'query_failed' };
  } finally {
    // A connection that just failed a query is discarded rather than returned to the pool.
    client.release(failed);
  }
}
