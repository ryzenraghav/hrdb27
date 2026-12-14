/**
 * withUserTransaction against the real hrdb27 database as hrdb_app.
 *
 * No table data is read or written (all tables are empty and stay empty). The tests observe only
 * session state: current_setting('app.user_id'), the database's own current_app_user_id(),
 * pg_backend_pid(), pg_stat_activity and pg_locks (from a separate probe connection), and a
 * transaction-scoped advisory lock that PostgreSQL releases at COMMIT or ROLLBACK.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { AppConfig } from '../../src/config/env.js';
import { createPasswordResolver } from '../../src/db/passwordFile.js';
import { createPool, type DbPool } from '../../src/db/pool.js';
import {
  ForbiddenStatementError,
  IdentityLeakError,
  TransactionClosedError,
  withUserTransaction,
  type TxClient,
} from '../../src/db/transaction.js';
import { integrationConfig } from '../helpers/config.js';
import { newUserId, silentLog } from '../helpers/ids.js';
import { expectedHelperIdentity, hasVerifiedIdentity } from '../helpers/migration.js';

let config: AppConfig;
let probe: pg.Client;
/** Migration 0011 applied: a hand-set app.user_id is no identity (see test/helpers/migration.ts). */
let verified = false;
const pools: DbPool[] = [];

function poolOf(max: number): DbPool {
  const pool = createPool({ ...config.db, poolMax: max }, silentLog);
  pools.push(pool);
  return pool;
}

interface IdentityRow {
  setting: string | null;
  helper: string | null;
  pid: number;
}

const IDENTITY_SQL = `
  SELECT current_setting('app.user_id', true) AS setting,
         public.current_app_user_id()::text   AS helper,
         pg_backend_pid()                     AS pid`;

async function identityIn(tx: TxClient): Promise<{ setting: string | null; helper: string | null; pid: number }> {
  const { rows } = await tx.query<IdentityRow>(IDENTITY_SQL, []);
  const r = rows[0]!;
  return { setting: r.setting, helper: r.helper, pid: r.pid };
}

/** Identity on a pooled connection outside any user transaction (plain pool query). */
async function identityOutside(pool: DbPool): Promise<{ setting: string; helper: string | null; pid: number }> {
  const { rows } = await pool.query<{ setting: string | null; helper: string | null; pid: number }>(
    `SELECT current_setting('app.user_id', true) AS setting, public.current_app_user_id()::text AS helper,
            pg_backend_pid() AS pid`,
  );
  const r = rows[0]!;
  return { setting: r.setting ?? '', helper: r.helper, pid: r.pid };
}

async function backendState(pid: number): Promise<string | null> {
  const { rows } = await probe.query<{ state: string | null }>('SELECT state FROM pg_stat_activity WHERE pid = $1', [pid]);
  return rows[0]?.state ?? null;
}

async function advisoryLocksHeldBy(pid: number): Promise<number> {
  const { rows } = await probe.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = $1",
    [pid],
  );
  return rows[0]!.n;
}

beforeAll(async () => {
  config = integrationConfig();
  probe = new pg.Client({
    host: config.db.host,
    port: config.db.port,
    database: config.db.database,
    user: config.db.user,
    password: createPasswordResolver(config.db),
    application_name: 'hrdb-backend-test-probe',
  });
  await probe.connect();
  verified = await hasVerifiedIdentity(probe);
});

afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.end()));
});

afterAll(async () => {
  await probe?.end();
});

