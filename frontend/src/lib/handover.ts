/**
 * Q-15 (2026-12-14): a person who still owns contacts, deleted ones included, cannot be deactivated
 * on their own (409 `owner_has_contacts`); an Admin hands their contacts over with "deactivate",
 * which moves everything and deactivates them in one step. A handover also moves deleted contacts,
 * and a person who owns only deleted ones can be handed over too (`deletedCount`).
 */

/** The backend refused a plain deactivation because the person still owns contacts. */
export function isOwnerHasContacts(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'owner_has_contacts'
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Everything a transfer or handover preview will move (deleted contacts only move in a handover). */
export function movableTotal(preview: { count: number; deletedCount?: number }): number {
  return preview.count + (preview.deletedCount ?? 0)
}

/** The confirm button: "Move 3 contacts", "Move 2 contacts and 1 deleted", "Move 1 deleted contact". */
export function moveLabel(count: number, deletedCount = 0): string {
  if (deletedCount === 0) return `Move ${plural(count, 'contact')}`
  if (count === 0) return `Move ${plural(deletedCount, 'deleted contact')}`
  return `Move ${plural(count, 'contact')} and ${deletedCount} deleted`
}

/** The success message after a handover. */
export function handoverDoneMessage(r: { count: number; deletedCount?: number; fromDeactivated: boolean }): string {
  const deleted = r.deletedCount ?? 0
  const what = deleted === 0 ? plural(r.count, 'contact') : r.count === 0 ? plural(deleted, 'deleted contact') : `${plural(r.count, 'contact')} and ${deleted} deleted`
  return `Handed over ${what}${r.fromDeactivated ? ' and deactivated the user' : ''}`
}
