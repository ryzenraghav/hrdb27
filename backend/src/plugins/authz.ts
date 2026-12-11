import type { FastifyInstance, FastifyRequest } from 'fastify';
import { loadActor, type Actor } from '../authz/actor.js';
import type { TxClient, UserTransactionOptions } from '../db/transaction.js';
import { UnauthenticatedError } from '../lib/httpErrors.js';

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * Runs `fn` in one transaction as this request's authenticated user, with that user's role and
     * team loaded first IN THE SAME TRANSACTION (so they match what the RLS policies see). 401
     * without a session; 401 account_inactive if the user was deactivated since the session check.
     */
    withActor<T>(fn: (tx: TxClient, actor: Actor) => Promise<T>, options?: UserTransactionOptions): Promise<T>;
  }
}

export function registerAuthz(app: FastifyInstance): void {
  app.decorateRequest(
    'withActor',
    function withActor<T>(
      this: FastifyRequest,
      fn: (tx: TxClient, actor: Actor) => Promise<T>,
      options?: UserTransactionOptions,
    ): Promise<T> {
      const auth = this.auth;
      if (auth === null) return Promise.reject(new UnauthenticatedError());
      return this.withUserTransaction(async (tx) => fn(tx, await loadActor(tx, auth.userId)), options);
    },
  );
}
