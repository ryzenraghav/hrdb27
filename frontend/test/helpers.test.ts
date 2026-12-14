// Unit tests for the small helpers the pages share: owner choices (a UI hint that must match the
// backend's assertContactOwner) and display names (the backend allows a null name).
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { displayName } from '../src/lib/format.ts'
import { assignableOwners, can } from '../src/lib/permissions.ts'

const TEAM_A = 'team-a'
const TEAM_B = 'team-b'
const people = [
  { id: 'm1', role: 'member', teamId: TEAM_A, isActive: true },
  { id: 'm2', role: 'member', teamId: TEAM_A, isActive: false },
  { id: 'm3', role: 'member', teamId: TEAM_B, isActive: true },
  { id: 'm4', role: 'member', teamId: null, isActive: true },
  { id: 'e1', role: 'ed', teamId: TEAM_A, isActive: true },
  { id: 'e2', role: 'ed', teamId: TEAM_B, isActive: false },
  { id: 'a1', role: 'admin', teamId: null, isActive: true },
] as const

const ids = (xs: readonly { id: string }[]) => xs.map((x) => x.id)

describe('assignableOwners (mirrors assertContactOwner)', () => {
  test('an ED may pick only active members of their own team', () => {
    assert.deepEqual(ids(assignableOwners({ id: 'e1', role: 'ed', teamId: TEAM_A }, people)), ['m1'])
  })
  test('an ED without a team may pick nobody', () => {
    assert.deepEqual(assignableOwners({ id: 'e9', role: 'ed', teamId: null }, people), [])
  })
  test('an admin may pick any active member or ED, never an admin', () => {
    assert.deepEqual(ids(assignableOwners({ id: 'a1', role: 'admin', teamId: null }, people)), ['m1', 'm3', 'm4', 'e1'])
  })
  test('a member picks nobody: they own what they create and cannot reassign', () => {
    assert.deepEqual(assignableOwners({ id: 'm1', role: 'member', teamId: TEAM_A }, people), [])
    assert.equal(can('member', 'contact.reassign'), false)
  })
  test('the HR pitch: everyone reads it; only an admin writes it (Phase 2 decision, mirrors the backend)', () => {
    for (const role of ['member', 'ed', 'admin'] as const) assert.equal(can(role, 'pitch.read'), true)
    assert.equal(can('member', 'pitch.write'), false)
    assert.equal(can('ed', 'pitch.write'), false)
    assert.equal(can('admin', 'pitch.write'), true)
  })
})

describe('displayName', () => {
  test('uses the name when there is one', () => {
    assert.equal(displayName({ name: '  Kavya S ', email: 'kavya@svce.ac.in' }), 'Kavya S')
  })
  test('falls back to the email local part for a null or blank name', () => {
    assert.equal(displayName({ name: null, email: 'kavya.s@svce.ac.in' }), 'kavya.s')
    assert.equal(displayName({ name: '   ', email: 'kavya.s@svce.ac.in' }), 'kavya.s')
  })
})
