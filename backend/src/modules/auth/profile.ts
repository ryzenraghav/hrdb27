import type { TrustedUserId } from '../../auth/identity.js';
import type { DbPool } from '../../db/pool.js';
import { withUserTransaction } from '../../db/transaction.js';

export interface UserProfile {
  id: string;
  name: string | null;
  email: string;
  role: 'member' | 'ed' | 'admin';
  teamId: string | null;
}

/** `tokenHash`: the session being answered for; under migration 0011 the database verifies it. */
export type ProfileLoader = (userId: TrustedUserId, tokenHash?: Buffer) => Promise<UserProfile | null>;

/**
 * Reads the signed-in user's own row AS that user: a read-only transaction with app.user_id set
 * (B2), so the users SELECT policy decides. An inactive user's row is not visible (migration
 * 0001), so this returns null for them.
 */
export function pgProfileLoader(pool: DbPool): ProfileLoader {
  return (userId, tokenHash) =>
    withUserTransaction(
      pool,
      userId,
      async (tx) => {
        const { rows } = await tx.query<{ id: string; name: string | null; email: string; role: UserProfile['role']; team_id: string | null }>(
          `SELECT u.id, u.name, u.email, u.role, u.team_id
             FROM public.users u
            WHERE u.id = public.current_app_user_id()`,
          [],
        );
        const r = rows[0];
        return r === undefined ? null : { id: r.id, name: r.name, email: r.email, role: r.role, teamId: r.team_id };
      },
      tokenHash === undefined ? { readOnly: true } : { readOnly: true, tokenHash },
    );
}