describe('identity inside the transaction', () => {
  it('is the authenticated user as the raw setting; through current_app_user_id() only before 0011 (from 0011 a hand-set identity is none)', async () => {
    const pool = poolOf(1);
    const user = newUserId();
    const seen = await withUserTransaction(pool, user, (tx) => identityIn(tx));
    expect(seen.setting).toBe(user);
    // Before 0011 the setting is the identity. From 0011 it is not: without hrdb_auth.begin_request
    // the database gives this transaction NO identity, so RLS denies and audited writes fail closed.
    expect(seen.helper).toBe(expectedHelperIdentity(verified, user));
  });

  it('every query in the callback runs on the same connection, inside the same transaction', async () => {
    const pool = poolOf(3);
    const user = newUserId();
    const rows = await withUserTransaction(pool, user, async (tx) => {
      const out: { pid: number; xid: string; uid: string }[] = [];
      for (let i = 0; i < 5; i += 1) {
        const { rows: r } = await tx.query<{ pid: number; xid: string; uid: string }>(
          // txid_current() assigns an id to the transaction; it is the same for every statement in it.
          "SELECT pg_backend_pid() AS pid, txid_current()::text AS xid, current_setting('app.user_id') AS uid",
          [],
        );
        out.push(r[0]!);
      }
      return out;
    });
    expect(new Set(rows.map((r) => r.pid)).size).toBe(1);
    expect(new Set(rows.map((r) => r.xid)).size).toBe(1);
    expect(rows.every((r) => r.uid === user)).toBe(true);
  });

  it('read-only transactions are really read-only', async () => {
    const pool = poolOf(1);
    const ro = await withUserTransaction(
      pool,
      newUserId(),
      async (tx) => (await tx.query<{ ro: string }>("SELECT current_setting('transaction_read_only') AS ro", [])).rows[0]!.ro,
      { readOnly: true },
    );
    expect(ro).toBe('on');
  });

  it('an identity with no matching user sees no rows (RLS applies)', async () => {
    const pool = poolOf(1);
    const n = await withUserTransaction(pool, newUserId(), async (tx) => {
      const { rows } = await tx.query<{ n: number }>(
        `SELECT ((SELECT count(*) FROM public.users) + (SELECT count(*) FROM public.contacts)
               + (SELECT count(*) FROM public.uploads))::int AS n`,
        [],
      );
      return rows[0]!.n;
    });
    expect(n).toBe(0);
  });
});

describe('after the transaction', () => {
  it('the identity is empty and current_app_user_id() is NULL after COMMIT, on the same connection', async () => {
    const pool = poolOf(1);
    const inside = await withUserTransaction(pool, newUserId(), (tx) => identityIn(tx));
    const after = await identityOutside(pool);
    expect(after.pid).toBe(inside.pid); // same pooled connection
    expect(after.setting).toBe('');
    expect(after.helper).toBeNull();
    expect(await backendState(inside.pid)).toBe('idle');
  });

  it('a failing query rolls the transaction back, releases its locks, clears the identity and keeps the error', async () => {
    const pool = poolOf(1);
    const user = newUserId();
    let pid = 0;
    const err = await withUserTransaction(pool, user, async (tx) => {
      pid = (await identityIn(tx)).pid;
      await tx.query('SELECT pg_advisory_xact_lock($1)', [424242]);
      expect(await advisoryLocksHeldBy(pid)).toBe(1); // held while the transaction is open
      await tx.query('SELECT 1 / 0', []);
    }).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('22012'); // division_by_zero, unchanged
    expect(await backendState(pid)).toBe('idle'); // not "idle in transaction (aborted)"
    expect(await advisoryLocksHeldBy(pid)).toBe(0); // released by ROLLBACK
    const after = await identityOutside(pool);
    expect(after.pid).toBe(pid); // the connection was healthy and reused
    expect(after.setting).toBe('');
    expect(after.helper).toBeNull();
  });

  it('an error thrown by application code also rolls back', async () => {
    const pool = poolOf(1);
    let pid = 0;
    await expect(
      withUserTransaction(pool, newUserId(), async (tx) => {
        pid = (await identityIn(tx)).pid;
        await tx.query('SELECT pg_advisory_xact_lock($1)', [424243]);
        throw new Error('business rule failed');
      }),
    ).rejects.toThrow('business rule failed');
    expect(await backendState(pid)).toBe('idle');
    expect(await advisoryLocksHeldBy(pid)).toBe(0);
    expect((await identityOutside(pool)).setting).toBe('');
  });

  it('a query from an escaped TxClient is refused after the transaction ends', async () => {
    const pool = poolOf(1);
    let escaped: TxClient | undefined;
    await withUserTransaction(pool, newUserId(), async (tx) => {
      escaped = tx;
    });
    await expect(escaped!.query('SELECT 1', [])).rejects.toBeInstanceOf(TransactionClosedError);
  });
});

