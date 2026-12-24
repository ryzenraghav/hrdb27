/**
 * Pure helpers for the admin "Import members" page (backend: modules/users/memberImport.service.ts).
 * A member import is all or nothing: one error anywhere means nobody can be added.
 */
import type { MemberImportPreview, MemberImportRow, Team } from './types'

/** Backend TEAM_CAPACITY: active members per team, besides its ED. */
export const TEAM_CAPACITY = 14

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** "Team 1: 0 of 14 members" for the team picker. */
export function teamOptionLabel(team: Pick<Team, 'name' | 'activeMembers'>): string {
  return team.activeMembers === null ? team.name : `${team.name}: ${team.activeMembers} of ${TEAM_CAPACITY} members`
}

/** The line under the preview's title. */
export function previewSummary(p: MemberImportPreview): string {
  if (p.canImport) {
    const check = p.totals.withWarnings > 0 ? ` ${plural(p.totals.withWarnings, 'row')} to double-check.` : ''
    return `All ${plural(p.totals.rows, 'row')} can be added to ${p.team.name}.${check}`
  }
  if (p.totals.withErrors > 0) {
    return `${p.totals.withErrors} of ${plural(p.totals.rows, 'row')} ${p.totals.withErrors === 1 ? 'has' : 'have'} errors. Nobody can be added until every row is right: fix the file and choose it again.`
  }
  return 'The file cannot be imported as it is. Fix it and choose it again.'
}

/** The confirm button and dialog title. */
export function confirmLabel(p: MemberImportPreview): string {
  return `Add ${plural(p.totals.rows, 'member')} to ${p.team.name}`
}

export type RowState = 'error' | 'warning' | 'ready'

export function rowState(r: MemberImportRow): RowState {
  if (r.errors.length > 0) return 'error'
  return r.warnings.length > 0 ? 'warning' : 'ready'
}

/** Rows that need attention first; otherwise the order of the file. */
export function rowsToShow(rows: readonly MemberImportRow[]): MemberImportRow[] {
  const rank: Record<RowState, number> = { error: 0, warning: 1, ready: 2 }
  return [...rows].sort((a, b) => rank[rowState(a)] - rank[rowState(b)] || a.row - b.row)
}

/** What to do after a failed commit. */
export type CommitFailure =
  | 'recheck' // refused, nobody was added: show the new preview, which says why
  | 'unknown' // no usable answer came back: the import may or may not have happened
  | 'refused' // refused for another reason: show the message

const RECHECK = new Set(['import_changed', 'import_has_errors', 'email_taken', 'team_full'])

export function commitFailure(e: unknown): CommitFailure {
  const { status, code } = (typeof e === 'object' && e !== null ? e : {}) as { status?: unknown; code?: unknown }
  if (typeof code === 'string' && RECHECK.has(code)) return 'recheck'
  // database_busy is the backend's own "rolled back, nothing changed" answer.
  if (code === 'database_busy') return 'refused'
  if (typeof status !== 'number' || status === 0 || status >= 500 || code === 'invalid_response') return 'unknown'
  return 'refused'
}

/** A fresh preview after a failed confirm, in which everyone is already in HRDB: the import did happen. */
export function alreadyImported(p: MemberImportPreview): boolean {
  return p.rows.length > 0 && p.rows.every((r) => r.errors.some((e) => e.code === 'already_in_hrdb'))
}

/**
 * What to say after a failed confirm, once the file was checked again (`now`; null when that failed too).
 * A refusal is not proof that nobody was added: when a connection drops, browsers may send the request
 * a second time by themselves. The first one can succeed and only the second one's refusal arrive.
 */
export function recheckedMessage(kind: 'recheck' | 'unknown', refusal: string, now: MemberImportPreview | null): string {
  if (now !== null && alreadyImported(now)) {
    return 'Everyone in this file is now in HRDB: the import has already gone through. Do not import it again.'
  }
  if (kind === 'recheck') return refusal
  if (now === null) return 'The answer was lost, so it is not clear whether the members were added. Check the Users page before trying again.'
  return 'No answer came back, and nobody has been added so far. You can try again safely: nobody can be added twice.'
}
