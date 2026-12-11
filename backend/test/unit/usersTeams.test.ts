/**
 * B5 stage 3: the users list query and the user/team response schemas, without a database.
 * Visibility itself is RLS and is tested end to end in test/e2e/authz.e2e.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { escapeLike, pageMeta } from '../../src/lib/listing.js';
import { TeamResponse } from '../../src/modules/teams/teams.service.js';
import { MAX_USER_PAGE_SIZE, UserListQuery, UserResponse } from '../../src/modules/users/users.service.js';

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
