import { z } from 'zod';
import type { Actor } from '../../authz/actor.js';
import { requireRecordId } from '../../authz/lookups.js';
import { assertCan } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { ConflictError, NotFoundError, UnprocessableError } from '../../lib/httpErrors.js';

/**
 * Teams. Admins create teams, rename them and change their ED; everyone else reads their own team.
 *
 * C4, the ED/team agreement, holds after every change:
 *   for every team T:              users[T.ed_id].team_id = T.id, and that user is an active ED;
 *   for every ED E with a team_id: E leads exactly that team (teams.ed_id = E.id).
 * Both sides change in ONE transaction (the caller's), and the final state is checked before the
 * transaction commits; a violation rolls everything back with 409 ed_team_inconsistent.
 */

const NAME = z.string().trim().min(1).max(100);

/**
 * QA-02 (Phase 2): team names are unique ignoring capitalisation, surrounding whitespace and runs of
 * inner whitespace, so "QA Team X", " qa team x " and "QA  Team X" are the same team. The name is
 * stored as typed (trimmed), so the display keeps its capitals.
 *
 * Without a schema change (teams_name_key is an exact-match UNIQUE) the check runs in the request's
 * transaction under a transaction-level advisory lock that every team create and rename takes
 * first, so two concurrent requests cannot both pass it: the second waits until the first commits
 * or rolls back, and its check (READ COMMITTED: a new snapshot per statement) then sees the first
 * team. The same key is computed by SQL on both sides, so PostgreSQL's case rules apply to both.
 */
const TEAM_NAME_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('hrdb:team_name'))";
const TEAM_NAME_KEY_SQL = (expr: string) => `lower(btrim(regexp_replace(${expr}, '\\s+', ' ', 'g')))`;

/** The comparison key, for display and tests; the database computes the same key in SQL. */
export function teamNameKey(name: string): string {
  return name.replace(/\s+/g, ' ').trim().toLowerCase();
}

