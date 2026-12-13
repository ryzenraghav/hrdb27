import type { PoolClient, QueryConfig, QueryResult, QueryResultRow } from 'pg';
import { toTrustedUserId, type TrustedUserId } from '../auth/identity.js';
import { UnauthenticatedError } from '../lib/httpErrors.js';
import type { DbPool } from './pool.js';

/**
 * Runs database work as one HRDB user, inside one transaction on one pooled connection:
 *
 *   connect -> BEGIN -> set_config('app.user_id', <id>, true) -> fn(tx) -> COMMIT  (or ROLLBACK)
 *   -> release
 *
 * The identity is transaction-local (third argument `true`), so PostgreSQL itself discards it
 * at COMMIT or ROLLBACK; it never outlives the transaction on the pooled connection.
 *
 * Defences against an identity leaking between requests:
 *  1. The same statement that sets the identity first reads the previous value. If a connection
 *     arrives carrying any identity, the transaction is refused and that connection destroyed.
 *  2. `fn` gets a narrow TxClient, not the pg client: it cannot release the connection, and it
 *     stops working the moment the transaction ends (a stray, un-awaited query cannot run later
 *     on a connection that may by then belong to another user).
 *  3. TxClient sends every query with the extended protocol, so one call is exactly one
 *     statement, and it refuses transaction-control and session-state statements (BEGIN, COMMIT,
 *     SET, RESET, set_config, ...). This guards against programming mistakes; all SQL in this
 *     code base is static text with values passed as parameters.
 *  4. A connection whose ROLLBACK failed, or that errored while held, is destroyed, not reused.
 *
 * Verified identity (Stage 7, migration 0011). With 0011 applied the database no longer trusts a
 * bare app.user_id from an application login: current_app_user_id() returns a user only when
 * hrdb_auth.begin_request(<session token hash>) stamped this transaction after checking the session
 * itself. Request code therefore passes `tokenHash` (plugins/db.ts does it for every request), and
 * this helper calls begin_request instead of set_config; the user it returns must be the expected
 * one. Without a token hash, or before 0011, the identity is set as before; under 0011 such a
 * transaction has NO identity in the database (RLS denies, audited writes fail): it fails closed.
 */

export interface TxClient {
  /** Parameterised query; `values` is required (use [] when there are none). */
  query<R extends QueryResultRow = QueryResultRow>(text: string, values: readonly unknown[]): Promise<QueryResult<R>>;
}

export interface UserTransactionOptions {
  /** BEGIN READ ONLY: PostgreSQL refuses any write inside the transaction. */
  readOnly?: boolean;
  /**
   * Run `fn` completely, then ROLLBACK instead of COMMIT, and return its result (Stage 4: an import
   * preview runs the real inserts, under RLS and every trigger, and keeps nothing).
   */
  rollback?: boolean;
  /**
   * SHA-256 of the request's session token (Stage 7). Under migration 0011 the database derives
   * the identity from this session itself (hrdb_auth.begin_request) and checks it is still valid.
   */
  tokenHash?: Buffer;
}

export class IdentityLeakError extends Error {
  constructor() {
    super('A pooled database connection already carried a user identity; it was discarded');
    this.name = 'IdentityLeakError';
  }
}

/** The session behind a request ended (revoked, expired, idle, user deactivated) mid-request. */
export class SessionNotVerifiedError extends UnauthenticatedError {
  constructor() {
    super();
    this.name = 'SessionNotVerifiedError';
  }
}

export class TransactionClosedError extends Error {
  constructor() {
    super('Query attempted after the user transaction had ended');
    this.name = 'TransactionClosedError';
  }
}

export class ForbiddenStatementError extends Error {
  constructor(keyword: string) {
    super(`Statement not allowed inside a user transaction: ${keyword}`);
    this.name = 'ForbiddenStatementError';
  }
}

