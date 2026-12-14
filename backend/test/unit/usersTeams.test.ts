/**
 * B5 stage 3: the users list query and the user/team response schemas, without a database.
 * Visibility itself is RLS and is tested end to end in test/e2e/authz.e2e.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { escapeLike, pageMeta } from '../../src/lib/listing.js';
import type { TxClient } from '../../src/db/transaction.js';
import { createTeam, TeamCreateBody, teamNameKey, TeamResponse, updateTeam } from '../../src/modules/teams/teams.service.js';
import { MAX_USER_PAGE_SIZE, ownedContactCounts, ownerHasContacts, updateUser, UserListQuery, UserResponse } from '../../src/modules/users/users.service.js';

const UUID = '00000000-0000-4000-8000-000000000001';

describe('UserListQuery', () => {
  it('has safe defaults', () => {
    expect(UserListQuery.parse({})).toEqual({ page: 1, pageSize: 50 });
  });

  it('accepts the documented filters', () => {
    expect(UserListQuery.parse({ q: ' asha ', role: 'ed', teamId: UUID, isActive: 'false', page: '2', pageSize: '200' }))
      .toEqual({ q: 'asha', role: 'ed', teamId: UUID, isActive: false, page: 2, pageSize: 200 });
  });

  it.each([
    ['an unknown parameter', { sort: 'email' }],
    ['a Google subject parameter', { googleSub: 'x' }],
    ['an identity parameter', { userId: UUID }],
    ['B4 limit/offset', { limit: '5' }],
    ['a page size over the maximum', { pageSize: String(MAX_USER_PAGE_SIZE + 1) }],
    ['page 0', { page: '0' }],
    ['an unknown role', { role: 'superuser' }],
    ['a malformed teamId', { teamId: "1' OR '1'='1" }],
    ['isActive other than true/false', { isActive: '1' }],
    ['an empty search', { q: ' ' }],
    ['an over-long search', { q: 'x'.repeat(101) }],
  ])('refuses %s', (_label, query) => {
    expect(UserListQuery.safeParse(query).success).toBe(false);
  });
});

describe('UserResponse', () => {
  const user = {
    id: UUID, name: 'Asha', email: 'asha@svce.ac.in', role: 'member', teamId: null, isActive: true,
    googleLinked: true, createdAt: '2026-12-11T00:00:00.000Z',
  };

  it('drops every undeclared field, including Google and session data', () => {
    const out = UserResponse.parse({ ...user, google_sub: 'g-123', googleSub: 'g-123', sessionId: 's', token_hash: 'h', password: 'p' });
    expect(Object.keys(out).sort()).toEqual(['createdAt', 'email', 'googleLinked', 'id', 'isActive', 'name', 'role', 'teamId']);
  });

  it('refuses a malformed record rather than sending it', () => {
    expect(UserResponse.safeParse({ ...user, role: 'root' }).success).toBe(false);
    expect(UserResponse.safeParse({ ...user, createdAt: 'yesterday' }).success).toBe(false);
  });
});

describe('TeamResponse', () => {
  const team = { id: UUID, name: 'Team A', activeMembers: null };

  it('a restricted ED label never carries an id', () => {
    expect(TeamResponse.safeParse({ ...team, ed: { kind: 'restricted', id: null, label: 'Team lead' } }).success).toBe(true);
    expect(TeamResponse.safeParse({ ...team, ed: { kind: 'restricted', id: UUID, label: 'Team lead' } }).success).toBe(false);
  });

  it('drops undeclared fields from the team and its ED', () => {
    const out = TeamResponse.parse({ ...team, ed_email: 'ed@svce.ac.in', ed: { kind: 'user', id: UUID, label: 'Asha', email: 'ed@svce.ac.in' } });
    expect(out).toEqual({ ...team, ed: { kind: 'user', id: UUID, label: 'Asha' } });
  });
});

describe('listing helpers', () => {
  it('pageMeta counts pages, with zero pages for an empty list', () => {
    expect(pageMeta(1, 50, 0)).toEqual({ page: 1, pageSize: 50, total: 0, totalPages: 0 });
    expect(pageMeta(2, 4, 9)).toEqual({ page: 2, pageSize: 4, total: 9, totalPages: 3 });
  });

  it('escapeLike escapes %, _ and \\', () => {
    expect(escapeLike('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
  });
});

// QA-02 (Phase 2): team names are unique ignoring case and whitespace; the check is serialised.
describe('team name uniqueness (QA-02)', () => {
  const admin = { userId: '00000000-0000-4000-8000-000000000001', role: 'admin', teamId: null } as const;
  const ED = '00000000-0000-4000-8000-000000000011';
  const TEAM = '00000000-0000-4000-8000-000000000031';

  /** Records each statement; answers the name check with `taken`. */
  function fakeTx(taken: boolean) {
    const sql: string[] = [];
    const params: unknown[][] = [];
    const tx = {
      query: async (text: string, values: readonly unknown[]) => {
        sql.push(text);
        params.push([...values]);
        if (text.includes('AS taken')) return { rows: [{ taken }] };
        if (text.includes('FOR UPDATE') && text.includes('public.teams')) return { rows: [{ ed_id: ED }] };
        return { rows: [] };
      },
    };
    return { tx: tx as unknown as TxClient, sql, params };
  }

  it('the comparison key ignores capitals, surrounding whitespace and runs of inner whitespace', () => {
    for (const v of ['QA Team X', ' qa team x ', 'QA  Team   X', '\tqa\u00a0TEAM x\n']) expect(teamNameKey(v)).toBe('qa team x');
    expect(teamNameKey('QA Team X2')).not.toBe(teamNameKey('QA Team X'));
  });

  it('the body keeps the name as typed apart from the outer whitespace', () => {
    expect(TeamCreateBody.parse({ name: '  Team Alpha  ', edId: ED }).name).toBe('Team Alpha');
  });

  it('create: takes the team-name lock, then checks, before anything else; a taken name is 409 team_name_taken and nothing is inserted', async () => {
    const { tx, sql, params } = fakeTx(true);
    await expect(createTeam(tx, admin, { name: 'qa team x', edId: ED })).rejects.toMatchObject({ code: 'team_name_taken', statusCode: 409 });
    expect(sql[0]).toContain("pg_advisory_xact_lock(hashtext('hrdb:team_name'))");
    expect(sql[1]).toContain('lower(btrim(regexp_replace(t.name');
    expect(sql[1]).toContain('lower(btrim(regexp_replace($1::text');
    expect(params[1]).toEqual(['qa team x', null]);
    expect(sql.some((s) => s.includes('INSERT INTO public.teams'))).toBe(false);
  });

  it('rename: the team itself is excluded, so changing only the capitals of its own name is allowed; another team\'s name is refused', async () => {
    const free = fakeTx(false);
    await updateTeam(free.tx, admin, TEAM, { name: 'QA TEAM X' }).catch(() => undefined);
    const check = free.sql.findIndex((s) => s.includes('AS taken'));
    expect(free.sql[check - 1]).toContain('pg_advisory_xact_lock');
    expect(free.params[check]).toEqual(['QA TEAM X', TEAM]);
    expect(free.sql.some((s) => s.startsWith('UPDATE public.teams SET name'))).toBe(true);

    const taken = fakeTx(true);
    await expect(updateTeam(taken.tx, admin, TEAM, { name: 'Other team' })).rejects.toMatchObject({ code: 'team_name_taken' });
    expect(taken.sql.some((s) => s.startsWith('UPDATE public.teams SET name'))).toBe(false);
  });
});

