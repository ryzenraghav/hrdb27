// ─────────────────────────────────────────────────────────────
// ADMIN REPLACEMENT — the rules the Users page shows (Q-18, approved 2026-12-12).
//
// HRDB always has exactly two active admins. The backend refuses any single change that would add,
// remove, promote, demote, deactivate or reactivate an admin (409 admin_replacement_required), and
// the database refuses it again at commit (409 admin_invariant). The only way to change who the
// admins are is POST /api/admin-replacements { outgoingAdminId, replacementUserId }, which the
// OTHER admin calls. It does both changes in one transaction:
//   - the replacement (an active member, or an active ED who leads no team) becomes an admin with no team;
//   - the outgoing admin is deactivated, which also signs them out (their role stays 'admin').
// Source: backend/src/modules/users/users.service.ts (replaceAdmin, updateUser).
//
// These are hints for showing or hiding controls only: the backend decides. No React here, so
// test/adminReplacement.test.ts can run it with plain Node.
// ─────────────────────────────────────────────────────────────
import { isApiError } from '../api/http.ts'
import type { Role } from './constants'
import type { User } from './types'

type Person = Pick<User, 'id' | 'name' | 'email' | 'role' | 'teamId' | 'isActive'>

/**
 * What a row on the Users page may offer.
 *  - 'not-admin': the usual role, team and access controls (never the admin role);
 *  - 'you': the signed-in admin; no controls (the other admin can replace you);
 *  - 'replaceable': the other active admin; no role or access controls, only "Replace";
 *  - 'former': a replaced admin (role admin, inactive); no controls (the backend refuses reactivation).
 */
export type AdminRowKind = 'not-admin' | 'you' | 'replaceable' | 'former'

export function adminRowKind(user: Pick<Person, 'id' | 'role' | 'isActive'>, meId: string): AdminRowKind {
  if (user.role !== 'admin') return 'not-admin'
  if (!user.isActive) return 'former'
  return user.id === meId ? 'you' : 'replaceable'
}

/** Why an admin row has no role or access controls (shown as a tooltip and to screen readers). */
export const ADMIN_LOCK_REASON: Record<Exclude<AdminRowKind, 'not-admin'>, string> = {
  you: 'You are one of the two admins. Only the other admin can replace you.',
  replaceable: 'Admins cannot be demoted or deactivated on their own. Use Replace to swap in a new admin.',
  former: 'Former admin, replaced. Admin access changes only through a replacement.',
}

/** Roles a non-admin may be given on the Users page: never admin (that needs a replacement). */
export const NON_ADMIN_ROLES = ['member', 'ed'] as const satisfies readonly Role[]

/**
 * Who may replace an admin, as the backend checks it: active, not an admin, and not leading a team.
 * edsLeadingTeams is the set of user ids that lead a team (from the teams list). When it is not
 * known (null: the teams list did not load), EDs are left out rather than guessed.
 * Sorted by name, then email.
 */
export function replacementCandidates<T extends Person>(users: readonly T[], edsLeadingTeams: ReadonlySet<string> | null): T[] {
  return users
    .filter((u) => u.isActive && (u.role === 'member' || (u.role === 'ed' && edsLeadingTeams !== null && !edsLeadingTeams.has(u.id))))
    .sort((a, b) => label(a).localeCompare(label(b)) || a.email.localeCompare(b.email))
}

function label(u: Pick<Person, 'name' | 'email'>): string {
  return u.name?.trim() || u.email
}

/**
 * The message for a failed replacement. outgoing and incoming are display names. The Users page
 * reloads its list after every attempt, so the messages can say the list has been refreshed.
 */
export function replacementErrorMessage(error: unknown, outgoing: string, incoming: string): string {
  const unknownOutcome = `The list has been refreshed: the replacement is one transaction, so either both changes were saved or neither was. Check whether ${incoming} is now an admin before trying again.`
  if (!isApiError(error)) return `Something went wrong. ${unknownOutcome}`
  const { status, code } = error
  if (status === 0) return `Could not reach the server. ${unknownOutcome}`
  if (status === 401) return 'Your session has ended. Sign in again, then retry. Nothing was changed.'
  if (status === 403 && code === 'cannot_demote_self') return 'You cannot replace yourself. The other admin has to do it. Nothing was changed.'
  if (status === 403) return 'Only an active admin can replace an admin. Nothing was changed.'
  if (status === 404) return `${outgoing} or ${incoming} could not be found. The list has been refreshed. Nothing was changed.`
  if (status === 409 && code === 'not_an_active_admin') {
    return `${outgoing} is no longer an active admin: they may have just been replaced. The list has been refreshed. Nothing was changed.`
  }
  if (status === 409 && code === 'invalid_replacement') {
    return `${incoming} cannot become an admin: the new admin must be active, not already an admin, and not leading a team. The list has been refreshed. Nothing was changed.`
  }
  if (status === 409 && code === 'admin_invariant') {
    return 'The database refused the change, because HRDB must always have exactly two active admins. Nothing was changed.'
  }
  if (status === 422) return `Choose someone other than ${outgoing} as the new admin. Nothing was changed.`
  if (status === 400) return 'The request was not accepted. Refresh the page and try again. Nothing was changed.'
  if (status >= 500) return `The server could not complete the replacement. ${unknownOutcome}`
  return `${error.message}. Nothing was changed.`
}

/**
 * Wraps an async function so that, while one call is running, further calls return that same
 * promise instead of starting another request (no duplicate submissions from double clicks or a
 * reopened dialog). `pending()` says whether a call is running.
 */
export function singleFlight<A extends unknown[], R>(fn: (...args: A) => Promise<R>): ((...args: A) => Promise<R>) & { pending: () => boolean } {
  let current: Promise<R> | null = null
  const run = (...args: A): Promise<R> => {
    if (current) return current
    const p = (async () => fn(...args))()
    current = p
    p.then(
      () => { if (current === p) current = null },
      () => { if (current === p) current = null },
    )
    return p
  }
  return Object.assign(run, { pending: () => current !== null })
}
