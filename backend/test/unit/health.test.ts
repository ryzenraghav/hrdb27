import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { DbPool } from '../../src/db/pool.js';
import { unitConfig } from '../helpers/config.js';

/** A stand-in for pg.Pool: no real database is contacted in unit tests. */
function stubPool(behaviour: {
  connect?: () => Promise<unknown>;
  rows?: { roleFacts?: Record<string, unknown>; db?: string };
  queryError?: Error;
}) {
  const release = vi.fn();
  const roleFacts = {
    cur_user: 'hrdb_app',
    sess_user: 'hrdb_app',
    is_superuser: false,
    bypass_rls: false,
    row_security: 'on',
    identity_set: false,
    ...behaviour.rows?.roleFacts,
  };
  const client = {
    query: vi.fn(async (sql: string) => {
      if (behaviour.queryError) throw behaviour.queryError;
      if (sql.includes('current_database()')) return { rows: [{ db: behaviour.rows?.db ?? 'hrdb27' }] };
      return { rows: [roleFacts] };
    }),
    release,
  };
  const pool = {
    connect: vi.fn(behaviour.connect ?? (async () => client)),
    end: vi.fn(async () => undefined),
    on: vi.fn(),
  };
  return { pool, client, release, asPool: pool as unknown as DbPool };
}

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('GET /health', () => {
  it('returns ok without touching the database', async () => {
    const s = stubPool({});
    app = await buildApp({ config: unitConfig(), pool: s.asPool });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', uptimeSeconds: expect.any(Number) });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(s.pool.connect).not.toHaveBeenCalled();
  });
});

describe('GET /health/ready', () => {
  it('is ready when the database answers as the restricted role', async () => {
    const s = stubPool({});
    app = await buildApp({ config: unitConfig(), pool: s.asPool });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready', checks: { database: { status: 'up', latencyMs: expect.any(Number) } } });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(s.release).toHaveBeenCalledWith(false);
  });

  it('is 503 unreachable when no connection can be made, without leaking the error', async () => {
    const leaky = 'password authentication failed for user "hrdb_app" at secret-host:5433';
    const s = stubPool({ connect: async () => Promise.reject(Object.assign(new Error(leaky), { code: '28P01' })) });
    app = await buildApp({ config: unitConfig(), pool: s.asPool });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'not_ready', checks: { database: { status: 'down', reason: 'unreachable' } } });
    expect(res.body).not.toMatch(/password|secret-host|hrdb_app|28P01/);
  });

  it('is 503 unsafe_role when connected as a superuser', async () => {
    const s = stubPool({ rows: { roleFacts: { cur_user: 'postgres', sess_user: 'postgres', is_superuser: true } } });
    app = await buildApp({ config: unitConfig(), pool: s.asPool });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().checks.database).toEqual({ status: 'down', reason: 'unsafe_role' });
    expect(res.body).not.toContain('postgres');
  });

  it('is 503 wrong_database when connected to another database', async () => {
    const s = stubPool({ rows: { db: 'postgres' } });
    app = await buildApp({ config: unitConfig(), pool: s.asPool });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().checks.database).toEqual({ status: 'down', reason: 'wrong_database' });
  });

  it('is 503 query_failed when a query errors, and discards that connection', async () => {
    const s = stubPool({ queryError: new Error('canceling statement due to statement timeout') });
    app = await buildApp({ config: unitConfig(), pool: s.asPool });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().checks.database).toEqual({ status: 'down', reason: 'query_failed' });
    expect(res.body).not.toContain('timeout');
    expect(s.release).toHaveBeenCalledWith(true);
  });
});

describe('app plumbing', () => {
  it('returns the standard error shape for unknown routes', async () => {
    app = await buildApp({ config: unitConfig(), pool: stubPool({}).asPool });
    const res = await app.inject({ method: 'GET', url: '/nope?x=1' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: 'Route GET /nope not found' } });
  });

  it('closes the pool when the app closes', async () => {
    const s = stubPool({});
    const local = await buildApp({ config: unitConfig(), pool: s.asPool });
    await local.close();
    expect(s.pool.end).toHaveBeenCalledTimes(1);
  });

  it('publishes both health routes in the OpenAPI document', async () => {
    app = await buildApp({ config: unitConfig(), pool: stubPool({}).asPool });
    const res = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().paths)).toEqual(expect.arrayContaining(['/health', '/health/ready']));
  });

  it('does not serve API docs when disabled', async () => {
    app = await buildApp({ config: unitConfig({ ENABLE_API_DOCS: 'false' }), pool: stubPool({}).asPool });
    expect((await app.inject({ method: 'GET', url: '/docs/json' })).statusCode).toBe(404);
  });
});
