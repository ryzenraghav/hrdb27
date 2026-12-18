// BV-04: error toasts stay long enough to read; success toasts stay short.
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { toastDuration } from '../src/lib/toastDuration.ts'

describe('toastDuration', () => {
  test('success toasts stay 3.5 s whatever their length', () => {
    assert.equal(toastDuration('success', 'Saved'), 3500)
    assert.equal(toastDuration('success', 'x'.repeat(400)), 3500)
  })
  test('short errors stay at least 6 s', () => {
    assert.equal(toastDuration('error', 'Not allowed'), 6000)
  })
  test('long errors get reading time (about 15 characters a second)', () => {
    assert.equal(toastDuration('error', 'x'.repeat(150)), 10_000)
  })
  test('no toast stays longer than 12 s', () => {
    assert.equal(toastDuration('error', 'x'.repeat(1000)), 12_000)
  })
})
