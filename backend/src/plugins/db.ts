import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DbPool } from '../db/pool.js';
import { withUserTransaction, type TxClient, type UserTransactionOptions } from '../db/transaction.js';
import { UnauthenticatedError } from '../lib/httpErrors.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** The hrdb_app connection pool. Route code must not use it directly for user data. */
    db: DbPool;
  }
  interface FastifyRequest {
    /**
     * Runs `fn` in one transaction as this request's authenticated user (request.auth).
     * Rejects with 401 before touching the database when the request is not authenticated.
     * There is deliberately no way to pass a user id here.
     */
    withUserTransaction<T>(fn: (tx: TxClient) => Promise<T>, options?: UserTransactionOptions): Promise<T>;
  }
}

/**
 * Attaches the pool to the root instance and closes it when the server closes. app.close() first
 * stops accepting connections and waits for in-flight requests, then runs onClose hooks, so the
 * pool ends only after the last request has released its client.
 */
export function registerDatabase(app: FastifyInstance, pool: DbPool): void {
  app.decorate('db', pool);

  app.decorateRequest(
    'withUserTransaction',
    function withRequestUserTransaction<T>(
      this: FastifyRequest,
      fn: (tx: TxClient) => Promise<T>,
      options?: UserTransactionOptions,
    ): Promise<T> {
      const auth = this.auth;
      if (auth === null) return Promise.reject(new UnauthenticatedError());
      return withUserTransaction(this.server.db, auth.userId, fn, options);
    },
  );

  app.addHook('onClose', async (instance) => {
    instance.log.info('closing database pool');
    await pool.end();
    instance.log.info('database pool closed');
  });
}
