/**
 * End-to-end sign-in against REAL PostgreSQL functions, on a THROWAWAY database only.
 *
 * Skipped unless HRDB_E2E_DATABASE_URL and HRDB_E2E_ADMIN_URL are set. Both must point at a
 * database named hrdb_e2e on 127.0.0.1, never port 5433 (the hrdb27 server): fixtures are
 * committed there. The database is a schema-only copy of hrdb27 (migrations 0001-0003 included)
 * in a disposable cluster that is deleted after the run (see backend/README.md).
 *
 * Chain under test: test-signed Google ID token -> production verifier -> routes -> cookie and
 * CSRF plumbing -> hrdb_auth.login_google / resolve_session / revoke_* as hrdb_app -> profile
 * read through RLS. Only Google's key download is replaced (by the test key).
 */
import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyPluginAsync } from 'fastify';
import { buildApp, type App } from '../../src/app.js';
import { e2eLoginOverride, integrationConfig } from '../helpers/config.js';
import { signIdToken, testVerifier } from '../helpers/googleTokens.js';

const APP_URL = process.env.HRDB_E2E_DATABASE_URL;
const ADMIN_URL = process.env.HRDB_E2E_ADMIN_URL;

function assertThrowaway(raw: string, role: string): void {
  const u = new URL(raw);
  if (u.hostname !== '127.0.0.1' || u.port === '5433' || u.port === '' || u.pathname !== '/hrdb_e2e' || decodeURIComponent(u.username) !== role) {
    throw new Error(`refusing to run end-to-end tests against ${u.hostname}:${u.port}${u.pathname} as ${u.username}`);
  }
}

const ORIGIN = 'http://localhost:5173';
const ID = {
  team: 'eeeeeeee-0000-4000-8000-000000000031',
  ed: 'eeeeeeee-0000-4000-8000-000000000011',
  member: 'eeeeeeee-0000-4000-8000-000000000012',
  inactive: 'eeeeeeee-0000-4000-8000-000000000013',
  linked: 'eeeeeeee-0000-4000-8000-000000000014',
  other: 'eeeeeeee-0000-4000-8000-000000000015',
  deact: 'eeeeeeee-0000-4000-8000-000000000016',
  admin: 'eeeeeeee-0000-4000-8000-000000000001',
  admin2: 'eeeeeeee-0000-4000-8000-000000000002',
};

const e2eRoutes: FastifyPluginAsync = async (app) => {
  app.get('/e2e/me', { preHandler: app.requireAuth }, async (request) =>
    request.withUserTransaction(
      async (tx) => (await tx.query<{ id: string; role: string }>('SELECT public.current_app_user_id() AS id, public.current_app_user_role()::text AS role', [])).rows[0],
      { readOnly: true },
    ),
  );
  app.post('/e2e/action', { preHandler: app.requireAuth }, async (request) => ({ ok: true, userId: request.auth?.userId }));
};

