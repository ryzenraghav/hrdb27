import type { PoolClient, QueryConfig, QueryResult, QueryResultRow } from 'pg';
import { toTrustedUserId, type TrustedUserId } from '../auth/identity.js';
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
 */

export interface TxClient {
  /** Parameterised query; `values` is required (use [] when there are none). */
  query<R extends QueryResultRow = QueryResultRow>(text: string, values: readonly unknown[]): Promise<QueryResult<R>>;
}

export interface UserTransactionOptions {
  /** BEGIN READ ONLY: PostgreSQL refuses any write inside the transaction. */
  readOnly?: boolean;
}

export class IdentityLeakError extends Error {
  constructor() {
    super('A pooled database connection already carried a user identity; it was discarded');
    this.name = 'IdentityLeakError';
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
    await client.query(options.readOnly === true ? 'BEGIN READ ONLY' : 'BEGIN');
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

    const result = await fn(tx);
    open = false;
    await client.query('COMMIT');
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
