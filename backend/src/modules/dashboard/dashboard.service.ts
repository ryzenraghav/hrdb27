import { z } from 'zod';
import type { Actor, Role } from '../../authz/actor.js';
import { assertCan } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { addDays, daysBetween, isIsoDate, TODAY_IST } from '../../lib/istDate.js';
import { CONTACT_STATUSES, type ContactStatus } from '../contacts/contacts.schemas.js';

/**
 * Role-scoped dashboard (B5 stage 5). Every number is counted by PostgreSQL over the rows the
 * caller can read: contacts, users and teams are all under RLS in the caller's transaction, so
 * nothing outside the caller's scope is ever counted (no global total is computed and filtered).
 *
 *   member: their own contacts                      scope "own"
 *   ED:     contacts of their team's users          scope "team", plus a per-user breakdown
 *   admin:  every contact                           scope "all",  plus per-team and no-team totals
 *
 * Dates (D5): "today" is the IST date, read ONCE per request and passed to the aggregate query as a
 * single parameter, so every metric in a response uses the same date (asOf).
 */

export const DEFAULT_PERIOD_DAYS = 7;
export const MAX_PERIOD_DAYS = 366;

export const DashboardQuery = z
  .strictObject({
    /** Inclusive IST calendar days for "added in period". Give both or neither (default: last 7 days). */
    from: z.iso.date().optional().describe('First IST day of the period for addedInPeriod (inclusive). Give with to.'),
    to: z.iso.date().optional().describe('Last IST day of the period (inclusive); at most 366 days after from. Default period: asOf - 6 to asOf.'),
  })
  .refine((v) => (v.from === undefined) === (v.to === undefined), { error: 'from and to must be given together', path: ['from'] })
  .refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, { error: 'from must not be after to', path: ['from'] })
  .refine((v) => v.from === undefined || v.to === undefined || daysBetween(v.from, v.to) <= MAX_PERIOD_DAYS, {
    error: `the period may span at most ${MAX_PERIOD_DAYS} days`,
    path: ['to'],
  });
export type DashboardInput = z.output<typeof DashboardQuery>;

// --- Response ----------------------------------------------------------------------------------

const COUNT = z.number().int().min(0);
/** Every status, zeros included, so a missing key never means "unknown". */
const ByStatus = z.object(Object.fromEntries(CONTACT_STATUSES.map((s) => [s, COUNT])) as Record<ContactStatus, typeof COUNT>);
export type ByStatus = Record<ContactStatus, number>;

const ContactsSummary = z.object({
  total: COUNT,
  byStatus: ByStatus,
  followUps: z
    .object({
      overdue: COUNT.describe('Follow-up date before asOf, whatever the status.'),
      dueToday: COUNT.describe('Follow-up date equal to asOf (not counted as overdue).'),
      next7Days: COUNT.describe('Follow-up date after asOf, up to asOf + 7.'),
      unscheduled: COUNT.describe('No follow-up date.'),
    }),
  addedInPeriod: COUNT.describe('Created between the start of period.from and the end of period.to, IST.'),
});

const TeamMemberRow = z.object({
  id: z.guid(),
  name: z.string().nullable(),
  role: z.enum(['member', 'ed', 'admin']),
  isActive: z.boolean(),
  total: COUNT,
  overdue: COUNT,
  byStatus: ByStatus,
});

const TeamRow = z.object({
  id: z.guid(),
  name: z.string(),
  activeMembers: COUNT,
  total: COUNT,
  overdue: COUNT,
  addedInPeriod: COUNT,
});

/** Serialised through this schema. team is present only for EDs; teams and noTeam only for admins. */
export const DashboardResponse = z.object({
  scope: z.enum(['own', 'team', 'all']).describe('own: member; team: ED; all: admin. Every count covers only contacts the caller can see.'),
  asOf: z.iso.date().describe("Today in Asia/Kolkata, read once for this response; every date metric uses it."),
  period: z.object({ from: z.iso.date(), to: z.iso.date() }).describe('The IST days used for addedInPeriod.'),
  contacts: ContactsSummary,
  team: z.object({ members: z.array(TeamMemberRow) }).optional(),
  teams: z.array(TeamRow).optional(),
  noTeam: z.object({ total: COUNT }).optional(),
});
export type Dashboard = z.output<typeof DashboardResponse>;

// --- Query -------------------------------------------------------------------------------------

/**
 * The one aggregate statement. Parameters: $1 today, $2 period start, $3 period end (IST dates),
 * $4 the caller's role (from loadActor, i.e. the database; it only chooses which breakdowns to
 * compute, it grants nothing: RLS scopes every row). The ED's team comes from
 * current_app_team_id(), never from the request.
 */
