import { z } from 'zod';
import type { Actor, Role } from '../../authz/actor.js';
import { requireRecordId } from '../../authz/lookups.js';
import { assertCan } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../lib/httpErrors.js';
import { escapeLike, PageMeta, pageMeta, pageParams, queryBoolean } from '../../lib/listing.js';
import { assertEdTeamConsistency } from '../teams/teams.service.js';

/**
 * Users, as the signed-in actor. Reading follows the users RLS policy (admins: everyone; EDs:
 * their team; members: themselves). Only admins create or change users (policy + column grants).
 *
 * ED/team agreement (C4): an ED belongs to a team only by LEADING it (teams.ed_id), and then their
 * users.team_id is that team. So user edits never put an ED or admin on a team; that happens only
 * through the team endpoints, which update both sides in one transaction.
 *
 * Linked Google accounts (C9): the email of a user whose Google identity is linked cannot be
 * changed here. The controlled process is documented in backend/README.md; nothing is ever
 * unlinked silently.
 */

const ROLE = z.enum(['member', 'ed', 'admin']);
const EMAIL = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email().max(255).regex(/^[^@\s]+@svce\.ac\.in$/, { error: 'must be an @svce.ac.in address' }));
const NAME = z.string().trim().min(1).max(150).nullable();

export const UserCreateBody = z.strictObject({
  name: NAME,
  email: EMAIL,
  role: ROLE.default('member'),
  /** Members only. EDs join a team by being made its ED; admins have no team. */
  teamId: z.uuid().nullable().default(null),
  isActive: z.boolean().default(true),
});

