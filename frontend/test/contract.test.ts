// Contract drift check: the enums, page limits and permission table the frontend mirrors must
// equal what the backend source declares. Reads backend/src as text (no backend code runs).
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import {
  CONTACT_SORTS,
  FOLLOW_UP_WINDOWS,
  INTERVIEW_MODES,
  PAGE_LIMITS,
  ROLES,
  SORT_ORDERS,
  STATUSES,
  TRANSPORTS,
} from '../src/lib/constants.ts'
import { can, MEMBER_EDITABLE_CONTACT_FIELDS, STAFF_EDITABLE_CONTACT_FIELDS, type Action } from '../src/lib/permissions.ts'

function backend(relative: string): string {
  return readFileSync(new URL(`../../backend/src/${relative}`, import.meta.url), 'utf8')
}

/** The quoted strings inside the first match of `pattern` (whose group 1 is the list body). */
function stringsIn(source: string, pattern: RegExp): string[] {
  const m = pattern.exec(source)
  assert.ok(m, `pattern not found in backend source: ${pattern}`)
  return [...m[1]!.matchAll(/'([^']*)'/g)].map((x) => x[1]!)
}

const contactsSchemas = backend('modules/contacts/contacts.schemas.ts')
const policy = backend('authz/policy.ts')

describe('contact enums', () => {
  test('statuses', () => {
    assert.deepEqual([...STATUSES], stringsIn(contactsSchemas, /CONTACT_STATUSES = \[([\s\S]*?)\] as const/))
  })
  test('interview modes', () => {
    assert.deepEqual([...INTERVIEW_MODES], stringsIn(contactsSchemas, /interviewMode: z\.enum\(\[([^\]]*)\]\)\.nullable\(\)/))
  })
  test('transport', () => {
    assert.deepEqual([...TRANSPORTS], stringsIn(contactsSchemas, /transport: z\.enum\(\[([^\]]*)\]\)\.nullable\(\)/))
  })
  test('internship is a boolean', () => {
    assert.match(contactsSchemas, /internship: z\.boolean\(\)/)
  })
  test('list sorts, sort orders and follow-up windows', () => {
    assert.deepEqual([...CONTACT_SORTS], stringsIn(contactsSchemas, /CONTACT_SORTS = \[([^\]]*)\] as const/))
    assert.deepEqual([...FOLLOW_UP_WINDOWS], stringsIn(contactsSchemas, /FOLLOW_UP_WINDOWS = \[([^\]]*)\] as const/))
    assert.deepEqual([...SORT_ORDERS], stringsIn(contactsSchemas, /order: z\.enum\(\[([^\]]*)\]\)/))
  })
})

describe('roles and page limits', () => {
  test('roles', () => {
    assert.deepEqual([...ROLES], stringsIn(backend('authz/labels.ts'), /const ROLE = z\.enum\(\[([^\]]*)\]\)/))
  })
  test('page limits', () => {
    const num = (src: string, re: RegExp) => Number(re.exec(src)?.[1])
    assert.equal(PAGE_LIMITS.contacts.max, num(contactsSchemas, /MAX_PAGE_SIZE = (\d+)/))
    assert.match(contactsSchemas, new RegExp(`pageParams\\(MAX_PAGE_SIZE, ${PAGE_LIMITS.contacts.default}\\)`))
    const usersSrc = backend('modules/users/users.service.ts')
    assert.equal(PAGE_LIMITS.users.max, num(usersSrc, /MAX_USER_PAGE_SIZE = (\d+)/))
    assert.match(usersSrc, new RegExp(`pageParams\\(MAX_USER_PAGE_SIZE, ${PAGE_LIMITS.users.default}\\)`))
    const uploadsSrc = backend('modules/uploads/uploads.service.ts')
    assert.equal(PAGE_LIMITS.uploads.max, num(uploadsSrc, /MAX_UPLOAD_PAGE_SIZE = (\d+)/))
    assert.match(uploadsSrc, new RegExp(`pageParams\\(MAX_UPLOAD_PAGE_SIZE, ${PAGE_LIMITS.uploads.default}\\)`))
  })
})

describe('permissions (authz/policy.ts)', () => {
  const ACTIONS = stringsIn(policy, /export type Action =([\s\S]*?);/) as Action[]

  test('the backend action list was read', () => {
    assert.equal(ACTIONS.length, 13)
  })

  for (const role of ROLES) {
    test(`${role}: allowed actions`, () => {
      const allowed = new Set(stringsIn(policy, new RegExp(`${role}: new Set<Action>\\(\\[([\\s\\S]*?)\\]\\)`)))
      for (const action of ACTIONS) assert.equal(can(role, action), allowed.has(action), `${role} / ${action}`)
    })
  }

  test('editable contact fields', () => {
    const member = stringsIn(policy, /MEMBER_EDITABLE_CONTACT_FIELDS = \[([\s\S]*?)\] as const/)
    const staffExtra = stringsIn(policy, /STAFF_EDITABLE_CONTACT_FIELDS = \[\s*\.\.\.MEMBER_EDITABLE_CONTACT_FIELDS,([\s\S]*?)\] as const/)
    assert.deepEqual([...MEMBER_EDITABLE_CONTACT_FIELDS], member)
    assert.deepEqual([...STAFF_EDITABLE_CONTACT_FIELDS], [...member, ...staffExtra])
  })
})

describe('routes the API modules call exist in the backend', () => {
  const routes = backend('modules/api.routes.ts')
  const registered = new Set([...routes.matchAll(/app\.(get|post|patch|delete)\('([^']+)'/g)].map((m) => `${m[1]!.toUpperCase()} /api${m[2]}`))
  const used = [
    'GET /api/contacts', 'GET /api/contacts/:id', 'GET /api/contacts/:id/history', 'POST /api/contacts',
    'PATCH /api/contacts/:id', 'POST /api/contacts/:id/reassign',
    'GET /api/users', 'GET /api/users/:id', 'POST /api/users', 'PATCH /api/users/:id', 'POST /api/admin-replacements',
    'GET /api/teams', 'GET /api/teams/:id', 'POST /api/teams', 'PATCH /api/teams/:id',
    'GET /api/hr-pitch', 'POST /api/hr-pitch', 'PATCH /api/hr-pitch/:id', 'DELETE /api/hr-pitch/:id',
    'GET /api/uploads', 'GET /api/uploads/:id', 'POST /api/uploads',
    'GET /api/dashboard',
  ]
  test('every route used is registered, and every registered data route is used', () => {
    assert.deepEqual([...registered].sort(), [...used].sort())
  })
})
