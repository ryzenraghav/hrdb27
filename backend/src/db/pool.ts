import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { DbConfig, DbConnectionTarget } from '../config/env.js';
import { createPasswordResolver } from './passwordFile.js';

export type DbPool = pg.Pool;

/**
 * Stage 8: the pg TLS option for DB_SSL_MODE. verify-full checks the certificate chain (Node's CAs,
 * or DB_SSL_ROOT_CERT) and the host name; require encrypts without checking (never in production
 * for a remote host: the config refuses it).
 */
export function sslOptions(ssl: DbConfig['ssl']): pg.PoolConfig['ssl'] {
  if (ssl.mode === 'disable') return false;
  if (ssl.mode === 'require') return { rejectUnauthorized: false };
  return ssl.rootCertPath === null
    ? { rejectUnauthorized: true }
    : { rejectUnauthorized: true, ca: readFileSync(ssl.rootCertPath, 'utf8') };
}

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
    // Stage 7: a lock wait ends with 55P03 (HTTP 503 database_busy) well before the statement limit.
    lock_timeout: db.lockTimeoutMs,
    idle_in_transaction_session_timeout: db.idleInTransactionTimeoutMs,
    application_name: 'hrdb-backend',
    ssl: sslOptions(db.ssl),
  });

  // An idle client can fail (server restart, network drop). Without this listener pg would emit an
  // unhandled 'error' event and crash the process. Log the code only: no connection details.
  pool.on('error', (err: Error & { code?: string }) => {
    log.error({ dbError: { name: err.name, code: err.code } }, 'idle database connection failed');
  });

  return pool;
}

/**
 * Stage 7 (migration 0011): the sign-in-only pool, as the login role (hrdb_login). It can execute
 * hrdb_auth.login_google and record_sign_in_denied and nothing else; it never carries a user
 * identity. Small, with the same server-side limits as the application pool.
 */
export function createLoginPool(db: DbConfig, login: DbConnectionTarget, log: FastifyBaseLogger): DbPool {
  const pool = new pg.Pool({
    host: login.host,
    port: login.port,
    database: login.database,
    user: login.user,
    password: createPasswordResolver(login),
    max: 3,
    connectionTimeoutMillis: db.connectionTimeoutMs,
    idleTimeoutMillis: db.idleTimeoutMs,
    statement_timeout: db.statementTimeoutMs,
    lock_timeout: db.lockTimeoutMs,
    idle_in_transaction_session_timeout: db.idleInTransactionTimeoutMs,
    application_name: 'hrdb-backend-login',
    ssl: sslOptions(db.ssl),
  });
  pool.on('error', (err: Error & { code?: string }) => {
    log.error({ dbError: { name: err.name, code: err.code } }, 'idle sign-in database connection failed');
  });
  return pool;
}
