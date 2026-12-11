/**
 * Loading the actor (role, team) inside the request transaction, and request.withActor. No
 * database: a fake transaction client answers the one query.
 */
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { InactiveAccountError, LOAD_ACTOR_SQL, loadActor } from '../../src/authz/actor.js';
import { setRequestIdentity, registerAuthContext } from '../../src/auth/requestContext.js';
import { toTrustedUserId } from '../../src/auth/identity.js';
import type { TxClient } from '../../src/db/transaction.js';
import { registerAuthz } from '../../src/plugins/authz.js';
import { registerErrorHandling } from '../../src/plugins/errors.js';

const ID = '22222222-0000-4000-8000-000000000001';
const TEAM = '22222222-0000-4000-8000-0000000000a1';

function fakeTx(row: Record<string, unknown> | undefined): TxClient & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    query: vi.fn(async (sql: string, params: unknown[]) => {
      calls.push([sql, params]);
      return { rows: row === undefined ? [] : [row], rowCount: row === undefined ? 0 : 1 };
    }),
  } as unknown as TxClient & { calls: unknown[][] };
}

describe('loadActor', () => {
  it('reads id, role and team through the same helpers the RLS policies use, with no parameters', async () => {
    const tx = fakeTx({ user_id: ID, role: 'ed', team_id: TEAM });
    const actor = await loadActor(tx, ID);
    expect(actor).toEqual({ userId: ID, role: 'ed', teamId: TEAM });
    expect(Object.isFrozen(actor)).toBe(true);
    expect(tx.calls).toEqual([[LOAD_ACTOR_SQL, []]]);
    expect(LOAD_ACTOR_SQL).toMatch(/current_app_user_id\(\).*current_app_user_role\(\).*current_app_team_id\(\)/s);
  });

  it('an inactive or unknown user (no role) is 401 account_inactive', async () => {
    await expect(loadActor(fakeTx({ user_id: ID, role: null, team_id: null }), ID)).rejects.toBeInstanceOf(InactiveAccountError);
    await expect(loadActor(fakeTx({ user_id: ID, role: null, team_id: null }), ID)).rejects.toMatchObject({ statusCode: 401, code: 'account_inactive' });
  });

  it('an unexpected role value is refused, not trusted', async () => {
    await expect(loadActor(fakeTx({ user_id: ID, role: 'superadmin', team_id: null }), ID)).rejects.toBeInstanceOf(InactiveAccountError);
  });

  it('a transaction identity that differs from the session user is a hard error', async () => {
    await expect(loadActor(fakeTx({ user_id: '22222222-0000-4000-8000-000000000002', role: 'admin', team_id: null }), ID)).rejects.toThrow(/does not match/);
    await expect(loadActor(fakeTx({ user_id: null, role: 'admin', team_id: null }), ID)).rejects.toThrow(/does not match/);
    await expect(loadActor(fakeTx(undefined), ID)).rejects.toThrow(/does not match/);
  });
});

describe('request.withActor', () => {
  async function appWith(identity: string | null, row: Record<string, unknown>) {
    const app = Fastify({ logger: false });
    registerErrorHandling(app);
    registerAuthContext(app);
    const tx = fakeTx(row);
    // Stand-in for plugins/db.ts: run fn with the fake client and record the user id it was given.
    const seen: string[] = [];
    app.decorateRequest('withUserTransaction', function (this: { auth: { userId: string } | null }, fn: (t: TxClient) => Promise<unknown>) {
      if (this.auth === null) return Promise.reject(Object.assign(new Error('no auth'), { statusCode: 401 }));
      seen.push(this.auth.userId);
      return fn(tx);
    } as never);
    registerAuthz(app);
    app.addHook('onRequest', async (request) => {
      if (identity !== null) setRequestIdentity(request, toTrustedUserId(identity));
    });
    app.get('/whoami', (request) => request.withActor(async (_tx, actor) => actor));
    await app.ready();
    return { app, seen };
  }

  it('without a session: 401 before the database is touched', async () => {
    const { app, seen } = await appWith(null, {});
    const res = await app.inject({ url: '/whoami' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthenticated');
    expect(seen).toEqual([]);
    await app.close();
  });

  it('passes the actor loaded from the database; request headers or query cannot change it', async () => {
    const { app, seen } = await appWith(ID, { user_id: ID, role: 'member', team_id: TEAM });
    const res = await app.inject({ url: '/whoami?role=admin&teamId=x', headers: { 'x-user-role': 'admin', 'x-user-id': '22222222-0000-4000-8000-000000000009' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ userId: ID, role: 'member', teamId: TEAM });
    expect(seen).toEqual([ID]);
    await app.close();
  });

  it('a user deactivated after the session check gets 401 account_inactive', async () => {
    const { app } = await appWith(ID, { user_id: ID, role: null, team_id: null });
    const res = await app.inject({ url: '/whoami' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('account_inactive');
    await app.close();
  });
});
