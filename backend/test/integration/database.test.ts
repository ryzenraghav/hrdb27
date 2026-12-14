/**
 * Integration tests against the real hrdb27 database, connecting as hrdb_app with the password
 * from the PostgreSQL password file. Nothing is changed: apart from SELECT/SHOW, the only statements
 * are DELETE attempts that must be refused, each in a transaction that is always rolled back.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import { createPool } from '../../src/db/pool.js';
import { assertSafeRole } from '../../src/db/roleGuard.js';
import { createPasswordResolver } from '../../src/db/passwordFile.js';
import type { AppConfig } from '../../src/config/env.js';
import { integrationConfig } from '../helpers/config.js';
import { hasVerifiedIdentity } from '../helpers/migration.js';
import { newUserId } from '../helpers/ids.js';
import { withUserTransaction } from '../../src/db/transaction.js';

let config: AppConfig;
let app: App;

beforeAll(async () => {
  config = integrationConfig();
  app = await buildApp({ config });
});

afterAll(async () => {
  await app?.close();
});

describe('connection as hrdb_app', () => {
  it('passes the startup role safety check', async () => {
    const facts = await assertSafeRole(app.db, config.db.expectedRole);
    expect(facts).toEqual({
      currentUser: 'hrdb_app',
      sessionUser: 'hrdb_app',
      isSuperuser: false,
      bypassRls: false,
      rowSecurity: 'on',
      identitySet: false,
    });
  });

  it('is connected to hrdb27 with the session limits from config', async () => {
    const { rows } = await app.db.query<Record<string, string>>(
      `SELECT current_database() AS db,
              current_setting('statement_timeout') AS statement_timeout,
              current_setting('idle_in_transaction_session_timeout') AS idle_tx_timeout,
              current_setting('application_name') AS app_name`,
    );
    expect(rows[0]).toEqual({ db: 'hrdb27', statement_timeout: '10s', idle_tx_timeout: '15s', app_name: 'hrdb-backend' });
  });

  it('has no identity set at session level', async () => {
    const { rows } = await app.db.query<{ uid: string | null }>(`SELECT current_setting('app.user_id', true) AS uid`);
    expect(rows[0]?.uid ?? '').toBe('');
  });

  it('holds exactly the privileges granted by migrations up to 0004 (catalog check only)', async () => {
    // Table level: SELECT everywhere; the only table-level write is DELETE on hr_pitch (0004,
    // limited to EDs and admins by hr_pitch_delete_policy). Writes otherwise exist only as
    // column grants (any_ins / any_upd), and status_history has none at all.
    const { rows } = await app.db.query<Record<string, string | boolean>>(
      `SELECT t,
              has_table_privilege(t, 'SELECT') AS sel, has_table_privilege(t, 'INSERT') AS ins,
              has_table_privilege(t, 'UPDATE') AS upd, has_table_privilege(t, 'DELETE') AS del,
              has_table_privilege(t, 'TRUNCATE') AS trunc, has_table_privilege(t, 'REFERENCES') AS refs,
              has_table_privilege(t, 'TRIGGER') AS trig,
              has_any_column_privilege(t, 'INSERT') AS any_ins, has_any_column_privilege(t, 'UPDATE') AS any_upd
         FROM unnest(ARRAY['public.users','public.teams','public.contacts',
                           'public.status_history','public.uploads','public.hr_pitch']) AS t
        ORDER BY t`,
    );
    const only = { sel: true, ins: false, upd: false, del: false, trunc: false, refs: false, trig: false };
    expect(rows).toEqual([
      { t: 'public.contacts', ...only, any_ins: true, any_upd: true },
      { t: 'public.hr_pitch', ...only, del: true, any_ins: true, any_upd: true },
      { t: 'public.status_history', ...only, any_ins: false, any_upd: false },
      { t: 'public.teams', ...only, any_ins: true, any_upd: true },
      { t: 'public.uploads', ...only, any_ins: true, any_upd: false },
      { t: 'public.users', ...only, any_ins: true, any_upd: true },
    ]);
  });

  // The database policy admitted EDs and admins (0004); 0011 wrapped the helper in a scalar
  // sub-select (an InitPlan, evaluated once per statement). Migration 0012 (M-1, approved
  // 2026-12-14) makes it Admin-only, matching the backend (authz/policy.ts: pitch.write).
  it('limits hr_pitch DELETE with a single policy: EDs and admins before 0012, admins only from it (catalog check only)', async () => {
    const { rows } = await app.db.query<{ policyname: string; permissive: string; roles: string; qual: string }>(
      `SELECT policyname, permissive, roles::text AS roles, qual
         FROM pg_policies WHERE schemaname = 'public' AND tablename = 'hr_pitch' AND cmd IN ('DELETE', 'ALL')`,
    );
    const verified = await hasVerifiedIdentity(app.db);
    const role = verified ? '( SELECT current_app_user_role() AS current_app_user_role)' : 'current_app_user_role()';
    const adminOnly = verified && rows[0]?.qual === `(${role} = 'admin'::user_role)`;
    expect(rows).toEqual([
      {
        policyname: 'hr_pitch_delete_policy',
        permissive: 'PERMISSIVE',
        roles: '{hrdb_app}',
        qual: adminOnly ? `(${role} = 'admin'::user_role)` : `(${role} = ANY (ARRAY['ed'::user_role, 'admin'::user_role]))`,
      },
    ]);
    // 0012 is either wholly applied or not at all; the level test in authz.test.ts pins which.
    const expected = process.env.HRDB_EXPECTED_MIGRATION;
    if (expected === '0012' || expected === '0013') expect(adminOnly).toBe(true);
    else if (expected !== undefined && expected !== '') expect(adminOnly).toBe(false);
  });

  it('sees no rows without an identity (RLS is in force)', async () => {
    const { rows } = await app.db.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM public.users) + (SELECT count(*) FROM public.contacts) AS n`,
    );
    expect(Number(rows[0]?.n)).toBe(0);
  });
});

/**
 * Refused DELETE attempts through the real transaction helper. Each attempt runs in its own
 * transaction that is always rolled back (the callback throws), so nothing can change even if a
 * check were to fail. The identity is a random id that is no active user, i.e. it has no role.
 * Member / ED / admin behaviour against real rows is covered by the database write matrix
 * (tests/db/lib/write_matrix.sql HP5, HP6), which needs fixtures and so cannot run from here.
 */
