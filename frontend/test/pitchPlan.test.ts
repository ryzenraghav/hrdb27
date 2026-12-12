// Unit tests for planPitchChanges: the per-section calls that publish the HR pitch editor's
// changes (the backend has no replace-all call, and section titles are unique).
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { planPitchChanges, type PitchDraft } from '../src/lib/pitchPlan.ts'
import type { PitchSection } from '../src/lib/types.ts'

const T = '2026-12-01T00:00:00.000Z'
const saved: PitchSection[] = [
  { id: 'a', sectionTitle: 'Opening', body: 'Hi', displayOrder: 10, updatedAt: T },
  { id: 'b', sectionTitle: 'Ask', body: 'Can we visit?', displayOrder: 20, updatedAt: T },
  { id: 'c', sectionTitle: 'Close', body: 'Thanks', displayOrder: 30, updatedAt: T },
]
const asDrafts = (xs: PitchSection[]): PitchDraft[] => xs.map((s) => ({ key: s.id, id: s.id, sectionTitle: s.sectionTitle, body: s.body }))

describe('planPitchChanges', () => {
  test('no edits: no calls', () => {
    assert.deepEqual(planPitchChanges(saved, asDrafts(saved)), [])
  })

  test('an edit sends only the changed fields, trimmed', () => {
    const drafts = asDrafts(saved)
    drafts[1] = { ...drafts[1]!, body: '  Can we visit next week?  ' }
    assert.deepEqual(planPitchChanges(saved, drafts), [{ kind: 'update', id: 'b', title: 'Ask', patch: { body: 'Can we visit next week?' } }])
  })

  test('moving a section updates only the display orders that change', () => {
    const [a, b, c] = asDrafts(saved)
    assert.deepEqual(planPitchChanges(saved, [b!, a!, c!]), [
      { kind: 'update', id: 'b', title: 'Ask', patch: { displayOrder: 10 } },
      { kind: 'update', id: 'a', title: 'Opening', patch: { displayOrder: 20 } },
    ])
  })

  test('deletes come first and creates last, so a freed title can be reused', () => {
    const [a, , c] = asDrafts(saved)
    const steps = planPitchChanges(saved, [a!, c!, { key: 'n1', id: null, sectionTitle: ' Ask ', body: 'New ask' }])
    assert.deepEqual(steps, [
      { kind: 'delete', id: 'b', title: 'Ask' },
      { kind: 'update', id: 'c', title: 'Close', patch: { displayOrder: 20 } },
      { kind: 'create', title: 'Ask', input: { sectionTitle: 'Ask', body: 'New ask', displayOrder: 30 } },
    ])
  })

  test('an empty editor deletes every section', () => {
    assert.deepEqual(planPitchChanges(saved, []).map((s) => s.kind), ['delete', 'delete', 'delete'])
  })
})
