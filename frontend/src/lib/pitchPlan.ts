// The backend saves the HR pitch one section at a time (POST, PATCH, DELETE /api/hr-pitch);
// there is no "replace the whole pitch" call. This works out the calls that turn the saved
// sections into the edited ones, so the editor can still offer one "Publish changes" button.
import type { PitchSection, PitchSectionCreateInput, PitchSectionPatch } from './types'

/** One section in the editor. id is null for a section not saved yet. */
export interface PitchDraft {
  key: string
  id: string | null
  sectionTitle: string
  body: string
}

export type PitchStep =
  | { kind: 'delete'; id: string; title: string }
  | { kind: 'update'; id: string; title: string; patch: PitchSectionPatch }
  | { kind: 'create'; title: string; input: PitchSectionCreateInput }

/** Gap between display orders, so the stored order (0–10000) leaves room either side. */
export const ORDER_STEP = 10

/**
 * Deletes first, then updates, then creates, so a title freed by a deleted or renamed section can
 * be reused (titles are unique). Each update carries only what changed. Text is trimmed as the
 * backend would.
 */
export function planPitchChanges(saved: readonly PitchSection[], drafts: readonly PitchDraft[]): PitchStep[] {
  const kept = new Set(drafts.flatMap((d) => (d.id ? [d.id] : [])))
  const byId = new Map(saved.map((s) => [s.id, s]))
  const steps: PitchStep[] = saved.filter((s) => !kept.has(s.id)).map((s) => ({ kind: 'delete', id: s.id, title: s.sectionTitle }))

  drafts.forEach((d, i) => {
    const sectionTitle = d.sectionTitle.trim()
    const body = d.body.trim()
    const displayOrder = (i + 1) * ORDER_STEP
    const before = d.id ? byId.get(d.id) : undefined
    if (!before) return
    const patch: PitchSectionPatch = {}
    if (sectionTitle !== before.sectionTitle) patch.sectionTitle = sectionTitle
    if (body !== before.body) patch.body = body
    if (displayOrder !== before.displayOrder) patch.displayOrder = displayOrder
    if (Object.keys(patch).length > 0) steps.push({ kind: 'update', id: before.id, title: sectionTitle, patch })
  })

  drafts.forEach((d, i) => {
    if (d.id && byId.has(d.id)) return
    const sectionTitle = d.sectionTitle.trim()
    steps.push({ kind: 'create', title: sectionTitle, input: { sectionTitle, body: d.body.trim(), displayOrder: (i + 1) * ORDER_STEP } })
  })
  return steps
}
