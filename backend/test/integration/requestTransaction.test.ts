/**
 * request.withUserTransaction through real HTTP requests, against hrdb27 as hrdb_app.
 *
 * Authentication does not exist yet (B3). A test-only plugin stands in for it: it maps an opaque
 * session token to a user id held server-side, which is what the real session lookup will do.
 * Routes then use request.withUserTransaction, which can only take the identity from
 * request.auth. Nothing is written to the database.
 *
 * The stand-in identity carries no session token, so from migration 0011 the database does not
 * accept it as an identity (current_app_user_id() is NULL: it fails closed); the raw setting still
 * shows which user each request ran for, which is what the isolation tests check.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { buildApp, type App } from '../../src/app.js';
import { setRequestIdentity } from '../../src/auth/requestContext.js';
import type { TrustedUserId } from '../../src/auth/identity.js';
import { integrationConfig } from '../helpers/config.js';
import { newUserId } from '../helpers/ids.js';
import { expectedHelperIdentity, hasVerifiedIdentity } from '../helpers/migration.js';

// Server-side "session store" for the test: token -> user id.
const sessions = new Map<string, TrustedUserId>();
for (let i = 0; i < 4; i += 1) sessions.set(`session-${i}`, newUserId());
const sessionUser = (token: string): TrustedUserId => sessions.get(token)!;

const testRoutes: FastifyPluginAsync = async (app) => {
  // Stand-in for B3 authentication: resolve the session token on the server.
  app.addHook('onRequest', async (request) => {
    const token = request.headers['x-test-session'];
    const userId = typeof token === 'string' ? sessions.get(token) : undefined;
    if (userId !== undefined) setRequestIdentity(request, userId);
  });

  const whoami = async (request: FastifyRequest) =>
    request.withUserTransaction(async (tx) => {
      const { rows } = await tx.query<{ setting: string; helper: string | null }>(
        `SELECT current_setting('app.user_id', true) AS setting, public.current_app_user_id()::text AS helper`,
        [],
      );
      // Yield inside the transaction so concurrent requests interleave.
      await tx.query('SELECT pg_sleep($1)', [0.002]);
      const again = await tx.query<{ setting: string }>(`SELECT current_setting('app.user_id', true) AS setting`, []);
      return { setting: rows[0]!.setting, helper: rows[0]!.helper, again: again.rows[0]!.setting };
    });

  app.get('/__test/whoami', whoami);
  app.post('/__test/whoami', whoami);
  app.get('/__test/whoami/:user_id', whoami);
  app.get('/__test/fail', async (request) =>
    request.withUserTransaction(async (tx) => {
      await tx.query('SELECT 1 / 0', []);
    }),
  );
};

let app: App;
let verified = false;

beforeAll(async () => {
  app = await buildApp({ config: integrationConfig(), extraPlugins: [testRoutes] });
  verified = await hasVerifiedIdentity(app.db);
});

afterAll(async () => {
  await app?.close();
});

describe('request.withUserTransaction', () => {
  it('runs as the authenticated user', async () => {
    const res = await app.inject({ method: 'GET', url: '/__test/whoami', headers: { 'x-test-session': 'session-0' } });
    expect(res.statusCode).toBe(200);
    const u = sessionUser('session-0');
    expect(res.json()).toEqual({ setting: u, helper: expectedHelperIdentity(verified, u), again: u });
  });

  it('returns 401 without touching the database when the request is not authenticated', async () => {
    const connect = vi.spyOn(app.db, 'connect');
    const res = await app.inject({ method: 'GET', url: '/__test/whoami' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'unauthenticated', message: 'Authentication required' } });
    expect(connect).not.toHaveBeenCalled();
  });

  it('ignores user ids supplied in the body, query string, URL, headers and cookies', async () => {
    const victim = newUserId();
    const res = await app.inject({
      method: 'POST',
      url: `/__test/whoami?user_id=${victim}&app.user_id=${victim}&userId=${victim}`,
      headers: {
        origin: 'http://localhost:5173', // B3: state-changing requests need an allowed Origin
        'x-test-session': 'session-1',
        'x-user-id': victim,
        'x-app-user-id': victim,
        'app.user_id': victim,
        authorization: `Bearer ${victim}`,
        cookie: `user_id=${victim}; app.user_id=${victim}`,
        'content-type': 'application/json',
      },
      payload: { user_id: victim, userId: victim, 'app.user_id': victim, auth: { userId: victim } },
    });
    expect(res.statusCode).toBe(200);
    const u = sessionUser('session-1');
    expect(res.json()).toEqual({ setting: u, helper: expectedHelperIdentity(verified, u), again: u });
    expect(res.body).not.toContain(victim);

    const viaPath = await app.inject({ method: 'GET', url: `/__test/whoami/${victim}`, headers: { 'x-test-session': 'session-1' } });
    expect(viaPath.json().setting).toBe(u);
  });

  it('spoofed ids without a session are still 401', async () => {
    const victim = newUserId();
    const res = await app.inject({
      method: 'POST',
      url: `/__test/whoami?user_id=${victim}`,
      headers: { 'x-user-id': victim, 'content-type': 'application/json', origin: 'http://localhost:5173' },
      payload: { user_id: victim },
    });
    expect(res.statusCode).toBe(401);
  });

  it('a database error inside the transaction gives the standard 500 without details, and the next request is clean', async () => {
    const res = await app.inject({ method: 'GET', url: '/__test/fail', headers: { 'x-test-session': 'session-2' } });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error', message: 'Internal server error' } });
    expect(res.body).not.toMatch(/division|22012|app\.user_id/);

    const next = await app.inject({ method: 'GET', url: '/__test/whoami', headers: { 'x-test-session': 'session-3' } });
    expect(next.json().setting).toBe(sessionUser('session-3'));
  });

  it('100 concurrent requests from 4 users each see only their own identity', async () => {
    const tokens = Array.from({ length: 100 }, (_, i) => `session-${i % 4}`);
    const responses = await Promise.all(
      tokens.map((token) => app.inject({ method: 'GET', url: '/__test/whoami', headers: { 'x-test-session': token } })),
    );
    responses.forEach((res, i) => {
      const u = sessionUser(tokens[i]!);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ setting: u, helper: expectedHelperIdentity(verified, u), again: u });
    });
    expect(app.db.totalCount).toBeLessThanOrEqual(10);
  });
});