export const DASHBOARD_SQL = `
WITH p AS (
  SELECT $1::date AS today,
         ($2::date)::timestamp AT TIME ZONE 'Asia/Kolkata'     AS added_from,
         ($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata' AS added_before,
         $4::text AS role
),
c AS MATERIALIZED (
  SELECT x.owner_id, x.status, x.follow_up_date, x.created_at,
         (x.follow_up_date < p.today) AS is_overdue,
         (x.created_at >= p.added_from AND x.created_at < p.added_before) AS is_added
    FROM public.contacts x CROSS JOIN p
),
by_owner_status AS (
  SELECT c.owner_id, c.status::text AS status, count(*)::int AS n FROM c GROUP BY c.owner_id, c.status
),
totals AS (
  SELECT count(*)::int AS total,
         count(*) FILTER (WHERE c.is_overdue)::int AS overdue,
         count(*) FILTER (WHERE c.follow_up_date = p.today)::int AS due_today,
         count(*) FILTER (WHERE c.follow_up_date > p.today AND c.follow_up_date <= p.today + 7)::int AS next7,
         count(*) FILTER (WHERE c.follow_up_date IS NULL)::int AS unscheduled,
         count(*) FILTER (WHERE c.is_added)::int AS added
    FROM c CROSS JOIN p   -- not p LEFT JOIN c: with no contacts that would count one all-null row
),
by_status AS (
  SELECT coalesce(jsonb_object_agg(s.status, s.n), '{}'::jsonb) AS j
    FROM (SELECT status, sum(n)::int AS n FROM by_owner_status GROUP BY status) s
),
members AS (
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'name', m.name, 'role', m.role, 'isActive', m.is_active,
           'total', m.total, 'overdue', m.overdue, 'byStatus', m.by_status)
           ORDER BY m.role_rank, m.name NULLS LAST, m.email, m.id), '[]'::jsonb) AS j
    FROM (
      SELECT u.id::text AS id, u.name, u.email, u.role::text AS role, u.role AS role_rank, u.is_active,
             (SELECT count(*)::int FROM c WHERE c.owner_id = u.id) AS total,
             (SELECT count(*)::int FROM c WHERE c.owner_id = u.id AND c.is_overdue) AS overdue,
             (SELECT coalesce(jsonb_object_agg(b.status, b.n), '{}'::jsonb) FROM by_owner_status b WHERE b.owner_id = u.id) AS by_status
        FROM public.users u CROSS JOIN p
       WHERE p.role = 'ed' AND u.team_id = public.current_app_team_id()
    ) m
),
teams AS (
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', t.id, 'name', t.name, 'activeMembers', t.active_members,
           'total', t.total, 'overdue', t.overdue, 'addedInPeriod', t.added)
           ORDER BY t.name, t.id), '[]'::jsonb) AS j
    FROM (
      SELECT tm.id::text AS id, tm.name,
             (SELECT count(*)::int FROM public.users a WHERE a.team_id = tm.id AND a.role = 'member' AND a.is_active) AS active_members,
             count(c.owner_id)::int AS total,
             count(c.owner_id) FILTER (WHERE c.is_overdue)::int AS overdue,
             count(c.owner_id) FILTER (WHERE c.is_added)::int AS added
        FROM public.teams tm CROSS JOIN p
        LEFT JOIN public.users o ON o.team_id = tm.id
        LEFT JOIN c ON c.owner_id = o.id
       WHERE p.role = 'admin'
       GROUP BY tm.id, tm.name
    ) t
),
no_team AS (
  SELECT count(*)::int AS total
    FROM c JOIN public.users o ON o.id = c.owner_id CROSS JOIN p
   WHERE p.role = 'admin' AND o.team_id IS NULL
)
SELECT totals.*, by_status.j AS by_status, members.j AS members, teams.j AS teams, no_team.total AS no_team
  FROM totals, by_status, members, teams, no_team`;

interface DashboardRow {
  total: number; overdue: number; due_today: number; next7: number; unscheduled: number; added: number;
  by_status: Record<string, number>;
  members: { id: string; name: string | null; role: Role; isActive: boolean; total: number; overdue: number; byStatus: Record<string, number> }[];
  teams: { id: string; name: string; activeMembers: number; total: number; overdue: number; addedInPeriod: number }[];
  no_team: number;
}

/** All ten statuses, with zeros where nothing was counted. */
export function fullByStatus(counts: Record<string, number>): ByStatus {
  return Object.fromEntries(CONTACT_STATUSES.map((s) => [s, counts[s] ?? 0])) as ByStatus;
}

/** The default period: the last DEFAULT_PERIOD_DAYS days, today included. */
export function resolvePeriod(today: string, q: DashboardInput): { from: string; to: string } {
  if (q.from !== undefined && q.to !== undefined) return { from: q.from, to: q.to };
  return { from: addDays(today, -(DEFAULT_PERIOD_DAYS - 1)), to: today };
}

export interface DashboardOptions {
  /**
   * Code-only override of today's date, for tests of date boundaries. Not reachable from HTTP:
   * the route never passes it.
   */
  today?: string;
}

export async function getDashboard(tx: TxClient, actor: Actor, q: DashboardInput, options: DashboardOptions = {}): Promise<Dashboard> {
  assertCan(actor, 'contact.read');
  let today = options.today;
  if (today === undefined) {
    const { rows } = await tx.query<{ today: string }>(`SELECT ${TODAY_IST}::text AS today`, []);
    today = rows[0]!.today;
  }
  if (!isIsoDate(today)) throw new Error('invalid dashboard date');
  const period = resolvePeriod(today, q);

  const { rows } = await tx.query<DashboardRow>(DASHBOARD_SQL, [today, period.from, period.to, actor.role]);
  const r = rows[0]!;
  const dashboard: Dashboard = {
    scope: actor.role === 'admin' ? 'all' : actor.role === 'ed' ? 'team' : 'own',
    asOf: today,
    period,
    contacts: {
      total: r.total,
      byStatus: fullByStatus(r.by_status),
      followUps: { overdue: r.overdue, dueToday: r.due_today, next7Days: r.next7, unscheduled: r.unscheduled },
      addedInPeriod: r.added,
    },
  };
  if (actor.role === 'ed') {
    dashboard.team = { members: r.members.map((m) => ({ ...m, byStatus: fullByStatus(m.byStatus) })) };
  }
  if (actor.role === 'admin') {
    dashboard.teams = r.teams;
    dashboard.noTeam = { total: r.no_team };
  }
  return dashboard;
}
