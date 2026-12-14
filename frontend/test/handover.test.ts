// Q-15 (2026-12-14): the messages and checks around deactivating a contact owner and handing over.
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { handoverDoneMessage, isOwnerHasContacts, movableTotal, moveLabel } from '../src/lib/handover.ts'

describe('isOwnerHasContacts', () => {
  test('only the owner_has_contacts code', () => {
    assert.equal(isOwnerHasContacts({ code: 'owner_has_contacts' }), true)
    for (const e of [{ code: 'ed_locked' }, { code: 'admin_replacement_required' }, new Error('owner_has_contacts'), null, undefined, 'owner_has_contacts'])
      assert.equal(isOwnerHasContacts(e), false)
  })
})

describe('movableTotal', () => {
  test('counts deleted contacts too', () => {
    assert.equal(movableTotal({ count: 0, deletedCount: 0 }), 0)
    assert.equal(movableTotal({ count: 0, deletedCount: 2 }), 2)
    assert.equal(movableTotal({ count: 3, deletedCount: 1 }), 4)
    assert.equal(movableTotal({ count: 5 }), 5)
  })
})

describe('moveLabel', () => {
  test('plain, deleted-only and mixed', () => {
    assert.equal(moveLabel(1), 'Move 1 contact')
    assert.equal(moveLabel(3, 0), 'Move 3 contacts')
    assert.equal(moveLabel(0, 1), 'Move 1 deleted contact')
    assert.equal(moveLabel(0, 4), 'Move 4 deleted contacts')
    assert.equal(moveLabel(2, 1), 'Move 2 contacts and 1 deleted')
  })
})

describe('handoverDoneMessage', () => {
  test('says what moved and whether the person was deactivated', () => {
    assert.equal(handoverDoneMessage({ count: 2, deletedCount: 0, fromDeactivated: false }), 'Handed over 2 contacts')
    assert.equal(handoverDoneMessage({ count: 1, deletedCount: 0, fromDeactivated: true }), 'Handed over 1 contact and deactivated the user')
    assert.equal(handoverDoneMessage({ count: 0, deletedCount: 3, fromDeactivated: true }), 'Handed over 3 deleted contacts and deactivated the user')
    assert.equal(handoverDoneMessage({ count: 4, deletedCount: 1, fromDeactivated: false }), 'Handed over 4 contacts and 1 deleted')
  })
})