export const UserPatchBody = z
  .strictObject({
    name: NAME.optional(),
    email: EMAIL.optional(),
    role: ROLE.optional(),
    teamId: z.uuid().nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { error: 'at least one field is required' });

/**
 * B5 user list. Filters only narrow what RLS already shows the caller (member: self; ED: their
 * team; admin: everyone); they never widen it. The order is fixed (role, name, email, id).
 */
export const MAX_USER_PAGE_SIZE = 200;
export const UserListQuery = z.strictObject({
  /** Case-insensitive substring of the name or email. */
  q: z.string().trim().min(1).max(100).optional(),
  role: ROLE.optional(),
  teamId: z.uuid().optional(),
  isActive: queryBoolean.optional(),
  ...pageParams(MAX_USER_PAGE_SIZE, 50),
});
export type UserListInput = z.output<typeof UserListQuery>;

/** The user fields any caller may receive. Serialised through this schema: nothing else is sent. */
export const UserResponse = z.object({
  id: z.guid(),
  name: z.string().nullable(),
  email: z.string(),
  role: ROLE,
  teamId: z.guid().nullable(),
  isActive: z.boolean(),
  /** Whether a Google account is linked. The Google subject itself is never returned. */
  googleLinked: z.boolean(),
  createdAt: z.iso.datetime(),
});
export const UserListResponse = z.object({ items: z.array(UserResponse), page: PageMeta });

export type UserCreateInput = z.output<typeof UserCreateBody>;
export type UserPatchInput = z.output<typeof UserPatchBody>;

export interface User {
  id: string;
  name: string | null;
  email: string;
  role: Role;
  teamId: string | null;
  isActive: boolean;
  /** Whether a Google account is linked. The Google subject itself is never returned. */
  googleLinked: boolean;
  createdAt: string;
}

const SELECT_LIST = `u.id::text AS id, u.name, u.email, u.role::text AS role, u.team_id::text AS team_id,
  u.is_active, (u.google_sub IS NOT NULL) AS google_linked, u.created_at`;

interface UserRow {
  id: string; name: string | null; email: string; role: Role; team_id: string | null;
  is_active: boolean; google_linked: boolean; created_at: Date;
}

function toUser(r: UserRow): User {
  return {
    id: r.id, name: r.name, email: r.email, role: r.role, teamId: r.team_id,
    isActive: r.is_active, googleLinked: r.google_linked, createdAt: r.created_at.toISOString(),
  };
}

export async function listUsers(tx: TxClient, actor: Actor, q: UserListInput): Promise<{ items: User[]; page: PageMeta }> {
  assertCan(actor, 'user.read');
  const values: unknown[] = [];
  const param = (v: unknown): string => {
    values.push(v);
    return `$${values.length}`;
  };
  const where: string[] = [];
  if (q.q !== undefined) {
    const like = param(`%${escapeLike(q.q)}%`);
    where.push(`(u.name ILIKE ${like} ESCAPE '\\' OR u.email ILIKE ${like} ESCAPE '\\')`);
  }
  if (q.role !== undefined) where.push(`u.role = ${param(q.role)}::public.user_role`);
  if (q.teamId !== undefined) where.push(`u.team_id = ${param(q.teamId.toLowerCase())}::uuid`);
  if (q.isActive !== undefined) where.push(`u.is_active = ${param(q.isActive)}`);
  const limit = param(q.pageSize);
  const offset = param((q.page - 1) * q.pageSize);
  // B4's order (role in enum order: member, ed, admin), then name, email and id as the tie-breaker.
  const order = 'f.role_rank, f.name NULLS LAST, f.email, f.id';
  // One statement: the total and the page come from the same snapshot. RLS applies to both.
  const { rows } = await tx.query<UserRow & { total: number; position: number | null }>(
    `WITH filtered AS MATERIALIZED (
       SELECT ${SELECT_LIST}, u.role AS role_rank FROM public.users u
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
     )
     SELECT t.total, p.*
       FROM (SELECT count(*)::int AS total FROM filtered) t
       LEFT JOIN LATERAL (
         SELECT f.*, row_number() OVER (ORDER BY ${order}) AS position
           FROM filtered f
          ORDER BY ${order}
          LIMIT ${limit} OFFSET ${offset}
       ) p ON true
      ORDER BY p.position`,
    values,
  );
  const total = rows[0]?.total ?? 0;
  return { items: rows.filter((r) => r.id !== null).map(toUser), page: pageMeta(q.page, q.pageSize, total) };
}

export async function getUser(tx: TxClient, actor: Actor, id: string): Promise<User> {
  assertCan(actor, 'user.read');
  const userId = requireRecordId(id, 'User');
  const { rows } = await tx.query<UserRow>(`SELECT ${SELECT_LIST} FROM public.users u WHERE u.id = $1`, [userId]);
  if (rows[0] === undefined) throw new NotFoundError('not_found', 'User not found');
  return toUser(rows[0]);
}

function assertTeamRule(role: Role, teamId: string | null): void {
  if (role !== 'member' && teamId !== null) {
    throw new ConflictError(
      'ed_team_inconsistent',
      role === 'ed'
        ? 'An ED joins a team only by being assigned as its ED (use the team endpoints)'
        : 'Admins do not belong to a team',
    );
  }
}

export async function createUser(tx: TxClient, actor: Actor, input: UserCreateInput): Promise<User> {
  assertCan(actor, 'user.manage');
  assertTeamRule(input.role, input.teamId);
  const { rows } = await tx.query<UserRow>(
    `INSERT INTO public.users AS u (name, email, role, team_id, is_active)
     VALUES ($1, $2, $3::public.user_role, $4, $5)
     RETURNING ${SELECT_LIST}`,
    [input.name, input.email, input.role, input.teamId?.toLowerCase() ?? null, input.isActive],
  );
  return toUser(rows[0]!);
}

export async function updateUser(tx: TxClient, actor: Actor, id: string, patch: UserPatchInput): Promise<User> {
  assertCan(actor, 'user.manage');
  const userId = requireRecordId(id, 'User');
  const current = await tx.query<UserRow & { leads_team: string | null }>(
    `SELECT ${SELECT_LIST}, (SELECT t.id::text FROM public.teams t WHERE t.ed_id = u.id) AS leads_team
       FROM public.users u WHERE u.id = $1 FOR UPDATE`,
    [userId],
  );
  const before = current.rows[0];
  if (before === undefined) throw new NotFoundError('not_found', 'User not found');

  if (userId === actor.userId && ((patch.role !== undefined && patch.role !== 'admin') || patch.isActive === false)) {
    throw new ForbiddenError('cannot_demote_self', 'You cannot remove your own admin access');
  }
  if (patch.email !== undefined && patch.email !== before.email && before.google_linked) {
    throw new ConflictError(
      'email_change_linked_account',
      'This account is linked to a Google sign-in; its email can only be changed through the controlled relink process',
    );
  }

  const role: Role = patch.role ?? before.role;
  const isActive = patch.isActive ?? before.is_active;
  // A user who stops being a member leaves their team in the same change (an ED's team comes only
  // from leading it); a team ED cannot change role or be deactivated at all.
  let teamId = patch.teamId === undefined ? before.team_id : patch.teamId?.toLowerCase() ?? null;
  if (before.leads_team !== null) {
    if (role !== 'ed' || !isActive) {
      throw new ConflictError('ed_locked', 'An assigned team ED cannot be deactivated or change role; assign the team another ED first');
    }
    if (teamId !== before.leads_team) {
      throw new ConflictError('ed_team_inconsistent', 'A team ED stays on the team they lead; assign the team another ED first');
    }
  } else {
    if (patch.teamId === undefined && role !== 'member') teamId = null;
    assertTeamRule(role, teamId);
  }

  const { rows } = await tx.query<UserRow>(
    `UPDATE public.users AS u
        SET name = $2, email = $3, role = $4::public.user_role, team_id = $5, is_active = $6
      WHERE u.id = $1
      RETURNING ${SELECT_LIST}`,
    [
      userId,
      patch.name === undefined ? before.name : patch.name,
      patch.email ?? before.email,
      role,
      teamId,
      isActive,
    ],
  );
  const after = rows[0];
  if (after === undefined) throw new NotFoundError('not_found', 'User not found');
  await assertEdTeamConsistency(tx, { userIds: [userId], teamIds: [before.team_id, teamId].filter((t): t is string => t !== null) });
  return toUser(after);
}
