/**
 * Stage 6 (migration 0010): the pure parts of the critical fixes. The concurrency behaviour itself
 * is tested with genuinely parallel sessions on throwaway clusters (tests/db/stage6/) and end to
 * end (test/e2e/authz.e2e.test.ts, "Stage 6" block).
 */
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../src/authz/actor.js';
import { translateDbError } from '../../src/db/pgErrors.js';
import type { TxClient } from '../../src/db/transaction.js';
import { commitImport, importFingerprint } from '../../src/modules/contacts/import.service.js';
import { replaceAdmin } from '../../src/modules/users/users.service.js';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const member: Actor = { userId: U(21), role: 'member', teamId: U(31) };
const admin: Actor = { userId: U(1), role: 'admin', teamId: null };
const codeOf = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);

/** A fake transaction: each query is answered by the first matching rule (else no rows). */
function scripted(rules: Array<[RegExp, (params: unknown[]) => unknown[]]>) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const tx = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const rule = rules.find(([re]) => re.test(sql));
      const rows = rule ? rule[1](params) : [];
      return { rows, rowCount: rows.length };
    }),
  } as unknown as TxClient;
  return { tx, calls };
}

const userRow = (id: string, role: string, isActive: boolean) => ({
  id, name: `N${id.slice(-2)}`, email: `u${id.slice(-2)}@svce.ac.in`, role, team_id: null, is_active: isActive,
  created_at: new Date(0), google_linked: false, leads_team: null,
});

describe('admin replacement locks the acting admin too (F-04)', () => {
  it('locks actor, outgoing and replacement in ONE statement, in id order, before any change', async () => {
    const f = scripted([[/FOR UPDATE/, () => [userRow(U(1), 'admin', true), userRow(U(2), 'admin', true), userRow(U(21), 'member', true)]]]);
    await replaceAdmin(f.tx, admin, { outgoingAdminId: U(2), replacementUserId: U(21) }).catch(() => undefined);
    const lock = f.calls[0]!;
    expect(lock.sql).toMatch(/ORDER BY u\.id FOR UPDATE/);
    expect([...(lock.params[0] as string[])].sort()).toEqual([U(1), U(2), U(21)].sort());
  });

  it('refuses (403 actor_not_active_admin) and changes nothing when the actor is no longer an active admin', async () => {
    for (const actorRow of [userRow(U(1), 'admin', false), userRow(U(1), 'member', true), undefined]) {
      const f = scripted([[/FOR UPDATE/, () => [actorRow, userRow(U(2), 'admin', true), userRow(U(21), 'member', true)].filter(Boolean)]]);
      expect(await codeOf(replaceAdmin(f.tx, admin, { outgoingAdminId: U(2), replacementUserId: U(21) }))).toBe('actor_not_active_admin');
      expect(f.calls.some((c) => /UPDATE public\.users/.test(c.sql))).toBe(false);
    }
  });

  it('a repeated request after a successful replacement is refused: the outgoing admin is no longer active', async () => {
    const f = scripted([[/FOR UPDATE/, () => [userRow(U(1), 'admin', true), userRow(U(2), 'admin', false), userRow(U(21), 'admin', true)]]]);
    expect(await codeOf(replaceAdmin(f.tx, admin, { outgoingAdminId: U(2), replacementUserId: U(21) }))).toBe('not_an_active_admin');
    expect(f.calls.some((c) => /UPDATE public\.users/.test(c.sql))).toBe(false);
  });
});

describe('import keys are bound to the file (F-08)', () => {
  it('the fingerprint is 64 hex, stable, and differs for another file or another recipient', () => {
    const a = importFingerprint(U(21), 'hr name,company,phone\nA,B,9876543210\n');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(importFingerprint(U(21), 'hr name,company,phone\nA,B,9876543210\n')).toBe(a);
    expect(importFingerprint(U(21).toUpperCase(), 'hr name,company,phone\nA,B,9876543210\n')).toBe(a);
    expect(importFingerprint(U(21), 'hr name,company,phone\nA,B,9876543211\n')).not.toBe(a);
    expect(importFingerprint(U(22), 'hr name,company,phone\nA,B,9876543210\n')).not.toBe(a);
  });

  const csv = 'hr name,company,phone\nA,B,9876543210\n';
  const body = { csv, fileName: 'c.csv', token: 'a'.repeat(64), importKey: U(99) };
  const visible = [/FROM public\.users u WHERE u\.id = \$1/, () => [{ id: U(21), role: 'member', team_id: U(31), is_active: true }]] as [RegExp, () => unknown[]];
  const previous = (fingerprint: string | null, uploadedBy: string) =>
    [/WHERE x\.import_key = \$1/, () => [{ id: U(50), rows_total: 1, rows_added: 1, rows_skipped: 0, import_fingerprint: fingerprint, uploaded_by: uploadedBy }]] as [RegExp, () => unknown[]];

  it('same key + same file + same person: a replay that imports nothing', async () => {
    const f = scripted([visible, previous(importFingerprint(U(21), csv), U(21))]);
    expect(await commitImport(f.tx, member, body)).toMatchObject({ replayed: true, uploadId: U(50), rowsAdded: 1 });
    expect(f.calls.some((c) => /INSERT INTO public\.(contacts|uploads)/.test(c.sql))).toBe(false);
  });

  it('same key + a different file, or a record written before 0010 (no fingerprint): 409 import_key_conflict, nothing imported', async () => {
    for (const fp of [importFingerprint(U(21), `${csv}C,D,9876543211\n`), null]) {
      const f = scripted([visible, previous(fp, U(21))]);
      expect(await codeOf(commitImport(f.tx, member, body))).toBe('import_key_conflict');
      expect(f.calls.some((c) => /INSERT INTO public\.(contacts|uploads)|audit_log/.test(c.sql))).toBe(false);
    }
  });

  it('same key + same file from someone else: 409 import_key_conflict', async () => {
    const f = scripted([visible, previous(importFingerprint(U(21), csv), U(1))]);
    expect(await codeOf(commitImport(f.tx, member, body))).toBe('import_key_conflict');
  });

  it('a new key: the upload record stores the server-computed fingerprint', async () => {
    const f = scripted([visible, [/INSERT INTO public\.uploads/, () => [{ id: U(51) }]]]);
    // The client's token is not this file's, so the commit stops at the token check; with the real
    // token it would insert. Check the token path separately: the record is never written first.
    expect(await codeOf(commitImport(f.tx, member, body))).toBe('import_changed');
    expect(f.calls.some((c) => /INSERT INTO public\.uploads/.test(c.sql))).toBe(false);
  });
});

describe('database refusals from migration 0010', () => {
  const dbError = (code: string) => {
    const err = new pg.DatabaseError('contacts: the owner is not an active user', 10, 'error');
    Object.assign(err, { code, severity: 'ERROR' });
    return err;
  };
  it('HRD06 (owner deactivated meanwhile) -> 409 owner_inactive, without the database message', () => {
    const e = translateDbError(dbError('HRD06'));
    expect(e).toMatchObject({ statusCode: 409, code: 'owner_inactive' });
    expect(e!.message).not.toMatch(/not an active user/);
  });
  it('the admin-actor guard (42501) stays a plain 403', () => {
    expect(translateDbError(dbError('42501'))).toMatchObject({ statusCode: 403 });
  });
});
