import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPasswordResolver, PasswordFileError } from '../../src/db/passwordFile.js';

// A throwaway password file with a fake value; the real pgpass.conf is never read here.
const FAKE = 'unit-test-fake-password';
const target = { host: 'localhost', port: 5433, database: 'hrdb27', user: 'hrdb_app' };

let dir: string;
let previous: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'hrdb-pgpass-'));
  const file = join(dir, 'pgpass.conf');
  writeFileSync(
    file,
    ['# comment', 'localhost:5433:hrdb27:postgres:admin-fake', `localhost:5433:hrdb27:hrdb_app:${FAKE}`, ''].join('\n'),
    { mode: 0o600 },
  );
  previous = process.env.PGPASSFILE;
  process.env.PGPASSFILE = file;
});

afterAll(() => {
  if (previous === undefined) delete process.env.PGPASSFILE;
  else process.env.PGPASSFILE = previous;
  rmSync(dir, { recursive: true, force: true });
});

describe('createPasswordResolver', () => {
  it('returns the entry for the exact host, port, database and role', async () => {
    await expect(createPasswordResolver(target)()).resolves.toBe(FAKE);
  });

  it('does not fall back to another role', async () => {
    await expect(createPasswordResolver({ ...target, user: 'someone_else' })()).rejects.toBeInstanceOf(PasswordFileError);
  });

  it('does not match a different port', async () => {
    await expect(createPasswordResolver({ ...target, port: 5432 })()).rejects.toBeInstanceOf(PasswordFileError);
  });

  it('error message names the entry but never contains a password', async () => {
    const err = await createPasswordResolver({ ...target, database: 'other' })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PasswordFileError);
    expect(String((err as Error).message)).toContain('hrdb_app');
    expect(String((err as Error).message)).not.toContain(FAKE);
    expect(String((err as Error).message)).not.toContain('admin-fake');
  });
});
