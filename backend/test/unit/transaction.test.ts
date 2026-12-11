import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { InvalidUserIdError, toTrustedUserId } from '../../src/auth/identity.js';
import type { DbPool } from '../../src/db/pool.js';
import {
  ForbiddenStatementError,
  IdentityLeakError,
  leadingKeyword,
  SET_IDENTITY_SQL,
  TransactionClosedError,
  withUserTransaction,
} from '../../src/db/transaction.js';

const USER = toTrustedUserId('aaaaaaaa-0000-4000-8000-000000000012');

interface Call {
  text: string;
  values?: unknown[];
  extended?: boolean;
}

/** A recording stand-in for a pooled pg client. */
function fakeClient(opts: { previous?: string; failOn?: RegExp; rollbackFails?: boolean } = {}) {
  const calls: Call[] = [];
  const emitter = new EventEmitter();
  const client = {
    calls,
    release: vi.fn(),
    on: (ev: string, fn: (...a: unknown[]) => void) => emitter.on(ev, fn),
    removeListener: (ev: string, fn: (...a: unknown[]) => void) => emitter.removeListener(ev, fn),
    listenerCount: (ev: string) => emitter.listenerCount(ev),
    emit: (ev: string, ...a: unknown[]) => emitter.emit(ev, ...a),
    query: vi.fn(async (q: string | { text: string; values?: unknown[]; queryMode?: string }, values?: unknown[]) => {
      const call: Call =
        typeof q === 'string' ? { text: q, ...(values ? { values } : {}) } : { text: q.text, values: q.values ?? [], extended: q.queryMode === 'extended' };
      calls.push(call);
      if (call.text === 'ROLLBACK' && opts.rollbackFails) throw new Error('connection lost');
      if (opts.failOn?.test(call.text)) throw Object.assign(new Error('division by zero'), { code: '22012' });
      if (call.text === SET_IDENTITY_SQL) {
        return { rows: [{ previous_identity: opts.previous ?? '', identity: String(call.values?.[0]) }] };
      }
      return { rows: [{ ok: 1 }] };
    }),
  };
  const pool = { connect: vi.fn(async () => client) } as unknown as DbPool & { connect: ReturnType<typeof vi.fn> };
  const texts = () => calls.map((c) => c.text.trim().split(/\s+/).slice(0, 2).join(' '));
  return { client, pool, calls, texts };
}

