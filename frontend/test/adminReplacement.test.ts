// Unit tests for the admin replacement flow (Q-18): which controls an admin row gets, who may
// become an admin, the request sent to POST /api/admin-replacements, the no-double-submit guard,
// and the message for every outcome the backend can return.
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { ApiError, CSRF_HEADER, clearCsrfToken, setCsrfToken } from '../src/api/http.ts'
import { replaceAdmin } from '../src/api/users.ts'
import {
  ADMIN_LOCK_REASON,
  adminRowKind,
  NON_ADMIN_ROLES,
  replacementCandidates,
  replacementErrorMessage,
  singleFlight,
} from '../src/lib/adminReplacement.ts'
import type { User } from '../src/lib/types.ts'

const user = (id: string, role: User['role'], over: Partial<User> = {}): User => ({
  id,
  name: `User ${id}`,
  email: `${id}@svce.ac.in`,
  role,
  teamId: role === 'member' ? 'team-a' : null,
  isActive: true,
  googleLinked: true,
  createdAt: '2026-12-12T00:00:00.000Z',
  ...over,
})

const ME = user('a1', 'admin')
const OTHER = user('a2', 'admin')

describe('admin rows never offer single-admin changes', () => {
  test('the other active admin can only be replaced', () => {
    assert.equal(adminRowKind(OTHER, ME.id), 'replaceable')
  })
  test('your own admin row has no controls', () => {
    assert.equal(adminRowKind(ME, ME.id), 'you')
  })
  test('a replaced (inactive) admin has no controls: the backend refuses reactivation', () => {
    assert.equal(adminRowKind(user('a0', 'admin', { isActive: false }), ME.id), 'former')
  })
  test('members and EDs keep the usual controls', () => {
    assert.equal(adminRowKind(user('m1', 'member'), ME.id), 'not-admin')
    assert.equal(adminRowKind(user('e1', 'ed'), ME.id), 'not-admin')
    assert.equal(adminRowKind(user('m2', 'member', { isActive: false }), ME.id), 'not-admin')
  })
  test('every locked admin row explains why', () => {
    for (const reason of Object.values(ADMIN_LOCK_REASON)) assert.ok(reason.length > 20)
  })
  test('the role choices never include admin (promotion needs a replacement)', () => {
    assert.deepEqual([...NON_ADMIN_ROLES], ['member', 'ed'])
  })
  test('the Users page renders role choices and the access toggle only for non-admin rows', () => {
    // A source check, like test/contract.test.ts: there is no DOM in these tests.
    const page = readFileSync(new URL('../src/pages/admin/Users.tsx', import.meta.url), 'utf8')
    assert.doesNotMatch(page, /\bROLES\.map\b/, 'the full role list (with admin) must not be offered')
    assert.equal(page.match(/NON_ADMIN_ROLES\.map/g)?.length, 2, 'row role select and add-user form')
    const roleCell = page.indexOf("kind === 'not-admin' ? (\n                          <Select")
    assert.ok(roleCell > 0, 'the row role select is rendered only when kind is not-admin')
    const access = page.indexOf("kind === 'replaceable' ? (")
    const toggle = page.indexOf('onClick={() => setToggle(u)}')
    assert.ok(access > 0 && toggle > access, 'admin rows are handled before the access toggle')
    assert.match(page.slice(access, toggle), /kind !== 'not-admin' \? \(/, 'no toggle for any admin row')
  })
})

describe('who may become an admin (mirrors replaceAdmin in the backend)', () => {
  const people = [
    user('m1', 'member', { name: 'Zara' }),
    user('m2', 'member', { name: 'anu', isActive: false }),
    user('m3', 'member', { name: 'Bala', teamId: null }),
    user('e1', 'ed', { name: 'Leads A', teamId: 'team-a' }),
    user('e2', 'ed', { name: 'Free ED' }),
    user('e3', 'ed', { name: 'Off ED', isActive: false }),
    ME,
    OTHER,
    user('a0', 'admin', { isActive: false }),
  ]
  const ids = (xs: { id: string }[]) => xs.map((x) => x.id)

  test('active members and active EDs who lead no team, sorted by name', () => {
    assert.deepEqual(ids(replacementCandidates(people, new Set(['e1']))), ['m3', 'e2', 'm1'])
  })
  test('never an admin (active or former), an inactive user, or an ED leading a team', () => {
    const got = ids(replacementCandidates(people, new Set(['e1'])))
    for (const id of ['a1', 'a2', 'a0', 'm2', 'e3', 'e1']) assert.ok(!got.includes(id), id)
  })
  test('when the teams did not load, EDs are left out instead of guessed', () => {
    assert.deepEqual(ids(replacementCandidates(people, null)), ['m3', 'm1'])
  })
})

describe('POST /api/admin-replacements (replaceAdmin)', () => {
  const realFetch = globalThis.fetch
  let calls: { url: string; method: string; body: unknown; headers: Record<string, string> }[] = []
  let reply: () => Response | Promise<Response> = () => new Response(null, { status: 204 })
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  beforeEach(() => {
    calls = []
    setCsrfToken('csrf-test')
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
        headers: (init?.headers ?? {}) as Record<string, string>,
      })
      return reply()
    }) as typeof fetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    clearCsrfToken()
  })

  test('sends exactly { outgoingAdminId, replacementUserId } with the CSRF token, and returns the body unchanged', async () => {
    const body = { outgoing: { ...OTHER, isActive: false }, replacement: user('m1', 'admin', { teamId: null }) }
    reply = () => json(200, body)
    const res = await replaceAdmin(OTHER.id, 'm1')
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.method, 'POST')
    assert.equal(calls[0]!.url, '/api/admin-replacements')
    assert.deepEqual(calls[0]!.body, { outgoingAdminId: OTHER.id, replacementUserId: 'm1' })
    assert.equal(calls[0]!.headers[CSRF_HEADER], 'csrf-test')
    assert.deepEqual(res, body)
  })

  test('a 409 becomes an ApiError carrying the backend code', async () => {
    reply = () => json(409, { error: { code: 'not_an_active_admin', message: 'The outgoing user is not an active admin' } })
    await assert.rejects(replaceAdmin(OTHER.id, 'm1'), (e: unknown) => e instanceof ApiError && e.status === 409 && e.code === 'not_an_active_admin')
  })

  test('a double click sends one request, and both clicks get the same result', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    reply = async () => (await gate, json(200, { outgoing: OTHER, replacement: user('m1', 'admin') }))
    const once = singleFlight(replaceAdmin)
    const first = once(OTHER.id, 'm1')
    const second = once(OTHER.id, 'm3') // a different choice while the first is still running
    assert.equal(once.pending(), true)
    assert.equal(first, second)
    release()
    await first
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0]!.body, { outgoingAdminId: OTHER.id, replacementUserId: 'm1' })
    assert.equal(once.pending(), false)
  })
})

