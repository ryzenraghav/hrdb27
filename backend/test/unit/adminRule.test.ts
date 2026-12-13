/**
 * Q-18 (approved 2026-12-12): HRDB always has exactly two active admins. The service refuses every
 * single-user change that would change who the admins are, and replaces an admin only through
 * replaceAdmin() in one transaction. No database: a scripted transaction client answers the
 * service's queries. The database's own enforcement (migration 0007) and concurrency are tested on
 * throwaway clusters (tests/db/admin_invariant/) and end to end (test/e2e/authz.e2e.test.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../src/authz/actor.js';
import type { TxClient } from '../../src/db/transaction.js';
import {
  AdminReplacementBody, createUser, replaceAdmin, updateUser, UserCreateBody,
} from '../../src/modules/users/users.service.js';

const A1 = '00000000-0000-4000-8000-000000000001';
const A2 = '00000000-0000-4000-8000-000000000002';
const M1 = '00000000-0000-4000-8000-000000000021';
const TEAM = '00000000-0000-4000-8000-000000000031';
const admin: Actor = { userId: A1, role: 'admin', teamId: null };

function row(id: string, role: string, isActive = true, teamId: string | null = null, leadsTeam: string | null = null) {
  return { id, name: 'X', email: `${id.slice(-2)}@svce.ac.in`, role, team_id: teamId, is_active: isActive,
    google_linked: false, created_at: new Date('2026-12-12T00:00:00Z'), leads_team: leadsTeam };
}

/** Answers SELECT ... FOR UPDATE with `rows`; records every statement. */
function fakeTx(rows: ReturnType<typeof row>[]) {
  const calls: string[] = [];
  const tx = {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      calls.push(sql.replace(/\s+/g, ' ').trim());
      if (/FOR UPDATE/.test(sql)) {
        const ids = Array.isArray(params[0]) ? (params[0] as string[]) : [params[0] as string];
        return { rows: rows.filter((r) => ids.includes(r.id)) };
      }
      if (/AS problems/.test(sql)) return { rows: [{ problems: 0 }] }; // assertEdTeamConsistency
      if (/^\s*(UPDATE|INSERT)/.test(sql)) {
        const target = rows.find((r) => r.id === params[0]) ?? row(String(params[0]), 'member');
        return { rows: [target] };
      }
      return { rows: [] };
    }),
  } as unknown as TxClient;
  return { tx, calls, writes: () => calls.filter((c) => /^(UPDATE|INSERT)/.test(c)) };
}

const codeOf = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);

describe('single user changes cannot change who the admins are', () => {
  it('creating an admin is refused (an admin with a team still gets the C4 error first)', async () => {
    const { tx, writes } = fakeTx([]);
    expect(await codeOf(createUser(tx, admin, UserCreateBody.parse({ name: 'N', email: 'n@svce.ac.in', role: 'admin' }))))
      .toBe('admin_replacement_required');
    expect(await codeOf(createUser(tx, admin, UserCreateBody.parse({ name: 'N', email: 'n@svce.ac.in', role: 'admin', teamId: TEAM }))))
      .toBe('ed_team_inconsistent');
    expect(writes()).toEqual([]);
  });

  it.each([
    ['deactivating the other admin', row(A2, 'admin'), { isActive: false }],
    ['demoting the other admin', row(A2, 'admin'), { role: 'member', teamId: TEAM }],
    ['promoting a member', row(M1, 'member', true, TEAM), { role: 'admin', teamId: null }],
    ['reactivating a former admin', row(A2, 'admin', false), { isActive: true }],
  ] as const)('%s is refused with admin_replacement_required, before any write', async (_l, before, patch) => {
    const { tx, writes } = fakeTx([before]);
    expect(await codeOf(updateUser(tx, admin, before.id, patch))).toBe('admin_replacement_required');
    expect(writes()).toEqual([]);
  });

  it('an admin changing their own role or status is still cannot_demote_self (403)', async () => {
    const { tx } = fakeTx([row(A1, 'admin')]);
    expect(await codeOf(updateUser(tx, admin, A1, { isActive: false }))).toBe('cannot_demote_self');
    expect(await codeOf(updateUser(tx, admin, A1, { role: 'member' }))).toBe('cannot_demote_self');
  });

  it('renaming an admin, or changing a former admin who stays inactive, is allowed', async () => {
    expect(await codeOf(updateUser(fakeTx([row(A2, 'admin')]).tx, admin, A2, { name: 'Renamed' }))).toBe('ok');
    expect(await codeOf(updateUser(fakeTx([row(A2, 'admin')]).tx, admin, A2, { isActive: true }))).toBe('ok');
    expect(await codeOf(updateUser(fakeTx([row(A2, 'admin', false)]).tx, admin, A2, { role: 'member', teamId: TEAM }))).not.toBe('admin_replacement_required');
  });
});