const FORBIDDEN_LEADING = new Set([
  'begin', 'start', 'commit', 'end', 'rollback', 'abort', 'savepoint', 'release', 'prepare',
  'set', 'reset', 'discard', 'do', 'call', 'copy', 'listen', 'unlisten',
]);
const SET_CONFIG_CALL = /\bset_config\s*\(/i;

/** First keyword of a statement, skipping whitespace, comments and opening parentheses. */
export function leadingKeyword(sql: string): string {
  let i = 0;
  for (;;) {
    while (i < sql.length && /[\s(]/.test(sql[i]!)) i += 1;
    if (sql.startsWith('--', i)) {
      const nl = sql.indexOf('\n', i);
      i = nl === -1 ? sql.length : nl + 1;
    } else if (sql.startsWith('/*', i)) {
      const close = sql.indexOf('*/', i + 2);
      i = close === -1 ? sql.length : close + 2;
    } else break;
  }
  return /^[a-z_]+/i.exec(sql.slice(i))?.[0]?.toLowerCase() ?? '';
}

export function assertAllowedStatement(sql: string): void {
  const keyword = leadingKeyword(sql);
  if (FORBIDDEN_LEADING.has(keyword)) throw new ForbiddenStatementError(keyword.toUpperCase());
  if (SET_CONFIG_CALL.test(sql)) throw new ForbiddenStatementError('set_config');
}

/**
 * Reads the previous identity, then sets the new one, in one round trip. OFFSET 0 keeps the
 * subquery from being flattened, so the read happens before set_config runs.
 */
export const SET_IDENTITY_SQL = `
  SELECT b.previous AS previous_identity,
         set_config('app.user_id', $1, true) AS identity
    FROM (SELECT coalesce(current_setting('app.user_id', true), '') AS previous OFFSET 0) b`;

interface SetIdentityRow {
  previous_identity: string;
  identity: string;
}

/**
 * Stage 7: the same read-before-write shape, but the identity comes from the database's own session
 * check (migration 0011). begin_request itself also refuses a transaction that carries an identity.
 */
export const BEGIN_REQUEST_SQL = `
  SELECT b.previous AS previous_identity,
         hrdb_auth.begin_request($1)::text AS identity
    FROM (SELECT coalesce(current_setting('app.user_id', true), '') AS previous OFFSET 0) b`;

interface BeginRequestRow {
  previous_identity: string;
  identity: string | null;
}

export const VERIFIED_IDENTITY_PROBE_SQL =
  "SELECT pg_catalog.to_regprocedure('hrdb_auth.begin_request(bytea)') IS NOT NULL AS verified";

/**
 * Whether the database has migration 0011's verified identity, probed once per pool on the first
 * transaction that carries a session (restart the backend after applying or rolling back 0011).
 * A failed probe is not cached.
 */
const verifiedIdentityByPool = new WeakMap<object, Promise<boolean>>();

async function verifiedIdentity(pool: DbPool, client: PoolClient): Promise<boolean> {
  let known = verifiedIdentityByPool.get(pool);
  if (known === undefined) {
    known = client.query<{ verified: boolean }>(VERIFIED_IDENTITY_PROBE_SQL).then((r) => r.rows[0]?.verified === true);
    verifiedIdentityByPool.set(pool, known);
    known.catch(() => verifiedIdentityByPool.delete(pool));
  }
  return known;
}

/** Whether a pool was found to use verified identity (undefined until its first probe). */
export async function poolUsesVerifiedIdentity(pool: DbPool): Promise<boolean | undefined> {
  const known = verifiedIdentityByPool.get(pool);
  return known === undefined ? undefined : known.catch(() => undefined);
}

export async function withUserTransaction<T>(
  pool: DbPool,
  userId: TrustedUserId,
  fn: (tx: TxClient) => Promise<T>,
  options: UserTransactionOptions = {},
): Promise<T> {
  // The brand is compile-time only: re-validate before the value reaches the database.
  const uid = toTrustedUserId(userId);

  const client: PoolClient = await pool.connect();
  let discard = false;
  let open = true;

  // pg-pool removes its own error listener while a client is checked out; without one, a
  // connection dropping mid-transaction would crash the process. The failed query itself
  // still rejects; this only marks the connection as unusable.
  const onClientError = (): void => {
    discard = true;
  };
  client.on('error', onClientError);

  const tx: TxClient = Object.freeze({
    query<R extends QueryResultRow = QueryResultRow>(text: string, values: readonly unknown[]) {
      if (!open) return Promise.reject(new TransactionClosedError());
      try {
        assertAllowedStatement(text);
      } catch (err) {
        return Promise.reject(err);
      }
      // queryMode is supported by pg at run time but missing from @types/pg.
      const config: QueryConfig & { queryMode: 'extended' } = { text, values: [...values], queryMode: 'extended' };
      return client.query<R>(config);
    },
  });

  try {
    const verified = options.tokenHash !== undefined && (await verifiedIdentity(pool, client));
    await client.query(options.readOnly === true ? 'BEGIN READ ONLY' : 'BEGIN');
    if (verified) {
      const { rows } = await client.query<BeginRequestRow>(BEGIN_REQUEST_SQL, [options.tokenHash]);
      const row = rows[0];
      if (row === undefined || row.previous_identity !== '') {
        discard = true;
        throw new IdentityLeakError();
      }
      // NULL: the session ended since the request was authenticated. Another user: never expected.
      if (row.identity === null) throw new SessionNotVerifiedError();
      if (row.identity !== uid) {
        discard = true;
        throw new Error('Database identity does not match the request');
      }
    } else {
      const { rows } = await client.query<SetIdentityRow>(SET_IDENTITY_SQL, [uid]);
      const row = rows[0];
      if (row === undefined || row.previous_identity !== '') {
        discard = true;
        throw new IdentityLeakError();
      }
      if (row.identity !== uid) {
        discard = true;
        throw new Error('Database identity was not applied');
      }
    }

    const result = await fn(tx);
    open = false;
    await client.query(options.rollback === true ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    open = false;
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw err;
  } finally {
    open = false;
    client.removeListener('error', onClientError);
    // release(true) destroys the connection instead of returning it to the pool.
    client.release(discard);
  }
}