describe('pooled connections never carry an identity to the next user', () => {
  it('one connection serving users A, B, C in turn: each sees only itself, none afterwards', async () => {
    const pool = poolOf(1);
    const users = [newUserId(), newUserId(), newUserId()];
    const pids = new Set<number>();
    for (const user of users) {
      expect((await identityOutside(pool)).setting).toBe('');
      const seen = await withUserTransaction(pool, user, (tx) => identityIn(tx));
      expect(seen.setting).toBe(user);
      expect(seen.helper).toBe(expectedHelperIdentity(verified, user));
      pids.add(seen.pid);
    }
    expect(pids.size).toBe(1); // the same physical connection was reused for all three
    expect((await identityOutside(pool)).setting).toBe('');
  });

  it('a connection contaminated with a session-level identity is detected, refused and destroyed', async () => {
    const pool = poolOf(1);
    const intruder = newUserId();
    // Simulate a bug elsewhere: set a SESSION-level identity on a pooled connection directly.
    const raw = await pool.connect();
    const { rows } = await raw.query<{ pid: number }>("SELECT pg_backend_pid() AS pid, set_config('app.user_id', $1, false)", [intruder]);
    const dirtyPid = rows[0]!.pid;
    raw.release();

    const victim = newUserId();
    const ran: string[] = [];
    await expect(
      withUserTransaction(pool, victim, async () => {
        ran.push('callback');
      }),
    ).rejects.toBeInstanceOf(IdentityLeakError);
    expect(ran).toEqual([]); // the callback never ran on the contaminated connection
    expect(pool.totalCount).toBe(0); // destroyed, not returned to the pool

    // The server process for that connection is gone.
    for (let i = 0; i < 20 && (await backendState(dirtyPid)) !== null; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(await backendState(dirtyPid)).toBeNull();

    // The next transaction gets a fresh, clean connection.
    const seen = await withUserTransaction(pool, victim, (tx) => identityIn(tx));
    expect(seen.pid).not.toBe(dirtyPid);
    expect(seen.setting).toBe(victim);
  });

  it('60 concurrent transactions on 3 connections: every transaction sees only its own user throughout', async () => {
    const pool = poolOf(3);
    const users = Array.from({ length: 60 }, () => newUserId());
    const results = await Promise.all(
      users.map((user, i) =>
        withUserTransaction(pool, user, async (tx) => {
          const first = await identityIn(tx);
          // Yield inside the transaction so other transactions interleave on other connections.
          await tx.query('SELECT pg_sleep($1)', [(i % 7) / 1000]);
          await new Promise((r) => setTimeout(r, i % 5));
          const second = await identityIn(tx);
          return { user, first, second };
        }),
      ),
    );
    for (const r of results) {
      expect(r.first.setting).toBe(r.user);
      expect(r.second.setting).toBe(r.user);
      expect(r.second.helper).toBe(expectedHelperIdentity(verified, r.user));
      expect(r.first.helper).toBe(expectedHelperIdentity(verified, r.user));
      expect(r.second.pid).toBe(r.first.pid);
    }
    const byPid = new Map<number, Set<string>>();
    for (const r of results) byPid.set(r.first.pid, (byPid.get(r.first.pid) ?? new Set()).add(r.user));
    expect(byPid.size).toBeLessThanOrEqual(3);
    // Each physical connection served many different users, one after another.
    for (const usersOnConnection of byPid.values()) expect(usersOnConnection.size).toBeGreaterThan(1);

    // Finally, every connection in the pool is clean.
    const held = await Promise.all(Array.from({ length: pool.totalCount }, () => pool.connect()));
    try {
      for (const c of held) {
        const { rows } = await c.query<{ s: string | null }>("SELECT current_setting('app.user_id', true) AS s");
        expect(rows[0]!.s ?? '').toBe('');
      }
    } finally {
      for (const c of held) c.release();
    }
  });

  it('a failed transaction does not leave its identity for the next user on that connection', async () => {
    const pool = poolOf(1);
    const a = newUserId();
    const b = newUserId();
    await withUserTransaction(pool, a, async (tx) => tx.query('SELECT 1 / 0', [])).catch(() => undefined);
    const seen = await withUserTransaction(pool, b, (tx) => identityIn(tx));
    expect(seen.setting).toBe(b);
  });
});

describe('statement guard on the real server', () => {
  it('refuses transaction control and identity changes', async () => {
    const pool = poolOf(1);
    for (const sql of ['COMMIT', 'ROLLBACK', "SET app.user_id = 'x'", 'RESET app.user_id', "SELECT set_config('app.user_id', '', false)"]) {
      await expect(withUserTransaction(pool, newUserId(), async (tx) => tx.query(sql, []))).rejects.toBeInstanceOf(
        ForbiddenStatementError,
      );
    }
    expect((await identityOutside(pool)).setting).toBe('');
  });

  it('cannot smuggle a second statement into one query (extended protocol)', async () => {
    const pool = poolOf(1);
    const err = await withUserTransaction(pool, newUserId(), async (tx) => tx.query('SELECT 1; SELECT 2', [])).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('42601'); // cannot insert multiple commands into a prepared statement
  });

  it('a malformed id is rejected before any connection is used', async () => {
    const pool = poolOf(1);
    await expect(withUserTransaction(pool, 'not-a-uuid' as never, async () => 1)).rejects.toThrow('not a valid UUID');
    expect(pool.totalCount).toBe(0);
  });
});
