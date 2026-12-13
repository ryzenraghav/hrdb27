/**
 * Stage 7 (migration 0011): the backend side of verified identity, the lock-timeout response, the
 * shared import rate limit, restore to a new owner, Q-51 and configuration. The database side (forged
 * identities, temp-table shadowing, concurrency of the rate limit) is tested on throwaway clusters
 * (tests/db/stage7/) and end to end (test/e2e/authz.e2e.test.ts, "Stage 7" block).
 */
import { EventEmitter } from 'node:events';
import Fastify from 'fastify';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../src/authz/actor.js';
import { toTrustedUserId } from '../../src/auth/identity.js';
import { ConfigError, loadConfig } from '../../src/config/env.js';
import type { DbPool } from '../../src/db/pool.js';
import {
  BEGIN_REQUEST_SQL,
  IdentityLeakError,
  SessionNotVerifiedError,
  SET_IDENTITY_SQL,
  type TxClient,
  VERIFIED_IDENTITY_PROBE_SQL,
  withUserTransaction,
} from '../../src/db/transaction.js';
import { RateLimitedError, importLimiter, parseImportFile, takeImportAllowance, IMPORT_RATE } from '../../src/modules/contacts/import.service.js';
import { ContactRestoreBody, restoreContact } from '../../src/modules/contacts/lifecycle.service.js';
import { replaceAdmin } from '../../src/modules/users/users.service.js';
import { registerErrorHandling } from '../../src/plugins/errors.js';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER = toTrustedUserId(U(12));
const HASH = Buffer.alloc(32, 7);
const admin: Actor = { userId: U(1), role: 'admin', teamId: null };
const codeOf = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);

/** A pooled client that answers the probe, BEGIN_REQUEST_SQL and SET_IDENTITY_SQL as told. */
function fakePool(opts: { verified: boolean; identity?: string | null; previous?: string }) {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const emitter = new EventEmitter();
  const client = {
    release: vi.fn(),
    on: (ev: string, fn: (...a: unknown[]) => void) => emitter.on(ev, fn),
    removeListener: (ev: string, fn: (...a: unknown[]) => void) => emitter.removeListener(ev, fn),
    query: vi.fn(async (q: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      const text = typeof q === 'string' ? q : q.text;
      const vals = typeof q === 'string' ? values : q.values;
      calls.push({ text, ...(vals ? { values: vals } : {}) });
      if (text === VERIFIED_IDENTITY_PROBE_SQL) return { rows: [{ verified: opts.verified }] };
      if (text === BEGIN_REQUEST_SQL) {
        return { rows: [{ previous_identity: opts.previous ?? '', identity: opts.identity === undefined ? USER : opts.identity }] };
      }
      if (text === SET_IDENTITY_SQL) return { rows: [{ previous_identity: opts.previous ?? '', identity: String(vals?.[0]) }] };
      return { rows: [] };
    }),
  };
  const pool = { connect: vi.fn(async () => client) } as unknown as DbPool;
  return { pool, client, calls, texts: () => calls.map((c) => c.text) };
}

