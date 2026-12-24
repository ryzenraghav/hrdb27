import { z } from 'zod';
import type { Actor, Role } from '../../authz/actor.js';
import { requireRecordId } from '../../authz/lookups.js';
import { assertCan } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { ConflictError, ForbiddenError, NotFoundError, UnprocessableError } from '../../lib/httpErrors.js';
import { escapeLike, PageMeta, pageMeta, pageParams, queryBoolean } from '../../lib/listing.js';
import { recordAuditEvent } from '../audit/audit.service.js';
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
 *
 * Exactly two active admins (Q-18, approved 2026-12-12; migration 0007 enforces it in the database
 * at COMMIT). So no single user change may create, remove, promote, demote, deactivate or
 * reactivate an admin: those requests are refused with `admin_replacement_required`, and the only
 * way to change who the admins are is replaceAdmin(), which swaps one admin for one active user in
 * ONE transaction. Each admin signs in with their own Google Workspace account; nothing is shared.
 */

const ROLE = z.enum(['member', 'ed', 'admin']);
/** An @svce.ac.in address, trimmed and lower-cased. Shared with the member import. */
export const EMAIL = z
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

/** Q-18: who the admins are changes only through replaceAdmin(), never through a single user change. */
function adminReplacementRequired(): ConflictError {
  return new ConflictError(
    'admin_replacement_required',
    'HRDB always has exactly two active admins. Use an admin replacement (POST /api/admin-replacements) to appoint a new admin in place of an existing one',
  );
}

export async function createUser(tx: TxClient, actor: Actor, input: UserCreateInput): Promise<User> {
  assertCan(actor, 'user.manage');
  assertTeamRule(input.role, input.teamId);
  if (input.role === 'admin') throw adminReplacementRequired();
  const { rows } = await tx.query<UserRow>(
    `INSERT INTO public.users AS u (name, email, role, team_id, is_active)
     VALUES ($1, $2, $3::public.user_role, $4, $5)
     RETURNING ${SELECT_LIST}`,
    [input.name, input.email, input.role, input.teamId?.toLowerCase() ?? null, input.isActive],
  );
  return toUser(rows[0]!);
}

// --- Q-15: deactivating a contact owner ------------------------------------------------------------

/** Migration 0013's admin-only counter (deleted contacts are hidden from hrdb_app by RLS). */
export const OWNED_COUNTS_PROBE_SQL =
  "SELECT pg_catalog.to_regprocedure('public.contacts_owned_counts(uuid)') IS NOT NULL AS available";

export interface OwnedContactCounts {
  active: number;
  /** null before migration 0013: deleted contacts cannot be counted, only the database refuses then. */
  deleted: number | null;
}

/**
 * How many contacts a user owns. From migration 0013 the database counts soft-deleted ones too
 * (`contacts_owned_counts`, admins only); before it only the contacts an admin can see are counted.
 * Call it as an admin, after locking the user's row, so the answer cannot change before COMMIT.
 */
export async function ownedContactCounts(tx: TxClient, userId: string): Promise<OwnedContactCounts> {
  const probe = await tx.query<{ available: boolean }>(OWNED_COUNTS_PROBE_SQL, []);
  if (probe.rows[0]?.available === true) {
    const { rows } = await tx.query<{ active: string; deleted: string }>(
      'SELECT o.active_count::text AS active, o.deleted_count::text AS deleted FROM public.contacts_owned_counts($1) o',
      [userId],
    );
    return { active: Number(rows[0]?.active ?? 0), deleted: Number(rows[0]?.deleted ?? 0) };
  }
  const { rows } = await tx.query<{ n: string }>('SELECT count(*)::text AS n FROM public.contacts c WHERE c.owner_id = $1', [userId]);
  return { active: Number(rows[0]?.n ?? 0), deleted: null };
}

export const OWNER_HAS_CONTACTS_MESSAGE =
  'This person still owns contacts and cannot be deactivated (Q-15). Use Handover with "deactivate": it moves all of their contacts, deleted ones included, and deactivates them in one step.';