describe('replaceAdmin', () => {
  const body = (outgoingAdminId: string, replacementUserId: string) => AdminReplacementBody.parse({ outgoingAdminId, replacementUserId });

  // Stage 6 (F-04): the lock query also returns the acting admin's own row (A1), as the database does.
  it('locks the acting, outgoing and replacement rows in id order, promotes the replacement (no team) and deactivates the outgoing admin', async () => {
    const f = fakeTx([row(A1, 'admin'), row(A2, 'admin'), row(M1, 'member', true, TEAM)]);
    const out = await replaceAdmin(f.tx, admin, body(A2, M1));
    expect(out.outgoing.id).toBe(A2);
    expect(out.replacement.id).toBe(M1);
    expect(f.calls[0]).toMatch(/WHERE u\.id = ANY\(\$1::uuid\[\]\) ORDER BY u\.id FOR UPDATE$/);
    expect(f.writes()).toEqual([
      expect.stringMatching(/^UPDATE public\.users AS u SET role = 'admin'::public\.user_role, team_id = NULL WHERE u\.id = \$1/),
      expect.stringMatching(/^UPDATE public\.users AS u SET is_active = false WHERE u\.id = \$1/),
      // Stage 4: one audit event ties the two changes together.
      expect.stringMatching(/^INSERT INTO public\.audit_log \(action, entity_type, entity_id, details\)/),
    ]);
    // The replacement left team A; the team/ED agreement is checked for that team (before the event).
    expect(f.calls.at(-2)).toMatch(/AS problems/);
    expect(f.calls.at(-1)).toMatch(/^INSERT INTO public\.audit_log/);
  });

  it.each([
    ['replacing yourself', A1, M1, [row(A1, 'admin'), row(M1, 'member')], 'cannot_demote_self'],
    ['the same user twice', A2, A2, [row(A2, 'admin')], 'invalid_replacement'],
    ['an unknown user', A2, M1, [row(A2, 'admin')], 'not_found'],
    ['an outgoing user who is not an admin', M1, A2, [row(M1, 'member'), row(A2, 'member')], 'not_an_active_admin'],
    ['an outgoing admin who is already inactive', A2, M1, [row(A2, 'admin', false), row(M1, 'member')], 'not_an_active_admin'],
    ['an inactive replacement', A2, M1, [row(A2, 'admin'), row(M1, 'member', false)], 'invalid_replacement'],
    ['a replacement who leads a team', A2, M1, [row(A2, 'admin'), row(M1, 'ed', true, TEAM, TEAM)], 'invalid_replacement'],
    ['a replacement who is already an admin', A2, M1, [row(A2, 'admin'), row(M1, 'admin')], 'invalid_replacement'],
  ] as const)('refuses %s (%s), without writing', async (_l, out, rep, rows, code) => {
    // The acting admin (A1, active) is always among the locked rows, as in the database.
    const f = fakeTx(rows.some((r) => r.id === A1) ? [...rows] : [row(A1, 'admin'), ...rows]);
    expect(await codeOf(replaceAdmin(f.tx, admin, body(out, rep)))).toBe(code);
    expect(f.writes()).toEqual([]);
  });

  it('only admins may replace an admin', async () => {
    for (const role of ['member', 'ed'] as const) {
      const f = fakeTx([row(A2, 'admin'), row(M1, 'member')]);
      expect(await codeOf(replaceAdmin(f.tx, { userId: M1, role, teamId: TEAM }, body(A2, M1)))).toBe('forbidden');
      expect(f.calls).toEqual([]);
    }
  });

  it('the body takes exactly the two ids (no role, team or flags from the client)', () => {
    expect(AdminReplacementBody.safeParse({ outgoingAdminId: A2, replacementUserId: M1, role: 'admin' }).success).toBe(false);
    expect(AdminReplacementBody.safeParse({ outgoingAdminId: 'x', replacementUserId: M1 }).success).toBe(false);
    expect(AdminReplacementBody.safeParse({ outgoingAdminId: A2 }).success).toBe(false);
  });
});