describe.skipIf(APP_URL === undefined || ADMIN_URL === undefined)('end-to-end sign-in on a throwaway database', () => {
  let app: App;
  let admin: pg.Client;

  const q = async <R extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await admin.query<R>(sql, params)).rows;
  const signIn = (email: string, sub: string, cookie?: string) =>
    app.inject({
      method: 'POST',
      url: '/auth/google',
      headers: { origin: ORIGIN, 'user-agent': 'e2e-agent/1.0', ...(cookie ? { cookie: `hrdb_session=${cookie}` } : {}) },
      payload: { credential: signIdToken({ email, sub }) },
    });
  const tokenOf = (res: Awaited<ReturnType<typeof signIn>>) => res.cookies.find((c) => c.name === 'hrdb_session')!.value;
  const session = (token: string) => app.inject({ url: '/auth/session', headers: { cookie: `hrdb_session=${token}` } });
  const sessionRow = async (token: string) =>
    (await q<{ user_id: string; revoked_reason: string | null; user_agent: string | null; created_ip: string | null }>(
      'SELECT user_id, revoked_reason, user_agent, host(created_ip) AS created_ip FROM hrdb_auth.sessions WHERE token_hash = $1',
      [createHash('sha256').update(token).digest()],
    ))[0];

  beforeAll(async () => {
    assertThrowaway(APP_URL!, 'hrdb_app');
    assertThrowaway(ADMIN_URL!, 'postgres');
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await q(`TRUNCATE hrdb_auth.sessions, public.status_history, public.contacts, public.uploads, public.hr_pitch, public.teams, public.users CASCADE`);
    // Migration 0007 (Q-18): every committed change must leave exactly two active admins, so the
    // two admins are inserted first, in the same statement as the first other user.
    await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
      ($1, 'E:admin', 'e-admin@svce.ac.in', 'admin', NULL, true),
      ($2, 'E:admin2', 'e-admin2@svce.ac.in', 'admin', NULL, true),
      ($3, 'E:ed', 'e-ed@svce.ac.in', 'ed', NULL, true)`, [ID.admin, ID.admin2, ID.ed]);
    await q(`INSERT INTO public.teams (id, name, ed_id) VALUES ($1, 'E:team', $2)`, [ID.team, ID.ed]);
    await q(`UPDATE public.users SET team_id = $1 WHERE id = $2`, [ID.team, ID.ed]);
    await q(
      `INSERT INTO public.users (id, name, email, role, team_id, is_active, google_sub) VALUES
         ($1, 'E:member',   'E-Member@svce.ac.in',   'member', $6,   true,  NULL),
         ($2, 'E:inactive', 'e-inactive@svce.ac.in', 'member', $6,   false, NULL),
         ($3, 'E:linked',   'e-linked@svce.ac.in',   'member', $6,   true,  'sub-linked-original'),
         ($4, 'E:other',    'e-other@svce.ac.in',    'member', $6,   true,  NULL),
         ($5, 'E:deact',    'e-deact@svce.ac.in',    'member', $6,   true,  NULL)`,
      [ID.member, ID.inactive, ID.linked, ID.other, ID.deact, ID.team],
    );
    app = await buildApp({
      config: integrationConfig({ DATABASE_URL: APP_URL!, ...e2eLoginOverride() }),
      googleVerifier: testVerifier(),
      extraPlugins: [e2eRoutes],
    });
  });

  afterAll(async () => {
    await app?.close();
    await admin?.end();
  });

  it('runs as the restricted hrdb_app role, which cannot read the sessions table', async () => {
    const { rows } = await app.db.query<{ u: string; su: boolean }>("SELECT current_user AS u, current_setting('is_superuser') = 'on' AS su");
    expect(rows[0]).toEqual({ u: 'hrdb_app', su: false });
    await expect(app.db.query('SELECT 1 FROM hrdb_auth.sessions')).rejects.toMatchObject({ code: '42501' });
  });

  it('first sign-in links google_sub, stores only the token hash, and returns the profile via RLS', async () => {
    const res = await signIn('e-member@svce.ac.in', 'sub-member');
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toEqual({ id: ID.member, name: 'E:member', email: 'E-Member@svce.ac.in', role: 'member', teamId: ID.team });
    const token = tokenOf(res);

    expect((await q<{ google_sub: string }>('SELECT google_sub FROM public.users WHERE id = $1', [ID.member]))[0]!.google_sub).toBe('sub-member');
    const row = await sessionRow(token);
    expect(row).toMatchObject({ user_id: ID.member, revoked_reason: null, user_agent: 'e2e-agent/1.0', created_ip: '127.0.0.1' });
    // No column of any session row contains the raw token.
    const dump = await q<{ t: string }>('SELECT string_agg(s::text, \'|\') AS t FROM hrdb_auth.sessions s');
    expect(dump[0]!.t).not.toContain(token);
    expect(dump[0]!.t).not.toContain(Buffer.from(token).toString('hex'));

    const s = await session(token);
    expect(s.statusCode).toBe(200);
    expect(s.json().user.id).toBe(ID.member);
    const me = await app.inject({ url: '/e2e/me', headers: { cookie: `hrdb_session=${token}` } });
    expect(me.json()).toEqual({ id: ID.member, role: 'member' });
  });

  it('a second sign-in with the same Google account reuses the link', async () => {
    const res = await signIn('e-member@svce.ac.in', 'sub-member');
    expect(res.statusCode).toBe(200);
    expect((await q('SELECT 1 FROM public.users WHERE google_sub = $1', ['sub-member']))).toHaveLength(1);
  });

  it('unknown user -> 403 not_registered; nothing written', async () => {
    const before = (await q<{ n: number }>('SELECT count(*)::int AS n FROM hrdb_auth.sessions'))[0]!.n;
    const res = await signIn('e-stranger@svce.ac.in', 'sub-stranger');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('not_registered');
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM hrdb_auth.sessions'))[0]!.n).toBe(before);
  });

  it('inactive user -> 403 account_inactive; not linked, no session', async () => {
    const res = await signIn('e-inactive@svce.ac.in', 'sub-inactive');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('account_inactive');
    expect((await q<{ g: string | null }>('SELECT google_sub AS g FROM public.users WHERE id = $1', [ID.inactive]))[0]!.g).toBeNull();
    expect(await q('SELECT 1 FROM hrdb_auth.sessions WHERE user_id = $1', [ID.inactive])).toHaveLength(0);
  });

  it('account already linked to another Google account -> 403; the link is unchanged', async () => {
    const res = await signIn('e-linked@svce.ac.in', 'sub-intruder');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('account_link_conflict');
    expect((await q<{ g: string }>('SELECT google_sub AS g FROM public.users WHERE id = $1', [ID.linked]))[0]!.g).toBe('sub-linked-original');
  });

  it('one Google account cannot sign in as (or link to) a second HRDB user', async () => {
    const res = await signIn('e-other@svce.ac.in', 'sub-member');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('account_link_conflict');
    expect((await q<{ g: string | null }>('SELECT google_sub AS g FROM public.users WHERE id = $1', [ID.other]))[0]!.g).toBeNull();
  });

  it('expired session -> 401 and the cookie is cleared', async () => {
    const token = tokenOf(await signIn('e-other@svce.ac.in', 'sub-other'));
    expect((await session(token)).statusCode).toBe(200);
    await q(
      `UPDATE hrdb_auth.sessions SET created_at = now() - interval '13 hours', last_seen_at = now() - interval '5 minutes',
              expires_at = now() - interval '1 hour' WHERE token_hash = $1`,
      [createHash('sha256').update(token).digest()],
    );
    const res = await session(token);
    expect(res.statusCode).toBe(401);
    expect(res.cookies.find((c) => c.name === 'hrdb_session')!.value).toBe('');
  });

  it('idle session (no activity for longer than the idle timeout) -> 401', async () => {
    const token = tokenOf(await signIn('e-other@svce.ac.in', 'sub-other'));
    await q(
      `UPDATE hrdb_auth.sessions SET created_at = now() - interval '3 hours', last_seen_at = now() - interval '121 minutes'
        WHERE token_hash = $1`,
      [createHash('sha256').update(token).digest()],
    );
    expect((await session(token)).statusCode).toBe(401);
  });

  it('user deactivated after sign-in -> next request 401; session revoked as user_inactive', async () => {
    const token = tokenOf(await signIn('e-deact@svce.ac.in', 'sub-deact'));
    expect((await session(token)).statusCode).toBe(200);
    await q('UPDATE public.users SET is_active = false WHERE id = $1', [ID.deact]);
    expect((await session(token)).statusCode).toBe(401);
    expect((await sessionRow(token))!.revoked_reason).toBe('user_inactive');
    await q('UPDATE public.users SET is_active = true WHERE id = $1', [ID.deact]);
    expect((await session(token)).statusCode).toBe(401);
  });

  it('logout revokes the session in the database (reason logout); the cookie stops working', async () => {
    const res = await signIn('e-ed@svce.ac.in', 'sub-ed');
    const token = tokenOf(res);
    const csrf = res.json().csrfToken as string;
    const noCsrf = await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie: `hrdb_session=${token}`, origin: ORIGIN } });
    expect(noCsrf.statusCode).toBe(403);
    expect((await sessionRow(token))!.revoked_reason).toBeNull();
    const out = await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie: `hrdb_session=${token}`, origin: ORIGIN, 'x-csrf-token': csrf } });
    expect(out.statusCode).toBe(204);
    expect((await sessionRow(token))!.revoked_reason).toBe('logout');
    expect((await session(token)).statusCode).toBe(401);
  });

  it('re-sign-in from a browser that has a session revokes the old one', async () => {
    const first = tokenOf(await signIn('e-admin@svce.ac.in', 'sub-admin'));
    const second = tokenOf(await signIn('e-admin@svce.ac.in', 'sub-admin', first));
    expect((await sessionRow(first))!.revoked_reason).toBe('logout');
    expect((await session(second)).statusCode).toBe(200);
  });

  it('logout-all revokes every session of the user, through the user transaction', async () => {
    const a = await signIn('e-ed@svce.ac.in', 'sub-ed');
    const b = await signIn('e-ed@svce.ac.in', 'sub-ed');
    const res = await app.inject({
      method: 'POST',
      url: '/auth/logout-all',
      headers: { cookie: `hrdb_session=${tokenOf(a)}`, origin: ORIGIN, 'x-csrf-token': a.json().csrfToken },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().revokedSessions).toBe(2);
    expect((await session(tokenOf(a))).statusCode).toBe(401);
    expect((await session(tokenOf(b))).statusCode).toBe(401);
    expect((await sessionRow(tokenOf(b)))!.revoked_reason).toBe('logout_all');
  });

  it('at most 10 active sessions per user: the oldest is revoked (session_limit)', async () => {
    const tokens: string[] = [];
    for (let i = 0; i < 11; i += 1) tokens.push(tokenOf(await signIn('e-member@svce.ac.in', 'sub-member')));
    const active = await q<{ n: number }>('SELECT count(*)::int AS n FROM hrdb_auth.sessions WHERE user_id = $1 AND revoked_at IS NULL', [ID.member]);
    expect(active[0]!.n).toBe(10);
    expect((await sessionRow(tokens[0]!))!.revoked_reason).toBe('session_limit');
    expect((await session(tokens[10]!)).statusCode).toBe(200);
  });

  it('protected routes: identity from the session only; POST needs origin and CSRF', async () => {
    const res = await signIn('e-admin@svce.ac.in', 'sub-admin');
    const token = tokenOf(res);
    const csrf = res.json().csrfToken as string;
    expect((await app.inject({ url: '/e2e/me', headers: { 'x-user-id': ID.admin } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/e2e/me', headers: { cookie: `hrdb_session=${token}` } })).json()).toEqual({ id: ID.admin, role: 'admin' });
    const post = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/e2e/action', headers: { cookie: `hrdb_session=${token}`, ...headers } });
    expect((await post({ origin: ORIGIN })).statusCode).toBe(403);
    expect((await post({ 'x-csrf-token': csrf })).statusCode).toBe(403);
    expect((await post({ origin: ORIGIN, 'x-csrf-token': csrf })).json()).toEqual({ ok: true, userId: ID.admin });
  });
});