describe('unauthorised DELETE attempts as hrdb_app (always rolled back)', () => {
  class RolledBack extends Error {
    constructor(readonly rowCount: number | null) {
      super('rolled back by test');
    }
  }

  async function attemptDelete(sql: string): Promise<{ rows: number | null } | { sqlstate: string }> {
    try {
      await withUserTransaction(app.db, newUserId(), async (tx) => {
        const r = await tx.query(sql, []);
        throw new RolledBack(r.rowCount);
      });
      throw new Error('transaction was not rolled back');
    } catch (err) {
      if (err instanceof RolledBack) return { rows: err.rowCount };
      const code = (err as { code?: unknown }).code;
      if (typeof code === 'string') return { sqlstate: code };
      throw err;
    }
  }

  it('an identity without the ED or admin role deletes no hr_pitch row', async () => {
    expect(await attemptDelete('DELETE FROM public.hr_pitch')).toEqual({ rows: 0 });
  });

  it.each(['users', 'teams', 'contacts', 'status_history', 'uploads'])(
    'DELETE on %s is refused with permission denied (42501)',
    async (table) => {
      expect(await attemptDelete(`DELETE FROM public.${table}`)).toEqual({ sqlstate: '42501' });
    },
  );
});

describe('GET /health/ready against hrdb27', () => {
  it('reports ready with the database up', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({ status: 'ready', checks: { database: { status: 'up', latencyMs: expect.any(Number) } } });
    expect(body.checks.database.latencyMs).toBeLessThan(5_000);
  });

  it('stays within the pool limit under 25 concurrent readiness checks', async () => {
    const results = await Promise.all(Array.from({ length: 25 }, () => app.inject({ method: 'GET', url: '/health/ready' })));
    expect(results.map((r) => r.statusCode)).toEqual(Array(25).fill(200));
    expect(app.db.totalCount).toBeLessThanOrEqual(config.db.poolMax);
    expect(app.db.waitingCount).toBe(0);
  });

  it('reports 503 unreachable when the database port is wrong', async () => {
    const bad = integrationConfig({
      DATABASE_URL: 'postgresql://hrdb_app@127.0.0.1:5499/hrdb27',
      // From 0011 the run may set LOGIN_DATABASE_URL, which must name the same server.
      ...(process.env.LOGIN_DATABASE_URL ? { LOGIN_DATABASE_URL: 'postgresql://hrdb_login@127.0.0.1:5499/hrdb27' } : {}),
      DB_CONNECTION_TIMEOUT_MS: '1500',
    });
    const badApp = await buildApp({ config: bad });
    try {
      const res = await badApp.inject({ method: 'GET', url: '/health/ready' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: 'not_ready', checks: { database: { status: 'down', reason: 'unreachable' } } });
      expect((await badApp.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    } finally {
      await badApp.close();
    }
  });
});

describe('graceful shutdown', () => {
  it('finishes an in-flight request, refuses new ones, and closes every pooled connection', async () => {
    const local = await buildApp({ config });
    const address = await local.listen({ host: '127.0.0.1', port: 0 });

    // Check out every pooled connection (recording server process ids), so the next readiness
    // request is provably in flight: inside its handler, waiting for a connection.
    const clients = await Promise.all(Array.from({ length: config.db.poolMax }, () => local.db.connect()));
    const pids: number[] = [];
    for (const c of clients) {
      const { rows } = await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pids.push(rows[0]!.pid);
    }

    const inFlight = fetch(`${address}/health/ready`);
    for (let i = 0; i < 100 && local.db.waitingCount === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(local.db.waitingCount).toBe(1);

    const closing = local.close();
    await new Promise((r) => setTimeout(r, 100));
    // Shutdown has begun, but the pool must stay open while a request is still running.
    expect(local.db.ended).toBe(false);
    await expect(fetch(`${address}/health`)).rejects.toThrow(); // new connections refused

    for (const c of clients) c.release();
    const response = await inFlight;
    expect(response.status).toBe(200); // the in-flight request completed normally
    expect(response.headers.get('connection')).toBe('close'); // and its socket is told to close
    await closing;

    expect(local.db.ended).toBe(true);
    expect(local.db.totalCount).toBe(0);

    // From a separate connection: those server processes are gone.
    const probe = new pg.Client({
      host: config.db.host,
      port: config.db.port,
      database: config.db.database,
      user: config.db.user,
      password: createPasswordResolver(config.db),
    });
    await probe.connect();
    try {
      let remaining = pids.length;
      for (let i = 0; i < 20 && remaining > 0; i += 1) {
        const { rows } = await probe.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ANY($1::int[])',
          [pids],
        );
        remaining = rows[0]!.n;
        if (remaining > 0) await new Promise((r) => setTimeout(r, 100));
      }
      expect(remaining).toBe(0);
    } finally {
      await probe.end();
    }
  });

  it('createPool never sends a password from config (it has none)', () => {
    const pool = createPool(config.db, app.log);
    try {
      expect(typeof (pool.options as { password?: unknown }).password).toBe('function');
      expect(JSON.stringify(config)).not.toMatch(/password/i);
    } finally {
      void pool.end();
    }
  });
});