async function assertTeamNameFree(tx: TxClient, name: string, exceptTeam: string | null): Promise<void> {
  await tx.query(TEAM_NAME_LOCK_SQL, []);
  const { rows } = await tx.query<{ taken: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM public.teams t
        WHERE ${TEAM_NAME_KEY_SQL('t.name')} = ${TEAM_NAME_KEY_SQL('$1::text')}
          AND ($2::uuid IS NULL OR t.id <> $2::uuid)
     ) AS taken`,
    [name, exceptTeam],
  );
  if (rows[0]?.taken !== false) throw new ConflictError('team_name_taken', 'A team with this name already exists');
}

export const TeamCreateBody = z.strictObject({ name: NAME, edId: z.uuid() });
export const TeamPatchBody = z
  .strictObject({ name: NAME.optional(), edId: z.uuid().optional() })
  .refine((v) => v.name !== undefined || v.edId !== undefined, { error: 'at least one field is required' });

/**
 * What any caller may receive about a team (B5, D8). The ED is named only when the caller may read
 * the ED's user record (RLS); a member gets the C10 label with no id. activeMembers is null for
 * members. Serialised through this schema: nothing else is sent.
 */
export const TeamResponse = z.object({
  id: z.guid(),
  name: z.string(),
  ed: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('user'), id: z.guid(), label: z.string() }),
    z.object({ kind: z.literal('restricted'), id: z.null(), label: z.string() }),
  ]),
  activeMembers: z.number().int().min(0).nullable(),
});
export const TeamListResponse = z.object({ items: z.array(TeamResponse) });

export type TeamCreateInput = z.output<typeof TeamCreateBody>;
export type TeamPatchInput = z.output<typeof TeamPatchBody>;

/** 'user' when the viewer may see the ED's record, otherwise a role label with no id (C10). */
export type TeamLead = { kind: 'user'; id: string; label: string } | { kind: 'restricted'; id: null; label: string };

export interface Team {
  id: string;
  name: string;
  ed: TeamLead;
  activeMembers: number | null;
}

interface TeamRow {
  id: string; name: string; ed_id: string; ed_name: string | null; ed_email: string | null; active_members: number | null;
}

// The users join is filtered by RLS: a member cannot see their ED's row, so ed_email is null.
const SELECT_TEAMS = `
  SELECT t.id::text AS id, t.name, t.ed_id::text AS ed_id, u.name AS ed_name, u.email AS ed_email,
         CASE WHEN public.current_app_user_role() IN ('admin','ed')
              THEN (SELECT count(*)::int FROM public.users m WHERE m.team_id = t.id AND m.role = 'member' AND m.is_active)
         END AS active_members
    FROM public.teams t
    LEFT JOIN public.users u ON u.id = t.ed_id`;

function toTeam(r: TeamRow): Team {
  return {
    id: r.id,
    name: r.name,
    ed: r.ed_email === null
      ? { kind: 'restricted', id: null, label: 'Team lead' }
      : { kind: 'user', id: r.ed_id, label: r.ed_name ?? r.ed_email },
    activeMembers: r.active_members,
  };
}

export async function listTeams(tx: TxClient, actor: Actor): Promise<Team[]> {
  assertCan(actor, 'team.read');
  const { rows } = await tx.query<TeamRow>(`${SELECT_TEAMS} ORDER BY t.name`, []);
  return rows.map(toTeam);
}

export async function getTeam(tx: TxClient, actor: Actor, id: string): Promise<Team> {
  assertCan(actor, 'team.read');
  const teamId = requireRecordId(id, 'Team');
  const { rows } = await tx.query<TeamRow>(`${SELECT_TEAMS} WHERE t.id = $1`, [teamId]);
  if (rows[0] === undefined) throw new NotFoundError('not_found', 'Team not found');
  return toTeam(rows[0]);
}

/** The ED to put in charge: must be an active ED who leads no team and sits on no team. */
async function lockFreeEd(tx: TxClient, edId: string, exceptTeam: string | null): Promise<void> {
  const { rows } = await tx.query<{ role: string; is_active: boolean; team_id: string | null; leads: string | null }>(
    `SELECT u.role::text AS role, u.is_active, u.team_id::text AS team_id,
            (SELECT t.id::text FROM public.teams t WHERE t.ed_id = u.id) AS leads
       FROM public.users u WHERE u.id = $1 FOR UPDATE`,
    [edId],
  );
  const ed = rows[0];
  if (ed === undefined || ed.role !== 'ed' || !ed.is_active) {
    throw new UnprocessableError('invalid_team_ed', 'A team must be led by an active user with the ED role');
  }
  if (ed.leads !== null && ed.leads !== exceptTeam) {
    throw new ConflictError('ed_already_assigned', 'This ED already leads another team');
  }
  if (ed.team_id !== null && ed.team_id !== exceptTeam) {
    throw new ConflictError('ed_team_inconsistent', 'This ED is recorded on another team; fix that team first');
  }
}

export async function createTeam(tx: TxClient, actor: Actor, input: TeamCreateInput): Promise<Team> {
  assertCan(actor, 'team.manage');
  const edId = input.edId.toLowerCase();
  await assertTeamNameFree(tx, input.name, null);
  await lockFreeEd(tx, edId, null);
  const { rows } = await tx.query<{ id: string }>(
    'INSERT INTO public.teams (name, ed_id) VALUES ($1, $2) RETURNING id::text AS id',
    [input.name, edId],
  );
  const teamId = rows[0]!.id;
  await tx.query('UPDATE public.users SET team_id = $2 WHERE id = $1', [edId, teamId]);
  await assertEdTeamConsistency(tx, { teamIds: [teamId], userIds: [edId] });
  return getTeam(tx, actor, teamId);
}

export async function updateTeam(tx: TxClient, actor: Actor, id: string, patch: TeamPatchInput): Promise<Team> {
  assertCan(actor, 'team.manage');
  const teamId = requireRecordId(id, 'Team');
  const current = await tx.query<{ ed_id: string }>('SELECT t.ed_id::text AS ed_id FROM public.teams t WHERE t.id = $1 FOR UPDATE', [teamId]);
  const team = current.rows[0];
  if (team === undefined) throw new NotFoundError('not_found', 'Team not found');

  if (patch.name !== undefined) {
    await assertTeamNameFree(tx, patch.name, teamId);
    await tx.query('UPDATE public.teams SET name = $2 WHERE id = $1', [teamId, patch.name]);
  }
  const newEd = patch.edId?.toLowerCase();
  if (newEd !== undefined && newEd !== team.ed_id) {
    await lockFreeEd(tx, newEd, null);
    const oldEd = team.ed_id;
    // All three changes commit together or not at all.
    await tx.query('UPDATE public.teams SET ed_id = $2 WHERE id = $1', [teamId, newEd]);
    await tx.query('UPDATE public.users SET team_id = NULL WHERE id = $1 AND team_id = $2', [oldEd, teamId]);
    await tx.query('UPDATE public.users SET team_id = $2 WHERE id = $1', [newEd, teamId]);
    await assertEdTeamConsistency(tx, { teamIds: [teamId], userIds: [oldEd, newEd] });
  }
  return getTeam(tx, actor, teamId);
}

/**
 * Checks C4 for the given teams and users, inside the caller's transaction, before it commits.
 * Run as an admin, who can see every row involved.
 */
export async function assertEdTeamConsistency(
  tx: TxClient,
  scope: { teamIds: readonly string[]; userIds: readonly string[] },
): Promise<void> {
  const { rows } = await tx.query<{ problems: number }>(
    `SELECT (
       (SELECT count(*) FROM public.teams t LEFT JOIN public.users u ON u.id = t.ed_id
         WHERE t.id = ANY($1::uuid[])
           AND (u.id IS NULL OR u.role <> 'ed' OR NOT u.is_active OR u.team_id IS DISTINCT FROM t.id))
     + (SELECT count(*) FROM public.users u
         WHERE u.id = ANY($2::uuid[]) AND u.role = 'ed' AND u.team_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM public.teams t WHERE t.id = u.team_id AND t.ed_id = u.id))
     + (SELECT count(*) FROM public.users u
         WHERE u.id = ANY($2::uuid[]) AND u.role = 'admin' AND u.team_id IS NOT NULL)
     )::int AS problems`,
    [scope.teamIds, scope.userIds],
  );
  if ((rows[0]?.problems ?? 1) !== 0) {
    throw new ConflictError('ed_team_inconsistent', 'This change would leave a team and its ED out of step; nothing was changed');
  }
}