describe('Q-15: deactivating a contact owner (owner_has_contacts)', () => {
  const admin = { userId: '00000000-0000-4000-8000-000000000001', role: 'admin', teamId: null } as const;
  const M = '00000000-0000-4000-8000-000000000021';
  const TEAM = '00000000-0000-4000-8000-000000000031';

  /** A member row locked FOR UPDATE; counts answered as 0013's function (or, without it, the visible count). */
  function fakeTx(opts: { active: number; deleted: number; has0013: boolean; isActive?: boolean }) {
    const sql: string[] = [];
    const tx = {
      query: async (text: string) => {
        sql.push(text);
        if (text.includes('FOR UPDATE') && text.includes('public.users')) {
          return { rows: [{ id: M, name: 'M', email: 'm@svce.ac.in', role: 'member', team_id: TEAM, is_active: opts.isActive ?? true,
            google_linked: false, created_at: new Date(0), leads_team: null }] };
        }
        if (text.includes("to_regprocedure('public.contacts_owned_counts(uuid)')")) return { rows: [{ available: opts.has0013 }] };
        if (text.includes('contacts_owned_counts($1)')) return { rows: [{ active: String(opts.active), deleted: String(opts.deleted) }] };
        if (text.includes('count(*)::text AS n FROM public.contacts')) return { rows: [{ n: String(opts.active) }] };
        if (text.includes('UPDATE public.users')) {
          return { rows: [{ id: M, name: 'M', email: 'm@svce.ac.in', role: 'member', team_id: TEAM, is_active: false, google_linked: false, created_at: new Date(0) }] };
        }
        if (text.includes('problems')) return { rows: [{ problems: 0 }] };
        return { rows: [] };
      },
    };
    return { tx: tx as unknown as TxClient, sql };
  }
  const updated = (sql: string[]) => sql.some((q) => q.includes('UPDATE public.users'));

  it.each([
    ['active contacts only', 2, 0, /owns 2 contacts and cannot be deactivated/],
    ['deleted contacts only', 0, 1, /owns 0 contacts and 1 deleted contact and cannot/],
    ['both', 1, 3, /owns 1 contact and 3 deleted contacts and cannot/],
  ])('refuses with 409 before the UPDATE: %s (from 0013)', async (_name, active, deleted, message) => {
    const { tx, sql } = fakeTx({ active, deleted, has0013: true });
    const err = await updateUser(tx, admin, M, { isActive: false }).catch((e: unknown) => e);
    expect(err).toMatchObject({ statusCode: 409, code: 'owner_has_contacts' });
    expect((err as Error).message).toMatch(message);
    expect((err as Error).message).toMatch(/Handover with "deactivate"/);
    expect(updated(sql)).toBe(false);
  });

  it('deactivates a user who owns nothing', async () => {
    const { tx, sql } = fakeTx({ active: 0, deleted: 0, has0013: true });
    await expect(updateUser(tx, admin, M, { isActive: false })).resolves.toMatchObject({ id: M, isActive: false });
    expect(updated(sql)).toBe(true);
  });

  it('before 0013 counts the visible contacts (the database cannot count deleted ones)', async () => {
    const { tx, sql } = fakeTx({ active: 1, deleted: 0, has0013: false });
    await expect(updateUser(tx, admin, M, { isActive: false })).rejects.toMatchObject({ code: 'owner_has_contacts' });
    expect(sql.some((q) => q.includes('contacts_owned_counts($1)'))).toBe(false);
    expect(updated(sql)).toBe(false);
  });

  it('does not count for other changes, an inactive user or a reactivation', async () => {
    for (const [patch, isActive] of [[{ name: 'New' }, true], [{ isActive: false }, false], [{ isActive: true }, false]] as const) {
      const { tx, sql } = fakeTx({ active: 5, deleted: 5, has0013: true, isActive });
      await updateUser(tx, admin, M, patch);
      expect(sql.some((q) => q.includes('contacts_owned_counts'))).toBe(false);
    }
  });

  it('the earlier refusals win (self, then the others)', async () => {
    const { tx } = fakeTx({ active: 5, deleted: 0, has0013: true });
    await expect(updateUser(tx, { ...admin, userId: M }, M, { isActive: false })).rejects.toMatchObject({ code: 'cannot_demote_self' });
  });

  it('ownedContactCounts reports deleted as null before 0013', async () => {
    expect(await ownedContactCounts(fakeTx({ active: 3, deleted: 2, has0013: true }).tx, M)).toEqual({ active: 3, deleted: 2 });
    expect(await ownedContactCounts(fakeTx({ active: 3, deleted: 2, has0013: false }).tx, M)).toEqual({ active: 3, deleted: null });
  });

  it('ownerHasContacts without counts is the generic message', () => {
    expect(ownerHasContacts()).toMatchObject({ statusCode: 409, code: 'owner_has_contacts' });
    expect(ownerHasContacts({ active: 1, deleted: null }).message).toMatch(/owns 1 contact and cannot/);
  });
});