export function ownerHasContacts(counts?: OwnedContactCounts): ConflictError {
  if (counts === undefined) return new ConflictError('owner_has_contacts', OWNER_HAS_CONTACTS_MESSAGE);
  const parts = [`${counts.active} contact${counts.active === 1 ? '' : 's'}`];
  if (counts.deleted) parts.push(`${counts.deleted} deleted contact${counts.deleted === 1 ? '' : 's'}`);
  return new ConflictError('owner_has_contacts',
    `This person owns ${parts.join(' and ')} and cannot be deactivated (Q-15). Use Handover with "deactivate": it moves all of their contacts, deleted ones included, and deactivates them in one step.`);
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
  // Q-18: an active admin stays an active admin, nobody becomes one, and an inactive admin is not
  // reactivated, except through replaceAdmin(). (Renaming an admin, or changing a former admin's
  // role while they stay inactive, does not change who the admins are.)
  const wasActiveAdmin = before.role === 'admin' && before.is_active;
  const isActiveAdmin = role === 'admin' && isActive;
  if (wasActiveAdmin !== isActiveAdmin) throw adminReplacementRequired();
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
  // Q-15 (2026-12-14): nobody who owns a contact, deleted ones included, is deactivated; their
  // contacts are handed over first (a handover with deactivateFrom does both in one transaction and
  // reaches this point owning nothing). The row is locked above, so no contact can be given to them
  // meanwhile (0010's owner guard waits for the lock). Migration 0013 enforces the same rule (HRD10).
  if (before.is_active && !isActive) {
    const owned = await ownedContactCounts(tx, userId);
    if (owned.active + (owned.deleted ?? 0) > 0) throw ownerHasContacts(owned);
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

// --- Admin replacement (Q-18) ------------------------------------------------------------------

export const AdminReplacementBody = z.strictObject({
  /** The admin who stops being an admin. Must be the OTHER admin: nobody removes their own access. */
  outgoingAdminId: z.uuid(),
  /** An active member, or an active ED who leads no team, who becomes the new admin. */
  replacementUserId: z.uuid(),
});
export type AdminReplacementInput = z.output<typeof AdminReplacementBody>;
export const AdminReplacementResponse = z.object({ outgoing: UserResponse, replacement: UserResponse });

/**
 * Replace one admin with another user, in ONE transaction (the caller's): the replacement becomes
 * an admin without a team, and the outgoing admin is deactivated (keeping the admin role, so the
 * record shows who they were; 0006 revokes their sessions). The database (0007) checks at COMMIT
 * that exactly two active admins remain; if anything fails, nothing changes.
 *
 * The actor's, the outgoing admin's and the replacement's rows are locked FOR UPDATE in id order
 * before they are checked, so two replacements of the same admin cannot both succeed (the second
 * waits, then finds the outgoing admin inactive), and neither can two admins replacing each other
 * (the second waits, then finds that its own actor is no longer an active admin).
 */
export async function replaceAdmin(
  tx: TxClient, actor: Actor, input: AdminReplacementInput,
): Promise<{ outgoing: User; replacement: User }> {
  assertCan(actor, 'user.manage');
  const outgoingId = input.outgoingAdminId.toLowerCase();
  const replacementId = input.replacementUserId.toLowerCase();
  if (outgoingId === actor.userId) {
    throw new ForbiddenError('cannot_demote_self', 'You cannot replace yourself; the other admin must do it');
  }
  if (outgoingId === replacementId) {
    throw new UnprocessableError('invalid_replacement', 'The replacement must be a different user from the outgoing admin');
  }
  // Stage 6 (F-04): lock the ACTING admin's row as well, with the outgoing and the replacement, in
  // one statement and in id order (so two replacements always take their common rows in the same
  // order and cannot deadlock). Two admins replacing each other at the same moment then share two
  // rows: the second waits for the first, and afterwards finds that it is no longer an active
  // admin. Migration 0010's trigger repeats the actor check in the database.
  const { rows } = await tx.query<UserRow & { leads_team: string | null }>(
    `SELECT ${SELECT_LIST}, (SELECT t.id::text FROM public.teams t WHERE t.ed_id = u.id) AS leads_team
       FROM public.users u WHERE u.id = ANY($1::uuid[]) ORDER BY u.id FOR UPDATE`,
    [[actor.userId, outgoingId, replacementId]],
  );
  const self = rows.find((r) => r.id === actor.userId);
  if (self === undefined || self.role !== 'admin' || !self.is_active) {
    throw new ForbiddenError('actor_not_active_admin', 'You are no longer an active admin; nothing was changed');
  }
  const outgoing = rows.find((r) => r.id === outgoingId);
  const replacement = rows.find((r) => r.id === replacementId);
  if (outgoing === undefined || replacement === undefined) throw new NotFoundError('not_found', 'User not found');
  if (outgoing.role !== 'admin' || !outgoing.is_active) {
    throw new ConflictError('not_an_active_admin', 'The outgoing user is not an active admin');
  }
  if (replacement.role === 'admin' || !replacement.is_active || replacement.leads_team !== null) {
    throw new ConflictError(
      'invalid_replacement',
      'The replacement must be an active member, or an active ED who leads no team',
    );
  }
  // Q-51 (Stage 7): an admin owns no contacts, so the replacement must own none. Deleted contacts are
  // invisible here; migration 0011's trigger refuses those too (HRD07 -> the same 409).
  const owned = await tx.query<{ owns: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM public.contacts c WHERE c.owner_id = $1) AS owns',
    [replacementId],
  );
  if (owned.rows[0]?.owns === true) {
    throw new ConflictError('replacement_owns_contacts',
      'This user owns contacts and cannot become an admin (Q-51); hand their contacts over first');
  }

  const promoted = await tx.query<UserRow>(
    `UPDATE public.users AS u SET role = 'admin'::public.user_role, team_id = NULL
      WHERE u.id = $1 RETURNING ${SELECT_LIST}`,
    [replacementId],
  );
  const retired = await tx.query<UserRow>(
    `UPDATE public.users AS u SET is_active = false WHERE u.id = $1 RETURNING ${SELECT_LIST}`,
    [outgoingId],
  );
  if (promoted.rows[0] === undefined || retired.rows[0] === undefined) throw new NotFoundError('not_found', 'User not found');
  if (replacement.team_id !== null) await assertEdTeamConsistency(tx, { userIds: [replacementId], teamIds: [replacement.team_id] });
  // Stage 4: one event that ties the two user.updated rows (written by the users trigger) together.
  await recordAuditEvent(tx, { action: 'user.admin_replaced', entityType: 'user' }, replacementId, {
    outgoing_admin_id: outgoingId,
    replacement_user_id: replacementId,
    replacement_previous_role: replacement.role,
    replacement_previous_team_id: replacement.team_id,
  });
  return { outgoing: toUser(retired.rows[0]), replacement: toUser(promoted.rows[0]) };
}