describe('verified identity in withUserTransaction (F-03)', () => {
  it('with a session hash on a 0011 database: probe once, BEGIN, begin_request(hash), never set_config', async () => {
    const f = fakePool({ verified: true });
    await withUserTransaction(f.pool, USER, async () => 'x', { tokenHash: HASH });
    await withUserTransaction(f.pool, USER, async () => 'y', { tokenHash: HASH });
    expect(f.texts()).toEqual([
      VERIFIED_IDENTITY_PROBE_SQL, 'BEGIN', BEGIN_REQUEST_SQL, 'COMMIT',
      'BEGIN', BEGIN_REQUEST_SQL, 'COMMIT',
    ]);
    expect(f.calls.find((c) => c.text === BEGIN_REQUEST_SQL)?.values).toEqual([HASH]);
    expect(f.texts()).not.toContain(SET_IDENTITY_SQL);
    expect(BEGIN_REQUEST_SQL).not.toMatch(/set_config/);
  });

  it('a session the database no longer accepts is 401, nothing runs, the connection is returned', async () => {
    const f = fakePool({ verified: true, identity: null });
    const fn = vi.fn(async () => 'x');
    const err = await withUserTransaction(f.pool, USER, fn, { tokenHash: HASH }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionNotVerifiedError);
    expect((err as { statusCode: number }).statusCode).toBe(401);
    expect(fn).not.toHaveBeenCalled();
    expect(f.texts()).toContain('ROLLBACK');
    expect(f.client.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('a session of ANOTHER user is refused and the connection destroyed', async () => {
    const f = fakePool({ verified: true, identity: U(99) });
    const fn = vi.fn(async () => 'x');
    await expect(withUserTransaction(f.pool, USER, fn, { tokenHash: HASH })).rejects.toThrow(/does not match/);
    expect(fn).not.toHaveBeenCalled();
    expect(f.client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('a connection already carrying an identity is refused and destroyed', async () => {
    const f = fakePool({ verified: true, previous: U(5) });
    await expect(withUserTransaction(f.pool, USER, async () => 'x', { tokenHash: HASH })).rejects.toBeInstanceOf(IdentityLeakError);
    expect(f.client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('before 0011 (probe false) the identity is set as before', async () => {
    const f = fakePool({ verified: false });
    await withUserTransaction(f.pool, USER, async () => 'x', { tokenHash: HASH });
    expect(f.texts()).toEqual([VERIFIED_IDENTITY_PROBE_SQL, 'BEGIN', SET_IDENTITY_SQL, 'COMMIT']);
  });

  it('without a session hash there is no probe and no begin_request (the database then has no identity under 0011)', async () => {
    const f = fakePool({ verified: true });
    await withUserTransaction(f.pool, USER, async () => 'x');
    expect(f.texts()).toEqual(['BEGIN', SET_IDENTITY_SQL, 'COMMIT']);
  });
});

function dbError(code: string, message: string): pg.DatabaseError {
  const err = new pg.DatabaseError(message, message.length, 'error');
  Object.assign(err, { code, severity: 'ERROR' });
  return err;
}

describe('lock timeout and rate limit responses', () => {
  async function respond(err: unknown) {
    const app = Fastify({ logger: false });
    registerErrorHandling(app);
    app.get('/x', async () => {
      throw err;
    });
    const res = await app.inject({ url: '/x' });
    await app.close();
    return res;
  }

  it('55P03 (lock timeout) is 503 database_busy with Retry-After and no database text', async () => {
    const res = await respond(dbError('55P03', 'canceling statement due to lock timeout'));
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('2');
    expect(res.json()).toEqual({
      error: { code: 'database_busy', message: 'The database is busy right now; nothing was changed. Try again in a moment.' },
    });
    expect(res.body).not.toMatch(/canceling|lock timeout|statement/);
  });

  it('an unrelated 500 gets no Retry-After', async () => {
    const res = await respond(dbError('XX000', 'internal'));
    expect(res.statusCode).toBe(500);
    expect(res.headers['retry-after']).toBeUndefined();
  });

  it('the import rate limit is 429 rate_limited with Retry-After', async () => {
    const res = await respond(new RateLimitedError());
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('60');
    expect(res.json().error.code).toBe('rate_limited');
  });
});

describe('shared import rate limit (F-09)', () => {
  function runner(available: boolean, allowed: boolean) {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const tx: TxClient = {
      query: (async (sql: string, params: readonly unknown[]) => {
        calls.push({ sql, params });
        if (/to_regprocedure/.test(sql)) return { rows: [{ available }] };
        return { rows: [{ allowed }] };
      }) as TxClient['query'],
    };
    const spy = vi.fn();
    const run = async <T,>(fn: (t: TxClient) => Promise<T>): Promise<T> => {
      spy();
      return fn(tx);
    };
    return { run, calls, spy };
  }

  it('with 0011: counted by public.take_rate_limit in its own transaction, with the Q-27 limits', async () => {
    const r = runner(true, true);
    await takeImportAllowance(r.run, U(12));
    expect(r.spy).toHaveBeenCalledTimes(1);
    expect(r.calls[1]).toEqual({ sql: 'SELECT public.take_rate_limit($1, $2, $3) AS allowed', params: ['contacts.import', 30, 600] });
    expect(IMPORT_RATE).toEqual({ bucket: 'contacts.import', limit: 30, windowSeconds: 600 });
  });

  it('with 0011: a refusal by the database is 429, whatever the in-process counter says', async () => {
    importLimiter.reset();
    await expect(takeImportAllowance(runner(true, false).run, U(12))).rejects.toBeInstanceOf(RateLimitedError);
  });

  it('before 0011: falls back to the in-process counter', async () => {
    importLimiter.reset();
    const r = runner(false, false);
    for (let i = 0; i < IMPORT_RATE.limit; i += 1) await takeImportAllowance(r.run, U(13));
    await expect(takeImportAllowance(r.run, U(13))).rejects.toBeInstanceOf(RateLimitedError);
    expect(r.calls.some((c) => /take_rate_limit\(\$1/.test(c.sql))).toBe(false);
    importLimiter.reset();
  });
});

/** A fake transaction: each query is answered by the first matching rule (else no rows). */
function scripted(rules: Array<[RegExp, (params: readonly unknown[]) => unknown[]]>) {
  const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  const tx = {
    query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
      calls.push({ sql, params });
      const rule = rules.find(([re]) => re.test(sql));
      const rows = rule ? rule[1](params) : [];
      return { rows, rowCount: rows.length };
    }),
  } as unknown as TxClient;
  return { tx, calls };
}

describe('restore to an active owner (Stage 6 remaining risk)', () => {
  it('the body is optional, and takes only ownerId', () => {
    expect(ContactRestoreBody.safeParse(undefined).success).toBe(true);
    expect(ContactRestoreBody.safeParse(null).success).toBe(true);
    expect(ContactRestoreBody.safeParse({}).success).toBe(true);
    expect(ContactRestoreBody.safeParse({ ownerId: U(21) }).success).toBe(true);
    expect(ContactRestoreBody.safeParse({ ownerId: 'x' }).success).toBe(false);
    expect(ContactRestoreBody.safeParse({ ownerId: U(21), deletedBy: U(1) }).success).toBe(false);
  });

  it('with ownerId: checks the owner, then one call to contact_restore(id, owner)', async () => {
    const f = scripted([[/EXISTS/, () => [{ ok: true }]], [/FROM public\.contacts c/, () => []]]);
    await restoreContact(f.tx, admin, U(500), { ownerId: U(21) }).catch(() => undefined);
    expect(f.calls.map((c) => c.sql)).toContain('SELECT public.contact_restore($1, $2) AS version');
    expect(f.calls.find((c) => /contact_restore/.test(c.sql))?.params).toEqual([U(500), U(21)]);
  });

  it('an owner who cannot own contacts is 422 invalid_owner and nothing is restored', async () => {
    const f = scripted([[/EXISTS/, () => [{ ok: false }]]]);
    expect(await codeOf(restoreContact(f.tx, admin, U(500), { ownerId: U(21) }))).toBe('invalid_owner');
    expect(f.calls.some((c) => /contact_restore/.test(c.sql))).toBe(false);
  });
});

const userRow = (id: string, role: string, isActive: boolean) => ({
  id, name: `N${id.slice(-2)}`, email: `u${id.slice(-2)}@svce.ac.in`, role, team_id: null, is_active: isActive,
  created_at: new Date(0), google_linked: false, leads_team: null,
});

describe('Q-51: a replacement admin owns no contacts', () => {
  it('refuses (409 replacement_owns_contacts) before any change', async () => {
    const f = scripted([
      [/FOR UPDATE/, () => [userRow(U(1), 'admin', true), userRow(U(2), 'admin', true), userRow(U(21), 'member', true)]],
      [/owner_id = \$1\) AS owns/, () => [{ owns: true }]],
    ]);
    expect(await codeOf(replaceAdmin(f.tx, admin, { outgoingAdminId: U(2), replacementUserId: U(21) }))).toBe('replacement_owns_contacts');
    expect(f.calls.some((c) => /^\s*UPDATE/.test(c.sql))).toBe(false);
  });
});

describe('configuration (Stage 7)', () => {
  const base = { NODE_ENV: 'test', DATABASE_URL: 'postgresql://hrdb_app@localhost:5433/hrdb27' };
  const issues = (env: Record<string, string>) => {
    try {
      loadConfig(env);
      return [];
    } catch (e) {
      return (e as ConfigError).issues;
    }
  };

  it('defaults: lock timeout 5 s, no sign-in pool', () => {
    const c = loadConfig(base);
    expect(c.db.lockTimeoutMs).toBe(5000);
    expect(c.db.login).toBeNull();
  });

  it('LOGIN_DATABASE_URL: the login role, same host/port/database, no password', () => {
    expect(loadConfig({ ...base, LOGIN_DATABASE_URL: 'postgresql://hrdb_login@localhost:5433/hrdb27' }).db.login)
      .toEqual({ host: 'localhost', port: 5433, database: 'hrdb27', user: 'hrdb_login' });
    expect(issues({ ...base, LOGIN_DATABASE_URL: 'postgresql://hrdb_app@localhost:5433/hrdb27' }).join()).toMatch(/LOGIN_DATABASE_URL: role/);
    expect(issues({ ...base, LOGIN_DATABASE_URL: 'postgresql://postgres@localhost:5433/hrdb27' }).join()).toMatch(/postgres administrator/);
    expect(issues({ ...base, LOGIN_DATABASE_URL: 'postgresql://hrdb_login:pw@localhost:5433/hrdb27' }).join()).toMatch(/must not contain a password/);
    expect(issues({ ...base, LOGIN_DATABASE_URL: 'postgresql://hrdb_login@localhost:5433/other' }).join()).toMatch(/same host, port and database/);
    expect(issues({ ...base, LOGIN_DATABASE_URL: 'postgresql://hrdb_app@localhost:5433/hrdb27', DB_LOGIN_ROLE: 'hrdb_app' }).join())
      .toMatch(/DB_LOGIN_ROLE: must differ/);
  });

  it('DB_LOCK_TIMEOUT_MS must be below DB_STATEMENT_TIMEOUT_MS', () => {
    expect(issues({ ...base, DB_LOCK_TIMEOUT_MS: '10000' }).join()).toMatch(/DB_LOCK_TIMEOUT_MS/);
    expect(loadConfig({ ...base, DB_LOCK_TIMEOUT_MS: '2000' }).db.lockTimeoutMs).toBe(2000);
  });
});

describe('NUL characters (F-13)', () => {
  it('an import cell with a NUL makes that row invalid, not the whole file a 500', () => {
    const file = parseImportFile('hr_name,company,phone\nA\u0000B,Acme,9876543210\nC,Acme,9876543211\n');
    expect(file.rows[0]).toMatchObject({ status: 'invalid', errors: [{ field: 'hr_name', code: 'invalid_character' }] });
    expect(file.rows[1]!.status).not.toBe('invalid');
  });
});
