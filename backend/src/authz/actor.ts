import type { TxClient } from '../db/transaction.js';
import { HttpError } from '../lib/httpErrors.js';

export type Role = 'member' | 'ed' | 'admin';
export const ROLES: readonly Role[] = ['member', 'ed', 'admin'];

/**
 * The signed-in user as the DATABASE sees them inside the current transaction: id from the
 * transaction-local identity (set from the server-side session), role and team from their users
 * row, active users only. Never built from request input.
 */
export interface Actor {
  readonly userId: string;
  readonly role: Role;
  readonly teamId: string | null;
}

/** The account was deactivated (or removed) after the session was checked. */
export class InactiveAccountError extends HttpError {
  constructor() {
    super(401, 'account_inactive', 'Your account is not active');
    this.name = 'InactiveAccountError';
  }
}

/**
 * Uses the same helper functions the RLS policies use, in the same transaction, so the backend's
 * view of the actor and the database's can never differ.
 */
export const LOAD_ACTOR_SQL = `
  SELECT public.current_app_user_id()::text AS user_id,
         public.current_app_user_role()::text AS role,
         public.current_app_team_id()::text AS team_id`;

function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export async function loadActor(tx: TxClient, expectedUserId: string): Promise<Actor> {
  const { rows } = await tx.query<{ user_id: string | null; role: string | null; team_id: string | null }>(LOAD_ACTOR_SQL, []);
  const row = rows[0];
  if (row === undefined || row.user_id === null || row.user_id !== expectedUserId) {
    // The transaction identity must be the session's; anything else is a programming error.
    throw new Error('Transaction identity does not match the authenticated user');
  }
  if (!isRole(row.role)) throw new InactiveAccountError();
  return Object.freeze({ userId: row.user_id, role: row.role, teamId: row.team_id });
}