describe('withUserTransaction (sequence)', () => {
  it('BEGIN, sets the identity as a parameter, runs fn, COMMIT, releases', async () => {
    const f = fakeClient();
    const result = await withUserTransaction(f.pool, USER, async (tx) => {
      await tx.query('SELECT $1::int AS n', [1]);
      return 'done';
    });
    expect(result).toBe('done');
    expect(f.calls[0]).toEqual({ text: 'BEGIN' });
    expect(f.calls[1]).toEqual({ text: SET_IDENTITY_SQL, values: [USER] });
    expect(f.calls[2]).toEqual({ text: 'SELECT $1::int AS n', values: [1], extended: true });
    expect(f.calls[3]).toEqual({ text: 'COMMIT' });
    expect(f.calls).toHaveLength(4);
    expect(f.client.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('the identity SQL is transaction-local and takes the id only as a parameter', () => {
    expect(SET_IDENTITY_SQL).toMatch(/set_config\('app\.user_id', \$1, true\)/);
    expect(SET_IDENTITY_SQL).not.toContain(USER);
  });

  it('uses BEGIN READ ONLY when asked', async () => {
    const f = fakeClient();
    await withUserTransaction(f.pool, USER, async () => undefined, { readOnly: true });
    expect(f.calls[0]).toEqual({ text: 'BEGIN READ ONLY' });
  });

  it('rolls back, rethrows the original error, and returns the connection when a query fails', async () => {
    const f = fakeClient({ failOn: /1\/0/ });
    const err = await withUserTransaction(f.pool, USER, async (tx) => tx.query('SELECT 1/0', [])).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('22012');
    expect(f.texts()).toEqual(['BEGIN', 'SELECT b.previous', 'SELECT 1/0', 'ROLLBACK']);
    expect(f.client.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('rolls back when fn throws without any query failing', async () => {
    const f = fakeClient();
    await expect(
      withUserTransaction(f.pool, USER, async () => {
        throw new Error('business rule failed');
      }),
    ).rejects.toThrow('business rule failed');
    expect(f.texts()).toEqual(['BEGIN', 'SELECT b.previous', 'ROLLBACK']);
    expect(f.client.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('rolls back when COMMIT itself fails', async () => {
    const f = fakeClient({ failOn: /^COMMIT$/ });
    await expect(withUserTransaction(f.pool, USER, async () => 1)).rejects.toThrow('division by zero');
    expect(f.texts()).toEqual(['BEGIN', 'SELECT b.previous', 'COMMIT', 'ROLLBACK']);
  });

  it('destroys the connection when ROLLBACK fails, and still rethrows the original error', async () => {
    const f = fakeClient({ failOn: /1\/0/, rollbackFails: true });
    await expect(withUserTransaction(f.pool, USER, async (tx) => tx.query('SELECT 1/0', []))).rejects.toThrow('division by zero');
    expect(f.client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('refuses and destroys a connection that arrives carrying an identity', async () => {
    const f = fakeClient({ previous: 'bbbbbbbb-0000-4000-8000-000000000099' });
    const fn = vi.fn(async () => 'should not run');
    await expect(withUserTransaction(f.pool, USER, fn)).rejects.toBeInstanceOf(IdentityLeakError);
    expect(fn).not.toHaveBeenCalled();
    expect(f.texts()).toEqual(['BEGIN', 'SELECT b.previous', 'ROLLBACK']);
    expect(f.client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('validates the id before connecting', async () => {
    const f = fakeClient();
    for (const bad of ['not-a-uuid', '', "x'); RESET ALL; --", '00000000-0000-0000-0000-000000000000']) {
      await expect(withUserTransaction(f.pool, bad as never, async () => 1)).rejects.toBeInstanceOf(InvalidUserIdError);
    }
    expect(f.pool.connect).not.toHaveBeenCalled();
  });

  it('holds an error listener only while the connection is checked out, and discards it on error', async () => {
    const f = fakeClient();
    await withUserTransaction(f.pool, USER, async () => {
      expect(f.client.listenerCount('error')).toBe(1);
      f.client.emit('error', new Error('server closed the connection'));
    });
    expect(f.client.listenerCount('error')).toBe(0);
    expect(f.client.release).toHaveBeenCalledExactlyOnceWith(true);
  });
});

describe('TxClient', () => {
  it('stops working once the transaction has ended', async () => {
    const f = fakeClient();
    let escaped: { query: (t: string, v: unknown[]) => Promise<unknown> } | undefined;
    await withUserTransaction(f.pool, USER, async (tx) => {
      escaped = tx;
    });
    const before = f.calls.length;
    await expect(escaped!.query('SELECT 1', [])).rejects.toBeInstanceOf(TransactionClosedError);
    expect(f.calls.length).toBe(before);
  });

  it.each([
    'BEGIN',
    'commit',
    '  ROLLBACK',
    'END',
    'ABORT',
    'SAVEPOINT s1',
    'RELEASE SAVEPOINT s1',
    'START TRANSACTION',
    "SET app.user_id = 'x'",
    'SET LOCAL ROLE postgres',
    'set role postgres',
    'RESET app.user_id',
    'RESET ALL',
    'DISCARD ALL',
    'PREPARE TRANSACTION \'x\'',
    'DO $$ BEGIN END $$',
    'CALL p()',
    'COPY users TO STDOUT',
    '/* comment */ COMMIT',
    '-- comment\nROLLBACK',
    '(COMMIT)',
    "SELECT set_config('app.user_id', $1, false)",
    "select SET_CONFIG ('app.user_id', '', true)",
  ])('refuses %j', async (sql) => {
    const f = fakeClient();
    await expect(withUserTransaction(f.pool, USER, async (tx) => tx.query(sql, []))).rejects.toBeInstanceOf(ForbiddenStatementError);
    // Nothing from the callback reached the connection (callback queries are the extended-mode ones);
    // only the helper's own BEGIN, identity statement and ROLLBACK did.
    expect(f.calls.filter((c) => c.extended)).toEqual([]);
    expect(f.texts()).toEqual(['BEGIN', 'SELECT b.previous', 'ROLLBACK']);
  });

  it.each(['SELECT 1', 'WITH x AS (SELECT 1) SELECT * FROM x', 'INSERT INTO t VALUES ($1)', "SELECT current_setting('app.user_id', true)", 'select offset_value from t', 'SELECT * FROM settings'])(
    'allows %j',
    async (sql) => {
      const f = fakeClient();
      await withUserTransaction(f.pool, USER, async (tx) => tx.query(sql, []));
      expect(f.calls.map((c) => c.text)).toContain(sql);
    },
  );

  it('finds the leading keyword past comments and parentheses', () => {
    expect(leadingKeyword('  /* a */ -- b\n ( (select 1))')).toBe('select');
    expect(leadingKeyword('')).toBe('');
  });
});