describe('singleFlight', () => {
  test('runs again once the previous call has settled, whether it succeeded or failed', async () => {
    let n = 0
    const once = singleFlight(async (fail: boolean) => {
      n++
      if (fail) throw new Error('boom')
      return n
    })
    await assert.rejects(once(true), /boom/)
    assert.equal(once.pending(), false)
    assert.equal(await once(false), 2)
    assert.equal(await once(false), 3)
  })
  test('a function that throws synchronously still gives a rejected promise and clears pending', async () => {
    const once = singleFlight((): Promise<number> => {
      throw new Error('sync')
    })
    await assert.rejects(once(), /sync/)
    assert.equal(once.pending(), false)
  })
})

describe('the message for every outcome', () => {
  const msg = (status: number, code: string, message = 'backend text') => replacementErrorMessage(new ApiError(message, status, code), 'Asha', 'Bala')

  test('409 not_an_active_admin: someone already changed the admins', () => {
    assert.match(msg(409, 'not_an_active_admin'), /Asha is no longer an active admin.*Nothing was changed/)
  })
  test('409 invalid_replacement: the chosen person is not eligible', () => {
    assert.match(msg(409, 'invalid_replacement'), /Bala cannot become an admin.*Nothing was changed/)
  })
  test('409 admin_invariant: the database kept the two-admin rule', () => {
    assert.match(msg(409, 'admin_invariant'), /exactly two active admins\. Nothing was changed/)
  })
  test('422: the same person twice', () => {
    assert.match(msg(422, 'invalid_replacement'), /someone other than Asha/)
  })
  test('400 validation_failed', () => {
    assert.match(msg(400, 'validation_failed'), /not accepted/)
  })
  test('401: the session ended, nothing changed', () => {
    assert.match(msg(401, 'unauthenticated'), /session has ended.*Nothing was changed/)
  })
  test('403: replacing yourself, or not an admin', () => {
    assert.match(msg(403, 'cannot_demote_self'), /cannot replace yourself/)
    assert.match(msg(403, 'forbidden'), /Only an active admin/)
  })
  test('404: one of them no longer exists', () => {
    assert.match(msg(404, 'not_found'), /Asha or Bala could not be found/)
  })
  test('5xx, network failure and unexpected errors: the outcome is unknown, so say so', () => {
    for (const m of [msg(500, 'internal_error'), msg(0, 'network_error'), replacementErrorMessage(new TypeError('x'), 'Asha', 'Bala')]) {
      assert.match(m, /either both changes were saved or neither was/)
      assert.match(m, /Check whether Bala is now an admin/)
    }
  })
  test('known codes never echo the backend text', () => {
    for (const [s, c] of [[409, 'not_an_active_admin'], [409, 'invalid_replacement'], [409, 'admin_invariant'], [422, 'invalid_replacement'], [401, 'x'], [403, 'cannot_demote_self'], [404, 'not_found'], [500, 'internal_error']] as const) {
      assert.doesNotMatch(msg(s, c, 'SECRET backend detail'), /SECRET/)
    }
  })
  test('any other 4xx shows the backend message', () => {
    assert.match(msg(409, 'something_new', 'A new rule'), /^A new rule\. Nothing was changed\.$/)
  })
})
