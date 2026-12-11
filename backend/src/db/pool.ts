import pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { DbConfig } from '../config/env.js';
import { createPasswordResolver } from './passwordFile.js';

export type DbPool = pg.Pool;

/**
 * The application's only database pool. It connects as the restricted runtime role (hrdb_app),
 * never as postgres. Every session gets server-side limits so a stuck query or an abandoned
 * transaction cannot hold a connection (or row locks) indefinitely.
 *
 * Identity (app.user_id) is never set at session level on these connections; step B2 adds
 * withUserTransaction(), which sets it transaction-locally only.
 */
export function createPool(db: DbConfig, log: FastifyBaseLogger): DbPool {
  const pool = new pg.Pool({
    host: db.host,
    port: db.port,
    database: db.database,
    user: db.user,
    password: createPasswordResolver(db),
    max: db.poolMax,
    connectionTimeoutMillis: db.connectionTimeoutMs,
    idleTimeoutMillis: db.idleTimeoutMs,
    statement_timeout: db.statementTimeoutMs,
    idle_in_transaction_session_timeout: db.idleInTransactionTimeoutMs,
    application_name: 'hrdb-backend',
  });

  // An idle client can fail (server restart, network drop). Without this listener pg would emit an
  // unhandled 'error' event and crash the process. Log the code only: no connection details.
  pool.on('error', (err: Error & { code?: string }) => {
    log.error({ dbError: { name: err.name, code: err.code } }, 'idle database connection failed');
  });

  return pool;
}
