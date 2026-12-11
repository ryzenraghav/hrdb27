import type { TxClient } from '../db/transaction.js';
import { NotFoundError } from '../lib/httpErrors.js';
import type { Role } from './actor.js';
import type { UserFacts } from './policy.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** An id from the URL that is not a UUID cannot name a record the user can see: 404, not 400/500. */
export function requireRecordId(value: string, what = 'Record'): string {
  if (!isUuid(value)) throw new NotFoundError('not_found', `${what} not found`);
  return value.toLowerCase();
}

/**
 * A user as the ACTOR can see them, through the users RLS policy: members see only themselves,
 * EDs their team, admins everyone. Null when the user does not exist or is hidden, so a caller
 * cannot learn about users outside their reach.
 */
export async function findVisibleUser(tx: TxClient, id: string): Promise<UserFacts | null> {
  if (!isUuid(id)) return null;
  const { rows } = await tx.query<{ id: string; role: Role; team_id: string | null; is_active: boolean }>(
    `SELECT u.id::text AS id, u.role::text AS role, u.team_id::text AS team_id, u.is_active
       FROM public.users u WHERE u.id = $1`,
    [id],
  );
  const r = rows[0];
  return r === undefined ? null : { id: r.id, role: r.role, teamId: r.team_id, isActive: r.is_active };
}
